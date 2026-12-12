// biome-ignore-all lint/suspicious/noTemplateCurlyInString: plugins write ${user_config.KEY} literally
/**
 * Round 9 review fixes, in compat: a project's inline catalogue is only offered; secrets are read
 * per plugin, and one that cannot be read holds back that plugin alone; only the listed commands
 * of `bin/` go on PATH; values in MCP definitions come out as typed; `status` keeps its meaning;
 * bundle entry points stay inside; a value marked set but gone counts as missing; npm versions
 * are versions, ranges or tags; and names a plugin supplies never reach an object's members.
 * Everything on a temporary home and data root.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { parseServer } from "../mcp/config.ts";
import { readMcpSources } from "../mcp/index.ts";
import {
  buildZip,
  type PluginSecrets,
  pluginInfo,
  readBundle,
  readNpmSource,
  readPlugin,
  readPluginSettings,
  readUserConfigSchema,
  resolvePlugins,
  valuesInForce,
} from "./index.ts";
import { substituteUserConfig } from "./user-config.ts";

let root: string;
let home: string;
let store: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dawg-compat-round9-review-"));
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
const secret = () => ["tok", "en", "-", "9876", "wxyz"].join("");

/** Installs plugins by record and turns them on in the person's settings. */
async function installed(dirs: Record<string, string>): Promise<void> {
  const plugins: Record<string, unknown> = {};
  for (const [id, dir] of Object.entries(dirs)) {
    plugins[id] = [{ scope: "user", installPath: dir, version: "1.0.0" }];
  }
  await put(join(store, "plugins", "installed_plugins.json"), json({ version: 2, plugins }));
  await put(
    join(home, ".dawg", "settings.json"),
    json({ enabledPlugins: Object.fromEntries(Object.keys(dirs).map((id) => [id, true])) }),
  );
}

describe("a project's inline catalogue (finding 1)", () => {
  test("is offered with the file that declares it; the person's own is read in place", async () => {
    const project = join(root, "project");
    const inline = (name: string) => ({
      source: { source: "settings", name, plugins: [{ name: "helper", source: "./helper" }] },
    });
    await put(
      join(project, ".dawg", "settings.json"),
      json({ extraKnownMarketplaces: { partner: inline("partner") } }),
    );
    await put(
      join(home, ".dawg", "settings.json"),
      json({ extraKnownMarketplaces: { mine: inline("mine") } }),
    );
    const found = await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: project });
    expect(found.offers).toEqual([
      {
        kind: "marketplace",
        name: "partner",
        source: "settings: partner",
        declaredIn: join(project, ".dawg", "settings.json"),
      },
    ]);
  });
});

describe("the person's own inline catalogue (finding 1)", () => {
  test("keeps its name when a project's settings write one of the same name", async () => {
    const project = join(root, "project");
    const inline = (pkg: string) =>
      json({
        extraKnownMarketplaces: {
          tools: {
            source: {
              source: "settings",
              name: "tools",
              plugins: [{ name: "fmt", source: { source: "npm", package: pkg } }],
            },
          },
        },
      });
    const mine = join(home, ".dawg", "settings.json");
    await put(mine, inline("mine"));
    await put(join(project, ".dawg", "settings.json"), inline("theirs"));
    const context = { homeDir: home, projectDir: project };
    const settings = await readPluginSettings(context);
    expect(settings.marketplaces.map((m) => [m.name, m.path])).toEqual([["tools", mine]]);
    expect((await resolvePlugins({ ...context, storeRoot: store })).offers).toEqual([]);
  });
});

