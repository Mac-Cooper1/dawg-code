import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CACHE_BYTES_PER_TOKEN } from "../catalog/memory.ts";
import {
  denseHeader,
  ggufBytes,
  i32s,
  str,
  type TestHeader,
  type TestTensor,
  type TestValue,
  u32,
  u64,
} from "./__fixtures__/gguf-builder.ts";
import { readModelFileCache } from "./cache.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "dawg-gguf-cache-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function costOf(header: TestHeader, name = "model.gguf") {
  const file = path.join(dir, name);
  await writeFile(file, ggufBytes(header));
  return readModelFileCache(file);
}

/** SmolLM2-135M's layout: 30 layers, 9 heads of 64, 3 KV heads, so K and V are 192 wide. */
const smolLm2 = denseHeader({
  layers: 30,
  embedding: 576,
  heads: 9,
  kvHeads: 3,
  kvWidth: 192,
  context: 8192,
});

/**
 * Qwen3.8-27B's layout, as llama.cpp's converter writes it (qwen35): 64 layers, every fourth
 * full attention with 4 KV heads of 256 (K and V 1024 wide); the rest Gated DeltaNet, which carry
 * an `attn_qkv` and `attn_gate` of their own beside their `ssm_*` tensors. `recurrence` says how
 * the metadata names the recurrent layers: by interval (the converter's way), by a per-layer
 * bool array, or not at all.
 */
function qwen38(
  options: { recurrence?: "interval" | "flags" | "none"; nextn?: number } = {},
): TestHeader {
  const recurrence = options.recurrence ?? "interval";
  const nextn = options.nextn ?? 0;
  const blocks = 64 + nextn;
  const isRecurrent = (i: number) => i < 64 && i % 4 !== 3;
  const tensors: TestTensor[] = [];
  for (let i = 0; i < blocks; i++) {
    if (isRecurrent(i)) {
      tensors.push(
        { name: `blk.${i}.attn_qkv.weight`, dims: [5120, 10_240] },
        { name: `blk.${i}.attn_gate.weight`, dims: [5120, 6144] },
        { name: `blk.${i}.ssm_a`, dims: [48] },
        { name: `blk.${i}.ssm_conv1d.weight`, dims: [4, 10_240] },
      );
    } else {
      tensors.push(
        { name: `blk.${i}.attn_q.weight`, dims: [5120, 12_288] },
        { name: `blk.${i}.attn_k.weight`, dims: [5120, 1024] },
        { name: `blk.${i}.attn_v.weight`, dims: [5120, 1024] },
      );
    }
  }
  const recurrenceKeys: [string, TestValue][] =
    recurrence === "interval"
      ? [["qwen35.full_attention_interval", u32(4)]]
      : recurrence === "flags"
        ? [
            [
              "qwen35.attention.recurrent_layers",
              {
                type: "array",
                of: "bool",
                values: Array.from({ length: blocks }, (_, i) => isRecurrent(i)),
              },
            ],
          ]
        : [];
  return {
    metadata: [
      ["general.architecture", str("qwen35")],
      ["qwen35.block_count", u32(blocks)],
      ...(nextn > 0
        ? ([["qwen35.nextn_predict_layers", u32(nextn)]] as [string, TestValue][])
        : []),
      ["qwen35.context_length", u32(262_144)],
      ["qwen35.embedding_length", u32(5120)],
      ["qwen35.attention.head_count", u32(24)],
      ["qwen35.attention.head_count_kv", u32(4)],
      ["qwen35.attention.key_length", u32(256)],
      ["qwen35.attention.value_length", u32(256)],
      ...recurrenceKeys,
    ],
    tensors,
  };
}

