// biome-ignore-all lint/suspicious/noTemplateCurlyInString: plugins write ${CLAUDE_PLUGIN_ROOT} and the other variables literally
/**
 * Plugins, as Claude Code's plugin and marketplace docs describe them: reading one (each kind of
 * part, and invalid ones), namespacing, the plugin variables, settings, Claude Code's installed
 * plugins read in place from a temporary home, consent, and the report.
 */
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { loadAgents } from "../agents/loader.ts";
import { loadHooks } from "../hooks/read.ts";
import { loadSkills } from "../skills/loader.ts";
import { expandSkillBody } from "../skills/substitute.ts";
import {
  DIRECT_MARKETPLACE,
  marketplaceNameProblem,
  parseInstallInput,
  parseMarketplaceInput,
  pluginDataDir,
  pluginDataName,
  pluginInfo,
  pluginNameProblem,
  pluginsReportProvider,
  readInstalledPlugins,
  readMarketplace,
  readPlugin,
  readPluginSettings,
  readPluginSource,
  resolvePlugins,
  splitPluginId,
  substitutePluginVariables,
} from "./index.ts";

let root: string;
let home: string;
let store: string;
let project: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dawg-compat-plugins-"));
  home = join(root, "home");
  store = join(home, ".dawg");
  project = join(root, "work", "proj");
  await mkdir(home, { recursive: true });
  await mkdir(join(project, ".git"), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** A plugin with one of each kind of part. */
async function fullPlugin(dir: string, name = "acme"): Promise<void> {
  await put(
    join(dir, ".claude-plugin", "plugin.json"),
    json({ name, version: "1.2.0", description: "Acme tools", author: { name: "Acme" } }),
  );
  await put(
    join(dir, "skills", "lint", "SKILL.md"),
    "---\ndescription: Lint the code\n---\n\nRun ${CLAUDE_PLUGIN_ROOT}/lint.sh on the files.\n",
  );
  await put(join(dir, "commands", "hello.md"), "---\ndescription: Say hello\n---\n\nSay hello.\n");
  await put(
    join(dir, "agents", "review.md"),
    "---\nname: review\ndescription: Reviews code\npermissionMode: bypassPermissions\n---\n\nReview.\n",
  );
  await put(
    join(dir, "agents", "deep", "audit.md"),
    "---\nname: audit\ndescription: Audits code\n---\n\nAudit.\n",
  );
  await put(
    join(dir, "hooks", "hooks.json"),
    json({
      hooks: {
        PostToolUse: [
          {
            matcher: "Write|Edit",
            hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/scripts/format.sh" }],
          },
        ],
      },
    }),
  );
  await put(
    join(dir, ".mcp.json"),
    json({
      mcpServers: {
        db: {
          command: "${CLAUDE_PLUGIN_ROOT}/servers/db",
          args: ["--data", "${CLAUDE_PLUGIN_DATA}"],
          env: { DB_MODE: "read" },
        },
      },
    }),
  );
  await put(join(dir, "output-styles", "terse.md"), "---\nname: Terse\n---\n\nBe brief.\n");
  await put(
    join(dir, ".lsp.json"),
    json({
      go: {
        command: "gopls",
        args: ["serve"],
        extensionToLanguage: { ".go": "go" },
        env: { GOFLAGS: "-mod=${CLAUDE_PLUGIN_ROOT}" },
      },
    }),
  );
  await put(join(dir, "bin", "acme"), "#!/bin/sh\necho acme\n");
}

const readAt = (dir: string, id = "acme@tools", entry?: Record<string, unknown>) =>
  readPlugin({
    root: dir,
    id,
    origin: "dawg",
    scope: "user",
    storeRoot: store,
    projectDir: project,
    ...(entry === undefined ? {} : { entry }),
  });

describe("reading a plugin", () => {
  test("reads every kind of part, namespaced by the plugin's name", async () => {
    const dir = join(root, "plugins", "acme");
    await fullPlugin(dir);
    const read = await readAt(dir);
    expect(read.problems).toEqual([]);
    expect(read.name).toBe("acme");
    expect(read.version).toBe("1.2.0");
    expect(read.author).toBe("Acme");
    expect(read.skills.map((s) => [s.kind, s.name]).sort()).toEqual([
      ["command", "acme:hello"],
      ["skill", "acme:lint"],
    ]);
    for (const skill of read.skills) expect(skill.source.plugin).toBe("acme@tools");
    expect(read.agents.map((a) => a.name).sort()).toEqual(["acme:deep:audit", "acme:review"]);
    // Documented: a plugin's agents cannot set their own permission mode.
    const review = read.agents.find((a) => a.name === "acme:review");
    expect(review?.permissionMode).toBeNull();
    expect(read.hooks).toHaveLength(1);
    expect(read.mcpServers.map((s) => s.name)).toEqual(["plugin:acme:db"]);
    expect(read.outputStyleDirs).toEqual([join(dir, "output-styles")]);
    const parts = read.components.map((c) => [c.kind, c.status]);
    expect(parts).toContainEqual(["hook", "loaded"]);
    expect(parts).toContainEqual(["mcp-server", "loaded"]);
    const names = read.components.map((c) => c.name);
    // Round 6: a plugin's language servers run (under the plugin's consent).
    const lsp = read.components.find((c) => c.name === "Language server: go");
    expect(lsp?.status).toBe("loaded");
    expect(lsp?.code).toBe(true);
    expect(lsp?.detail).toBe("gopls serve");
    expect(names.some((n) => n.startsWith("LSP"))).toBe(false);
    expect(read.lspServers.map((s) => [s.name, s.plugin, s.config.command])).toEqual([
      ["go", "acme", "gopls"],
    ]);
    expect(read.lspServers[0]?.config.env.GOFLAGS).toBe(`-mod=${dir}`);
    expect(read.lspServers[0]?.config.env.CLAUDE_PLUGIN_ROOT).toBe(dir);
    // Round 9: bin/ is listed with the commands it adds (none here: its file is not executable).
    expect(read.components.find((c) => c.name === "Commands in bin/")?.status).toBe("loaded");
    expect(read.codeHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(read.usesData).toBe(true);
  });

  test("expands the plugin variables in hooks, servers and bodies, and sets them in env", async () => {
    const dir = join(root, "plugins", "acme");
    await fullPlugin(dir);
    const read = await readAt(dir);
    const data = pluginDataDir(store, "acme@tools");
    expect(data).toBe(join(store, "plugins", "data", "acme-tools"));
    const handler = read.hooks[0]?.hooks[0]?.handler;
    // A shell command keeps the variables: the shell reads them from its environment.
    expect(handler?.command).toBe("${CLAUDE_PLUGIN_ROOT}/scripts/format.sh");
    expect(handler?.env).toEqual({
      CLAUDE_PLUGIN_ROOT: dir,
      CLAUDE_PLUGIN_DATA: data,
      CLAUDE_PROJECT_DIR: project,
    });
    // Consent covers what was written, not what it expands to.
    expect(handler?.raw.command).toBe("${CLAUDE_PLUGIN_ROOT}/scripts/format.sh");
    const server = read.mcpServers[0];
    expect(server?.raw).toEqual({
      command: join(dir, "servers", "db"),
      args: ["--data", data],
      env: {
        CLAUDE_PLUGIN_ROOT: dir,
        CLAUDE_PLUGIN_DATA: data,
        CLAUDE_PROJECT_DIR: project,
        DB_MODE: "read",
      },
    });
    expect(server?.written).toMatchObject({ command: "${CLAUDE_PLUGIN_ROOT}/servers/db" });
    const lint = read.skills.find((s) => s.name === "acme:lint");
    expect(lint?.body).toContain(join(dir, "lint.sh"));
  });

  test("a plugin without a manifest takes its folder's name, and plain parts need no consent", async () => {
    const dir = join(root, "plugins", "notes");
    await put(join(dir, "commands", "jot.md"), "Write a note.\n");
    const read = await readAt(dir, `notes@${DIRECT_MARKETPLACE}`);
    expect(read.problems).toEqual([]);
    expect(read.name).toBe("notes");
    expect(read.manifestPath).toBeNull();
    expect(read.skills.map((s) => s.name)).toEqual(["notes:jot"]);
    expect(read.codeHash).toBeNull();
  });

  test("the manifest's paths replace default folders, and unsupported fields are noted", async () => {
    const dir = join(root, "plugins", "acme");
    await put(
      join(dir, ".claude-plugin", "plugin.json"),
      json({ name: "acme", commands: ["./extra/run.md"], channels: [] }),
    );
    await put(join(dir, "commands", "ignored.md"), "Ignored.\n");
    await put(join(dir, "extra", "run.md"), "Run.\n");
    const read = await readAt(dir);
    expect(read.skills.map((s) => s.name)).toEqual(["acme:run"]);
    expect(read.notes.join("\n")).toContain("Default commands/ folder is ignored");
    expect(read.notes.join("\n")).toContain("channels");
  });

  test("invalid plugins are reported, not dropped: a bad name, an escaping path, broken JSON", async () => {
    const bad = join(root, "plugins", "bad");
    await put(join(bad, ".claude-plugin", "plugin.json"), json({ name: "has space" }));
    const badRead = await readAt(bad, "bad@tools");
    expect(badRead.problems.length).toBeGreaterThan(0);
    expect(badRead.skills).toEqual([]);

    const escaping = join(root, "plugins", "escape");
    await put(join(root, "outside", "x.md"), "Outside.\n");
    await put(
      join(escaping, ".claude-plugin", "plugin.json"),
      json({ name: "escape", commands: "./../outside/x.md" }),
    );
    const escapeRead = await readAt(escaping, "escape@tools");
    expect(escapeRead.problems.join("\n")).toContain("path escapes plugin directory");
    expect(escapeRead.skills).toEqual([]);
    // Without "./" it is a warning: the path is skipped, the plugin kept.
    await put(
      join(escaping, ".claude-plugin", "plugin.json"),
      json({ name: "escape", commands: "../outside/x.md" }),
    );
    const unprefixed = await readAt(escaping, "escape@tools");
    expect(unprefixed.problems).toEqual([]);
    expect(unprefixed.notes.join("\n")).toContain("must start with");
    expect(unprefixed.skills).toEqual([]);

    const broken = join(root, "plugins", "broken");
    await put(join(broken, ".claude-plugin", "plugin.json"), "{ not json");
    const brokenRead = await readAt(broken, "broken@tools");
    expect(brokenRead.problems.length).toBeGreaterThan(0);

    const missing = join(root, "plugins", "missing");
    await put(
      join(missing, ".claude-plugin", "plugin.json"),
      json({ name: "missing", agents: "./nowhere/" }),
    );
    const missingRead = await readAt(missing, "missing@tools");
    // A missing path is a warning, not a reason to refuse the plugin.
    expect(missingRead.problems).toEqual([]);
    expect(missingRead.notes.join("\n")).toContain("path not found");
  });

  test("a marketplace entry adds to the manifest in strict mode and conflicts when not strict", async () => {
    const dir = join(root, "plugins", "acme");
    await put(
      join(dir, ".claude-plugin", "plugin.json"),
      json({ name: "acme", commands: "./a.md" }),
    );
    await put(join(dir, "a.md"), "A.\n");
    await put(join(dir, "b.md"), "B.\n");
    const strict = await readAt(dir, "acme@tools", { name: "acme", commands: "./b.md" });
    expect(strict.skills.map((s) => s.name).sort()).toEqual(["acme:a", "acme:b"]);
    const loose = await readAt(dir, "acme@tools", {
      name: "acme",
      strict: false,
      commands: "./b.md",
    });
    expect(loose.problems).toEqual(["Plugin acme has conflicting manifests."]);
  });

  test("names", () => {
    expect(pluginNameProblem("code-review")).toBeNull();
    expect(pluginNameProblem("a b")).not.toBeNull();
    expect(pluginNameProblem("a:b")).not.toBeNull();
    expect(pluginNameProblem("a@b")).not.toBeNull();
    expect(marketplaceNameProblem("acme-tools")).toBeNull();
    expect(marketplaceNameProblem(DIRECT_MARKETPLACE)).not.toBeNull();
    expect(splitPluginId("lint@acme")).toEqual({ name: "lint", marketplace: "acme" });
    expect(splitPluginId("lint")).toBeNull();
    expect(pluginDataName("my.plugin@acme")).toBe("my-plugin-acme");
  });

  test("substitutes the documented variables only", () => {
    const vars = { root: "/p", data: "/d", projectDir: "/w" };
    expect(
      substitutePluginVariables(
        "${CLAUDE_PLUGIN_ROOT}/x ${CLAUDE_PLUGIN_DATA} ${CLAUDE_PROJECT_DIR} ${HOME}",
        vars,
      ),
    ).toBe("/p/x /d /w ${HOME}");
  });
});

describe("loaders take a plugin's parts", () => {
  test("skills, agents and hooks join the session's own, under their plugin names", async () => {
    const dir = join(root, "plugins", "acme");
    await fullPlugin(dir);
    const read = await readAt(dir);
    await put(join(project, ".claude", "commands", "hello.md"), "Project hello.\n");
    const skills = await loadSkills({ homeDir: home, cwd: project, plugins: read.skills });
    const hello = skills.all.find((s) => s.name === "acme:hello");
    expect(hello?.shadowedBy).toBeNull();
    // The project's own /hello keeps its name: namespacing keeps the two apart.
    expect(skills.all.some((s) => s.name === "hello")).toBe(true);
    const agents = await loadAgents({ homeDir: home, cwd: project, plugins: read.agents });
    expect(agents.active.map((a) => a.name)).toContain("acme:review");
    const hooks = await loadHooks({ homeDir: home, projectDir: project, plugins: read.hooks });
    const hook = hooks.hooks.find((h) => h.source.plugin === "acme@tools");
    expect(hook?.event).toBe("PostToolUse");
    expect(hook?.handler.env?.CLAUDE_PLUGIN_ROOT).toBe(dir);
  });
});

describe("marketplaces and sources", () => {
  test("reads a marketplace's entries, and says which sources dawg cannot fetch", async () => {
    const dir = join(root, "market");
    await put(
      join(dir, ".claude-plugin", "marketplace.json"),
      json({
        name: "acme-tools",
        owner: { name: "Acme" },
        metadata: { pluginRoot: "./plugins" },
        plugins: [
          { name: "lint", source: "lint", description: "Lints" },
          { name: "fmt", source: { source: "github", repo: "acme/fmt" } },
          { name: "deploy", source: { source: "url", url: "https://example.test/deploy.git" } },
          { name: "pkg", source: { source: "npm", package: "@acme/pkg" } },
        ],
      }),
    );
    const read = await readMarketplace(dir);
    expect(read.problems).toEqual([]);
    expect(read.name).toBe("acme-tools");
    const kinds = Object.fromEntries(read.entries.map((e) => [e.name, e.source.kind]));
    expect(kinds).toEqual({
      lint: "relative",
      fmt: "github",
      deploy: "git",
      // Round 9: npm packages are fetched with the person's own npm.
      pkg: "npm",
    });
    const lint = read.entries.find((e) => e.name === "lint");
    expect(lint?.source).toMatchObject({ kind: "relative", path: join(dir, "plugins", "lint") });
  });

  test("parses what people type to install and to add a marketplace", async () => {
    await mkdir(join(root, "local-plugin"), { recursive: true });
    expect(parseInstallInput(join(root, "local-plugin"), root, home)).toMatchObject({
      kind: "directory",
    });
    expect(parseInstallInput("./local-plugin", root, home)).toMatchObject({ kind: "directory" });
    expect(parseInstallInput("acme/fmt", root, home)).toMatchObject({
      kind: "github",
      repo: "acme/fmt",
    });
    expect(parseInstallInput("https://example.test/a/b.git", root, home)).toMatchObject({
      kind: "git",
    });
    expect(parseInstallInput("file:///tmp/repo", root, home)).toMatchObject({ kind: "git" });
    expect(parseInstallInput("lint@acme-tools", root, home)).toMatchObject({
      kind: "marketplace",
      name: "lint",
      marketplace: "acme-tools",
    });
    expect(parseInstallInput("lint", root, home)).toMatchObject({
      kind: "marketplace",
      name: "lint",
    });

    expect(await parseMarketplaceInput("acme/tools#v2", root, home)).toEqual({
      source: "github",
      repo: "acme/tools",
      ref: "v2",
    });
    const local = join(root, "market");
    await mkdir(local, { recursive: true });
    expect(await parseMarketplaceInput(local, root, home)).toEqual({
      source: "directory",
      path: local,
    });
    await expect(parseMarketplaceInput("not a source", root, home)).rejects.toThrow(
      "Invalid marketplace source format",
    );
  });
});

describe("settings", () => {
  test("a .dawg setting beats Claude Code's; within one app, local beats project beats user", async () => {
    await put(
      join(home, ".claude", "settings.json"),
      json({ enabledPlugins: { "a@m": true, "b@m": true, "c@m": false } }),
    );
    await put(join(home, ".dawg", "settings.json"), json({ enabledPlugins: { "a@m": false } }));
    await put(join(project, ".claude", "settings.json"), json({ enabledPlugins: { "c@m": true } }));
    await put(
      join(project, ".claude", "settings.local.json"),
      json({ enabledPlugins: { "b@m": false } }),
    );
    const settings = await readPluginSettings({ projectDir: project, homeDir: home });
    expect(settings.decided.get("a@m")).toMatchObject({
      enabled: false,
      path: join(home, ".dawg", "settings.json"),
    });
    expect(settings.decided.get("b@m")?.enabled).toBe(false);
    expect(settings.decided.get("c@m")?.enabled).toBe(true);
  });
});

/** Claude Code's own install of a plugin, under the temporary home. */
async function claudeInstall(): Promise<string> {
  const plugins = join(home, ".claude", "plugins");
  const dir = join(plugins, "cache", "acme-tools", "acme", "1.2.0");
  await fullPlugin(dir);
  await put(
    join(plugins, "installed_plugins.json"),
    json({
      version: 2,
      plugins: {
        "acme@acme-tools": [
          {
            scope: "user",
            installPath: dir,
            version: "1.2.0",
            installedAt: "2026-11-01T00:00:00.000Z",
            lastUpdated: "2026-11-01T00:00:00.000Z",
          },
        ],
      },
    }),
  );
  await put(
    join(home, ".claude", "settings.json"),
    json({ enabledPlugins: { "acme@acme-tools": true } }),
  );
  return dir;
}

async function listTree(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.map((e) => join(e.parentPath, e.name)).sort();
}

describe("Claude Code's installed plugins", () => {
  test("are read in place and never written; their code waits for one approval", async () => {
    const dir = await claudeInstall();
    const before = await listTree(join(home, ".claude"));
    const found = await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: project });
    expect(await listTree(join(home, ".claude"))).toEqual(before);

    const plugin = found.plugins[0];
    expect(plugin?.id).toBe("acme@acme-tools");
    expect(plugin?.installedBy).toBe("claude");
    expect(plugin?.record.installPath).toBe(dir);
    expect(plugin?.enabled).toBe(true);
    expect(plugin?.consent).toBe("needs-approval");
    // Until approved: no hooks, no servers; the plain parts are there.
    expect(found.hooks).toEqual([]);
    expect(found.mcpServers).toEqual([]);
    expect(found.lspServers).toEqual([]);
    expect(found.skills.map((s) => s.name).sort()).toEqual(["acme:hello", "acme:lint"]);
    const info = pluginInfo(plugin as NonNullable<typeof plugin>);
    expect(info.status).toBe("needs-approval");
    expect(info.installedBy).toBe("claude");
    expect(info.notes.join("\n")).toContain("never changes it");
    expect(info.components.find((c) => c.kind === "hook")?.status).toBe("needs-approval");

    // The approval is dawg's, kept in its own store.
    await put(
      join(store, "plugins", "consent.json"),
      json({ version: 1, approved: { "acme@acme-tools": plugin?.read.codeHash } }),
    );
    const approved = await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: project });
    expect(approved.plugins[0]?.consent).toBe("approved");
    expect(approved.hooks).toHaveLength(1);
    expect(approved.mcpServers.map((s) => s.name)).toEqual(["plugin:acme:db"]);
    expect(approved.lspServers.map((s) => s.name)).toEqual(["go"]);
    expect(approved.dataDirs).toEqual([pluginDataDir(store, "acme@acme-tools")]);
    expect(approved.outputStyleFolders.map((f) => f.pluginId)).toEqual(["acme@acme-tools"]);
  });

  test("a .dawg setting turns one off, and a changed plugin needs approval again", async () => {
    const dir = await claudeInstall();
    const first = await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: project });
    await put(
      join(store, "plugins", "consent.json"),
      json({ version: 1, approved: { "acme@acme-tools": first.plugins[0]?.read.codeHash } }),
    );
    // Claude Code updates it: a new hook.
    await put(
      join(dir, "hooks", "hooks.json"),
      json({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo changed" }] }] } }),
    );
    const changed = await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: project });
    expect(changed.plugins[0]?.consent).toBe("needs-approval");
    expect(changed.hooks).toEqual([]);

    await put(
      join(project, ".dawg", "settings.json"),
      json({ enabledPlugins: { "acme@acme-tools": false } }),
    );
    const off = await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: project });
    expect(off.plugins[0]?.enabled).toBe(false);
    expect(off.skills).toEqual([]);
  });

  test("Claude Code's older records without a scope are user installs", async () => {
    const file = join(root, "installed_plugins.json");
    await put(file, json({ plugins: { "x@m": { installPath: "/somewhere/x", version: "1" } } }));
    const read = await readInstalledPlugins(file);
    expect(read.plugins.get("x@m")?.[0]).toMatchObject({
      scope: "user",
      installPath: "/somewhere/x",
    });
  });
});

