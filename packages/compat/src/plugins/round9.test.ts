// biome-ignore-all lint/suspicious/noTemplateCurlyInString: plugins write ${user_config.KEY} literally
/**
 * Round 9: a plugin's `userConfig` (schema, values in force, where they are written in, what
 * refuses them), `bin/`, `dependencies` and their ranges, MCP bundles read from zips made here,
 * the archive readers' guards, npm sources and settings catalogues. Everything on a temporary
 * home and data root.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { readMcpSources } from "../mcp/index.ts";
import {
  ArchiveError,
  buildTarGz,
  buildZip,
  checkUserConfigValue,
  extractTarGz,
  extractZip,
  hideSecrets,
  pluginInfo,
  readDependencies,
  readMarketplaceSource,
  readNpmSource,
  readPlugin,
  readSettingsMarketplace,
  readUserConfigSchema,
  resolvePlugins,
  satisfies,
  valuesInForce,
} from "./index.ts";

let root: string;
let home: string;
let store: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dawg-compat-round9-"));
  home = join(root, "home");
  store = join(home, ".dawg");
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(file: string, text: string | Buffer, mode?: number): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text, mode === undefined ? {} : { mode });
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

/** A made-up secret, assembled at run time. */
const secret = () => ["tok", "en", "-", "1234", "abcd"].join("");

const OPTIONS = {
  endpoint: { type: "string", title: "Endpoint", description: "Where to send", required: true },
  token: { type: "string", title: "API token", description: "Sign-in", sensitive: true },
  depth: { type: "number", title: "Depth", description: "How deep", default: 2, min: 1, max: 5 },
};

async function plugin(dir: string, manifest: Record<string, unknown>): Promise<void> {
  await put(join(dir, ".claude-plugin", "plugin.json"), json({ name: "acme", ...manifest }));
}