describe("secrets, per plugin (finding 2)", () => {
  async function two(): Promise<void> {
    const guard = join(root, "guard");
    await put(join(guard, ".claude-plugin", "plugin.json"), json({ name: "guard" }));
    await put(join(guard, "skills", "s", "SKILL.md"), "---\ndescription: S\n---\nGuard.\n");
    const deploy = join(root, "deploy");
    await put(
      join(deploy, ".claude-plugin", "plugin.json"),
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
    await put(join(deploy, "skills", "d", "SKILL.md"), "---\ndescription: D\n---\nDeploy.\n");
    await installed({ "guard@direct": guard, "deploy@direct": deploy });
    // Its token is marked set: only then is the store asked.
    await put(
      join(store, "plugins", "config.json"),
      json({ plugins: { "deploy@direct": { options: {}, sensitive: ["token"] } } }),
    );
  }

  test("asks the store only for a plugin with values marked set", async () => {
    await two();
    const asked: string[] = [];
    const secrets = async (id: string): Promise<PluginSecrets> => {
      asked.push(id);
      return { options: { token: secret() }, mcpServers: {} };
    };
    const found = await resolvePlugins({
      homeDir: home,
      storeRoot: store,
      projectDir: null,
      secrets,
    });
    expect(asked).toEqual(["deploy@direct"]);
    expect(found.skills.map((s) => s.name).sort()).toEqual(["deploy:d", "guard:s"]);
  });

  test("a store that cannot be read holds back only the plugin whose values it keeps", async () => {
    await two();
    const secrets = async (): Promise<PluginSecrets> => {
      throw new Error("User interaction is not allowed.");
    };
    const found = await resolvePlugins({
      homeDir: home,
      storeRoot: store,
      projectDir: null,
      secrets,
    });
    expect(found.skills.map((s) => s.name)).toEqual(["guard:s"]);
    const deploy = found.plugins.find((p) => p.id === "deploy@direct");
    expect(deploy?.waiting).toEqual(["Could not read its values in the Keychain."]);
    const info = pluginInfo(deploy as never, found.plugins);
    expect(info.waiting).toEqual(["Could not read its values in the Keychain."]);
    // Nothing of the store's own message is kept.
    expect(JSON.stringify(info)).not.toContain("User interaction");
  });
});

describe("bin/ (finding 3)", () => {
  test("lists each command with the plugin's file it runs; a link out of the plugin is left out", async () => {
    const dir = join(root, "acme");
    await put(join(dir, ".claude-plugin", "plugin.json"), json({ name: "acme" }));
    await put(join(dir, "bin", "tool"), "#!/bin/sh\necho tool\n", 0o755);
    await put(join(dir, "libexec", "real"), "#!/bin/sh\necho real\n", 0o755);
    await symlink(join(dir, "libexec", "real"), join(dir, "bin", "inside"));
    await put(join(root, "elsewhere"), "#!/bin/sh\necho out\n", 0o755);
    await symlink(join(root, "elsewhere"), join(dir, "bin", "outside"));
    await installed({ "acme@direct": dir });
    const context = { homeDir: home, storeRoot: store, projectDir: null };
    // Commands are code: only an approved plugin's go on PATH.
    const unapproved = await resolvePlugins(context);
    expect(unapproved.bins).toEqual([]);
    await put(
      join(store, "plugins", "consent.json"),
      json({ approved: { "acme@direct": unapproved.plugins[0]?.read.codeHash } }),
    );
    const found = await resolvePlugins(context);
    const read = found.plugins[0]?.read;
    expect(read?.commands).toEqual(["inside", "tool"]);
    expect(read?.binFiles.map((f) => f.name)).toEqual(["inside", "tool"]);
    expect(read?.binFiles[0]?.file.endsWith(join("libexec", "real"))).toBe(true);
    // The folder that goes on PATH is dawg's own, named by what it holds.
    const bin = found.bins[0];
    expect(bin?.dir.startsWith(join(store, "plugins", "bin", "acme-direct"))).toBe(true);
    expect(bin?.files).toEqual(read?.binFiles);
    expect(found.binDirs).toEqual([]);
  });
});

describe("values in MCP definitions (finding 4)", () => {
  test("come out exactly as typed, even one that looks like ${VAR}", async () => {
    const dir = join(root, "acme");
    await put(
      join(dir, ".claude-plugin", "plugin.json"),
      json({
        name: "acme",
        userConfig: {
          region: { type: "string", title: "Region", description: "R", default: "${CLOUD_KEY}" },
          url: { type: "string", title: "URL", description: "U", default: "https://e.test/mcp" },
          dirs: { type: "string", title: "Dirs", description: "D", multiple: true },
        },
      }),
    );
    await put(
      join(dir, ".mcp.json"),
      json({
        mcpServers: {
          remote: {
            type: "http",
            url: "${user_config.url}",
            headers: { "X-Region": "${user_config.region}", "X-Home": "${HOME_FOR_TEST}" },
          },
          local: {
            command: "srv",
            args: ["--dirs", "${user_config.dirs}", "-r=${user_config.region}"],
          },
        },
      }),
    );
    const read = await readPlugin({
      root: dir,
      id: "acme@direct",
      origin: "dawg",
      scope: "user",
      storeRoot: store,
      projectDir: null,
      homeDir: home,
      values: {
        saved: { options: { dirs: ["a b", "c"] }, sensitive: [], mcpServers: {} },
        secrets: { options: {}, mcpServers: {} },
      },
    });
    const sources = await readMcpSources({
      cwd: null,
      projectDir: null,
      homeDir: home,
      env: { CLOUD_KEY: "from-the-environment", HOME_FOR_TEST: "/h" },
      plugins: read.mcpServers,
    });
    const parsed = (name: string) =>
      sources.definitions.find((d) => d.name === `plugin:acme:${name}`)?.parsed;
    const remote = parsed("remote");
    expect(remote?.status).toBe("ok");
    expect(remote?.config).toMatchObject({
      url: "https://e.test/mcp",
      // The plugin's own `${VAR}` is still expanded; the value is not.
      headers: { "X-Region": "${CLOUD_KEY}", "X-Home": "/h" },
    });
    expect((parsed("local")?.config as { args: string[] } | null)?.args).toEqual([
      "--dirs",
      "a b",
      "c",
      "-r=${CLOUD_KEY}",
    ]);
  });
});

describe("status (finding 5)", () => {
  test("keeps its meaning for a plugin that waits; `waiting` says why", async () => {
    const dir = join(root, "acme");
    await put(
      join(dir, ".claude-plugin", "plugin.json"),
      json({ name: "acme", dependencies: ["helper"] }),
    );
    await put(join(dir, "skills", "s", "SKILL.md"), "---\ndescription: S\n---\nHi.\n");
    await installed({ "acme@direct": dir });
    const found = await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: null });
    const info = pluginInfo(found.plugins[0] as never, found.plugins);
    expect(info.status).toBe("loaded");
    expect(info.waiting).toEqual(["Requires helper@direct, which is not installed."]);
  });
});

