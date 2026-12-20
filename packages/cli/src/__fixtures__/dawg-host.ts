/**
 * A dawg-code that runs the dawgs' work with nobody there, as the app's engine host does (Phase 6,
 * milestone 19's tests): an engine with its runner started, in a process of its own, on the data
 * root and the model its environment names, holding `dawgs/host.lock` as the app.
 *
 *   node dawg-host.ts <endpoint> <how long an ask waits, in ms> [battery]
 *
 * With "battery" it holds back what would start by itself, as the app does on battery.
 *
 * It prints "hosting" once it looks at the inboxes. SIGTERM closes it as quitting the app does.
 */
import { createEngine } from "@dawg/engine";
import { parseArgs } from "../args.ts";
import { resolvePaths } from "../engine.ts";
import type { Io } from "../io.ts";
import { startModels } from "../start.ts";

const [, , endpoint = "", askMs = "60000", battery] = process.argv;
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
  dawgRuns: { lookMs: 50, host: "app" },
});
engine.runner.holdForBattery(battery === "battery");
engine.runner.start();
const took = await engine.runner.hostLock.take();
if (!took.taken) throw new Error("Another process hosts.");
process.stdout.write("hosting\n");
// Held open until it is told to close.
const open = setInterval(() => {}, 1000);
await new Promise<void>((resolve) => process.once("SIGTERM", resolve));
await engine.close();
await models.close();
clearInterval(open);
process.exit(0);
