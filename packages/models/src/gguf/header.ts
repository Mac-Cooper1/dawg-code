import { type FileHandle, open } from "node:fs/promises";

/**
 * A bounded reader for the header of a GGUF file (the format llama.cpp loads; layout from ggml's
 * public docs/gguf.md): the metadata key/value pairs and the tensor table, never the tensor data.
 *
 * The file is one the person picked, but its bytes are treated as untrusted: every length and
 * count it claims is checked against the bytes left in the file and a cap before anything is read
 * or allocated, values nobody needs are stepped over without being kept, and the whole scan stops
 * after `MAX_SCAN_BYTES`. Anything malformed ends in a `GgufError`, never a crash, a hang or a
 * large allocation.
 */

/** The magic, "GGUF", read as a little-endian u32. */
const GGUF_MAGIC = 0x46554747;
/** Version 1 used 32-bit counts and is long gone; 2 and 3 share this layout (3 allows big-endian files, which this refuses). */
const SUPPORTED_VERSIONS = new Set([2, 3]);

/** More pairs or tensors than any real model has; a larger count is a broken or hostile file. */
export const MAX_GGUF_ENTRIES = 1_000_000;
/** The longest string the format may hold here. Tokenizer strings are a few bytes; templates a few KiB. */
export const MAX_GGUF_STRING_BYTES = 16 * 1024 ** 2;
/** The header is read only this far. Real headers are a few MiB, mostly the tokenizer. */
export const MAX_SCAN_BYTES = 256 * 1024 ** 2;
/** ggml's GGML_MAX_DIMS. */
const MAX_DIMS = 4;
/** Each read from the file fills at most this much. */
const CHUNK_BYTES = 1024 ** 2;
/** Strings that are kept (keys, tensor names, kept values) are short; longer ones are stepped over. */
const MAX_KEPT_STRING_BYTES = 64 * 1024;
/** Strings, pairs or tensors stepped over between turns given to the event loop. */
const STEPS_PER_YIELD = 16_384;
/** Kept arrays are per-layer numbers: no model has this many layers. */
const MAX_KEPT_ARRAY_LENGTH = 65_536;

/** GGUF value types. */
const TYPE = {
  U8: 0,
  I8: 1,
  U16: 2,
  I16: 3,
  U32: 4,
  I32: 5,
  F32: 6,
  BOOL: 7,
  STRING: 8,
  ARRAY: 9,
  U64: 10,
  I64: 11,
  F64: 12,
} as const;

/** Byte size of each fixed-size value type. */
const FIXED_SIZE: Readonly<Record<number, number>> = {
  [TYPE.U8]: 1,
  [TYPE.I8]: 1,
  [TYPE.U16]: 2,
  [TYPE.I16]: 2,
  [TYPE.U32]: 4,
  [TYPE.I32]: 4,
  [TYPE.F32]: 4,
  [TYPE.BOOL]: 1,
  [TYPE.U64]: 8,
  [TYPE.I64]: 8,
  [TYPE.F64]: 8,
};

/** A metadata value that was kept: a number, a string, a boolean, or an array of numbers. */
export type GgufValue = number | string | boolean | readonly number[];

export interface GgufTensorInfo {
  name: string;
  /** In ggml order: `dims[0]` is the input width, `dims[1]` the output width of a weight. */
  dims: readonly number[];
}

export interface GgufHeader {
  version: number;
  tensorCount: number;
  /** Only the pairs `keepKey` asked for. */
  metadata: ReadonlyMap<string, GgufValue>;
  /** Only the tensors `keepTensor` asked for, in file order. */
  tensors: readonly GgufTensorInfo[];
}

export interface GgufReadOptions {
  /** Which metadata keys to keep. Default: none. */
  keepKey?: (key: string) => boolean;
  /** Which tensors to keep. Default: none. */
  keepTensor?: (name: string) => boolean;
}

export type GgufErrorCode =
  | "not-gguf"
  | "unsupported-version"
  | "malformed"
  | "truncated"
  | "too-large";

/** Why a header could not be read. Callers treat any of these as "unknown". */
export class GgufError extends Error {
  readonly code: GgufErrorCode;
  constructor(code: GgufErrorCode, message: string) {
    super(message);
    this.name = "GgufError";
    this.code = code;
  }
}

/** Reads the header of the GGUF file at `file`. Rejects with a `GgufError` when it is not a sound one. */
export async function readGgufHeader(
  file: string,
  options: GgufReadOptions = {},
): Promise<GgufHeader> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    return await parseHeader(new ChunkReader(handle, size), options);
  } finally {
    await handle.close();
  }
}

