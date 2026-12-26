/**
 * A new session's start read before its first message, with `--model-file`: the runtime, the saved
 * starts and the terminal as they are, over a stand-in llama-server.
 */
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { type Harness, startHarness, until } from "./__fixtures__/harness.ts";
import { closeTerminals, terminal } from "./__fixtures__/terminal.ts";
import { EXIT } from "./exit-codes.ts";
import { sessionLineRows, stripAnsi } from "./status-line.ts";

/**
 * Answers a start sent alone once there is a file `go` beside its script, and anything else at
 * once. It notes each request in `asked`: how many messages, and whether its reader left.
 */
const FAKE_SERVER = `
import { createServer } from "node:http";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const argv = process.argv.slice(2);
const value = (flag) => argv[argv.indexOf(flag) + 1];
const beside = (name) => join(import.meta.dirname, name);
const note = (line) => appendFileSync(beside("asked"), line + "\\n");
const json = (res, body) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (req.url === "/health") return json(res, { status: "ok" });
  if (req.url === "/props") return json(res, {
    default_generation_settings: { n_ctx: 32768 }, total_slots: 2, model_path: value("-m"),
    chat_template: "t", build_info: "b1",
  });
  if (req.url === "/v1/models") return json(res, { data: [{ id: value("--alias"), meta: { n_ctx: 32768 } }] });
  if (req.url === "/slots") return json(res, []);
  if (req.url === "/slots/0?action=save") {
    note("save");
    writeFileSync(join(value("--slot-save-path"), JSON.parse(body).filename), "slot");
    return json(res, { n_saved: 10, n_written: 4 });
  }
  if (req.url !== "/v1/chat/completions") { res.statusCode = 404; return json(res, {}); }
  const asked = JSON.parse(body);
  const alone = asked.max_tokens === 1;
  note(alone ? "start" : asked.id_slot === 0 ? "turn" : "side");
  const answer = () => json(res, {
    id: "c", object: "chat.completion", created: 1, model: "m",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: alone ? "x" : "Hello there." } }],
    usage: { prompt_tokens: 9000, completion_tokens: 1, total_tokens: 9001 },
  });
  if (!alone) return answer();
  const look = setInterval(() => { if (existsSync(beside("go"))) { clearInterval(look); answer(); } }, 5);
  res.on("close", () => { clearInterval(look); if (!res.writableEnded) note("left"); });
}).listen(Number(value("--port")), value("--host"));
process.on("SIGTERM", () => process.exit(0));
`;

const LINE = "(Reading its instructions, so the first reply comes sooner.)";

let h: Harness | null = null;
afterEach(async () => {
  await closeTerminals();
  await h?.close();
  h = null;
});

async function start() {
  h = await startHarness();
  const dir = path.join(h.root, "runtime");
  const model = path.join(dir, "tiny.gguf");
  const binary = path.join(dir, "llama-server");
  await mkdir(dir);
  await writeFile(path.join(dir, "server.mjs"), FAKE_SERVER);
  await writeFile(
    binary,
    `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "server.mjs")}" "$@"\n`,
  );
  await chmod(binary, 0o755);
  await writeFile(model, "GGUF");
  h.env.DAWG_RUNTIME_BIN = binary;
  h.env.HF_HOME = path.join(h.home, "hf");
  const asked = async () =>
    (await readFile(path.join(dir, "asked"), "utf8").catch(() => ""))
      .split("\n")
      .filter((line) => line !== "" && line !== "side");
  const terminalOf = terminal(h, [], ["--model-file", model]);
  return { terminal: terminalOf, asked, go: () => writeFile(path.join(dir, "go"), "") };
}

it("reads the start while the prompt waits, says so quietly, and the first message finds it", async () => {
  const s = await start();
  await s.terminal.waitFor(LINE);
  expect(await s.asked()).toEqual(["start"]);
  await s.go();
  // The line above the prompt goes with the read: the prompt is drawn again without it.
  const before = s.terminal.plain().lastIndexOf(LINE);
  await until(
    () =>
      s.terminal
        .plain()
        .slice(before + LINE.length)
        .split("> ").length > 2,
    "prompt",
  );
  expect(await s.asked()).toEqual(["start", "save"]);
  s.terminal.type("hello\n");
  await s.terminal.waitFor("Hello there.");
  expect(await s.asked()).toEqual(["start", "save", "turn"]);
  s.terminal.end();
  expect(await s.terminal.exited).toBe(EXIT.ok);
}, 60_000);

it("a message sent meanwhile waits for the read, which is not done twice", async () => {
  const s = await start();
  await s.terminal.waitFor(LINE);
  s.terminal.type("hello\n");
  await vi.waitFor(
    async () => {
      const events = (await h?.allFiles())?.filter((f) => f.path.endsWith("events.jsonl")) ?? [];
      expect(events.some((f) => f.content.includes("turn.started"))).toBe(true);
    },
    { timeout: 15_000 },
  );
  expect(await s.asked()).toEqual(["start"]);
  await s.go();
  await s.terminal.waitFor("Hello there.");
  expect(await s.asked()).toEqual(["start", "save", "turn"]);
  s.terminal.end();
  expect(await s.terminal.exited).toBe(EXIT.ok);
}, 60_000);

it("leaving stops it", async () => {
  const s = await start();
  await s.terminal.waitFor(LINE);
  s.terminal.end();
  expect(await s.terminal.exited).toBe(EXIT.ok);
  expect(await s.asked()).toEqual(["start", "left"]);
}, 60_000);

it("the line is one dim row, cut to the width, and nothing when there is nothing to say", () => {
  expect(sessionLineRows(null, { columns: 80, colour: true })).toEqual([]);
  expect(sessionLineRows("Reading.", { columns: 80, colour: false })).toEqual(["(Reading.)"]);
  expect(sessionLineRows("Reading.", { columns: 80, colour: true })).toEqual([
    "\u001b[2m(Reading.)\u001b[0m",
  ]);
  const [cut] = sessionLineRows("Reading its start", { columns: 14, colour: false });
  expect(stripAnsi(cut ?? "")).toBe("(Reading …");
});
