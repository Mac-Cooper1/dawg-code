import { mkdtemp, open, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  denseHeader,
  ggufBytes,
  str,
  stringBytes,
  type TestHeader,
  u32,
  u64,
} from "./__fixtures__/gguf-builder.ts";
import { GgufError, MAX_SCAN_BYTES, readGgufHeader } from "./header.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "dawg-gguf-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

let fileCount = 0;
async function write(bytes: Buffer): Promise<string> {
  const file = path.join(dir, `model-${fileCount++}.gguf`);
  await writeFile(file, bytes);
  return file;
}

const keepAll = { keepKey: () => true, keepTensor: () => true };

async function readError(bytes: Buffer): Promise<GgufError> {
  const error = await readGgufHeader(await write(bytes), keepAll).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(GgufError);
  return error as GgufError;
}

describe("reading a GGUF header", () => {
  it("keeps only the keys and tensors asked for", async () => {
    const file = await write(
      ggufBytes(
        denseHeader({ layers: 2, embedding: 64, heads: 4, kvHeads: 2, kvWidth: 32, context: 4096 }),
      ),
    );
    const header = await readGgufHeader(file, {
      keepKey: (key) => key.startsWith("llama."),
      keepTensor: (name) => name.endsWith("attn_k.weight"),
    });
    expect(header.version).toBe(3);
    expect(header.tensorCount).toBe(1 + 2 * 5);
    expect(Object.fromEntries(header.metadata)).toEqual({
      "llama.block_count": 2,
      "llama.context_length": 4096,
      "llama.embedding_length": 64,
      "llama.attention.head_count": 4,
      "llama.attention.head_count_kv": 2,
    });
    expect(header.tensors).toEqual([
      { name: "blk.0.attn_k.weight", dims: [64, 32] },
      { name: "blk.1.attn_k.weight", dims: [64, 32] },
    ]);
  });

  it("reads every value type, and keeps integer arrays but not others", async () => {
    const header = await readGgufHeader(
      await write(
        ggufBytes({
          version: 2,
          metadata: [
            ["u8", { type: "u8", value: 200 }],
            ["i8", { type: "i8", value: -5 }],
            ["u16", { type: "u16", value: 60_000 }],
            ["i16", { type: "i16", value: -300 }],
            ["u32", u32(4_000_000_000)],
            ["i32", { type: "i32", value: -70_000 }],
            ["f32", { type: "f32", value: 0.5 }],
            ["f64", { type: "f64", value: 0.25 }],
            ["bool", { type: "bool", value: true }],
            ["u64", u64(2n ** 40n)],
            ["i64", { type: "i64", value: -(2n ** 40n) }],
            ["huge", u64(2n ** 60n)],
            ["s", str("héllo")],
            ["ints", { type: "array", of: "u16", values: [1, 2, 3] }],
            ["floats", { type: "array", of: "f32", values: [1, 2] }],
            ["texts", { type: "array", of: "string", values: ["a", "b"] }],
          ],
        }),
      ),
      { keepKey: () => true },
    );
    expect(Object.fromEntries(header.metadata)).toEqual({
      u8: 200,
      i8: -5,
      u16: 60_000,
      i16: -300,
      u32: 4_000_000_000,
      i32: -70_000,
      f32: 0.5,
      f64: 0.25,
      bool: true,
      u64: 2 ** 40,
      i64: -(2 ** 40),
      s: "héllo",
      ints: [1, 2, 3],
    });
  });

  it("keeps bool arrays as 0 and 1", async () => {
    const header = await readGgufHeader(
      await write(
        ggufBytes({
          metadata: [["flags", { type: "array", of: "bool", values: [true, false, true] }]],
        }),
      ),
      { keepKey: () => true },
    );
    expect(header.metadata.get("flags")).toEqual([1, 0, 1]);
  });

  it("reads past an array element it cannot keep, and keeps its place", async () => {
    const header = await readGgufHeader(
      await write(
        ggufBytes({
          metadata: [
            ["wide", { type: "array", of: "u64", values: [1n, 2n ** 60n, 3n] }],
            ["after", u32(7)],
          ],
          tensors: [{ name: "t", dims: [4, 8] }],
        }),
      ),
      keepAll,
    );
    expect(header.metadata.has("wide")).toBe(false);
    expect(header.metadata.get("after")).toBe(7);
    expect(header.tensors).toEqual([{ name: "t", dims: [4, 8] }]);
  });

  it("steps over a tokenizer of hundreds of thousands of strings", async () => {
    const tokens = Array.from({ length: 200_000 }, (_, i) => `token-${i}`);
    const file = await write(
      ggufBytes(
        denseHeader({
          layers: 1,
          embedding: 64,
          heads: 4,
          kvHeads: 2,
          kvWidth: 32,
          vocab: 1,
          extraMetadata: [
            ["tokenizer.ggml.merges", { type: "array", of: "string", values: tokens }],
          ],
        }),
      ),
    );
    const header = await readGgufHeader(file, { keepKey: (key) => key === "general.architecture" });
    expect(header.metadata.get("general.architecture")).toBe("llama");
  });

  it("refuses a file that does not start with GGUF", async () => {
    expect((await readError(ggufBytes({ magic: "GGML" }))).code).toBe("not-gguf");
    expect((await readError(Buffer.from("GG"))).code).toBe("not-gguf");
  });

  it("refuses version 1, unknown versions and big-endian files", async () => {
    expect((await readError(ggufBytes({ version: 1 }))).code).toBe("unsupported-version");
    expect((await readError(ggufBytes({ version: 4 }))).code).toBe("unsupported-version");
    expect((await readError(ggufBytes({ version: 3, bigEndianVersion: true }))).code).toBe(
      "unsupported-version",
    );
  });

  it("refuses counts past the cap", async () => {
    expect((await readError(ggufBytes({ tensorCount: 2n ** 63n }))).code).toBe("too-large");
    expect((await readError(ggufBytes({ pairCount: 1_000_001n }))).code).toBe("too-large");
  });

  it("refuses a pair count larger than the pairs there are", async () => {
    expect((await readError(ggufBytes({ pairCount: 3n, metadata: [["a", u32(1)]] }))).code).toBe(
      "truncated",
    );
  });

  it("refuses a string whose length runs past the end or past 16 MiB", async () => {
    const head = ggufBytes({ pairCount: 1n });
    const pastEnd = Buffer.alloc(8);
    pastEnd.writeBigUInt64LE(1000n);
    expect((await readError(Buffer.concat([head, pastEnd, Buffer.from("key")]))).code).toBe(
      "truncated",
    );
    const huge = Buffer.alloc(8);
    huge.writeBigUInt64LE(17n * 1024n ** 2n);
    expect((await readError(Buffer.concat([head, huge]))).code).toBe("too-large");
    huge.writeBigUInt64LE(2n ** 64n - 1n);
    expect((await readError(Buffer.concat([head, huge]))).code).toBe("too-large");
  });

  it("refuses an array whose count runs past the end", async () => {
    const value = Buffer.alloc(16);
    value.writeUInt32LE(4, 0); // u32 elements
    value.writeBigUInt64LE(2n ** 62n, 4);
    const bytes = ggufBytes({
      metadata: [["big", { type: "raw", typeId: 9, bytes: value.subarray(0, 12) }]],
    });
    expect((await readError(bytes)).code).toBe("truncated");
  });

  it("refuses arrays of arrays and unknown types", async () => {
    const nested = Buffer.alloc(12);
    nested.writeUInt32LE(9, 0);
    nested.writeBigUInt64LE(1n, 4);
    expect(
      (await readError(ggufBytes({ metadata: [["n", { type: "raw", typeId: 9, bytes: nested }]] })))
        .code,
    ).toBe("malformed");
    expect(
      (
        await readError(
          ggufBytes({ metadata: [["x", { type: "raw", typeId: 13, bytes: Buffer.alloc(8) }]] }),
        )
      ).code,
    ).toBe("malformed");
  });

  it("refuses more than 4 dimensions, a dimension of 0, and one past the safe range", async () => {
    const tensor = (dims: (number | bigint)[], nDims?: number): TestHeader => ({
      tensors: [{ name: "t", dims, ...(nDims === undefined ? {} : { nDims }) }],
    });
    expect((await readError(ggufBytes(tensor([1, 1, 1, 1, 1])))).code).toBe("malformed");
    expect((await readError(ggufBytes(tensor([1], 2 ** 31)))).code).toBe("malformed");
    expect((await readError(ggufBytes(tensor([64, 0])))).code).toBe("malformed");
    expect((await readError(ggufBytes(tensor([2n ** 53n])))).code).toBe("malformed");
  });

  it("refuses a header cut short anywhere", async () => {
    const whole = ggufBytes(
      denseHeader({ layers: 2, embedding: 64, heads: 4, kvHeads: 2, kvWidth: 32, vocab: 3 }),
    );
    const file = await write(whole);
    await expect(readGgufHeader(file, keepAll)).resolves.toBeDefined();
    for (let cut = 0; cut < whole.length; cut += cut < 64 ? 1 : 7) {
      await writeFile(file, whole.subarray(0, cut));
      const error = await readGgufHeader(file, keepAll).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error, `cut at ${cut}`).toBeInstanceOf(GgufError);
    }
  });

  it("stops once the header runs past 256 MiB", async () => {
    // A u8 array longer than the scan limit, in a sparse file long enough to hold it.
    const length = BigInt(MAX_SCAN_BYTES) + 16n;
    const value = Buffer.alloc(12);
    value.writeUInt32LE(0, 0);
    value.writeBigUInt64LE(length, 4);
    const file = await write(
      ggufBytes({ metadata: [["pad", { type: "raw", typeId: 9, bytes: value }]] }),
    );
    await truncate(file, MAX_SCAN_BYTES + 1024 ** 2);
    const error = await readGgufHeader(file).then(
      () => null,
      (e: unknown) => e,
    );
    expect((error as GgufError).code).toBe("too-large");
  });

  it("never reads tensor data", async () => {
    const whole = ggufBytes({ tensors: [{ name: "t", dims: [4] }] });
    const file = await write(whole);
    // Tensor data would follow; a huge claimed size does not matter because it is never read.
    const handle = await open(file, "a");
    await handle.write(stringBytes("not tensor data"));
    await handle.close();
    await expect(readGgufHeader(file, keepAll)).resolves.toMatchObject({
      tensors: [{ name: "t", dims: [4] }],
    });
  });
});