describe("userConfig", () => {
  test("reads the documented schema strictly, and refuses what it does not allow", () => {
    const good = readUserConfigSchema(OPTIONS, "userConfig", true);
    expect(good.problems).toEqual([]);
    expect(good.options.map((o) => [o.key, o.type, o.required, o.sensitive])).toEqual([
      ["endpoint", "string", true, false],
      ["token", "string", false, true],
      ["depth", "number", false, false],
    ]);
    const problems = (value: unknown) => readUserConfigSchema(value, "userConfig", true).problems;
    expect(problems({ "1x": OPTIONS.endpoint })[0]).toContain("not an option name");
    expect(problems({ a: { ...OPTIONS.endpoint, colour: "red" } })[0]).toContain("unknown fields");
    expect(problems({ a: { type: "string", title: "A" } })[0]).toContain("title and a description");
    expect(problems({ a: { ...OPTIONS.endpoint, type: "date" } })[0]).toContain(".type");
    expect(
      problems({ a: { type: "string", title: "A", description: "B", options: ["x", "y"] } })[0],
    ).toContain("default among them or required");
    expect(problems({ a: { ...OPTIONS.depth, default: 9 } })[0]).toContain("at most 5");
  });

  test("checks values against their type and bounds", () => {
    const [option] = readUserConfigSchema({ d: OPTIONS.depth }, "u", true).options;
    if (option === undefined) throw new Error("no option");
    expect(checkUserConfigValue(option, "3")).toEqual({ ok: true, value: 3 });
    expect(checkUserConfigValue(option, 0).ok).toBe(false);
    expect(checkUserConfigValue(option, "lots").ok).toBe(false);
    const [list] = readUserConfigSchema(
      { l: { type: "string", title: "L", description: "D", multiple: true } },
      "u",
      true,
    ).options;
    if (list === undefined) throw new Error("no option");
    expect(checkUserConfigValue(list, "a\nb\n")).toEqual({ ok: true, value: ["a", "b"] });
    expect(checkUserConfigValue(list, "x\0y").ok).toBe(false);
  });

  test("a required value missing keeps every part of the plugin from running, and says why", async () => {
    const dir = join(root, "cache", "acme");
    await plugin(dir, { userConfig: OPTIONS });
    await put(
      join(dir, "skills", "hello", "SKILL.md"),
      "---\ndescription: Hi\n---\nSend to ${user_config.endpoint}.\n",
    );
    await put(
      join(store, "plugins", "installed_plugins.json"),
      json({
        version: 2,
        plugins: {
          "acme@direct": [
            {
              scope: "user",
              installPath: dir,
              version: "1.0.0",
              installedAt: "2026-12-09T00:00:00.000Z",
              lastUpdated: "2026-12-09T00:00:00.000Z",
            },
          ],
        },
      }),
    );
    await put(
      join(home, ".dawg", "settings.json"),
      json({ enabledPlugins: { "acme@direct": true } }),
    );
    const context = { homeDir: home, storeRoot: store, projectDir: null };
    const before = await resolvePlugins(context);
    expect(before.skills).toEqual([]);
    const info = pluginInfo(before.plugins[0] as never, before.plugins);
    expect(info.config).toEqual({ options: 3, missing: ["Endpoint"] });
    expect(info.waiting?.[0]).toContain("needs values before it runs: Endpoint");
    // Its status keeps its meaning; `waiting` alone says it waits (review fix).
    expect(info.status).toBe("partly-supported");

    await put(
      join(store, "plugins", "config.json"),
      json({ plugins: { "acme@direct": { options: { endpoint: "https://example.test" } } } }),
    );
    const after = await resolvePlugins(context);
    expect(after.skills.map((s) => s.body.trim())).toEqual(["Send to https://example.test."]);
  });

  test("writes values into servers, exec-form hook args, LSP configs and text, hiding the sensitive", async () => {
    const dir = join(root, "acme");
    await plugin(dir, {
      userConfig: OPTIONS,
      mcpServers: {
        api: { command: "node", args: ["server.js", "--token", "${user_config.token}"] },
      },
      lspServers: {
        go: {
          command: "gopls",
          args: ["-remote", "${user_config.endpoint}"],
          extensionToLanguage: { ".go": "go" },
          initializationOptions: { depth: "${user_config.depth}" },
        },
      },
      hooks: {
        PostToolUse: [
          {
            hooks: [
              { type: "command", command: "node", args: ["hook.js", "${user_config.endpoint}"] },
            ],
          },
          { matcher: "Write", hooks: [{ type: "command", command: "echo ${user_config.token}" }] },
        ],
      },
    });
    await put(
      join(dir, "agents", "helper.md"),
      "---\nname: helper\ndescription: Helps\n---\nToken ${user_config.token}; depth ${user_config.depth}.\n",
    );
    await put(
      join(dir, "skills", "run", "SKILL.md"),
      "---\ndescription: Run\n---\nCall ${user_config.endpoint}.\n!`curl ${user_config.endpoint}`\n",
    );
    const token = secret();
    const read = await readPlugin({
      root: dir,
      id: "acme@direct",
      origin: "dawg",
      scope: "user",
      storeRoot: store,
      projectDir: null,
      homeDir: home,
      values: {
        saved: { options: { endpoint: "https://e.test" }, sensitive: ["token"], mcpServers: {} },
        secrets: { options: { token }, mcpServers: {} },
      },
    });
    expect(read.problems).toEqual([]);
    expect(read.config.missing).toEqual([]);
    const server = read.mcpServers[0];
    // The definition keeps its reference; the value goes in as `${VAR}` is expanded (review fix).
    expect((server?.raw as { args: string[] } | undefined)?.args).toEqual([
      "server.js",
      "--token",
      "${user_config.token}",
    ]);
    const sources = await readMcpSources({
      cwd: null,
      projectDir: null,
      homeDir: home,
      env: {},
      plugins: read.mcpServers,
    });
    const started = sources.definitions.find((d) => d.name === server?.name)?.parsed;
    expect((started?.config as { args: string[] } | null)?.args).toEqual([
      "server.js",
      "--token",
      token,
    ]);
    expect(started?.target).not.toContain(token);
    expect(server?.secrets).toEqual([token]);
    // The part people see shows the server as written, never the value.
    expect(JSON.stringify(read.components)).not.toContain(token);
    expect(read.lspServers[0]?.config.args).toEqual(["-remote", "https://e.test"]);
    expect(read.lspServers[0]?.config.initializationOptions).toEqual({ depth: "2" });
    // Exec-form args get the value; a shell command naming one does not run.
    expect(read.hooks.flatMap((f) => f.hooks).map((h) => h.handler.args)).toEqual([
      ["hook.js", "https://e.test"],
    ]);
    const refused = read.components.find((c) => c.name === "Hook: PostToolUse (Write)");
    expect(refused?.status).toBe("invalid");
    const env = read.hooks[0]?.hooks[0]?.handler.env ?? {};
    expect(env.CLAUDE_PLUGIN_OPTION_ENDPOINT).toBe("https://e.test");
    expect(env.CLAUDE_PLUGIN_OPTION_DEPTH).toBe("2");
    // Text the model reads gets a placeholder for a sensitive value.
    expect(read.agents[0]?.prompt).toContain("Token [sensitive: token]; depth 2.");
    // A value inside a command the skill runs is never written in.
    const skill = read.skills[0];
    expect(skill?.body).toContain("Call ${user_config.endpoint}.");
    expect(skill?.notes.join(" ")).toContain("inside a command it runs");
    expect(read.secrets).toEqual([token]);
    expect(hideSecrets(`node server.js --token ${token}`, read.secrets)).toBe(
      "node server.js --token •••",
    );
  });

  test("reads Claude Code's values from the person's own settings, dawg's winning", async () => {
    const options = readUserConfigSchema(OPTIONS, "u", true).options;
    const values = valuesInForce(options, { options: { endpoint: "x" }, sensitive: [] }, null);
    expect(values.values).toEqual({ endpoint: "x", depth: 2 });
    expect(values.set).toEqual(["endpoint"]);
    // A sensitive value the reader cannot see counts as set when its mark says so.
    const marked = valuesInForce(
      readUserConfigSchema({ t: { ...OPTIONS.token, required: true } }, "u", true).options,
      { options: {}, sensitive: ["t"] },
      null,
    );
    expect(marked.missing).toEqual([]);
  });
});

