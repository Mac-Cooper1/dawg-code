/** `--model-file`: conversations get the runtime's saved starts, unless they are switched off. */
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { type ModelSetup, setupModels } from "./models.ts";

/** A stand-in llama-server that can save a slot: as much of one as this needs. */
const FAKE_SERVER = `
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const argv = process.argv.slice(2);
const value = (flag) => argv[argv.indexOf(flag) + 1];
const json = (res, body) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (req.url === "/health") return json(res, { status: "ok" });
  if (req.url === "/props") return json(res, {
    default_generation_settings: { n_ctx: 8192 }, total_slots: 2, model_path: value("-m"),
    chat_template: "t", build_info: "b1",
  });
  if (req.url === "/v1/models") return json(res, { data: [{ id: value("--alias"), meta: { n_ctx: 8192 } }] });
  if (req.url === "/slots/0?action=save") {
    writeFileSync(join(value("--slot-save-path"), JSON.parse(body).filename), "slot");
    return json(res, { n_saved: 10, n_written: 4 });
  }
  res.statusCode = 404;
  json(res, {});
}).listen(Number(value("--port")), value("--host"));
process.on("SIGTERM", () => process.exit(0));
`;

let dir: string | undefined;
let setup: ModelSetup | undefined;
afterEach(async () => {
  await setup?.close();
  setup = undefined;
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function connect(env: NodeJS.ProcessEnv) {
  dir = await mkdtemp(path.join(tmpdir(), "dawg-cli-starts-"));
  const script = path.join(dir, "server.mjs");
  const binary = path.join(dir, "llama-server");
  const model = path.join(dir, "tiny.gguf");
  await writeFile(script, FAKE_SERVER);
  await writeFile(binary, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(binary, 0o755);
  await writeFile(model, "GGUF");
  const home = path.join(dir, "home");
  setup = await setupModels({
    endpoint: null,
    modelFile: model,
    contextSize: 8_192,
    model: null,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      HF_HOME: path.join(home, "hf"),
      DAWG_RUNTIME_BIN: binary,
      ...env,
    },
    dawgHome: path.join(dir, "dawg"),
    log: () => {},
  });
  return setup.provider.connect(null);
}

it("a start is read, then saved under the data root", async () => {
  const { starts } = await connect({});
  let reads = 0;
  const outcome = await starts?.prepare({
    slot: 0,
    start: "Be brief.",
    read: async () => {
      reads += 1;
    },
  });
  expect(outcome).toBe("saved");
  expect(reads).toBe(1);
  expect(await readdir(path.join(dir as string, "dawg", "runtime", "slots"))).toEqual([
    expect.stringMatching(/^[0-9a-f]{64}\.bin$/),
  ]);
}, 30_000);

it("DAWG_SAVED_STARTS=0 leaves every request as it was", async () => {
  expect((await connect({ DAWG_SAVED_STARTS: "0" })).starts).toBeUndefined();
}, 30_000);
