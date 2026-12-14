/**
 * Plugins and marketplaces in the mock engine (plugins.ts), through the protocol as a window sees
 * it: a preview installs nothing, install takes exactly a kept preview, Claude Code's installs and
 * marketplaces are never changed, and the person's switch and approval stick.
 */
import { ErrorCodes } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, HOME, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

const TALLY = `${HOME}/code/tally`;

describe("installing a plugin", () => {
  it("previews without installing, then installs that preview once", async () => {
    h = harness();
    const peer = await h.connect();
    const before = await peer.request("plugins.list", { projectDir: TALLY });
    expect(before.plugins.map((p) => [p.id, p.installedBy, p.consent])).toEqual([
      ["formatter@acme", "dawg", "approved"],
      ["reviewer@team-tools", "claude", "needs-approval"],
    ]);
    expect(before.offers).toEqual([
      expect.objectContaining({ kind: "plugin", name: "linter@acme" }),
    ]);

    const preview = await peer.request("plugins.preview", {
      projectDir: TALLY,
      source: "linter@acme",
    });
    expect(preview).toMatchObject({ id: "linter@acme", installedIn: [] });
    expect(preview.components.some((c) => c.code)).toBe(true);
    const still = await peer.request("plugins.list", { projectDir: TALLY });
    expect(still.plugins).toHaveLength(2);

    const done = await peer.request("plugins.install", {
      projectDir: TALLY,
      previewId: preview.previewId,
      scope: "project",
    });
    expect(done.settingsPath).toBe(`${TALLY}/.dawg/settings.json`);
    expect(done.plugin).toMatchObject({ scope: "project", enabled: true, consent: "approved" });
    const again = await peer.failure("plugins.install", {
      projectDir: TALLY,
      previewId: preview.previewId,
      scope: "project",
    });
    expect(again.code).toBe(ErrorCodes.InvalidState);

    const after = await peer.request("plugins.list", { projectDir: TALLY });
    expect(after.plugins.map((p) => p.id)).toContain("linter@acme");
    expect(after.offers).toEqual([]);
    // A project's install does not follow the person to another project.
    const elsewhere = await peer.request("plugins.list", { projectDir: `${HOME}/code/notes-cli` });
    expect(elsewhere.plugins.map((p) => p.id)).not.toContain("linter@acme");
  });

  it("says why a marketplace entry cannot be fetched", async () => {
    h = harness();
    const peer = await h.connect();
    const browsed = await peer.request("plugins.marketplaceBrowse", {
      projectDir: TALLY,
      name: "acme",
    });
    const bundle = browsed.entries.find((entry) => entry.name === "bundle");
    expect(bundle).toMatchObject({ fetchable: false });
    const refused = await peer.failure("plugins.preview", {
      projectDir: TALLY,
      source: "bundle@acme",
    });
    expect(refused.message).toBe(bundle?.reason);

    // An entry picked from a list is looked up by name, whatever `source` says.
    const picked = await peer.request("plugins.preview", {
      projectDir: TALLY,
      source: "./not-read",
      entry: { marketplace: "acme", name: "linter" },
    });
    expect(picked).toMatchObject({ id: "linter@acme", marketplace: "acme" });
  });
});