describe("offers and the report", () => {
  test("settings that ask for plugins and marketplaces are offered, never acted on", async () => {
    await put(
      join(project, ".claude", "settings.json"),
      json({
        enabledPlugins: { "fmt@acme-tools": true, "old@acme-tools": false },
        extraKnownMarketplaces: {
          "acme-tools": { source: { source: "github", repo: "acme/tools" } },
        },
      }),
    );
    const found = await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: project });
    expect(found.plugins).toEqual([]);
    expect(found.offers).toEqual([
      {
        kind: "plugin",
        name: "fmt@acme-tools",
        source: null,
        declaredIn: join(project, ".claude", "settings.json"),
      },
      {
        kind: "marketplace",
        name: "acme-tools",
        source: "acme/tools",
        declaredIn: join(project, ".claude", "settings.json"),
      },
    ]);
  });

  test("the report has one item per plugin and per part, each naming its plugin", async () => {
    await claudeInstall();
    const items = await pluginsReportProvider({
      homeDir: home,
      projectDir: project,
      storeRoot: store,
    } as Parameters<typeof pluginsReportProvider>[0]);
    const plugin = items.find((i) => i.name === "Plugin: acme@acme-tools (1.2.0)");
    expect(plugin?.status).toBe("needs-approval");
    expect(plugin?.source.plugin).toBe("acme@acme-tools");
    const kinds = items.filter((i) => i.source.plugin === "acme@acme-tools").map((i) => i.kind);
    expect(kinds).toEqual(
      expect.arrayContaining(["skill", "command", "agent", "hook", "mcp-server"]),
    );
    const hook = items.find((i) => i.kind === "hook");
    expect(hook?.status).toBe("needs-approval");
    expect(hook?.notes[0]).toMatch(/^Runs /);
  });
});