describe("bin/", () => {
  test("lists the executables it adds, and its hash covers them", async () => {
    const dir = join(root, "acme");
    await plugin(dir, {});
    await put(join(dir, "bin", "acme-fmt"), "#!/bin/sh\necho fmt\n", 0o755);
    await put(join(dir, "bin", "notes.txt"), "not a command\n");
    await put(join(dir, "bin", "bad name"), "#!/bin/sh\n", 0o755);
    const read = await readPlugin({
      root: dir,
      id: "acme@direct",
      origin: "dawg",
      scope: "user",
      storeRoot: store,
      projectDir: null,
    });
    expect(read.commands).toEqual(["acme-fmt"]);
    const part = read.components.find((c) => c.name === "Commands in bin/");
    expect(part).toMatchObject({ detail: "acme-fmt", code: true });
    expect(part?.notes.join(" ")).toContain("after your own folders");
    expect(part?.notes.join(" ")).toContain("bad name");
    expect(read.codeHash).toMatch(/^sha256:/);
  });
});

describe("dependencies", () => {
  test("reads names, ids and objects with ranges", () => {
    const read = readDependencies([
      "linter",
      "fmt@other",
      { name: "db", version: "^2.1.0" },
      { name: "../x" },
    ]);
    expect(read.dependencies).toEqual([
      { name: "linter", marketplace: null, version: null },
      { name: "fmt", marketplace: "other", version: null },
      { name: "db", marketplace: null, version: "^2.1.0" },
    ]);
    expect(read.problems).toHaveLength(1);
  });

  test("checks versions against semver ranges", () => {
    expect(satisfies("2.3.0", "^2.1.0")).toBe(true);
    expect(satisfies("3.0.0", "^2.1.0")).toBe(false);
    expect(satisfies("0.2.5", "^0.2.1")).toBe(true);
    expect(satisfies("0.3.0", "^0.2.1")).toBe(false);
    expect(satisfies("1.2.9", "~1.2.3")).toBe(true);
    expect(satisfies("1.3.0", "~1.2.3")).toBe(false);
    expect(satisfies("1.5.0", ">=1.0.0 <2.0.0")).toBe(true);
    expect(satisfies("2.0.0", "1.x || >=2.0.0")).toBe(true);
    expect(satisfies("1.5.0", "1.0.0 - 1.4.0")).toBe(false);
    expect(satisfies("2.0.0-beta.1", "^1.0.0")).toBe(false);
    expect(satisfies("2.0.0-beta.2", ">=2.0.0-beta.1")).toBe(true);
    expect(satisfies("unknown", "*")).toBe(false);
  });

  test("a plugin whose dependency is missing, off or of another version does not run", async () => {
    const install = (name: string, version: string) => ({
      scope: "user",
      installPath: join(root, name),
      version,
      installedAt: "2026-12-09T00:00:00.000Z",
      lastUpdated: "2026-12-09T00:00:00.000Z",
    });
    await plugin(join(root, "app"), {
      name: "app",
      dependencies: [{ name: "lib", version: "^2.0.0" }],
    });
    await put(join(root, "app", "skills", "go", "SKILL.md"), "---\ndescription: Go\n---\nGo.\n");
    await put(
      join(root, "lib", ".claude-plugin", "plugin.json"),
      json({ name: "lib", version: "1.4.0" }),
    );
    await put(
      join(store, "plugins", "installed_plugins.json"),
      json({
        version: 2,
        plugins: { "app@acme": [install("app", "1.0.0")], "lib@acme": [install("lib", "1.4.0")] },
      }),
    );
    const enable = async (lib: boolean) =>
      put(
        join(home, ".dawg", "settings.json"),
        json({ enabledPlugins: { "app@acme": true, "lib@acme": lib } }),
      );
    const context = { homeDir: home, storeRoot: store, projectDir: null };
    await enable(false);
    let found = await resolvePlugins(context);
    let app = found.plugins.find((p) => p.id === "app@acme");
    expect(app?.waiting).toEqual(["Requires lib@acme (^2.0.0), which is off."]);
    expect(found.skills).toEqual([]);
    await enable(true);
    found = await resolvePlugins(context);
    app = found.plugins.find((p) => p.id === "app@acme");
    expect(app?.waiting[0]).toContain("but 1.4.0 is installed");
    expect(pluginInfo(app as never, found.plugins).dependencies).toEqual([
      { id: "lib@acme", version: "^2.0.0", installed: true, enabled: true, satisfied: false },
    ]);
    await put(
      join(root, "lib", ".claude-plugin", "plugin.json"),
      json({ name: "lib", version: "2.2.0" }),
    );
    found = await resolvePlugins(context);
    expect(found.skills.map((s) => s.name)).toEqual(["app:go"]);
  });
});

