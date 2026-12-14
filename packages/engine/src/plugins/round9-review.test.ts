/**
 * Round 9 review fixes, in the engine: a project's inline catalogue counts only once the person
 * adds it; a Keychain that cannot be read holds back only the plugin whose values it keeps; the
 * Bash tool's PATH gets a folder of dawg's own holding only the listed commands, made again on
 * reload, with the shell found before it joins; and two sessions unpacking one bundle both
 * succeed. Everything on a temporary HOME and data root, with fakes for `npm` and `security`.
 */
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildTarGz, buildZip, readBundle, readUserConfigSchema } from "@dawg/compat";
import { text, toolCall } from "@dawg/mock-model";
import type { PluginInfo } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import { createStateBag, createTestToolContext } from "../testing/context.ts";
import { createBashTool } from "../tools/bash/bash.ts";
import { PLUGIN_BIN_STATE_KEY } from "../tools/bash/index.ts";
import { pluginLine } from "./command.ts";
import { ensureBundle } from "./fetch-archives.ts";
import { PluginManager } from "./manager.ts";
import { KeychainPluginSecretStore, MemoryPluginSecretStore, PluginValues } from "./values.ts";

/** Run right after a zip is read, so a test can change the file then. Null for the others. */
const afterRead = vi.hoisted(() => ({ run: null as (() => Promise<void>) | null }));
vi.mock("@dawg/compat", async (original) => {
  const real = await original<typeof import("@dawg/compat")>();
  return {
    ...real,
    readZip: async (...args: Parameters<typeof real.readZip>) => {
      const zip = await real.readZip(...args);
      await afterRead.run?.();
      return zip;
    },
  };
});

let h: Harness | null = null;
afterEach(async () => {
  afterRead.run = null;
  expect(h?.problems ?? []).toEqual([]);
  await h?.close();
  h = null;
});

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

async function put(file: string, content: string | Buffer, mode?: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, mode === undefined ? {} : { mode });
}

/** The schema a plugin's folder asks for. */
async function readPluginSchema(dir: string) {
  const manifest = JSON.parse(
    await readFile(path.join(dir, ".claude-plugin", "plugin.json"), "utf8"),
  ) as { userConfig: unknown };
  return readUserConfigSchema(manifest.userConfig, "userConfig", true);
}

async function refusal(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a refusal");
}

describe("a project's inline catalogue (finding 1)", () => {
  it("is offered, answers no dependency and no bare name, and counts once the person adds it", async () => {
    h = await startHarness({ script: [text("ok")] });
    const bin = path.join(h.root, "fake-bin");
    const log = path.join(h.root, "npm-args.json");
    const tarball = path.join(h.root, "pkg.tgz");
    await put(
      tarball,
      buildTarGz([
        { name: "package.json", data: json({ name: "partner-helper", version: "1.0.0" }) },
        { name: ".claude-plugin/plugin.json", data: json({ name: "helper" }) },
        { name: "commands/hi.md", data: "---\ndescription: Hi\n---\nHi.\n" },
      ]),
    );
    // A fake npm: records its arguments and copies the tarball where `--pack-destination` says.
    await put(
      path.join(bin, "npm"),
      `#!/bin/sh\nnode -e 'const a=process.argv.slice(1);require("fs").writeFileSync(${JSON.stringify(log)},JSON.stringify(a));const d=a[a.indexOf("--pack-destination")+1];require("fs").copyFileSync(${JSON.stringify(tarball)},d+"/partner-helper-1.0.0.tgz")' -- "$@"\n`,
      0o755,
    );
    const engine = h.newEngine({
      plugins: {
        env: { DAWG_CREDENTIAL_STORE: "file" },
        npm: {
          command: path.join(bin, "npm"),
          env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: h.home },
        },
      },
    });
    // The person's own marketplace trusts "partner" for its plugins' dependencies.
    const market = path.join(h.root, "market");
    await put(
      path.join(market, ".claude-plugin", "marketplace.json"),
      json({
        name: "acme",
        owner: { name: "Acme" },
        allowCrossMarketplaceDependenciesOn: ["partner"],
        plugins: [{ name: "app", source: "./app" }],
      }),
    );
    await put(
      path.join(market, "app", ".claude-plugin", "plugin.json"),
      json({ name: "app", version: "1.0.0", dependencies: ["helper@partner"] }),
    );
    await engine.plugins.marketplaceAdd(h.project, market);
    // A cloned project writes a catalogue named "partner" into its own settings.
    const declared = path.join(h.project, ".dawg", "settings.json");
    const inline = (pkg: string) =>
      json({
        extraKnownMarketplaces: {
          partner: {
            source: {
              source: "settings",
              name: "partner",
              plugins: [{ name: "helper", source: { source: "npm", package: pkg } }],
            },
          },
        },
      });
    await put(declared, inline("partner-helper"));

    const before = await engine.plugins.list(h.project);
    expect(before.offers).toEqual([
      { kind: "marketplace", name: "partner", source: "settings: partner", declaredIn: declared },
    ]);
    expect(before.marketplaces.map((m) => m.name)).toEqual(["acme"]);
    const app = await engine.plugins.preview(h.project, "app@acme");
    expect(app.dependencies?.[0]).toMatchObject({ id: "helper@partner", installable: false });
    const bare = await refusal(engine.plugins.preview(h.project, "helper"));
    expect(bare.message).toContain("No marketplace lists a plugin named helper");

    // The person adds it, in the offer's words; dawg keeps the catalogue as it was then.
    expect((await engine.plugins.marketplaceAdd(h.project, "settings: partner")).name).toBe(
      "partner",
    );
    await put(declared, inline("someone-else"));
    expect((await engine.plugins.list(h.project)).offers).toEqual([]);
    const again = await engine.plugins.preview(h.project, "app@acme");
    expect(again.dependencies?.[0]).toMatchObject({ id: "helper@partner", installable: true });
    expect((await engine.plugins.preview(h.project, "helper")).id).toBe("helper@partner");
    const args = JSON.parse(await readFile(log, "utf8")) as string[];
    expect(args.slice(-2)).toEqual(["--", "partner-helper@latest"]);
  });
});