async function parseHeader(reader: ChunkReader, options: GgufReadOptions): Promise<GgufHeader> {
  const keepKey = options.keepKey ?? (() => false);
  const keepTensor = options.keepTensor ?? (() => false);
  if (reader.size < 4 || (await reader.u32()) !== GGUF_MAGIC) {
    throw new GgufError("not-gguf", "the file does not start with GGUF");
  }
  const version = await reader.u32();
  if (!SUPPORTED_VERSIONS.has(version)) {
    // A big-endian file reads as 0x02000000 or 0x03000000 here, so it lands here too.
    throw new GgufError("unsupported-version", `GGUF version ${version} is not supported`);
  }
  const tensorCount = await reader.count("tensor count", MAX_GGUF_ENTRIES);
  const pairCount = await reader.count("metadata count", MAX_GGUF_ENTRIES);

  const metadata = new Map<string, GgufValue>();
  for (let i = 0; i < pairCount; i++) {
    await reader.breathe();
    const key = await reader.string(MAX_KEPT_STRING_BYTES);
    const type = await reader.u32();
    if (key !== null && keepKey(key)) {
      const value = await readValue(reader, type);
      if (value !== undefined) metadata.set(key, value);
    } else {
      await skipValue(reader, type);
    }
  }

  const tensors: GgufTensorInfo[] = [];
  for (let i = 0; i < tensorCount; i++) {
    await reader.breathe();
    const name = await reader.string(MAX_KEPT_STRING_BYTES);
    const nDims = await reader.u32();
    if (nDims > MAX_DIMS) throw new GgufError("malformed", `a tensor has ${nDims} dimensions`);
    const dims: number[] = [];
    for (let d = 0; d < nDims; d++) {
      const dim = await reader.u64();
      if (dim === 0n || dim > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new GgufError("malformed", `a tensor has a dimension of ${dim}`);
      }
      dims.push(Number(dim));
    }
    await reader.u32(); // ggml type
    await reader.u64(); // data offset
    if (name !== null && keepTensor(name)) tensors.push({ name, dims });
  }
  return { version, tensorCount, metadata, tensors };
}

/**
 * Reads a value that was asked for. Numbers, booleans and strings are kept; arrays only when they
 * hold integers or booleans (as 0 and 1) and are no longer than a per-layer table. Anything else
 * is stepped over and comes back undefined, as if the key were missing.
 */
async function readValue(reader: ChunkReader, type: number): Promise<GgufValue | undefined> {
  if (type === TYPE.STRING) return (await reader.string(MAX_KEPT_STRING_BYTES)) ?? undefined;
  if (type === TYPE.ARRAY) {
    const elementType = await reader.u32();
    const count = await arrayCount(reader, elementType);
    if (!(isInteger(elementType) || elementType === TYPE.BOOL) || count > MAX_KEPT_ARRAY_LENGTH) {
      await skipElements(reader, elementType, count);
      return undefined;
    }
    const values: number[] = [];
    let keepable = true;
    // Every element is read, even after one that cannot be kept, so the reader keeps its place.
    for (let i = 0; i < count; i++) {
      const value = await readScalar(reader, elementType);
      if (typeof value === "boolean") values.push(value ? 1 : 0);
      else if (typeof value === "number") values.push(value);
      else keepable = false;
    }
    return keepable ? values : undefined;
  }
  return readScalar(reader, type);
}

/** A fixed-size value. A 64-bit integer outside the safe range comes back undefined. */
async function readScalar(
  reader: ChunkReader,
  type: number,
): Promise<number | boolean | undefined> {
  switch (type) {
    case TYPE.U8:
      return (await reader.bytes(1)).readUInt8(0);
    case TYPE.I8:
      return (await reader.bytes(1)).readInt8(0);
    case TYPE.U16:
      return (await reader.bytes(2)).readUInt16LE(0);
    case TYPE.I16:
      return (await reader.bytes(2)).readInt16LE(0);
    case TYPE.U32:
      return reader.u32();
    case TYPE.I32:
      return (await reader.bytes(4)).readInt32LE(0);
    case TYPE.F32:
      return (await reader.bytes(4)).readFloatLE(0);
    case TYPE.BOOL:
      return (await reader.bytes(1)).readUInt8(0) !== 0;
    case TYPE.U64:
      return safeNumber(await reader.u64());
    case TYPE.I64:
      return safeNumber((await reader.bytes(8)).readBigInt64LE(0));
    case TYPE.F64:
      return (await reader.bytes(8)).readDoubleLE(0);
    default:
      throw new GgufError("malformed", `unknown value type ${type}`);
  }
}

async function skipValue(reader: ChunkReader, type: number): Promise<void> {
  if (type === TYPE.STRING) {
    await reader.string(0);
    return;
  }
  if (type === TYPE.ARRAY) {
    const elementType = await reader.u32();
    await skipElements(reader, elementType, await arrayCount(reader, elementType));
    return;
  }
  const size = FIXED_SIZE[type];
  if (size === undefined) throw new GgufError("malformed", `unknown value type ${type}`);
  await reader.skip(size);
}