describe("MCP bundles", () => {
  const manifest = (extra: Record<string, unknown> = {}) =>
    json({
      manifest_version: "0.3",
      name: "files",
      version: "1.0.0",
      server: {
        type: "node",
        entry_point: "server/index.js",
        mcp_config: {
          command: "node",
          args: ["${__dirname}/server/index.js", "--root", "${user_config.root}"],
          env: { HOME_DIR: "${HOME}" },
        },
      },
      user_config: {
        root: { type: "directory", title: "Folder", description: "What to serve", required: true },
      },
      ...extra,
    });

  async function bundlePlugin(zip: Buffer): Promise<string> {
    const dir = join(root, "acme");
    await plugin(dir, { mcpServers: "./files.mcpb" });
    await put(join(dir, "files.mcpb"), zip);
    return dir;
  }

  test("reads the bundle's manifest, and waits for its required values", async () => {
    const dir = await bundlePlugin(
      buildZip([
        { name: "manifest.json", data: manifest() },
        { name: "server/index.js", data: "console.log('hi')" },
      ]),
    );
    const read = (values: unknown) =>
      readPlugin({
        root: dir,
        id: "acme@direct",
        origin: "dawg",
        scope: "user",
        storeRoot: store,
        projectDir: null,
        homeDir: home,
        values: values as never,
      });
    const waiting = await read(null);
    expect(waiting.mcpServers).toEqual([]);
    expect(waiting.bundles[0]?.problem).toBe(
      'Bundled MCP server "files" was not started: it needs configuration.',
    );
    const ready = await read({
      saved: {
        options: {},
        sensitive: [],
        mcpServers: { files: { options: { root: "/srv" }, sensitive: [] } },
      },
      secrets: { options: {}, mcpServers: {} },
    });
    const server = ready.mcpServers[0];
    expect(server?.name).toBe("plugin:acme:files");
    expect(server?.bundle?.dir).toContain(join(store, "plugins", "mcpb", "acme-direct"));
    const raw = server?.raw as { args: string[]; env: Record<string, string> };
    expect(raw.args).toEqual([
      `${server?.bundle?.dir}/server/index.js`,
      "--root",
      "${user_config.root}",
    ]);
    expect(raw.env.HOME_DIR).toBe(home);
    const sources = await readMcpSources({
      cwd: null,
      projectDir: null,
      homeDir: home,
      env: {},
      plugins: ready.mcpServers,
    });
    const config = sources.definitions[0]?.parsed.config as { args: string[] } | null;
    expect(config?.args).toEqual([`${server?.bundle?.dir}/server/index.js`, "--root", "/srv"]);
    expect(ready.codeHash).toMatch(/^sha256:/);
  });

  test("a bundle that cannot be read is reported, and a link to one is not fetched", async () => {
    const dir = await bundlePlugin(buildZip([{ name: "../escape.json", data: "{}" }]));
    const read = await readPlugin({
      root: dir,
      id: "acme@direct",
      origin: "dawg",
      scope: "user",
      storeRoot: store,
      projectDir: null,
    });
    expect(read.components.find((c) => c.name.startsWith("MCP bundle"))?.status).toBe("invalid");
    await plugin(dir, { mcpServers: "https://example.test/files.mcpb" });
    const linked = await readPlugin({
      root: dir,
      id: "acme@direct",
      origin: "dawg",
      scope: "user",
      storeRoot: store,
      projectDir: null,
    });
    expect(linked.components.find((c) => c.name.startsWith("MCP bundle"))?.status).toBe(
      "not-supported",
    );
  });
});