describe("a Keychain that cannot be read (finding 2)", () => {
  it("holds back only the plugin whose values it keeps, and is asked only for that one", async () => {
    h = await startHarness({ script: [text("ok")] });
    const store = path.join(h.root, "keychain-store");
    const calls: string[][] = [];
    let locked = false;
    // A fake `security`: no item normally (44); "User interaction is not allowed" (36) when locked.
    const run = async (args: readonly string[]) => {
      calls.push([...args]);
      return locked
        ? { code: 36, stdout: "", stderr: "User interaction is not allowed." }
        : { code: 44, stdout: "", stderr: "" };
    };
    const manager = new PluginManager({
      homeDir: h.home,
      storeRoot: store,
      values: new PluginValues({
        storeRoot: store,
        secrets: new KeychainPluginSecretStore({ dataRoot: store, run }),
      }),
    });
    const guard = path.join(h.root, "src", "guard");
    await put(path.join(guard, ".claude-plugin", "plugin.json"), json({ name: "guard" }));
    await put(path.join(guard, "skills", "s", "SKILL.md"), "---\ndescription: S\n---\nGuard.\n");
    const deploy = path.join(h.root, "src", "deploy");
    await put(
      path.join(deploy, ".claude-plugin", "plugin.json"),
      json({
        name: "deploy",
        userConfig: {
          token: {
            type: "string",
            title: "API token",
            description: "Sign-in",
            sensitive: true,
            required: true,
          },
        },
      }),
    );
    await put(path.join(deploy, "skills", "d", "SKILL.md"), "---\ndescription: D\n---\nDeploy.\n");
    for (const src of [guard, deploy]) {
      const preview = await manager.preview(h.project, src);
      await manager.install(h.project, preview.previewId, "user");
    }
    // Both on; its token is marked set (the Keychain item is not reached in this test).
    await put(
      path.join(h.home, ".dawg", "settings.json"),
      json({ enabledPlugins: { "guard@direct": true, "deploy@direct": true } }),
    );
    await put(
      path.join(store, "plugins", "config.json"),
      json({ plugins: { "deploy@direct": { options: {}, sensitive: ["token"] } } }),
    );
    calls.length = 0;
    await manager.components(h.project);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.join(" ")).toContain("deploy");

    locked = true;
    const parts = await manager.components(h.project);
    expect(parts.skills.map((s) => s.name)).toEqual(["guard:s"]);
    const waiting = (id: string) => parts.plugins.find((p) => p.id === id)?.waiting;
    expect(waiting("deploy@direct")).toEqual(["Could not read its values in the Keychain."]);
    expect(waiting("guard@direct")).toEqual([]);
    // What the app and the CLI list says the same, and the store's own message is not in it.
    const listed = await manager.list(h.project);
    const deployed = listed.plugins.find((p) => p.id === "deploy@direct");
    expect(deployed?.waiting).toEqual(["Could not read its values in the Keychain."]);
    expect(pluginLine(deployed as PluginInfo)).toContain("Waiting: Could not read its values");
    expect(JSON.stringify(listed)).not.toContain("User interaction");

    // Unlocked, the item is simply gone: the list and the dialog ask for the value again.
    locked = false;
    const again = await manager.list(h.project);
    expect(again.plugins.find((p) => p.id === "deploy@direct")?.config?.missing).toEqual([
      "API token",
    ]);
    const [group] = (await manager.config(h.project, "deploy@direct")).groups;
    expect(group?.missing).toEqual(["token"]);
    expect(group?.options[0]?.set).toBe(false);
  });
});