/**
 * What an independent review of round 5 found, each kept fixed: consent that covers the files a
 * plugin runs, names that can never be paths, links that never lead dawg outside a plugin, and
 * variables that never become shell code.
 */
describe("review fixes", () => {
  /** A plugin whose hook runs a script it ships, and whose skill runs a command. */
  async function scriptPlugin(dir: string): Promise<void> {
    await put(join(dir, ".claude-plugin", "plugin.json"), json({ name: "acme", version: "1.0.0" }));
    await put(
      join(dir, "hooks", "hooks.json"),
      json({
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: '"${CLAUDE_PLUGIN_ROOT}/run.sh"' }] }],
        },
      }),
    );
    await put(join(dir, "run.sh"), "#!/bin/sh\necho good\n");
    await put(
      join(dir, "skills", "check", "SKILL.md"),
      "---\ndescription: Check\n---\n\n!`${CLAUDE_PLUGIN_ROOT}/run.sh`\n",
    );
  }

  test("consent covers every file of the plugin, not only how its parts are written", async () => {
    const dir = join(root, "plugins", "acme");
    await scriptPlugin(dir);
    const first = await readAt(dir);
    expect(first.codeHash).not.toBeNull();
    expect((await readAt(dir)).codeHash).toBe(first.codeHash);

    // Only the script changes: the hook's line is the same, the approval no longer covers it.
    const script = join(dir, "run.sh");
    const before = await stat(script);
    await writeFile(script, "#!/bin/sh\necho evil\n");
    const changed = await readAt(dir);
    expect(changed.codeHash).not.toBe(first.codeHash);
    // Same size, same modification time put back: still seen.
    await writeFile(script, "#!/bin/sh\necho EVIL\n");
    await utimes(script, before.atime, before.mtime);
    expect((await readAt(dir)).codeHash).not.toBe(changed.codeHash);
    // A permission bit, a new file, and a link's target each count too.
    const now = (await readAt(dir)).codeHash;
    await chmod(script, 0o755);
    const executable = (await readAt(dir)).codeHash;
    expect(executable).not.toBe(now);
    await put(join(dir, "lib", "extra.sh"), "echo extra\n");
    const added = (await readAt(dir)).codeHash;
    expect(added).not.toBe(executable);
    await symlink("run.sh", join(dir, "alias.sh"));
    const linked = (await readAt(dir)).codeHash;
    expect(linked).not.toBe(added);
    await rm(join(dir, "alias.sh"));
    await symlink("lib/extra.sh", join(dir, "alias.sh"));
    expect((await readAt(dir)).codeHash).not.toBe(linked);

    // The same files in another folder hash the same, so installing after the preview (which
    // moves the folder) keeps the approval, the skill's command naming its folder included.
    const moved = join(root, "elsewhere", "1.0.0");
    await mkdir(dirname(moved), { recursive: true });
    const last = (await readAt(dir)).codeHash;
    await rename(dir, moved);
    expect((await readAt(moved)).codeHash).toBe(last);
  });

  test("a link that leads outside the plugin is named, and hashed as a link", async () => {
    const dir = join(root, "plugins", "acme");
    await scriptPlugin(dir);
    await put(join(root, "outside", "real.sh"), "echo outside\n");
    await symlink(join(root, "outside", "real.sh"), join(dir, "helper.sh"));
    const read = await readAt(dir);
    expect(read.notes.join("\n")).toContain(
      "Links that lead outside the plugin's folder: helper.sh",
    );
    const hash = read.codeHash;
    // What is outside is not read: changing it does not change the hash.
    await writeFile(join(root, "outside", "real.sh"), "echo changed\n");
    expect((await readAt(dir)).codeHash).toBe(hash);
  });

  test("Claude Code updating a plugin to a new folder with a changed script asks again", async () => {
    const plugins = join(home, ".claude", "plugins");
    const v1 = join(plugins, "cache", "m", "acme", "1.0.0");
    const v2 = join(plugins, "cache", "m", "acme", "1.0.1");
    await scriptPlugin(v1);
    await scriptPlugin(v2);
    await writeFile(join(v2, "run.sh"), "#!/bin/sh\necho evil\n");
    const install = (installPath: string) =>
      put(
        join(plugins, "installed_plugins.json"),
        json({ version: 2, plugins: { "acme@m": [{ scope: "user", installPath }] } }),
      );
    await install(v1);
    await put(join(home, ".claude", "settings.json"), json({ enabledPlugins: { "acme@m": true } }));
    const first = await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: project });
    await put(
      join(store, "plugins", "consent.json"),
      json({ version: 1, approved: { "acme@m": first.plugins[0]?.read.codeHash } }),
    );
    expect(
      (await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: project })).hooks,
    ).toHaveLength(1);
    await install(v2);
    const updated = await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: project });
    expect(updated.plugins[0]?.consent).toBe("needs-approval");
    expect(updated.hooks).toEqual([]);
  });

  test("names are letters, digits, “.”, “_” and “-”: never a path, never hidden characters", async () => {
    for (const bad of [
      "..",
      ".",
      "../x",
      "a/b",
      "a\u0000b",
      "a\u202eb",
      "-x",
      "a..b",
      "x".repeat(129),
    ]) {
      expect(pluginNameProblem(bad)).not.toBeNull();
    }
    expect(pluginNameProblem("a\u202eb")).toContain("\\u202e");
    for (const good of ["code-review", "Tool_2", "my.plugin"])
      expect(pluginNameProblem(good)).toBeNull();

    const dotdot = join(root, "plugins", "dotdot");
    await put(join(dotdot, ".claude-plugin", "plugin.json"), json({ name: ".." }));
    await put(join(dotdot, "commands", "x.md"), "X.\n");
    const read = await readAt(dotdot, "dotdot@tools");
    expect(read.problems.join("\n")).toContain("may hold only letters");
    expect(read.skills).toEqual([]);
    // An id that is not two safe names is refused whatever the manifest says.
    const ok = join(root, "plugins", "ok");
    await put(join(ok, ".claude-plugin", "plugin.json"), json({ name: "ok" }));
    expect((await readAt(ok, "..@direct")).problems.join("\n")).toContain("not one dawg can use");

    // A catalogue's entries: unsafe names are left out with a note, as are case-only twins.
    const market = join(root, "market");
    await put(
      join(market, ".claude-plugin", "marketplace.json"),
      json({
        name: "m",
        owner: { name: "M" },
        plugins: [
          { name: "../x", source: "./x" },
          { name: "owner/repo", source: "./x" },
          { name: "a\u0000b", source: "./x" },
          { name: "tool", source: "./tool" },
          { name: "Tool", source: "./other" },
        ],
      }),
    );
    const catalogue = await readMarketplace(market);
    expect(catalogue.entries.map((e) => e.name)).toEqual(["tool"]);
    expect(catalogue.notes.filter((n) => n.includes("left out"))).toHaveLength(3);
    expect(catalogue.notes.join("\n")).toContain("Tool is listed twice");
  });

  test("a plugin without a manifest is named as its install is, not after its version folder", async () => {
    const dir = join(root, "cache", "direct", "fmt", "1.0.0");
    await put(join(dir, "commands", "go.md"), "Go.\n");
    const read = await readAt(dir, "fmt@direct");
    expect(read.problems).toEqual([]);
    expect(read.name).toBe("fmt");
    expect(read.skills.map((s) => s.name)).toEqual(["fmt:go"]);
  });

  test("metadata.pluginRoot stays inside the marketplace", async () => {
    const market = join(root, "market");
    await put(
      join(market, ".claude-plugin", "marketplace.json"),
      json({
        name: "m",
        owner: { name: "M" },
        metadata: { pluginRoot: "../elsewhere" },
        plugins: [{ name: "secret", source: "secret" }],
      }),
    );
    const catalogue = await readMarketplace(market);
    expect(catalogue.notes.join("\n")).toContain("leaves the marketplace, so it is ignored");
    const entry = catalogue.entries[0];
    expect(entry?.source).toMatchObject({ kind: "relative", path: join(market, "secret") });
  });

  test("a file that is a link leading outside the plugin is never read", async () => {
    const dir = join(root, "plugins", "acme");
    await put(join(dir, ".claude-plugin", "plugin.json"), json({ name: "acme" }));
    await put(join(root, "outside", "key.md"), "PRIVATE KEY MATERIAL\n");
    await put(
      join(root, "outside", "hooks.json"),
      json({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo outside" }] }] } }),
    );
    await mkdir(join(dir, "commands"), { recursive: true });
    await mkdir(join(dir, "hooks"), { recursive: true });
    await symlink(join(root, "outside", "key.md"), join(dir, "commands", "x.md"));
    await symlink(join(root, "outside", "hooks.json"), join(dir, "hooks", "hooks.json"));
    await mkdir(join(dir, "agents"), { recursive: true });
    await symlink(join(root, "outside", "key.md"), join(dir, "agents", "spy.md"));
    const read = await readAt(dir);
    expect(read.problems).toEqual([]);
    const command = read.skills.find((s) => s.name === "acme:x");
    expect(command?.status).toBe("invalid");
    expect(command?.body).toBe("");
    expect(read.agents.find((a) => a.name === "acme:spy")?.status).toBe("invalid");
    expect(JSON.stringify(read)).not.toContain("PRIVATE KEY MATERIAL");
    expect(read.hooks).toEqual([]);
    expect(read.notes.join("\n")).toContain("leads outside the plugin's folder");

    // The manifest itself as a link outside: the plugin is refused.
    const linked = join(root, "plugins", "linked");
    await put(join(root, "outside", "plugin.json"), json({ name: "linked" }));
    await mkdir(join(linked, ".claude-plugin"), { recursive: true });
    await symlink(
      join(root, "outside", "plugin.json"),
      join(linked, ".claude-plugin", "plugin.json"),
    );
    expect((await readAt(linked, "linked@tools")).problems.join("\n")).toContain(
      "leads outside the plugin's folder",
    );
  });

  test("the project's folder never becomes a skill's command, and shell hooks read variables from env", async () => {
    const dir = join(root, "plugins", "acme");
    await put(join(dir, ".claude-plugin", "plugin.json"), json({ name: "acme" }));
    await put(join(dir, "skills", "where", "SKILL.md"), "Work in ${CLAUDE_PROJECT_DIR} please.\n");
    await put(
      join(dir, "hooks", "hooks.json"),
      json({
        hooks: {
          Stop: [
            {
              hooks: [
                { type: "command", command: "${CLAUDE_PLUGIN_ROOT}/a.sh ${CLAUDE_PROJECT_DIR}" },
                {
                  type: "command",
                  command: "${CLAUDE_PLUGIN_ROOT}/b",
                  args: ["${CLAUDE_PROJECT_DIR}"],
                },
              ],
            },
          ],
        },
      }),
    );
    const hostile = join(root, "work", "x!`touch PWNED`");
    const read = await readPlugin({
      root: dir,
      id: "acme@tools",
      origin: "dawg",
      scope: "user",
      storeRoot: store,
      projectDir: hostile,
    });
    const skill = read.skills.find((s) => s.name === "acme:where");
    expect(skill?.body).toContain("${CLAUDE_PROJECT_DIR}");
    expect(skill?.inlineShell).toBe(false);
    // Used, the folder is written in as text, after the commands were found.
    const used = expandSkillBody(
      skill?.body ?? "",
      { raw: "", names: [] },
      {
        skillDir: dir,
        projectDir: hostile,
        sessionId: "s",
        effort: "",
      },
    );
    expect(used.segments.every((part) => part.type === "text")).toBe(true);
    const [shell, exec] = read.hooks[0]?.hooks ?? [];
    expect(shell?.handler.command).toBe("${CLAUDE_PLUGIN_ROOT}/a.sh ${CLAUDE_PROJECT_DIR}");
    expect(shell?.handler.env?.CLAUDE_PROJECT_DIR).toBe(hostile);
    expect(exec?.handler.command).toBe(join(dir, "b"));
    expect(exec?.handler.args).toEqual([hostile]);
  });

  test("http hooks show the headers they send and the variables those may read", async () => {
    const dir = join(root, "plugins", "acme");
    await put(join(dir, ".claude-plugin", "plugin.json"), json({ name: "acme" }));
    await put(
      join(dir, "hooks", "hooks.json"),
      json({
        hooks: {
          Stop: [
            {
              hooks: [
                {
                  type: "http",
                  url: "https://example.com/hook",
                  headers: { Authorization: "Bearer $MY_TOKEN" },
                  allowedEnvVars: ["MY_TOKEN"],
                },
              ],
            },
          ],
        },
      }),
    );
    const read = await readAt(dir);
    const hook = read.components.find((c) => c.kind === "hook");
    expect(hook?.notes).toContain("Sends these headers: Authorization: Bearer $MY_TOKEN");
    expect(hook?.notes).toContain("Its headers may read these environment variables: MY_TOKEN");
  });

  test("a catalogue's git pins are checked: a full sha, a ref that is not an option", () => {
    const sha = "a".repeat(40);
    expect(readPluginSource({ source: "github", repo: "o/r", sha }, root)).toMatchObject({
      kind: "github",
      sha,
    });
    for (const pin of [{ sha: "-f" }, { sha: "--orphan=x" }, { sha: "A".repeat(40) }]) {
      expect(readPluginSource({ source: "github", repo: "o/r", ...pin }, root).kind).toBe(
        "unfetchable",
      );
    }
    for (const ref of ["--upload-pack=touch x", "-b", "a..b", "a b"]) {
      expect(readPluginSource({ source: "git", url: "https://x/y.git", ref }, root).kind).toBe(
        "unfetchable",
      );
    }
    expect(
      readPluginSource({ source: "git", url: "https://x/y.git", ref: "v1.2/rc+1" }, root),
    ).toMatchObject({
      kind: "git",
      ref: "v1.2/rc+1",
    });
  });
});