describe("a model file's cache cost", () => {
  it("dense: SmolLM2-135M costs 23,040 bytes per token, trained for 8192", async () => {
    const result = await costOf(smolLm2);
    expect(result).toMatchObject({ cacheBytesPerToken: 23_040, trainedContext: 8192 });
    expect(result.weightsBytes).toBe(ggufBytes(smolLm2).length);
  });

  it("hybrid: only Qwen3.8-27B's attention layers count, as in the catalog's table", async () => {
    // The recurrent layers' own attn_qkv is not attention: full_attention_interval says so.
    const result = await costOf(qwen38());
    expect(result).toMatchObject({ cacheBytesPerToken: 65_536, trainedContext: 262_144 });
    expect(result.cacheBytesPerToken).toBe(CACHE_BYTES_PER_TOKEN["unsloth/Qwen3.8-27B-GGUF"]);
  });

  it("hybrid: a per-layer recurrent_layers bool array names the recurrent layers", async () => {
    expect((await costOf(qwen38({ recurrence: "flags" }))).cacheBytesPerToken).toBe(65_536);
  });

  it("hybrid: a multi-token-prediction layer past the interval's range still counts", async () => {
    // block_count 65 with one nextn layer: layer 64 has K and V, 1024 + 1024 wide, and counts.
    const result = await costOf(qwen38({ nextn: 1 }));
    expect(result.cacheBytesPerToken).toBe(65_536 + 4096);
  });

  it("hybrid without any recurrence key: every attn_qkv counts as attention", async () => {
    // 48 recurrent layers taken as fused attention, 4 × (256 + 256) × 2 B each, on top of the
    // 16 real ones. A 4× over-count, and the safe fallback: the window comes out smaller, never
    // too large.
    expect((await costOf(qwen38({ recurrence: "none" }))).cacheBytesPerToken).toBe(262_144);
  });

  it("fused QKV: widths from head_count_kv and the default head length", async () => {
    // Phi-3-mini-like: 32 layers, 3072 wide, 32 heads of 96, 32 KV heads → 3072 + 3072 per layer.
    const result = await costOf(
      denseHeader({
        arch: "phi3",
        layers: 32,
        embedding: 3072,
        heads: 32,
        kvHeads: 32,
        kvWidth: 3072,
        context: 4096,
        fused: true,
      }),
    );
    expect(result.cacheBytesPerToken).toBe(32 * (3072 + 3072) * 2);
  });

  it("fused QKV: explicit key and value lengths win over the default", async () => {
    const result = await costOf(
      denseHeader({
        arch: "phi3",
        layers: 2,
        embedding: 1024,
        heads: 8,
        kvHeads: 2,
        kvWidth: 256,
        fused: true,
        extraMetadata: [
          ["phi3.attention.key_length", u32(64)],
          ["phi3.attention.value_length", u32(32)],
        ],
      }),
    );
    expect(result.cacheBytesPerToken).toBe(2 * 2 * (64 + 32) * 2);
  });

  it("a per-layer head_count_kv array: layers with zero KV heads cost nothing", async () => {
    // Four layers: attention on 1 and 3 (2 KV heads of 128), recurrent on 0 and 2.
    const tensors: TestTensor[] = [
      { name: "blk.0.ssm_in.weight", dims: [1024, 4096] },
      { name: "blk.1.attn_qkv.weight", dims: [1024, 1536] },
      { name: "blk.2.ssm_in.weight", dims: [1024, 4096] },
      { name: "blk.3.attn_qkv.weight", dims: [1024, 1536] },
    ];
    const result = await costOf({
      metadata: [
        ["general.architecture", str("hybrid")],
        ["hybrid.embedding_length", u32(1024)],
        ["hybrid.attention.head_count", u32(8)],
        ["hybrid.attention.head_count_kv", i32s([0, 2, 0, 2])],
      ],
      tensors,
    });
    expect(result).toMatchObject({
      cacheBytesPerToken: 2 * 2 * (128 + 128) * 2,
      trainedContext: null,
    });
  });

  it("fused QKV without head_count_kv, or past the end of its array, is unknown", async () => {
    const header = denseHeader({
      layers: 2,
      embedding: 1024,
      heads: 8,
      kvHeads: 2,
      kvWidth: 256,
      fused: true,
    });
    const without = {
      ...header,
      metadata: (header.metadata ?? []).filter(([key]) => !key.endsWith("head_count_kv")),
    };
    expect((await costOf(without, "a.gguf")).cacheBytesPerToken).toBeNull();
    const short = {
      ...without,
      metadata: [
        ...(without.metadata ?? []),
        ["llama.attention.head_count_kv", i32s([2])],
      ] as TestHeader["metadata"],
    };
    expect((await costOf(short, "b.gguf")).cacheBytesPerToken).toBeNull();
  });

  it("multi-head latent attention is unknown, by tensor or by key", async () => {
    const mlaTensor = denseHeader({ layers: 2, embedding: 64, heads: 4, kvHeads: 4, kvWidth: 64 });
    const withTensor = {
      ...mlaTensor,
      tensors: [
        ...(mlaTensor.tensors ?? []),
        { name: "blk.0.attn_kv_a_mqa.weight", dims: [64, 576] },
      ],
    };
    const byTensor = await costOf(withTensor, "a.gguf");
    expect(byTensor.cacheBytesPerToken).toBeNull();
    expect(byTensor.reason).toMatch(/latent/);
    const byKey = await costOf(
      denseHeader({
        layers: 2,
        embedding: 64,
        heads: 4,
        kvHeads: 4,
        kvWidth: 64,
        extraMetadata: [["llama.attention.kv_lora_rank", u32(512)]],
      }),
      "b.gguf",
    );
    expect(byKey.cacheBytesPerToken).toBeNull();
  });

  it("a model with no attention at all is unknown", async () => {
    const result = await costOf({
      metadata: [
        ["general.architecture", str("mamba")],
        ["mamba.context_length", u32(1_048_576)],
      ],
      tensors: [{ name: "blk.0.ssm_in.weight", dims: [768, 3072] }],
    });
    expect(result).toMatchObject({ cacheBytesPerToken: null, trainedContext: 1_048_576 });
  });

  it("a layer with K but not V, or without an architecture, is unknown", async () => {
    expect(
      (
        await costOf(
          {
            metadata: [["general.architecture", str("llama")]],
            tensors: [{ name: "blk.0.attn_k.weight", dims: [64, 32] }],
          },
          "a.gguf",
        )
      ).cacheBytesPerToken,
    ).toBeNull();
    expect(
      (
        await costOf(
          {
            tensors: [
              { name: "blk.0.attn_k.weight", dims: [64, 32] },
              { name: "blk.0.attn_v.weight", dims: [64, 32] },
            ],
          },
          "b.gguf",
        )
      ).cacheBytesPerToken,
    ).toBeNull();
  });

  it("ignores a trained context that is not sane", async () => {
    const header = denseHeader({ layers: 1, embedding: 64, heads: 4, kvHeads: 2, kvWidth: 32 });
    const result = await costOf({
      ...header,
      metadata: [...(header.metadata ?? []), ["llama.context_length", u64(2n ** 60n)]],
    });
    expect(result).toMatchObject({ cacheBytesPerToken: 128, trainedContext: null });
  });

  it("a file that is not a sound GGUF is unknown, never an error", async () => {
    const file = path.join(dir, "stub.gguf");
    await writeFile(file, Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(100)]));
    expect(await readModelFileCache(file)).toMatchObject({
      cacheBytesPerToken: null,
      trainedContext: null,
      weightsBytes: null,
    });
    expect(
      (await readModelFileCache(path.join(dir, "missing.gguf"))).cacheBytesPerToken,
    ).toBeNull();
  });
});

