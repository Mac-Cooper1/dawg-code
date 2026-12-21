/**
 * Runs the dawgs' work with nobody there, as a person would from a terminal, until a number of runs
 * have ended: `host.ts <runs>`. It starts `dawg dawgs host`, waits for that many of its lines that
 * say a run ended, then presses Ctrl-C. The runner's time limit for the task is the only one.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const runs = Number(process.argv[2] ?? "1");
const { DAWG_EVAL_CLI: cli = "", DAWG_EVAL_MODEL: model = "" } = process.env;
const host = spawn(process.execPath, [cli, "dawgs", "host", "--model", model], {
  stdio: ["ignore", "pipe", "inherit"],
});
let ended = 0;
createInterface({ input: host.stdout }).on("line", (line) => {
  console.log(line);
  // "09:00  Moose: finished, its job Morning check"; a run's first line says "started".
  if (!/^\d\d:\d\d {2}/.test(line) || line.includes(": started, ")) return;
  ended += 1;
  if (ended === runs) host.kill("SIGINT");
});
host.once("exit", (code) => {
  process.exitCode = ended >= runs ? 0 : (code ?? 1);
});