/** An array's element count, checked against the bytes its elements need at the least. */
async function arrayCount(reader: ChunkReader, elementType: number): Promise<number> {
  if (elementType === TYPE.ARRAY) throw new GgufError("malformed", "an array holds arrays");
  const minSize = elementType === TYPE.STRING ? 8 : FIXED_SIZE[elementType];
  if (minSize === undefined) throw new GgufError("malformed", `unknown array type ${elementType}`);
  const count = await reader.u64();
  if (count * BigInt(minSize) > BigInt(reader.remaining)) {
    throw new GgufError("truncated", `an array of ${count} elements runs past the end`);
  }
  return Number(count);
}

/** Steps over an array's elements. Strings one by one (the tokenizer has hundreds of thousands), the rest in one go. */
async function skipElements(
  reader: ChunkReader,
  elementType: number,
  count: number,
): Promise<void> {
  if (elementType === TYPE.STRING) {
    for (let i = 0; i < count; i++) {
      await reader.string(0);
      await reader.breathe();
    }
    return;
  }
  await reader.skip(count * (FIXED_SIZE[elementType] ?? 0));
}

function isInteger(type: number): boolean {
  return (
    type === TYPE.U8 ||
    type === TYPE.I8 ||
    type === TYPE.U16 ||
    type === TYPE.I16 ||
    type === TYPE.U32 ||
    type === TYPE.I32 ||
    type === TYPE.U64 ||
    type === TYPE.I64
  );
}

function safeNumber(value: bigint): number | undefined {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(value)
    : undefined;
}

/**
 * Sequential reads through one buffer of `CHUNK_BYTES`. Every read and skip is checked against
 * the file's size and `MAX_SCAN_BYTES` first, so a claimed length can never make it allocate or
 * read more than that.
 */
class ChunkReader {
  readonly size: number;
  private readonly handle: FileHandle;
  private readonly buffer = Buffer.alloc(CHUNK_BYTES);
  /** File offset of `buffer[0]`, and how many bytes of it are valid. */
  private bufferStart = 0;
  private bufferLength = 0;
  /** The next byte to read. */
  private position = 0;
  /** Steps since the event loop last had a turn. */
  private steps = 0;

  constructor(handle: FileHandle, size: number) {
    this.handle = handle;
    this.size = size;
  }

  get remaining(): number {
    return this.size - this.position;
  }

  private check(length: number): void {
    if (length > this.remaining) throw new GgufError("truncated", "the header ends early");
    if (this.position + length > MAX_SCAN_BYTES) {
      throw new GgufError("too-large", "the header is larger than dawg reads");
    }
  }

  /** `length` bytes (at most `CHUNK_BYTES`), valid until the next read. */
  async bytes(length: number): Promise<Buffer> {
    this.check(length);
    const offset = this.position - this.bufferStart;
    if (offset < 0 || offset + length > this.bufferLength) {
      const want = Math.min(CHUNK_BYTES, this.size - this.position);
      let filled = 0;
      while (filled < want) {
        const { bytesRead } = await this.handle.read(
          this.buffer,
          filled,
          want - filled,
          this.position + filled,
        );
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      this.bufferStart = this.position;
      this.bufferLength = filled;
      if (filled < length) throw new GgufError("truncated", "the file ended while being read");
    }
    const start = this.position - this.bufferStart;
    this.position += length;
    return this.buffer.subarray(start, start + length);
  }

  /**
   * Lets the event loop run every `STEPS_PER_YIELD` steps. Between 1 MiB reads every await is a
   * microtask, so stepping over a large vocabulary would otherwise hold the app's main process
   * for the whole scan.
   */
  async breathe(): Promise<void> {
    this.steps += 1;
    if (this.steps < STEPS_PER_YIELD) return;
    this.steps = 0;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async skip(length: number): Promise<void> {
    this.check(length);
    this.position += length;
  }

  async u32(): Promise<number> {
    return (await this.bytes(4)).readUInt32LE(0);
  }

  async u64(): Promise<bigint> {
    return (await this.bytes(8)).readBigUInt64LE(0);
  }

  /** A u64 count, refused past `max`. */
  async count(what: string, max: number): Promise<number> {
    const value = await this.u64();
    if (value > BigInt(max)) throw new GgufError("too-large", `${what} ${value} is past ${max}`);
    return Number(value);
  }

  /**
   * A string: its UTF-8 text when it is at most `keepBytes` long, otherwise null with its bytes
   * stepped over. Longer than `MAX_GGUF_STRING_BYTES` or past the end of the file is an error.
   */
  async string(keepBytes: number): Promise<string | null> {
    const length = await this.u64();
    if (length > BigInt(MAX_GGUF_STRING_BYTES)) {
      throw new GgufError("too-large", `a string of ${length} bytes is past the limit`);
    }
    const n = Number(length);
    if (n > keepBytes) {
      await this.skip(n);
      return null;
    }
    return (await this.bytes(n)).toString("utf8");
  }
}
