/**
 * `dawg plugin …` run as the real command, against a temporary home and data root: install from a
 * folder (asking first, `--yes` when nobody can be asked), list, enable, disable, uninstall,
 * validate, marketplaces kept as folders, and `-p` sessions loading what is installed.
 */
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { EXIT } from "./exit-codes.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

async function put(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

/** A plugin with a command and a UserPromptSubmit hook that writes `marker`. */
async function writePlugin(dir: string, marker: string, name = "acme"): Promise<void> {
  await put(
    path.join(dir, ".claude-plugin", "plugin.json"),
    json({ name, version: "1.0.0", description: "Acme tools" }),
  );
  await put(
    path.join(dir, "commands", "hello.md"),
    "---\ndescription: Say hello\n---\n\nSay hello.\n",
  );
  await put(
    path.join(dir, "hooks", "hooks.json"),
    json({
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [
              { type: "command", command: `printf '%s' "$CLAUDE_PLUGIN_ROOT" > '${marker}'` },
            ],
          },
        ],
      },
    }),
  );
}

/** Tests that run the command many times get longer than the package's 30 s. */
const MANY_RUNS = 120_000;

describe("dawg plugin", () => {
  it("shows its commands, and refuses unknown ones", { timeout: MANY_RUNS }, async () => {
    h = await startHarness();
    const bare = await h.run(["plugin"]);
    expect(bare.code).toBe(EXIT.usage);
    expect(bare.stdout).toContain("Usage: dawg plugin <command>");
    expect((await h.run(["plugin", "--help"])).code).toBe(EXIT.ok);
    const unknown = await h.run(["plugin", "frobnicate"]);
    expect(unknown.code).toBe(EXIT.usage);
    expect(unknown.stderr).toContain("Unknown command frobnicate");
    expect((await h.run(["plugin", "install", "x", "--scope", "everywhere"])).stderr).toContain(
      "--scope takes user, project or local.",
    );
    expect((await h.run(["--help"])).stdout).toContain("dawg plugin <command>");
  });
});

describe("dawg plugin install", () => {
  it(
    "installs from a folder only with --yes when it cannot ask; -p sessions load it",
    async () => {
      h = await startHarness({ script: [text("ok")] });
      const src = path.join(h.root, "src", "acme");
      const marker = path.join(h.root, "ran.txt");
      await writePlugin(src, marker);

      const unasked = await h.run(["plugin", "install", src]);
      expect(unasked.code).toBe(EXIT.usage);
      expect(unasked.stdout).toContain("acme@direct 1.0.0");
      expect(unasked.stdout).toContain("Hook");
      expect(unasked.stderr).toContain("--yes");
      expect(await exists(path.join(h.dawgHome, "plugins", "installed_plugins.json"))).toBe(false);

      const installed = await h.run(["plugin", "install", src, "--yes"]);
      expect(installed.code).toBe(EXIT.ok);
      expect(installed.stdout).toContain("Installed acme@direct (scope: user).");
      expect(JSON.parse(await readFile(path.join(h.dawgHome, "settings.json"), "utf8"))).toEqual({
        enabledPlugins: { "acme@direct": true },
      });

      const list = await h.run(["plugin", "list", "--json"]);
      const listed = JSON.parse(list.stdout) as { plugins: { id: string; enabled: boolean }[] };
      expect(listed.plugins.map((p) => [p.id, p.enabled])).toEqual([["acme@direct", true]]);

      // A -p session gets the plugin: its hook runs with its root in the environment.
      const turn = await h.run(["-p", "hi", "--endpoint", h.mock.baseUrl]);
      expect(turn.code).toBe(EXIT.ok);
      expect(await readFile(marker, "utf8")).toBe(
        path.join(h.dawgHome, "plugins", "cache", "direct", "acme", "1.0.0"),
      );
      expect(await exists(path.join(h.home, ".claude"))).toBe(false);
    },
    MANY_RUNS,
  );

  it(
    "turns a plugin off and on, and uninstalls it",
    async () => {
      h = await startHarness();
      const src = path.join(h.root, "src", "acme");
      await writePlugin(src, path.join(h.root, "ran.txt"));
      expect((await h.run(["plugin", "install", src, "-y"])).code).toBe(EXIT.ok);

      const off = await h.run(["plugin", "disable", "acme"]);
      expect(off.stdout).toContain("acme@direct is off");
      expect((await h.run(["plugin", "list"])).stdout).toContain("acme@direct 1.0.0 (user): off");
      expect((await h.run(["plugin", "enable", "acme@direct"])).code).toBe(EXIT.ok);
      expect((await h.run(["plugin", "disable", "--all"])).stdout).toContain(
        "Turned off acme@direct.",
      );

      const removed = await h.run(["plugin", "uninstall", "acme"]);
      expect(removed.stdout).toContain("Uninstalled acme@direct (scope: user).");
      expect((await h.run(["plugin", "list"])).stdout).toContain("No plugins installed.");
      const again = await h.run(["plugin", "uninstall", "acme@direct"]);
      expect(again.code).toBe(EXIT.usage);
      expect(again.stderr).toContain("not installed");
      expect(await exists(path.join(h.home, ".claude"))).toBe(false);
    },
    MANY_RUNS,
  );
});

