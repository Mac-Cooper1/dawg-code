/**
 * Phase 6, milestone 2: a session store of one folder, as a dawg's chats have: the same records,
 * lock, index and side files as a project's, in a folder that is the sessions' own.
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SessionStore } from "./store.ts";

let root: string;
let folder: string;
const dawg = { id: "d-00000001", kind: "chat" };
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-folder-"));
  folder = path.join(root, "dawgs", dawg.id, "chats");
});
afterEach(() => rm(root, { recursive: true, force: true }));

it("keeps its sessions there, whatever folder they work in", async () => {
  const store = new SessionStore({ root, folder, durability: "none" });
  const one = await store.create({ cwd: "/work/a", title: "One", dawg });
  const two = await store.create({ cwd: "/work/b" });
  const { sessionId } = one;
  expect(await store.paths("/anywhere", sessionId)).toEqual({
    file: path.join(folder, `${sessionId}.jsonl`),
    dir: path.join(folder, sessionId),
    toolResults: path.join(folder, sessionId, "tool-results"),
    lock: path.join(folder, `${sessionId}.lock`),
  });
  await one.saveOutput("big.txt", "output");
  await expect(store.open("/anywhere", sessionId)).rejects.toThrow("already open");
  await one.close();
  const fork = await store.fork("/anywhere", sessionId);
  const listed = await store.list("/anywhere");
  expect(listed.map(({ id, cwd }) => [id, cwd]).sort()).toEqual(
    [
      [sessionId, "/work/a"],
      [two.sessionId, "/work/b"],
      [fork, "/work/a"],
    ].sort(),
  );
  // Whose it is goes with a copy, and no session gets it that has none.
  const whose = Object.fromEntries(listed.map(({ id, dawg }) => [id, dawg]));
  expect(whose).toEqual({ [sessionId]: dawg, [fork]: dawg, [two.sessionId]: undefined });
  const meta = async (id: string) =>
    JSON.parse((await readFile(path.join(folder, `${id}.jsonl`), "utf8")).split("\n")[0] ?? "");
  expect((await meta(fork)).dawg).toEqual(dawg);
  expect(Object.keys(await meta(two.sessionId))).not.toContain("dawg");

  await two.close();
  // Its files stay for the fork, and go with it.
  expect(await store.delete("/anywhere", sessionId)).toMatchObject({ keptToolResults: true });
  await store.delete("/anywhere", fork);
  await store.delete("/anywhere", two.sessionId);
  expect(await readdir(folder)).toEqual(["index.json"]);
  expect(await readdir(root)).toEqual(["dawgs"]);
});