describe("an installed plugin", () => {
  it("updates once, then says it is current", async () => {
    h = harness();
    const peer = await h.connect();
    const first = await peer.request("plugins.update", { projectDir: null, id: "formatter@acme" });
    expect(first).toMatchObject({ from: "1.2.0", to: "1.3.0", changed: true });
    const second = await peer.request("plugins.update", { projectDir: null, id: "formatter@acme" });
    expect(second).toMatchObject({ from: "1.3.0", to: "1.3.0", changed: false });
  });

  it("never changes Claude Code's install, but takes the person's switch and approval", async () => {
    h = harness();
    const peer = await h.connect();
    const id = "reviewer@team-tools";
    const update = await peer.failure("plugins.update", { projectDir: TALLY, id });
    expect(update.code).toBe(ErrorCodes.InvalidState);
    const remove = await peer.failure("plugins.remove", { projectDir: TALLY, id });
    expect(remove.code).toBe(ErrorCodes.InvalidState);

    const off = await peer.request("plugins.setEnabled", {
      projectDir: TALLY,
      id,
      enabled: false,
      scope: "local",
    });
    expect(off).toMatchObject({
      path: `${TALLY}/.dawg/settings.local.json`,
      plugin: { enabled: false },
    });

    const listed = await peer.request("plugins.list", { projectDir: TALLY });
    const hash = listed.plugins.find((p) => p.id === id)?.codeHash as string;
    const stale = await peer.failure("plugins.approve", { projectDir: TALLY, id, hash: "old" });
    expect(stale.code).toBe(ErrorCodes.InvalidState);
    const approved = await peer.request("plugins.approve", { projectDir: TALLY, id, hash });
    expect(approved.plugin.consent).toBe("approved");
  });

  it("removes one of dawg's installs", async () => {
    h = harness();
    const peer = await h.connect();
    const removed = await peer.request("plugins.remove", {
      projectDir: null,
      id: "formatter@acme",
    });
    expect(removed).toEqual({ scope: "user" });
    const listed = await peer.request("plugins.list", { projectDir: null });
    expect(listed.plugins.map((p) => p.id)).not.toContain("formatter@acme");
  });
});

describe("marketplaces", () => {
  it("adds, updates and removes dawg's, and leaves Claude Code's alone", async () => {
    h = harness();
    const peer = await h.connect();
    const added = await peer.request("plugins.marketplaceAdd", {
      projectDir: TALLY,
      source: "someone/tools",
    });
    expect(added.marketplace).toMatchObject({ name: "tools", addedBy: "dawg" });
    const twice = await peer.failure("plugins.marketplaceAdd", {
      projectDir: TALLY,
      source: "someone/tools",
    });
    expect(twice.code).toBe(ErrorCodes.InvalidState);

    const all = await peer.request("plugins.marketplaceUpdate", { name: null });
    expect(all.updated.map((m) => m.name).sort()).toEqual(["acme", "tools"]);
    const theirs = await peer.failure("plugins.marketplaceUpdate", { name: "team-tools" });
    expect(theirs.code).toBe(ErrorCodes.InvalidState);
    const removeTheirs = await peer.failure("plugins.marketplaceRemove", { name: "team-tools" });
    expect(removeTheirs.code).toBe(ErrorCodes.InvalidState);

    const removed = await peer.request("plugins.marketplaceRemove", { name: "acme" });
    expect(removed.removedPlugins).toEqual(["formatter@acme"]);
    const listed = await peer.request("plugins.list", { projectDir: null });
    expect(listed.marketplaces.map((m) => m.name).sort()).toEqual(["team-tools", "tools"]);
  });
});

describe("a plugin's values (round 9)", () => {
  it("asks for deploy's values, keeps a sensitive one as set only, and checks them", async () => {
    h = harness();
    const peer = await h.connect();
    const preview = await peer.request("plugins.preview", {
      projectDir: TALLY,
      source: "deploy@acme",
    });
    expect(preview).toMatchObject({
      defaultEnabled: false,
      config: { options: 3, missing: ["Region", "API token"] },
      commands: ["deploy-cli"],
    });
    expect(preview.dependencies?.[0]).toMatchObject({ id: "formatter@acme", satisfied: true });
    await peer.request("plugins.install", {
      projectDir: TALLY,
      previewId: preview.previewId,
      scope: "user",
    });
    const before = await peer.request("plugins.config", { projectDir: TALLY, id: "deploy@acme" });
    expect(before.config.groups[0]?.missing).toEqual(["region", "token"]);

    const refused = await peer.failure("plugins.configure", {
      projectDir: TALLY,
      id: "deploy@acme",
      values: { region: "mars" },
    });
    expect(refused.code).toBe(ErrorCodes.InvalidParams);
    const token = ["made", "up"].join("-");
    const saved = await peer.request("plugins.configure", {
      projectDir: TALLY,
      id: "deploy@acme",
      values: { region: "eu", token },
    });
    expect(saved.config.groups[0]?.missing).toEqual([]);
    expect(JSON.stringify(saved)).not.toContain(token);
    const listed = await peer.request("plugins.list", { projectDir: TALLY });
    expect(listed.plugins.find((p) => p.id === "deploy@acme")?.config?.missing).toEqual([]);
  });
});