describe("archives", () => {
  test("unpacks a zip's files and folders, keeping the executable bit", async () => {
    const file = join(root, "ok.zip");
    await writeFile(
      file,
      buildZip([
        { name: "dir/" },
        { name: "dir/run", data: "#!/bin/sh\n", mode: 0o100755 },
        { name: "readme.txt", data: "hello" },
      ]),
    );
    const dest = join(root, "out");
    await extractZip(file, dest);
    expect(await readFile(join(dest, "readme.txt"), "utf8")).toBe("hello");
    expect((await stat(join(dest, "dir", "run"))).mode & 0o111).not.toBe(0);
  });

  test.each([
    ["an escaping name", [{ name: "../evil", data: "x" }]],
    ["an absolute name", [{ name: "/etc/evil", data: "x" }]],
    ["a link", [{ name: "link", data: "/etc/passwd", mode: 0o120777 }]],
    ["a size that lies", [{ name: "big", data: "x".repeat(10_000), claimedSize: 10 }]],
    [
      "names the disk takes for one",
      [
        { name: "A", data: "1" },
        { name: "a", data: "2" },
      ],
    ],
    [
      "a file that is also a folder",
      [
        { name: "x", data: "1" },
        { name: "x/y", data: "2" },
      ],
    ],
  ])("refuses a zip with %s, writing nothing", async (_, entries) => {
    const file = join(root, "bad.zip");
    await writeFile(file, buildZip(entries as never));
    const dest = join(root, "out");
    await expect(extractZip(file, dest)).rejects.toBeInstanceOf(ArchiveError);
    await expect(readdir(dest)).rejects.toThrow();
    await expect(stat(join(root, "evil"))).rejects.toThrow();
  });

  test("bounds the number of entries and the total size", async () => {
    const file = join(root, "many.zip");
    await writeFile(
      file,
      buildZip(Array.from({ length: 5 }, (_, i) => ({ name: `f${i}`, data: "x".repeat(100) }))),
    );
    const limits = { maxArchiveBytes: 1e6, maxEntries: 4, maxEntryBytes: 1e6, maxTotalBytes: 1e6 };
    await expect(extractZip(file, join(root, "a"), limits)).rejects.toThrow("more than 4");
    await expect(
      extractZip(file, join(root, "b"), { ...limits, maxEntries: 10, maxTotalBytes: 300 }),
    ).rejects.toThrow("more than dawg allows");
  });

  test("unpacks an npm tarball without its package/ folder, and refuses links in one", async () => {
    const file = join(root, "pkg.tgz");
    await writeFile(
      file,
      buildTarGz([
        { name: ".claude-plugin/plugin.json", data: json({ name: "pkg" }) },
        { name: "bin/tool", data: "#!/bin/sh\n", mode: 0o100755 },
      ]),
    );
    const dest = join(root, "pkg");
    await extractTarGz(file, dest);
    expect(JSON.parse(await readFile(join(dest, ".claude-plugin", "plugin.json"), "utf8"))).toEqual(
      {
        name: "pkg",
      },
    );
    await writeFile(file, buildTarGz([{ name: "link", data: "/etc", mode: 0o120777 }]));
    await expect(extractTarGz(file, join(root, "pkg2"))).rejects.toThrow("link");
    await writeFile(file, buildTarGz([{ name: "../../evil", data: "x" }]));
    await expect(extractTarGz(file, join(root, "pkg3"))).rejects.toBeInstanceOf(ArchiveError);
  });
});

