import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { requestJson } from "../endpoint/http.ts";
import { restoreSlot, type SlotCacheKeyInput, slotCacheKey, slotFileName } from "./cache.ts";
import { findFreePort } from "./port.ts";

const base: SlotCacheKeyInput = {
  model: { sha256: "a".repeat(64) },
  chatTemplate: "{% for m in messages %}{{ m.content }}{% endfor %}",
  prefix: "You are a coding agent.",
  runtimeBuild: "b12359-b1b770d90",
};

describe("slotCacheKey", () => {
  test("is deterministic and a valid file name stem", () => {
    const key = slotCacheKey(base);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(slotCacheKey({ ...base })).toBe(key);
    expect(slotFileName(key)).toBe(`${key}.bin`);
    // String and byte prefixes with the same bytes are the same key.
    expect(slotCacheKey({ ...base, prefix: Buffer.from(base.prefix as string, "utf8") })).toBe(key);
  });

  test.each([
    ["model content", { model: { sha256: "b".repeat(64) } }],
    ["model file identity", { model: { path: "/m.gguf", sizeBytes: 1, mtimeMs: 2 } }],
    ["chat template", { chatTemplate: `${base.chatTemplate} ` }],
    ["prefix", { prefix: "You are a coding agent!" }],
    ["one more prefix byte", { prefix: `${base.prefix}\n` }],
    ["runtime build", { runtimeBuild: "b12360-0000000" }],
    ["extra", { extra: "q8_0" }],
  ] as const)("changes when the %s changes", (_what, change) => {
    expect(slotCacheKey({ ...base, ...change })).not.toBe(slotCacheKey(base));
  });

  test("field boundaries cannot be shifted to collide", () => {
    const a = slotCacheKey({ ...base, chatTemplate: "ab", prefix: "c" });
    const b = slotCacheKey({ ...base, chatTemplate: "a", prefix: "bc" });
    expect(a).not.toBe(b);
  });

  test("file-based identity tracks size and modification time", () => {
    const one = slotCacheKey({ ...base, model: { path: "/m.gguf", sizeBytes: 10, mtimeMs: 1 } });
    const touched = slotCacheKey({
      ...base,
      model: { path: "/m.gguf", sizeBytes: 10, mtimeMs: 2 },
    });
    expect(one).not.toBe(touched);
  });

  test("slot file names only accept real keys", () => {
    expect(() => slotFileName("../../etc/passwd")).toThrow();
    expect(() => slotFileName("A".repeat(64))).toThrow();
  });
});

/** How a restore can fail, over real connections: what each says of the file is not the same. */
describe("a restore that fails", () => {
  const key = "a".repeat(64);
  let dir: string;
  let stop = async () => {};
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dawg-restore-"));
    await writeFile(join(dir, slotFileName(key)), "slot");
  });
  afterEach(async () => {
    await stop();
    stop = async () => {};
    await rm(dir, { recursive: true, force: true });
  });

  async function serve(answer: RequestListener): Promise<number> {
    const server = createServer(answer);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    stop = () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    return (server.address() as AddressInfo).port;
  }
  const restore = (port: number, timeoutMs = 20_000) =>
    restoreSlot(
      {
        origin: `http://127.0.0.1:${port}`,
        apiKey: "k",
        totalSlots: 1,
        slotSaveDir: dir,
        timeoutMs,
      },
      0,
      key,
    );
  const ask = async (port: number, timeoutMs = 20_000) => {
    const result = await requestJson(`http://127.0.0.1:${port}/`, { timeoutMs, body: {} });
    return result.ok ? "ok" : [result.reason, result.status ?? null];
  };

  test("the server refuses the file", async () => {
    const port = await serve((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid slot save file" } }));
    });
    expect(await ask(port)).toEqual(["http", 400]);
    expect(await restore(port)).toMatchObject({
      restored: false,
      reason: "rejected",
      message: "invalid slot save file",
    });
  });

  test("the server dies before it answers", async () => {
    const port = await serve((req) => req.socket.destroy());
    expect(await ask(port)).toEqual(["unreachable", null]);
    expect(await restore(port)).toMatchObject({ restored: false, reason: "died" });
  });

  test("the server dies while it answers", async () => {
    const port = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      res.write("{", () => res.destroy());
    });
    expect(await ask(port)).toEqual(["unreachable", 200]);
    expect(await restore(port)).toMatchObject({ restored: false, reason: "died" });
  });

  test("the server does not answer in time", async () => {
    const port = await serve(() => {});
    expect(await ask(port, 50)).toEqual(["timeout", null]);
    expect(await restore(port, 50)).toMatchObject({ restored: false, reason: "timeout" });
  });

  test("no server is there, or it has another problem: an error, not a verdict on the file", async () => {
    const nobody = await findFreePort("127.0.0.1");
    expect(await ask(nobody)).toEqual(["unreachable", null]);
    await expect(restore(nobody)).rejects.toThrow(/ECONNREFUSED/);
    const port = await serve((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Loading model" } }));
    });
    await expect(restore(port)).rejects.toThrow("restoring slot 0 failed: Loading model");
  });
});