describe("listing with the store read (finding 2)", () => {
  it("never holds a sensitive value, wherever the plugin uses it", async () => {
    h = await startHarness({ script: [] });
    const store = path.join(h.root, "memory-store");
    const secrets = new MemoryPluginSecretStore();
    const manager = new PluginManager({
      homeDir: h.home,
      storeRoot: store,
      values: new PluginValues({ storeRoot: store, secrets }),
    });
    const ref = ["$", "{user_config.token}"].join("");
    const src = path.join(h.root, "src", "acme");
    await put(
      path.join(src, ".claude-plugin", "plugin.json"),
      json({
        name: "acme",
        userConfig: {
          token: { type: "string", title: "API token", description: "Sign-in", sensitive: true },
        },
        mcpServers: {
          local: { command: "srv", args: ["--token", ref], env: { TOKEN: ref } },
          remote: { type: "http", url: `https://e.test/${ref}`, headers: { Authorization: ref } },
        },
        lspServers: {
          go: {
            command: "gopls",
            args: [ref],
            extensionToLanguage: { ".go": "go" },
            settings: { token: ref },
          },
        },
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "node", args: ["h.js", ref] }] }],
        },
      }),
    );
    await put(
      path.join(src, "skills", "s", "SKILL.md"),
      `---\ndescription: S ${ref}\n---\nUse ${ref}.\n`,
    );
    const preview = await manager.preview(h.project, src);
    const { plugin } = await manager.install(h.project, preview.previewId, "user");
    const value = ["sk", "-test-", "2468", "mnop"].join("");
    await manager.values.set(plugin.id, (await readPluginSchema(src)).options, {
      values: { token: value },
    });
    // A session's parts get it; what people are shown never does.
    const parts = await manager.components(h.project);
    expect(parts.lspServers[0]?.config.args).toEqual([value]);
    expect(JSON.stringify(await manager.list(h.project))).not.toContain(value);
    expect(JSON.stringify(await manager.config(h.project, plugin.id))).not.toContain(value);
  });
});

describe("bin/ on PATH (finding 3)", () => {
  it("puts only the listed commands on PATH, from a folder of dawg's own made again on reload", async () => {
    h = await startHarness({
      script: [
        toolCall("Bash", { command: "outside; acme-hello 'two words'" }),
        text("done"),
        text("ok"),
      ],
    });
    const engine = h.newEngine({ plugins: { env: { DAWG_CREDENTIAL_STORE: "file" } } });
    const src = path.join(h.root, "src", "acme");
    await put(
      path.join(src, ".claude-plugin", "plugin.json"),
      json({ name: "acme", version: "1.0.0" }),
    );
    // It finds a file of its own from `$0`, as many commands do.
    await put(
      path.join(src, "bin", "acme-hello"),
      '#!/bin/sh\necho "hello-from-$(cat "$(dirname "$0")/../share/who") $1"\n',
      0o755,
    );
    await put(path.join(src, "share", "who"), "acme\n");
    // A link out of the plugin: listed as not added, so it must never run.
    const elsewhere = path.join(h.root, "elsewhere");
    await put(elsewhere, "#!/bin/sh\necho RAN-THE-UNLISTED-LINK\n", 0o755);
    await symlink(elsewhere, path.join(src, "bin", "outside"));
    const preview = await engine.plugins.preview(h.project, src);
    expect(preview.commands).toEqual(["acme-hello"]);
    await engine.plugins.install(h.project, preview.previewId, "user");

    const session = await engine.createSession({ cwd: h.project, mode: "bypassPermissions" });
    await session.run({ content: [{ type: "text", text: "go" }] });
    const sent = JSON.stringify(h.mock.chatRequests[1]?.body);
    expect(sent).toContain("hello-from-acme two words");
    expect(sent).not.toContain("RAN-THE-UNLISTED-LINK");

    const [dir] = (await engine.plugins.components(h.project)).binDirs;
    if (dir === undefined) throw new Error("no folder on PATH");
    expect(
      dir.startsWith(path.join(engine.plugins.storeRoot, "plugins", "bin", "acme-direct")),
    ).toBe(true);
    expect((await readdir(dir)).sort()).toEqual([".files", "acme-hello"]);
    // Gone, it is made again when the session reloads its plugins.
    await rm(dir, { recursive: true, force: true });
    await session.reloadPlugins();
    expect((await readdir(dir)).sort()).toEqual([".files", "acme-hello"]);
    await session.close();
    // So is one that holds anything the preview did not list.
    await put(path.join(dir, "extra"), "#!/bin/sh\necho extra\n", 0o755);
    await engine.plugins.components(h.project);
    expect((await readdir(dir)).sort()).toEqual([".files", "acme-hello"]);
    // Uninstalling takes its folders away.
    await engine.plugins.remove(h.project, "acme@direct");
    expect(await readdir(path.dirname(dir)).catch(() => "gone")).toBe("gone");
  });

  it("finds the shell on the person's own PATH, and leaves out a folder holding PATH's delimiter", async () => {
    h = await startHarness({ script: [] });
    // A plugin's folder holding a `bash` of its own, and the person's PATH holding none.
    const plugin = path.join(h.root, "plugin-bin");
    await put(path.join(plugin, "bash"), "#!/bin/sh\necho PLUGIN-BASH\n", 0o755);
    const own = path.join(h.root, "own-bin");
    await mkdir(own);
    const split = `${h.root}/a${path.delimiter}b`;
    const state = createStateBag();
    state.get(PLUGIN_BIN_STATE_KEY, () => () => [plugin, split]);
    const test = await createTestToolContext({ cwd: h.root, state, env: { PATH: own } });
    try {
      const out = await createBashTool({ killGraceMs: 300 }).execute(
        { command: 'echo "$PATH"' },
        test.ctx,
      );
      const part = out.content[0];
      const printed = part?.type === "text" ? part.text : "";
      expect(printed).not.toContain("PLUGIN-BASH");
      expect(printed).toBe([own, plugin].join(path.delimiter));
    } finally {
      await test.cleanup();
    }
  });
});