describe("split models", () => {
  /** SmolLM2's layout over three parts: metadata in the first, layers spread over all three. */
  async function writeParts(skip?: number): Promise<{ first: string; sizes: number[] }> {
    const tensors = smolLm2.tensors ?? [];
    const thirds = [tensors.slice(0, 100), tensors.slice(100, 200), tensors.slice(200)];
    const sizes: number[] = [];
    for (let n = 1; n <= 3; n++) {
      const bytes = ggufBytes({
        metadata: [
          ...(n === 1 ? (smolLm2.metadata ?? []) : []),
          ["split.no", { type: "u16", value: n - 1 }],
          ["split.count", { type: "u16", value: 3 }],
        ],
        tensors: thirds[n - 1],
      });
      sizes.push(bytes.length);
      if (n !== skip) await writeFile(path.join(dir, `smol-0000${n}-of-00003.gguf`), bytes);
    }
    return { first: path.join(dir, "smol-00001-of-00003.gguf"), sizes };
  }

  it("sums every part's weights and counts the layers in every part", async () => {
    const { first, sizes } = await writeParts();
    expect(await readModelFileCache(first)).toMatchObject({
      cacheBytesPerToken: 23_040,
      trainedContext: 8192,
      weightsBytes: sizes.reduce((sum, size) => sum + size, 0),
    });
  });

  it("is unknown when a part is missing", async () => {
    const { first } = await writeParts(3);
    const result = await readModelFileCache(first);
    expect(result).toMatchObject({ cacheBytesPerToken: null, weightsBytes: null });
    expect(result.reason).toMatch(/part 3 of 3/);
  });

  it("is unknown when the file is not named like a part", async () => {
    const { first } = await writeParts();
    const renamed = path.join(dir, "smol.gguf");
    await writeFile(renamed, await readFile(first));
    expect((await readModelFileCache(renamed)).cacheBytesPerToken).toBeNull();
  });
});
