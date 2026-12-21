/**
 * Another process that runs the dawgs' inboxes, as a second dawg-code would (Phase 6, milestone
 * 12): a whole engine with its runner started, on the same data root and the same scripted model.
 *
 *   node runner-process.ts <data root> <home> <endpoint as JSON> <ms>
 *
 * It works until no inbox has held a message for `ms`, then closes and prints "done". Milestone
 * 16: it takes the dawgs' host lock first, as a terminal's `dawg dawgs host`, and prints "hosting",
 * or "refused" when another process holds it (it then works only once it takes it over).
 */
import { readdir } from "node:fs/promises";
import path from "node:path";
import { createModelClient } from "../../model/index.ts";
import {
  fakeAssembler,
  fakeCompactor,
  fakeEstimator,
  fakeProfile,
} from "../../runtime/__fixtures__/fakes.ts";
import { Engine } from "../../runtime/engine.ts";
import { localDate } from "../../runtime/known.ts";

const [, , storeRoot = "", homeDir = "", endpoint = "{}", ms = "500"] = process.argv;
const client = createModelClient(JSON.parse(endpoint));
const engine = new Engine({
  storeRoot,
  homeDir,
  models: { connect: async () => ({ client }) },
  assembler: fakeAssembler,
  compactor: fakeCompactor(),
  estimator: fakeEstimator,
  profile: fakeProfile,
  generateTitles: false,
  durability: "none",
  subagents: false,
  pullRequests: false,
  capabilities: { permissionPrompts: true },
  dawgRuns: { lookMs: 10, host: "terminal" },
  environment: async (input) => ({
    cwd: input.cwd,
    additionalDirectories: [...input.additionalDirectories],
    platform: "darwin",
    osVersion: "macOS test",
    shell: "bash",
    date: localDate(input.now),
    git: null,
  }),
});
const took = await engine.runner.hostLock.take();
process.stdout.write(took.taken ? "hosting\n" : "refused\n");
engine.runner.start();

const dawgs = path.join(storeRoot, "dawgs");
async function waiting(): Promise<boolean> {
  for (const id of await readdir(dawgs).catch(() => [] as string[])) {
    const names = await readdir(path.join(dawgs, id, "inbox")).catch(() => [] as string[]);
    if (names.some((name) => /^\d{15}-r-/.test(name))) return true;
  }
  return false;
}

let quietSince = Date.now();
while (Date.now() - quietSince < Number(ms)) {
  if (await waiting()) quietSince = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 10));
}
await engine.close();
process.stdout.write("done\n");
