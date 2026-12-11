// biome-ignore-all lint/suspicious/noTemplateCurlyInString: plugins write ${user_config.KEY} literally
/**
 * Round 9, in the engine: plugin values kept in dawg's data root and its credential store (the
 * file store here), `/plugin configure`, enabling refused while values are missing, `bin/` on the
 * Bash tool's PATH after the person's own, MCP bundles unpacked for an approved plugin, npm
 * sources through a fake `npm` on a temporary PATH, settings catalogues, dependencies, and
 * `/reload-plugins`. Everything on a temporary HOME and data root.
 */
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildTarGz, buildZip } from "@dawg/compat";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { createCommandRegistry } from "../commands/index.ts";
import type { CommandResult } from "../commands/types.ts";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import type { Engine } from "../runtime/engine.ts";
import { RuntimeError } from "../runtime/errors.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { FilePluginSecretStore } from "./values.ts";

let h: Harness | null = null;
afterEach(async () => {
  expect(h?.problems ?? []).toEqual([]);
  await h?.close();
  h = null;
});

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );
/** A made-up secret, assembled at run time. */
const secret = () => ["sk", "-test-", "5678", "wxyz"].join("");

async function put(file: string, content: string | Buffer, mode?: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, mode === undefined ? {} : { mode });
}

async function setup(
  script = [text("ok"), text("ok")],
  plugins: Parameters<Harness["newEngine"]>[0] = {},
): Promise<{ h: Harness; engine: Engine }> {
  h = await startHarness({ script });
  const engine = h.newEngine({
    plugins: { env: { DAWG_CREDENTIAL_STORE: "file" } },
    ...plugins,
  });
  return { h, engine };
}

async function install(engine: Engine, project: string, src: string): Promise<string> {
  const preview = await engine.plugins.preview(project, src);
  const result = await engine.plugins.install(project, preview.previewId, "user");
  return result.plugin.id;
}

function run(engine: Engine, session: SessionRuntime, home: string, name: string, args: string) {
  return createCommandRegistry().run(name, {
    args,
    session,
    engine,
    homeDir: home,
    settingsFlags: {},
    capabilities: {},
    describeEndpoint: () => ({ kind: "remote", url: "http://127.0.0.1:9/v1" }),
  });
}

const output = (result: CommandResult) => {
  if (result.kind !== "output") throw new Error(`expected output, got ${result.kind}`);
  return result.text;
};