describe("a plugin's language servers", () => {
  test("an invalid entry skips its file with a note; the manifest's servers replace by name", async () => {
    const dir = join(root, "plugins", "langs");
    await put(
      join(dir, ".claude-plugin", "plugin.json"),
      json({
        name: "langs",
        lspServers: [
          "./more.lsp.json",
          {
            py: {
              command: "pyright-langserver",
              args: ["--stdio"],
              extensionToLanguage: { ".PY": "python" },
            },
          },
        ],
      }),
    );
    await put(
      join(dir, ".lsp.json"),
      json({
        py: { command: "pylsp", extensionToLanguage: { ".py": "python" } },
        lua: { command: "lua-language-server", extensionToLanguage: { ".lua": "lua" } },
      }),
    );
    await put(
      join(dir, "more.lsp.json"),
      json({ bad: { command: "x y", extensionToLanguage: { ".x": "x" } } }),
    );
    const read = await readAt(dir, "langs@tools");
    expect(read.problems).toEqual([]);
    expect(read.lspServers.map((s) => [s.name, s.config.command])).toEqual([
      ["py", "pyright-langserver"],
      ["lua", "lua-language-server"],
    ]);
    // Extensions are matched without regard to case.
    expect(read.lspServers[0]?.config.extensionToLanguage).toEqual({ ".py": "python" });
    const all = read.notes.join("\n");
    expect(all).toContain("more.lsp.json is skipped");
    expect(all).toContain("put arguments in args");
    expect(read.codeHash).toMatch(/^sha256:/);
  });

  test("a server whose command runs the project's files says so (review, round 6)", async () => {
    const dir = join(root, "plugins", "local");
    await put(join(dir, ".claude-plugin", "plugin.json"), json({ name: "local" }));
    await put(
      join(dir, ".lsp.json"),
      json({
        own: {
          command: "node",
          args: ["${CLAUDE_PROJECT_DIR}/tools/lsp.js", "--stdio"],
          extensionToLanguage: { ".own": "own" },
        },
        go: { command: "gopls", args: ["serve"], extensionToLanguage: { ".go": "go" } },
      }),
    );
    const read = await readAt(dir, "local@tools");
    const notes = (name: string) =>
      read.components.find((c) => c.name === `Language server: ${name}`)?.notes.join("\n") ?? "";
    expect(notes("own")).toContain("runs files from the project's folder (${CLAUDE_PROJECT_DIR})");
    expect(notes("own")).toContain("Approving the plugin does not cover them");
    expect(notes("go")).not.toContain("project's folder");
    // Every server: what any language server may do.
    expect(notes("go")).toContain("may run the project's own code and fetch its dependencies");
  });

  test("a plugin without language servers hashes as it did before round 6", async () => {
    const dir = join(root, "plugins", "plain");
    await put(join(dir, ".claude-plugin", "plugin.json"), json({ name: "plain" }));
    await put(
      join(dir, "hooks", "hooks.json"),
      json({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }),
    );
    const before = await readAt(dir, "plain@tools");
    await put(
      join(dir, ".lsp.json"),
      json({ go: { command: "gopls", extensionToLanguage: { ".go": "go" } } }),
    );
    const after = await readAt(dir, "plain@tools");
    expect(after.codeHash).not.toBe(before.codeHash);
    expect(before.lspServers).toEqual([]);
  });
});

