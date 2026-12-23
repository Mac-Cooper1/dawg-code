/**
 * Builds synthetic GGUF headers for tests: magic, version, counts, metadata pairs and tensor
 * infos, little-endian, with no tensor data (the reader never reads it).
 */

export type TestValue =
  | { type: "u8" | "i8" | "u16" | "i16" | "u32" | "i32" | "f32" | "f64"; value: number }
  | { type: "u64" | "i64"; value: bigint | number }
  | { type: "bool"; value: boolean }
  | { type: "string"; value: string }
  | { type: "array"; of: Exclude<TestValue["type"], "array">; values: readonly unknown[] }
  /** Raw bytes after the type, for broken values. */
  | { type: "raw"; typeId: number; bytes: Buffer };

export interface TestTensor {
  name: string;
  dims: readonly (number | bigint)[];
  /** Written as n_dims instead of `dims.length`, for broken headers. */
  nDims?: number;
}

export interface TestHeader {
  magic?: string;
  version?: number;
  bigEndianVersion?: boolean;
  /** Written instead of the real counts, for broken headers. */
  tensorCount?: bigint;
  pairCount?: bigint;
  metadata?: readonly [string, TestValue][];
  tensors?: readonly TestTensor[];
}

const TYPE_ID = {
  u8: 0,
  i8: 1,
  u16: 2,
  i16: 3,
  u32: 4,
  i32: 5,
  f32: 6,
  bool: 7,
  string: 8,
  array: 9,
  u64: 10,
  i64: 11,
  f64: 12,
} as const;

export const u32 = (value: number): TestValue => ({ type: "u32", value });
export const u64 = (value: number | bigint): TestValue => ({ type: "u64", value });
export const str = (value: string): TestValue => ({ type: "string", value });
export const i32s = (values: readonly number[]): TestValue => ({
  type: "array",
  of: "i32",
  values,
});
export const strings = (values: readonly string[]): TestValue => ({
  type: "array",
  of: "string",
  values,
});

function u32Bytes(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value);
  return b;
}

function u64Bytes(value: number | bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(value));
  return b;
}

export function stringBytes(value: string): Buffer {
  const text = Buffer.from(value, "utf8");
  return Buffer.concat([u64Bytes(text.length), text]);
}

function scalarBytes(type: Exclude<TestValue["type"], "array" | "raw">, value: unknown): Buffer {
  const b = Buffer.alloc(8);
  switch (type) {
    case "u8":
      b.writeUInt8(value as number);
      return b.subarray(0, 1);
    case "i8":
      b.writeInt8(value as number);
      return b.subarray(0, 1);
    case "u16":
      b.writeUInt16LE(value as number);
      return b.subarray(0, 2);
    case "i16":
      b.writeInt16LE(value as number);
      return b.subarray(0, 2);
    case "u32":
      return u32Bytes(value as number);
    case "i32":
      b.writeInt32LE(value as number);
      return b.subarray(0, 4);
    case "f32":
      b.writeFloatLE(value as number);
      return b.subarray(0, 4);
    case "f64":
      b.writeDoubleLE(value as number);
      return b;
    case "bool":
      return Buffer.from([value ? 1 : 0]);
    case "u64":
      return u64Bytes(value as number | bigint);
    case "i64":
      b.writeBigInt64LE(BigInt(value as number | bigint));
      return b;
    case "string":
      return stringBytes(value as string);
  }
}

function valueBytes(value: TestValue): Buffer {
  if (value.type === "raw") return Buffer.concat([u32Bytes(value.typeId), value.bytes]);
  if (value.type === "array") {
    const of = value.of;
    if (of === "raw") throw new Error("arrays of raw values are not supported");
    return Buffer.concat([
      u32Bytes(TYPE_ID.array),
      u32Bytes(TYPE_ID[of]),
      u64Bytes(value.values.length),
      ...value.values.map((element) => scalarBytes(of, element)),
    ]);
  }
  return Buffer.concat([u32Bytes(TYPE_ID[value.type]), scalarBytes(value.type, value.value)]);
}

export function ggufBytes(header: TestHeader): Buffer {
  const metadata = header.metadata ?? [];
  const tensors = header.tensors ?? [];
  const version = Buffer.alloc(4);
  if (header.bigEndianVersion) version.writeUInt32BE(header.version ?? 3);
  else version.writeUInt32LE(header.version ?? 3);
  const parts: Buffer[] = [
    Buffer.from(header.magic ?? "GGUF", "latin1"),
    version,
    u64Bytes(header.tensorCount ?? BigInt(tensors.length)),
    u64Bytes(header.pairCount ?? BigInt(metadata.length)),
  ];
  for (const [key, value] of metadata) parts.push(stringBytes(key), valueBytes(value));
  for (const tensor of tensors) {
    parts.push(stringBytes(tensor.name), u32Bytes(tensor.nDims ?? tensor.dims.length));
    for (const dim of tensor.dims) parts.push(u64Bytes(dim));
    parts.push(u32Bytes(0), u64Bytes(0));
  }
  return Buffer.concat(parts);
}

/**
 * A plain transformer's header: `layers` layers, each with Q, K, V and output weights (K and V
 * `kvWidth` wide, or a fused QKV), plus a tokenizer array to step over.
 */
export function denseHeader(options: {
  arch?: string;
  layers: number;
  embedding: number;
  heads: number;
  kvHeads: number;
  kvWidth: number;
  context?: number;
  fused?: boolean;
  extraMetadata?: readonly [string, TestValue][];
  vocab?: number;
}): TestHeader {
  const arch = options.arch ?? "llama";
  const tensors: TestTensor[] = [{ name: "token_embd.weight", dims: [options.embedding, 1000] }];
  for (let i = 0; i < options.layers; i++) {
    tensors.push({ name: `blk.${i}.attn_norm.weight`, dims: [options.embedding] });
    if (options.fused) {
      tensors.push({
        name: `blk.${i}.attn_qkv.weight`,
        dims: [options.embedding, options.embedding + 2 * options.kvWidth],
      });
    } else {
      tensors.push(
        { name: `blk.${i}.attn_q.weight`, dims: [options.embedding, options.embedding] },
        { name: `blk.${i}.attn_k.weight`, dims: [options.embedding, options.kvWidth] },
        { name: `blk.${i}.attn_v.weight`, dims: [options.embedding, options.kvWidth] },
      );
    }
    tensors.push({ name: `blk.${i}.attn_output.weight`, dims: [options.embedding, options.embedding] });
  }
  return {
    metadata: [
      ["general.architecture", str(arch)],
      ["general.name", str("Test model")],
      [`${arch}.block_count`, u32(options.layers)],
      ...(options.context === undefined
        ? []
        : ([[`${arch}.context_length`, u32(options.context)]] as [string, TestValue][])),
      [`${arch}.embedding_length`, u32(options.embedding)],
      [`${arch}.attention.head_count`, u32(options.heads)],
      [`${arch}.attention.head_count_kv`, u32(options.kvHeads)],
      ["tokenizer.ggml.tokens", strings(Array.from({ length: options.vocab ?? 50 }, (_, i) => `t${i}`))],
      ["tokenizer.ggml.scores", { type: "array", of: "f32", values: Array(options.vocab ?? 50).fill(0) }],
      ...(options.extraMetadata ?? []),
    ],
    tensors,
  };
}