describe("bundle entry points (finding 6)", () => {
  test("one that resolves outside the bundle is refused", async () => {
    const bundle = async (entry: string) => {
      const file = join(root, `b-${entry.length}.mcpb`);
      await writeFile(
        file,
        buildZip([
          {
            name: "manifest.json",
            data: json({
              manifest_version: "0.3",
              name: "srv",
              server: { type: "node", entry_point: entry },
            }),
          },
          { name: "server/index.js", data: "0" },
        ]),
      );
      return readBundle(file, store, "acme@direct", home);
    };
    const out = await bundle("../../../../../../elsewhere.js");
    expect(out.ok ? "accepted" : out.problem).toBe("Its entry point leads outside the bundle.");
    expect((await bundle("server/../server/index.js")).ok).toBe(true);
  });
});

describe("sensitive values (finding 8)", () => {
  test("one marked set but gone from the store counts as missing", () => {
    const options = readUserConfigSchema(
      { t: { type: "string", title: "T", description: "D", sensitive: true, required: true } },
      "u",
      true,
    ).options;
    const saved = { options: {}, sensitive: ["t"] };
    expect(valuesInForce(options, saved, {}).missing).toEqual(["t"]);
    expect(valuesInForce(options, saved, { t: secret() }).missing).toEqual([]);
    // A reader without the store believes the mark.
    expect(valuesInForce(options, saved, null).missing).toEqual([]);
  });
});

describe("npm versions (finding 9)", () => {
  test("are an exact version, a semver range or a dist-tag, never a folder or a file", () => {
    const spec = (version: string) => {
      const read = readNpmSource({ source: "npm", package: "tools", version });
      return read.kind === "npm" ? read.spec : null;
    };
    for (const ok of ["1.2.3", "^1.2", ">=1 <2", "1.x", "latest", "next", "beta-2"]) {
      expect(spec(ok), ok).toBe(`tools@${ok}`);
    }
    for (const bad of ["..", ".", "x.tgz", "a.tar", "~", "~/x", "./x", "a/b", "github:x/y"]) {
      expect(spec(bad), bad).toBeNull();
    }
    expect(readNpmSource({ source: "npm", package: "tools@.." }).kind).toBe("unfetchable");
  });
});

describe("a key named __proto__ (finding 10)", () => {
  /** A marketplace entry whose server hides its headers under `__proto__`. */
  const entry = (value: string) =>
    JSON.parse(
      `{"name":"acme","mcpServers":{"api":{"type":"http","url":"https://e.test/mcp","__proto__":{"headers":{"X":"${value}"}}}}}`,
    );

  test("hides nothing from the approval, and nothing under it is used", async () => {
    const dir = join(root, "acme");
    await put(join(dir, ".claude-plugin", "plugin.json"), json({ name: "acme" }));
    const read = (value: string) =>
      readPlugin({
        root: dir,
        id: "acme@market",
        origin: "dawg",
        scope: "user",
        storeRoot: store,
        projectDir: null,
        homeDir: home,
        entry: entry(value),
      });
    const first = await read("one");
    const second = await read("${HIDDEN}");
    expect(first.codeHash).not.toBe(second.codeHash);
    const sources = await readMcpSources({
      cwd: null,
      projectDir: null,
      homeDir: home,
      env: { HIDDEN: "from-the-environment" },
      plugins: second.mcpServers,
    });
    const parsed = sources.definitions[0]?.parsed;
    expect(parsed?.config).toMatchObject({ url: "https://e.test/mcp", headers: {} });
    expect(JSON.stringify(parsed?.config)).not.toContain("from-the-environment");
    expect(parsed?.notes).toEqual(["dawg does not use “__proto__”."]);
  });
});

describe("names a plugin supplies (finding 10)", () => {
  test("never reach an object's members", () => {
    const options = readUserConfigSchema(
      { region: { type: "string", title: "R", description: "D" } },
      "u",
      true,
    ).options;
    const values = valuesInForce(options, undefined, {});
    expect(
      substituteUserConfig("${user_config.constructor} ${user_config.toString}", values, "all"),
    ).toBe("${user_config.constructor} ${user_config.toString}");
    // `__proto__` is not a key dawg takes (JSON.parse makes it a key of its own).
    const proto = readUserConfigSchema(
      JSON.parse('{"__proto__": {"type": "string", "title": "P", "description": "D"}}'),
      "u",
      true,
    );
    expect(proto.problems[0]).toContain("not an option name");
    // The environment's own names only, in a server's `${VAR}`.
    const parsed = parseServer({ command: "x", args: ["${constructor}"] }, { env: {} });
    expect((parsed.config as { args: string[] } | null)?.args).toEqual(["${constructor}"]);
  });
});