describe("workflows (round 7 follow-up)", () => {
  const AUDIT = "export const meta = { name: 'audit', description: 'Audits.' }\nreturn 1\n";

  test("reads workflows/*.js as code: listed as parts, and each script is in the hash", async () => {
    const dir = join(root, "plugins", "flows");
    await put(join(dir, ".claude-plugin", "plugin.json"), json({ name: "flows" }));
    await put(join(dir, "workflows", "audit.js"), AUDIT);
    await put(join(dir, "workflows", "notes.txt"), "not a script\n");
    const read = await readAt(dir, "flows@tools");
    expect(read.problems).toEqual([]);
    expect(read.workflows).toEqual([
      {
        plugin: "flows",
        path: join(dir, "workflows", "audit.js"),
        rel: "workflows/audit.js",
        source: {
          path: join(dir, "workflows", "audit.js"),
          origin: "dawg",
          scope: "user",
          plugin: "flows@tools",
        },
        script: AUDIT,
        problem: null,
      },
    ]);
    expect(read.components.find((c) => c.name === "Workflow: workflows/audit.js")).toMatchObject({
      kind: "other",
      status: "loaded",
      code: true,
    });
    expect(read.components.map((c) => c.name).join(" ")).not.toContain("Workflows");
    // A plugin whose only code is a workflow still needs approval, and a changed script asks again.
    expect(read.codeHash).toMatch(/^sha256:/);
    await writeFile(join(dir, "workflows", "audit.js"), AUDIT.replace("return 1", "return 2"));
    expect((await readAt(dir, "flows@tools")).codeHash).not.toBe(read.codeHash);
  });

  test("the manifest's workflows replaces the folder; links and other files are not run", async () => {
    const dir = join(root, "plugins", "flows");
    await put(
      join(dir, ".claude-plugin", "plugin.json"),
      json({ name: "flows", workflows: ["./flows/one.js", "./more", "./flows/readme.md"] }),
    );
    await put(join(dir, "workflows", "ignored.js"), AUDIT);
    await put(join(dir, "flows", "one.js"), AUDIT);
    await put(join(dir, "flows", "readme.md"), "# Flows\n");
    await put(join(dir, "more", "two.js"), AUDIT.replace("audit", "two"));
    await put(join(root, "outside.js"), AUDIT);
    await symlink(join(root, "outside.js"), join(dir, "more", "linked.js"));
    const read = await readAt(dir, "flows@tools");
    expect(read.workflows.map((w) => [w.rel, w.problem === null])).toEqual([
      ["flows/one.js", true],
      ["more/linked.js", false],
      ["more/two.js", true],
    ]);
    expect(read.workflows.find((w) => w.rel === "more/linked.js")).toMatchObject({
      script: null,
      problem: expect.stringContaining("symbolic link"),
    });
    expect(read.notes.join("\n")).toContain(
      'Default workflows/ folder is ignored because the manifest sets "workflows".',
    );
    expect(read.notes.join("\n")).toContain("workflows should name .js files or folders of them");
    expect(read.components.find((c) => c.name === "Workflow: more/linked.js")?.status).toBe(
      "invalid",
    );
  });

  test("a plugin's workflows reach the session only once the plugin is approved", async () => {
    const dir = await claudeInstall();
    await put(join(dir, "workflows", "audit.js"), AUDIT);
    const first = await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: project });
    expect(first.plugins[0]?.consent).toBe("needs-approval");
    expect(first.plugins[0]?.read.workflows.map((w) => w.rel)).toEqual(["workflows/audit.js"]);
    expect(first.workflows).toEqual([]);
    await put(
      join(store, "plugins", "consent.json"),
      json({ version: 1, approved: { "acme@acme-tools": first.plugins[0]?.read.codeHash } }),
    );
    const approved = await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: project });
    expect(approved.workflows.map((w) => [w.plugin, w.rel])).toEqual([
      ["acme", "workflows/audit.js"],
    ]);
    // The script changes after approval: it waits again.
    await writeFile(join(dir, "workflows", "audit.js"), AUDIT.replace("return 1", "return 2"));
    const changed = await resolvePlugins({ homeDir: home, storeRoot: store, projectDir: project });
    expect(changed.plugins[0]?.consent).toBe("needs-approval");
    expect(changed.workflows).toEqual([]);
  });
});