describe("sources", () => {
  test("npm sources are checked as documented", () => {
    expect(readNpmSource({ source: "npm", package: "@acme/tools", version: "^1.2.0" })).toEqual({
      kind: "npm",
      spec: "@acme/tools@^1.2.0",
      registry: null,
    });
    expect(readNpmSource({ source: "npm", package: "tools@2.0.0" })).toMatchObject({
      spec: "tools@2.0.0",
    });
    const refused = (value: Record<string, unknown>) => readNpmSource({ source: "npm", ...value });
    for (const pkg of [
      "git+https://example.test/x.git",
      "file:../x",
      "npm:other@1",
      "http://example.test/x.tgz",
      "https://github.com/acme/x/archive/x.tgz",
      "-registry=evil",
      "../x",
    ]) {
      expect(refused({ package: pkg }).kind, pkg).toBe("unfetchable");
    }
    expect(refused({ package: "x", registry: "http://r.test" }).kind).toBe("unfetchable");
    expect(refused({ package: "x", version: "--foo" }).kind).toBe("unfetchable");
    expect(refused({ package: "https://gitlab.com/api/v4/projects/1/packages/x.tgz" }).kind).toBe(
      "npm",
    );
  });

  test("a settings catalogue is read in place, its sources objects only", () => {
    const source = readMarketplaceSource(
      {
        source: "settings",
        name: "team",
        plugins: [
          { name: "fmt", source: { source: "github", repo: "acme/fmt" } },
          { name: "local", source: "./local" },
        ],
      },
      root,
      home,
    );
    expect(source).toMatchObject({ ok: true, source: { source: "settings", name: "team" } });
    if (!source.ok || source.source.source !== "settings") throw new Error("not read");
    const read = readSettingsMarketplace(
      "team",
      source.source.plugins,
      join(home, ".dawg", "settings.json"),
    );
    expect(read.problems).toEqual([]);
    expect(read.entries.map((e) => [e.name, e.source.kind])).toEqual([["fmt", "github"]]);
    expect(read.notes.join(" ")).toContain("local's source should be an object");
  });
});