describe("dawg plugin: folders and marketplaces", () => {
  it("validates plugin and marketplace folders", async () => {
    h = await startHarness();
    const good = path.join(h.root, "good");
    await writePlugin(good, path.join(h.root, "m.txt"));
    const valid = await h.run(["plugin", "validate", good]);
    expect(valid.code).toBe(EXIT.ok);
    expect(valid.stdout).toContain("Valid.");

    const bad = path.join(h.root, "bad");
    await put(path.join(bad, ".claude-plugin", "plugin.json"), json({ name: "has space" }));
    const invalid = await h.run(["plugin", "validate", bad]);
    expect(invalid.code).toBe(EXIT.error);
    expect(invalid.stderr).toContain("Invalid:");

    const market = path.join(h.root, "market");
    await put(
      path.join(market, ".claude-plugin", "marketplace.json"),
      json({
        name: "acme-tools",
        owner: { name: "Acme" },
        plugins: [{ name: "lint", source: "./lint" }],
      }),
    );
    const marketplace = await h.run(["plugin", "validate", market]);
    expect(marketplace.code).toBe(EXIT.ok);
    expect(marketplace.stdout).toContain("Marketplace acme-tools: 1 plugins.");
  });

  it(
    "adds a marketplace kept in a folder, installs from it by name, and removes it",
    async () => {
      h = await startHarness();
      const market = path.join(h.root, "market");
      await put(
        path.join(market, ".claude-plugin", "marketplace.json"),
        json({
          name: "acme-tools",
          owner: { name: "Acme" },
          plugins: [{ name: "lint", source: "./plugins/lint", description: "Lints" }],
        }),
      );
      await writePlugin(path.join(market, "plugins", "lint"), path.join(h.root, "m.txt"), "lint");
      const added = await h.run(["plugin", "marketplace", "add", market]);
      expect(added.code).toBe(EXIT.ok);
      expect(added.stdout).toContain("Added marketplace acme-tools.");
      expect((await h.run(["plugin", "marketplace", "list"])).stdout).toContain("acme-tools");
      expect((await h.run(["plugin", "marketplace", "browse", "acme-tools"])).stdout).toContain(
        "lint@acme-tools: Lints",
      );
      const installed = await h.run([
        "plugin",
        "install",
        "lint@acme-tools",
        "-y",
        "-s",
        "project",
      ]);
      expect(installed.stdout).toContain("Installed lint@acme-tools (scope: project).");
      expect(
        JSON.parse(await readFile(path.join(h.project, ".dawg", "settings.json"), "utf8")),
      ).toEqual({ enabledPlugins: { "lint@acme-tools": true } });
      const removed = await h.run(["plugin", "marketplace", "remove", "acme-tools"]);
      expect(removed.stdout).toContain("Uninstalled its plugins: lint@acme-tools.");
      expect((await h.run(["plugin", "marketplace", "list"])).stdout).toContain(
        "No marketplaces configured.",
      );
    },
    MANY_RUNS,
  );

  it(
    "offers a project's inline catalogue with its file, and the command it prints adds it",
    async () => {
      h = await startHarness();
      const declared = path.join(h.project, ".dawg", "settings.json");
      await put(
        declared,
        json({
          extraKnownMarketplaces: {
            partner: {
              source: {
                source: "settings",
                name: "partner",
                plugins: [{ name: "helper", source: { source: "npm", package: "partner-helper" } }],
              },
            },
          },
        }),
      );
      const { stdout } = await h.run(["plugin", "list"]);
      const offer = /^- Marketplace partner \(from (.+)\): dawg (.+)$/m.exec(stdout);
      expect(offer?.[1]).toMatch(/\.dawg\/settings\.json$/);
      const added = await h.run((offer?.[2] ?? "").split(" "));
      expect(added.stdout).toContain("Added marketplace partner.");
      expect((await h.run(["plugin", "marketplace", "browse", "partner"])).stdout).toContain(
        "helper@partner",
      );
    },
    MANY_RUNS,
  );
});
