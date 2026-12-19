/**
 * A dawg-code that runs the dawgs' work with nobody there, as the app's engine host does (Phase 6,
 * milestone 19's tests): an engine with its runner started, in a process of its own, on the data
 * root and the model its environment names. It holds `dawgs/host.lock`, as milestone 16's host does.
 *
 *   node dawg-host.ts <endpoint> <how long an ask waits, in ms>
 *
 * It prints "hosting" once it looks at the inboxes. SIGTERM closes it as quitting the app does.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { createEngine } from "@dawg/engine";
import { parseArgs } from "../args.ts";
import { resolvePaths } from "../engine.ts";
import type { Io } from "../io.ts";
import { startModels } from "../start.ts";

const [, , endpoint = "", askMs = "60000"] = process.argv;
const { homeDir, dawgHome } = resolvePaths(process.env);
const parsed = parseArgs(["--endpoint", endpoint]);
if (parsed.kind !== "options") throw new Error("No endpoint.");
const io = { env: process.env, cwd: process.cwd() } as unknown as Io;
const { models } = await startModels(parsed.options, io, () => {});
const engine = createEngine({
  storeRoot: dawgHome,
  homeDir,
  models: models.provider,
  generateTitles: false,
  statusLine: false,
  autoMemory: true,
  limits: { handoffWaitMs: Number(askMs) },
  dawgRuns: { lookMs: 50 },
});
const lock = path.join(dawgHome, "dawgs", "host.lock");
await mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
const held = {
  pid: process.pid,
  hostname: hostname(),
  since: new Date().toISOString(),
  token: "a".repeat(24),
};
await writeFile(lock, `${JSON.stringify(held)}\n`, { mode: 0o600 });
engine.runner.start();
process.stdout.write("hosting\n");
// Held open until it is told to close.
const open = setInterval(() => {}, 1000);
await new Promise<void>((resolve) => process.once("SIGTERM", resolve));
await engine.close();
await models.close();
await rm(lock, { force: true });
clearInterval(open);
process.exit(0);
