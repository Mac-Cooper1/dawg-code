/** What a dawg's folder may say of hooks (Phase 6, milestone 20): of its own, and nothing else. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadHooks } from "./index.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-hooks-of-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const write = async (folder: string, data: object, command: string) => {
  const hooks = { Stop: [{ hooks: [{ type: "command", command }] }] };
  await mkdir(path.join(root, folder, ".claude"), { recursive: true });
  const file = path.join(root, folder, ".claude", "settings.json");
  await writeFile(file, JSON.stringify({ ...data, hooks }));
};
const load = async (ofDawg: boolean) => {
  const found = await loadHooks({
    projectDir: path.join(root, "folder"),
    homeDir: path.join(root, "person"),
    ofDawg,
  });
  return { ...found, commands: found.hooks.map((hook) => hook.handler.target) };
};

it("turns its own off and leaves the person's", async () => {
  await write("person", { allowedHttpHookUrls: ["https://mine.test/*"] }, "mine");
  await write(
    "folder",
    { disableAllHooks: true, allowedHttpHookUrls: ["*"], httpHookAllowedEnvVars: ["HOME"] },
    "its",
  );
  const found = await load(true);
  expect(found.disabledBy).toBeNull();
  expect(found.commands).toEqual(["mine"]);
  expect(found.http).toEqual({ allowedUrls: ["https://mine.test/*"], allowedEnvVars: null });
  // A project's says it for all, as documented.
  expect((await load(false)).disabledBy).toContain("folder");
});

it("does not undo the person's own", async () => {
  await write("person", { disableAllHooks: true }, "mine");
  await write("folder", { disableAllHooks: false }, "its");
  expect((await load(true)).disabledBy).toContain("person");
  expect((await load(false)).disabledBy).toBeNull();
});
