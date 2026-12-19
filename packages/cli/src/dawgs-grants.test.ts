/**
 * Phase 6, milestone 3: `dawg dawgs grant` and `revoke`, through the real command: what a dawg may
 * touch beside its own folder, given and taken back by the person, refused with the reason, and
 * listed. The checks themselves are the engine's (dawgs/grants.ts, tested there).
 */
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { DawgStore, GRANT_HELP } from "@dawg/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { EXIT } from "./exit-codes.ts";

let h: Harness;
afterEach(() => h?.close());
// Each case starts the command several times, which takes a while on a busy machine.
vi.setConfig({ testTimeout: 180_000 });

async function start() {
  h = await startHarness();
  const store = new DawgStore({ dataRoot: h.dawgHome });
  const { record } = await store.create({ name: "Rex", role: "Researcher", description: "Finds." });
  const grants = async () => (await store.get(record.id)).record;
  return { grants };
}

describe("dawg dawgs grant and revoke", () => {
  it("gives and takes back a folder, by its real path, for reading or writing", async () => {
    const { grants } = await start();
    await mkdir(path.join(h.project, "papers"));
    const papers = await realpath(path.join(h.project, "papers"));
    // Milestone 19: a folder's name is written out, wherever it is listed.
    const odd = "odd\u001b[31m \u202Ename";
    await mkdir(path.join(h.project, odd));
    const given = await h.run(["dawgs", "grant", "rex", "--folder", odd]);
    expect(given.code, given.stderr).toBe(EXIT.ok);
    expect(given.stdout).toContain("odd\\u{1b}[31m \\u{202e}name");
    const asJson = await h.run(["dawgs", "revoke", "rex", "--folder", odd, "--json"]);
    expect(given.stdout + asJson.stdout).not.toMatch(/\p{Cf}|(?!\n)\p{Cc}/u);
    // A path is taken from the folder the command runs in.
    const read = await h.run(["dawgs", "grant", "rex", "--folder", "papers"]);
    expect(read.code, read.stderr).toBe(EXIT.ok);
    expect(read.stdout).toContain(`Rex can now read files in ${papers}.`);
    expect(read.stdout).toContain(`folder  ${papers}  (read)`);
    const write = await h.run(["dawgs", "grant", "@rex", "--folder", papers, "--write"]);
    expect(write.stdout).toContain("read and change files");
    expect(write.stdout).toContain("judged by its mode and rules");
    expect((await grants()).grants.folders).toEqual([{ path: papers, access: "write" }]);
    const again = await h.run(["dawgs", "grant", "rex", "--folder", papers]);
    expect(again.stdout).toContain("Nothing changed");
    await h.run(["dawgs", "revoke", "rex", "--folder", papers, "--write"]);
    expect((await grants()).grants.folders).toEqual([{ path: papers, access: "read" }]);
    const taken = await h.run(["dawgs", "revoke", "rex", "--folder", papers]);
    expect(taken.stdout).toContain("Taken back.");
    expect((await grants()).grants.folders).toEqual([]);
  });

  it("refuses a whole home folder, the data folder and what holds credentials, saying why", async () => {
    const { grants } = await start();
    await mkdir(path.join(h.home, ".ssh"));
    for (const [folder, why] of [
      [h.home, "whole home folder"],
      [h.dawgHome, "data folder"],
      [path.join(h.home, ".ssh"), "keeps credentials"],
      ["/", "whole disk"],
    ] as const) {
      const out = await h.run(["dawgs", "grant", "rex", "--folder", folder]);
      expect(out.code, folder).toBe(EXIT.usage);
      expect(out.stderr).toContain(why);
    }
    expect((await grants()).grants.folders).toEqual([]);
  });

  it("gives a host by its name, never an address or a private name", async () => {
    const { grants } = await start();
    const out = await h.run(["dawgs", "grant", "rex", "--host", "ArXiv.org."]);
    expect(out.code).toBe(EXIT.ok);
    expect(out.stdout).toContain("Rex's commands can now reach arxiv.org");
    for (const host of ["127.0.0.1", "nas.local"]) {
      const refused = await h.run(["dawgs", "grant", "rex", "--host", host]);
      expect(refused.code, host).toBe(EXIT.usage);
    }
    expect((await grants()).grants.hosts).toEqual(["arxiv.org"]);
  });

  it("gives one of the person's MCP servers, and says it runs as them", async () => {
    const { grants } = await start();
    const missing = await h.run(["dawgs", "grant", "rex", "--mcp", "zotero"]);
    expect(missing.code).toBe(EXIT.usage);
    expect(missing.stderr).toContain("no MCP server called zotero");
    await writeFile(
      path.join(h.dawgHome, "mcp.json"),
      JSON.stringify({ mcpServers: { zotero: { command: "zotero-mcp" } } }),
    );
    const out = await h.run(["dawgs", "grant", "rex", "--mcp", "zotero"]);
    expect(out.code).toBe(EXIT.ok);
    expect(out.stdout).toContain("zotero runs outside the sandbox, as you, with your own access");
    expect((await grants()).mcp).toEqual(["zotero"]);
  });

  it("lets a dawg hand work to a teammate, or to every one, and takes it back (milestone 6)", async () => {
    const { grants } = await start();
    const store = new DawgStore({ dataRoot: h.dawgHome });
    const scout = (await store.create({ name: "Scout", role: "Researcher", description: "Finds." }))
      .record.id;
    const out = await h.run(["dawgs", "grant", "rex", "--dawg", "@scout"]);
    expect(out.code, out.stderr).toBe(EXIT.ok);
    expect(out.stdout).toContain("Rex can now hand work to Scout without asking you.");
    expect(out.stdout).toContain("dawg    @scout");
    expect((await grants()).grants.dawgs).toEqual([scout]);
    // Not to itself, nor to a dawg there is not.
    const self = await h.run(["dawgs", "grant", "rex", "--dawg", "rex"]);
    expect(self.code).toBe(EXIT.usage);
    expect(self.stderr).toContain("does not hand work to itself");
    expect((await h.run(["dawgs", "grant", "rex", "--dawg", "nobody"])).code).not.toBe(EXIT.ok);
    const every = await h.run(["dawgs", "grant", "rex", "--dawg", "all"]);
    expect(every.stdout).toContain("Rex can now hand work to every other dawg without asking you.");
    expect((await grants()).grants.dawgs).toBe("all");
    // One cannot be taken back from every one: that goes whole.
    const one = await h.run(["dawgs", "revoke", "rex", "--dawg", "scout"]);
    expect(one.code).toBe(EXIT.usage);
    expect(one.stderr).toContain("Take that back whole");
    await h.run(["dawgs", "revoke", "rex", "--dawg", "all"]);
    expect((await grants()).grants.dawgs).toEqual([]);
    // Only Rex's record changed.
    expect((await store.get(scout)).record.grants.dawgs).toEqual([]);
  });

  it("lists the grants, as text or JSON, and says what is wrong with how it was asked", async () => {
    await start();
    const none = await h.run(["dawgs", "grant", "rex"]);
    expect(none.stdout).toContain("Rex has no grants: it works in its own folder and asks");
    await h.run(["dawgs", "grant", "rex", "--host", "arxiv.org"]);
    const json = await h.run(["dawgs", "grant", "rex", "--json"]);
    expect(JSON.parse(json.stdout)).toEqual({
      folders: [],
      hosts: ["arxiv.org"],
      mcp: [],
      dawgs: [],
    });
    const help = await h.run(["dawgs", "grant", "--help"]);
    expect(help.stdout).toBe(GRANT_HELP);
    expect(help.stdout).not.toMatch(/agent|bot(?!h\b|tom|tle|her)/i);
    for (const args of [
      ["grant", "rex", "--host", "a.com", "--mcp", "x"],
      ["grant", "rex", "--write"],
      ["revoke", "rex"],
      ["grant", "nobody", "--host", "a.com"],
    ]) {
      const out = await h.run(["dawgs", ...args]);
      expect(out.code, args.join(" ")).toBe(EXIT.usage);
      expect(out.stderr).toMatch(/^dawg dawgs (grant|revoke): /);
    }
  });
});