async function refusal(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("plugin values", () => {
  it("keeps sensitive values in the credential store and the rest in dawg's data root", async () => {
    const { h, engine } = await setup();
    const src = path.join(h.root, "src", "acme");
    await put(
      path.join(src, ".claude-plugin", "plugin.json"),
      json({
        name: "acme",
        version: "1.0.0",
        defaultEnabled: false,
        userConfig: {
          endpoint: { type: "string", title: "Endpoint", description: "Where", required: true },
          token: {
            type: "string",
            title: "Token",
            description: "Key",
            sensitive: true,
            required: true,
          },
        },
      }),
    );
    await put(
      path.join(src, "skills", "go", "SKILL.md"),
      "---\ndescription: Go\n---\nUse ${user_config.endpoint}.\n",
    );
    const id = await install(engine, h.project, src);
    const before = await engine.plugins.config(h.project, id);
    expect(before.groups[0]?.missing).toEqual(["endpoint", "token"]);

    // Enabling from a session is refused while values are missing, with where to set them.
    const session = await engine.createSession({ cwd: h.project });
    const refused = await refusal(run(engine, session, h.home, "plugin", `enable ${id}`));
    expect(refused.message).toContain("needs values before it can be turned on: Endpoint, Token");
    expect(refused.message).toContain("dawg plugin configure");
    // A sensitive value is never typed into a session.
    const typed = await refusal(run(engine, session, h.home, "plugin", `configure ${id} token=x`));
    expect(typed.message).toContain("is sensitive");
    expect(
      output(
        await run(engine, session, h.home, "plugin", `configure ${id} endpoint=https://e.test`),
      ),
    ).toContain("Saved 1 value");

    const token = secret();
    await engine.plugins.configure(h.project, id, { values: { token } });
    const after = await engine.plugins.config(h.project, id);
    expect(after.groups[0]?.missing).toEqual([]);
    expect(after.groups[0]?.options.map((o) => [o.key, o.set, o.value])).toEqual([
      ["endpoint", true, "https://e.test"],
      ["token", true, null],
    ]);
    // The value is in the credential store only: never in dawg's config file or the listing.
    const config = await readFile(
      path.join(engine.plugins.storeRoot, "plugins", "config.json"),
      "utf8",
    );
    expect(config).not.toContain(token);
    expect(config).toContain('"sensitive"');
    const secrets = new FilePluginSecretStore(engine.plugins.storeRoot);
    expect((await secrets.get(id)).options.token).toBe(token);
    expect((await stat(secrets.file)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(await engine.plugins.list(h.project))).not.toContain(token);
    // Values are checked against what it asks for.
    await expect(
      engine.plugins.configure(h.project, id, { values: { colour: "red" } }),
    ).rejects.toBeInstanceOf(RuntimeError);

    // Now it can be turned on, and /reload-plugins brings its skill into the open session.
    expect(output(await run(engine, session, h.home, "plugin", `enable ${id}`))).toContain("is on");
    const reloaded = output(await run(engine, session, h.home, "reload-plugins", ""));
    expect(reloaded).toContain("Reloaded: 1 plugin · 1 skill · 0 hooks");
    expect(session.skills.initial.find((s) => s.name === "acme:go")?.body.trim()).toBe(
      "Use https://e.test.",
    );
    await session.close();

    // Uninstalling forgets them.
    await engine.plugins.remove(h.project, id);
    expect((await secrets.get(id)).options).toEqual({});
  });
});

describe("bin/", () => {
  it("puts an approved plugin's commands on the Bash tool's PATH, after the person's own", async () => {
    const { h, engine } = await setup([
      toolCall("Bash", { command: "acme-hello && command -v ls" }),
      text("done"),
    ]);
    const src = path.join(h.root, "src", "acme");
    await put(
      path.join(src, ".claude-plugin", "plugin.json"),
      json({ name: "acme", version: "1.0.0" }),
    );
    await put(path.join(src, "bin", "acme-hello"), "#!/bin/sh\necho hello-from-acme\n", 0o755);
    // A plugin's `ls` never takes the place of the person's.
    await put(path.join(src, "bin", "ls"), "#!/bin/sh\necho shadowed\n", 0o755);
    const preview = await engine.plugins.preview(h.project, src);
    expect(preview.commands).toEqual(["acme-hello", "ls"]);
    expect(preview.notes.join(" ")).toContain("You already have ls");
    await engine.plugins.install(h.project, preview.previewId, "user");
    const session = await engine.createSession({ cwd: h.project, mode: "bypassPermissions" });
    await session.run({ content: [{ type: "text", text: "go" }] });
    const sent = JSON.stringify(h.mock.chatRequests[1]?.body);
    expect(sent).toContain("hello-from-acme");
    expect(sent).not.toContain("shadowed");
    await session.close();
  });
});

describe("MCP bundles", () => {
  it("unpacks an approved plugin's bundle into dawg's data root before its server starts", async () => {
    const { h, engine } = await setup();
    const src = path.join(h.root, "src", "acme");
    await put(
      path.join(src, ".claude-plugin", "plugin.json"),
      json({ name: "acme", version: "1.0.0", mcpServers: "./files.mcpb" }),
    );
    await put(
      path.join(src, "files.mcpb"),
      buildZip([
        {
          name: "manifest.json",
          data: json({
            manifest_version: "0.3",
            name: "files",
            server: { type: "node", entry_point: "server.js" },
          }),
        },
        { name: "server.js", data: "process.exit(0)" },
      ]),
    );
    const id = await install(engine, h.project, src);
    const parts = await engine.plugins.components(h.project);
    const server = parts.mcpServers.find((s) => s.name === "plugin:acme:files");
    expect(
      server?.bundle?.dir.startsWith(path.join(engine.plugins.storeRoot, "plugins", "mcpb")),
    ).toBe(true);
    expect(await readFile(path.join(server?.bundle?.dir ?? "", "server.js"), "utf8")).toBe(
      "process.exit(0)",
    );
    expect(id).toBe("acme@direct");
  });
});

describe("npm sources", () => {
  it("installs an npm package through the person's npm, given as arguments, scripts off", async () => {
    h = await startHarness({ script: [text("ok")] });
    const bin = path.join(h.root, "fake-bin");
    const log = path.join(h.root, "npm-args.json");
    const tarball = path.join(h.root, "pkg.tgz");
    await put(
      tarball,
      buildTarGz([
        { name: "package.json", data: json({ name: "@acme/fmt", version: "2.1.0" }) },
        { name: ".claude-plugin/plugin.json", data: json({ name: "fmt" }) },
        { name: "commands/fmt.md", data: "---\ndescription: Format\n---\nFormat.\n" },
      ]),
    );
    // A fake npm: records its arguments and copies the tarball where `--pack-destination` says.
    await put(
      path.join(bin, "npm"),
      `#!/bin/sh\nnode -e 'const a=process.argv.slice(1);require("fs").writeFileSync(${JSON.stringify(log)},JSON.stringify(a));const d=a[a.indexOf("--pack-destination")+1];require("fs").copyFileSync(${JSON.stringify(tarball)},d+"/acme-fmt-2.1.0.tgz")' -- "$@"\n`,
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
    const market = path.join(h.root, "market");
    await put(
      path.join(market, ".claude-plugin", "marketplace.json"),
      json({
        name: "acme",
        owner: { name: "Acme" },
        plugins: [
          { name: "fmt", source: { source: "npm", package: "@acme/fmt", version: "^2.0.0" } },
        ],
      }),
    );
    await engine.plugins.marketplaceAdd(h.project, market);
    const preview = await engine.plugins.preview(h.project, "fmt@acme");
    expect(preview.version).toBe("2.1.0");
    const args = JSON.parse(await readFile(log, "utf8")) as string[];
    expect(args.slice(0, 3)).toEqual(["pack", "--ignore-scripts", "--json"]);
    expect(args.slice(-2)).toEqual(["--", "@acme/fmt@^2.0.0"]);
    const result = await engine.plugins.install(h.project, preview.previewId, "user");
    expect(await exists(path.join(result.plugin.installPath, "commands", "fmt.md"))).toBe(true);
  });
});

describe("settings catalogues and dependencies", () => {
  it("reads a catalogue written in settings, and keeps a needed plugin on", async () => {
    const { h, engine } = await setup();
    const lib = path.join(h.root, "src", "lib");
    const app = path.join(h.root, "src", "app");
    await put(
      path.join(lib, ".claude-plugin", "plugin.json"),
      json({ name: "lib", version: "2.0.0", defaultEnabled: false }),
    );
    await put(
      path.join(app, ".claude-plugin", "plugin.json"),
      json({ name: "app", version: "1.0.0", defaultEnabled: false, dependencies: ["lib"] }),
    );
    const market = path.join(h.root, "market");
    await put(
      path.join(market, ".claude-plugin", "marketplace.json"),
      json({
        name: "acme",
        owner: { name: "Acme" },
        plugins: [
          { name: "lib", source: "./lib" },
          { name: "app", source: "./app" },
        ],
      }),
    );
    await put(
      path.join(market, "lib", ".claude-plugin", "plugin.json"),
      json({ name: "lib", version: "2.0.0", defaultEnabled: false }),
    );
    await put(
      path.join(market, "app", ".claude-plugin", "plugin.json"),
      json({ name: "app", version: "1.0.0", defaultEnabled: false, dependencies: ["lib"] }),
    );
    await engine.plugins.marketplaceAdd(h.project, market);
    const preview = await engine.plugins.preview(h.project, "app@acme");
    expect(preview.dependencies).toEqual([
      {
        id: "lib@acme",
        version: null,
        installed: false,
        enabled: false,
        satisfied: false,
        installable: true,
      },
    ]);
    await engine.plugins.install(h.project, preview.previewId, "user");
    // Turning it on needs lib installed first.
    const missing = await refusal(engine.plugins.setEnabled(h.project, "app@acme", true));
    expect(missing.message).toContain("needs lib@acme, which is not installed");
    await engine.plugins.install(
      h.project,
      (await engine.plugins.preview(h.project, "lib@acme")).previewId,
      "user",
    );
    await engine.plugins.setEnabled(h.project, "app@acme", true);
    const listed = await engine.plugins.list(h.project);
    expect(
      listed.plugins
        .filter((p) => p.enabled)
        .map((p) => p.id)
        .sort(),
    ).toEqual(["app@acme", "lib@acme"]);
    const keep = await refusal(engine.plugins.setEnabled(h.project, "lib@acme", false));
    expect(keep.message).toContain("app@acme needs lib@acme");

    // A catalogue written in the person's settings is read in place.
    await put(
      path.join(h.home, ".dawg", "settings.json"),
      json({
        enabledPlugins: { "app@acme": true, "lib@acme": true },
        extraKnownMarketplaces: {
          team: {
            source: {
              source: "settings",
              name: "team",
              plugins: [{ name: "fmt", source: { source: "github", repo: "acme/fmt" } }],
            },
          },
        },
      }),
    );
    const browse = await engine.plugins.marketplaceBrowse(h.project, "team");
    expect(browse.entries.map((e) => [e.id, e.source])).toEqual([["fmt@team", "github: acme/fmt"]]);
    expect((await engine.plugins.list(h.project)).offers).toEqual([]);
  });
});

it("puts no bin/ folder on the PATH for a plugin that is off", async () => {
  const { h, engine } = await setup();
  const src = path.join(h.root, "src", "acme");
  await put(
    path.join(src, ".claude-plugin", "plugin.json"),
    json({ name: "acme", version: "1.0.0", defaultEnabled: false }),
  );
  await put(path.join(src, "bin", "tool"), "#!/bin/sh\n", 0o755);
  await install(engine, h.project, src);
  expect((await engine.plugins.components(h.project)).binDirs).toEqual([]);
});
