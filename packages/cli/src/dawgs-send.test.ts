/**
 * Phase 6, milestone 12: `dawg dawgs send`, through the real command: a message left in a dawg's
 * inbox, as a file the app's runner makes a run of. No engine starts.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DawgStore, SEND_HELP } from "@dawg/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { EXIT } from "./exit-codes.ts";

let h: Harness;
afterEach(() => h?.close());
vi.setConfig({ testTimeout: 180_000 });

async function start() {
  h = await startHarness();
  const store = new DawgStore({ dataRoot: h.dawgHome });
  const { record } = await store.create({ name: "Rex", role: "Researcher", description: "Finds." });
  const inbox = path.join(h.dawgHome, "dawgs", record.id, "inbox");
  const messages = async () =>
    (await readdir(inbox).catch(() => [] as string[])).filter((name) => name.endsWith(".json"));
  return { store, id: record.id, inbox, messages };
}

describe("dawg dawgs send", () => {
  it("leaves the message in the dawg's inbox, and says where the report will be", async () => {
    const { inbox, messages } = await start();
    const out = await h.run(["dawgs", "send", "@rex", "Check", "the", "dependencies."]);
    expect(out.code, out.stderr).toBe(EXIT.ok);
    expect(out.stdout).toMatch(/^Left a message for Rex \(@rex\), as r-[0-9a-z]{12}\./);
    expect(out.stdout).toContain("its report is in Rex's activity");
    const [file] = await messages();
    const left = JSON.parse(await readFile(path.join(inbox, file as string), "utf8"));
    expect(left).toMatchObject({
      v: 1,
      message: "Check the dependencies.",
      run: { cause: "send", from: null },
    });
  });

  it("reads the message from standard input, and prints the run as JSON", async () => {
    const { id, messages } = await start();
    const out = await h.run(["dawgs", "send", "rex", "-", "--json"], { stdin: "From a pipe.\n" });
    expect(out.code, out.stderr).toBe(EXIT.ok);
    const { run } = JSON.parse(out.stdout);
    expect(run).toMatchObject({ dawgId: id, status: "queued", asked: "From a pipe." });
    expect(await messages()).toHaveLength(1);
  });

  it("says when the dawg is paused, and refuses what is missing or unknown", async () => {
    const { store, id, messages } = await start();
    await store.update(id, { paused: true });
    const paused = await h.run(["dawgs", "send", "rex", "Later."]);
    expect(paused.stdout).toContain("Rex is paused: it runs once you resume it.");
    for (const args of [["rex"], ["nobody", "Hi."], ["rex", "--wait", "Hi."], ["rex", "   "]]) {
      const out = await h.run(["dawgs", "send", ...args]);
      expect(out.code, args.join(" ")).toBe(EXIT.usage);
    }
    expect(await messages()).toHaveLength(1);
    const help = await h.run(["dawgs", "send", "--help"]);
    expect(help.stdout).toBe(SEND_HELP);
  });
});