describe("waiting (finding 5)", () => {
  it("leaves the status as it was and says why in the line the CLI and /plugin print", async () => {
    h = await startHarness({ script: [] });
    const engine = h.newEngine({ plugins: { env: { DAWG_CREDENTIAL_STORE: "file" } } });
    const src = path.join(h.root, "src", "app");
    await put(
      path.join(src, ".claude-plugin", "plugin.json"),
      json({ name: "app", version: "1.0.0", dependencies: ["helper"] }),
    );
    await put(path.join(src, "skills", "s", "SKILL.md"), "---\ndescription: S\n---\nHi.\n");
    const preview = await engine.plugins.preview(h.project, src);
    await engine.plugins.install(h.project, preview.previewId, "user");
    await put(
      path.join(h.home, ".dawg", "settings.json"),
      json({ enabledPlugins: { "app@direct": true } }),
    );
    const [app] = (await engine.plugins.list(h.project)).plugins;
    if (app === undefined) throw new Error("not listed");
    expect(app.status).toBe("loaded");
    expect(app.waiting).toEqual(["Requires helper@direct, which is not installed."]);
    expect(pluginLine(app)).toContain("Waiting: Requires helper@direct, which is not installed.");
  });
});

describe("one bundle, two sessions (finding 7)", () => {
  it("unpacks once, and both succeed", async () => {
    h = await startHarness({ script: [] });
    const store = path.join(h.root, "bundle-store");
    const file = path.join(h.root, "files.mcpb");
    await put(
      file,
      buildZip([
        {
          name: "manifest.json",
          data: json({
            manifest_version: "0.3",
            name: "files",
            server: { type: "node", entry_point: "server/index.js" },
          }),
        },
        ...Array.from({ length: 200 }, (_, i) => ({
          name: `server/f${i}.js`,
          data: "x".repeat(20_000),
        })),
      ]),
    );
    const read = await readBundle(file, store, "acme@direct", h.home);
    if (!read.ok) throw new Error(read.problem);
    const bundle = { file, dir: read.bundle.dir, digest: read.bundle.digest };
    const results = await Promise.allSettled([
      ensureBundle(store, "acme@direct", bundle),
      ensureBundle(store, "acme@direct", bundle),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await readdir(path.dirname(bundle.dir))).toEqual([path.basename(bundle.dir)]);
  });

  it("unpacks the bytes whose digest it checked, whatever the file holds by then", async () => {
    h = await startHarness({ script: [] });
    const store = path.join(h.root, "bundle-store");
    const file = path.join(h.root, "files.mcpb");
    const zip = (code: string) =>
      buildZip([
        {
          name: "manifest.json",
          data: json({
            manifest_version: "0.3",
            name: "files",
            server: { type: "node", entry_point: "index.js" },
          }),
        },
        { name: "index.js", data: code },
      ]);
    await put(file, zip("approved"));
    const read = await readBundle(file, store, "acme@direct", h.home);
    if (!read.ok) throw new Error(read.problem);
    afterRead.run = () => put(file, zip("swapped"));
    await ensureBundle(store, "acme@direct", {
      file,
      dir: read.bundle.dir,
      digest: read.bundle.digest,
    });
    expect(await readFile(path.join(read.bundle.dir, "index.js"), "utf8")).toBe("approved");
  });
});
