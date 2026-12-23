import { stat } from "node:fs/promises";
import path from "node:path";
import { type GgufHeader, type GgufTensorInfo, type GgufValue, readGgufHeader } from "./header.ts";

/**
 * What a GGUF file's cache costs per token of context, worked out from its header alone, so a
 * model file the person picked can get a window sized for this Mac's memory like a catalog model.
 *
 * The cost assumes llama.cpp's default f16 cache (2 bytes per element): dawg never passes
 * `--cache-type-k` or `--cache-type-v` (see runtime/args.ts). Whatever is not certain makes the
 * cost unknown rather than low, because a cost that is too low gives a window that does not fit.
 */

/** Bytes per cached element in llama.cpp's default f16 cache. */
const F16_BYTES = 2;
/** A trained context past this is not a real one. */
const MAX_TRAINED_CONTEXT = 1 << 27;
/** Split models in llama.cpp's naming never have this many parts; more is a broken header. */
const MAX_SPLIT_PARTS = 1000;

/** Keys the cost needs, under any architecture prefix (the prefix is checked once it is known). */
const KEPT_KEY =
  /^[^.]+\.(context_length|embedding_length|block_count|nextn_predict_layers|full_attention_interval|attention\.(head_count|head_count_kv|key_length|value_length|kv_lora_rank|recurrent_layers))$/;
/** A layer's attention weights: separate K and V, or one fused QKV. */
const ATTENTION_TENSOR = /^blk\.(\d+)\.(attn_k|attn_v|attn_qkv)\.weight$/;
/** Multi-head latent attention (DeepSeek's) caches a compressed latent, not K and V. */
const MLA_TENSOR = "attn_kv_a_mqa";
/** llama.cpp's names for the parts of a split model: `<prefix>-00001-of-00003.gguf`. */
const SPLIT_NAME = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;

const headerOptions = {
  keepKey: (key: string) =>
    key === "general.architecture" || key === "split.count" || KEPT_KEY.test(key),
  keepTensor: (name: string) => ATTENTION_TENSOR.test(name) || name.includes(MLA_TENSOR),
};

export interface GgufCacheCost {
  /** Cache bytes per token of context, or null when it cannot be known for sure. */
  cacheBytesPerToken: number | null;
  /** `<arch>.context_length`, the window the model was trained for, when the file gives a sane one. */
  trainedContext: number | null;
  /** Why the cost is unknown. */
  reason?: string;
}

export interface ModelFileCache extends GgufCacheCost {
  /** Bytes loaded as weights: the file, or every part of a split model. Null when unknown. */
  weightsBytes: number | null;
}

/**
 * The cost per token from a header's metadata and attention tensors (for a split model, the
 * tensors of every part).
 *
 * - A layer with `attn_k` and `attn_v` keeps both for every token: `dims[1]` of each is its
 *   width, so it costs `(k + v) × 2` bytes per token.
 * - A layer with a fused `attn_qkv` takes its widths from metadata: `head_count_kv × key_length`
 *   and `head_count_kv × value_length`, the lengths defaulting to `embedding_length / head_count`.
 * - A layer with neither, or one the metadata names recurrent (see `recurrentLayers`), keeps a
 *   fixed-size state instead, which the rule's 2 GiB overhead covers: it costs nothing per token,
 *   whatever tensors it has. Gated DeltaNet layers carry an `attn_qkv` of their own, so only the
 *   metadata can tell them from fused attention.
 *
 * Sliding-window layers have `attn_k` and `attn_v` too and are counted as if they cached the whole
 * window. That over-counts (gpt-oss by about 2×), which only makes the window smaller than it could
 * be, never too large.
 */
export function cacheCostFromHeader(
  header: Pick<GgufHeader, "metadata">,
  tensors: readonly GgufTensorInfo[],
): GgufCacheCost {
  const meta = header.metadata;
  const arch = meta.get("general.architecture");
  if (typeof arch !== "string" || arch.length === 0) {
    return unknown(null, "the file does not name its architecture");
  }
  const key = (name: string) => meta.get(`${arch}.${name}`);
  const trainedContext = positiveInt(key("context_length"), MAX_TRAINED_CONTEXT);

  const mla =
    tensors.some((tensor) => tensor.name.includes(MLA_TENSOR)) ||
    [...meta.keys()].some((name) => name.endsWith(".attention.kv_lora_rank"));
  if (mla) return unknown(trainedContext, "the model uses multi-head latent attention");

  const layers = new Map<number, { k?: GgufTensorInfo; v?: GgufTensorInfo; qkv?: boolean }>();
  for (const tensor of tensors) {
    const match = ATTENTION_TENSOR.exec(tensor.name);
    if (!match) continue;
    const index = Number(match[1]);
    const layer = layers.get(index) ?? {};
    if (match[2] === "attn_k") layer.k = tensor;
    else if (match[2] === "attn_v") layer.v = tensor;
    else layer.qkv = true;
    layers.set(index, layer);
  }
  if (layers.size === 0) return unknown(trainedContext, "no layer has attention");

  const recurrent = recurrentLayers(key);
  let total = 0;
  for (const [index, layer] of layers) {
    if (recurrent(index)) continue;
    let width: number | null;
    if (layer.k || layer.v) {
      const k = layer.k?.dims[1];
      const v = layer.v?.dims[1];
      width = k !== undefined && v !== undefined ? k + v : null;
    } else {
      width = fusedWidth(key, index);
    }
    if (width === null) return unknown(trainedContext, `layer ${index}'s cache size is unclear`);
    total += width * F16_BYTES;
  }
  if (!Number.isSafeInteger(total) || total <= 0) {
    return unknown(trainedContext, "no layer keeps a cache");
  }
  return { cacheBytesPerToken: total, trainedContext };
}

/**
 * Which layers are recurrent, decided from metadata as llama.cpp does for hybrid models
 * (qwen35.cpp's load_arch_hparams):
 * - `<arch>.attention.recurrent_layers`, one flag per layer (written as bools), wins when present;
 * - otherwise `<arch>.full_attention_interval` F: layer i is recurrent when it is below
 *   `block_count − nextn_predict_layers` and `(i + 1) % F != 0`.
 * Without either, no layer is taken as recurrent and every attention tensor counts: an
 * over-count, which is the safe side. Multi-token-prediction layers (from `block_count − nextn`
 * up) are counted when they have attention tensors, though llama.cpp mostly keeps them out of the
 * main cache: safe too.
 */
function recurrentLayers(key: (name: string) => GgufValue | undefined): (layer: number) => boolean {
  const flags = key("attention.recurrent_layers");
  if (Array.isArray(flags)) return (layer) => (flags[layer] ?? 0) !== 0;
  const interval = positiveInt(key("full_attention_interval"));
  const blocks = positiveInt(key("block_count"));
  if (interval === null || blocks === null) return () => false;
  const nextn = key("nextn_predict_layers");
  const mtp = typeof nextn === "number" && Number.isSafeInteger(nextn) && nextn > 0 ? nextn : 0;
  return (layer) => layer < blocks - mtp && (layer + 1) % interval !== 0;
}

/** K plus V width of a fused-QKV layer, from metadata; null when a key it needs is missing or odd. */
function fusedWidth(key: (name: string) => GgufValue | undefined, layer: number): number | null {
  const kvHeads = perLayer(key("attention.head_count_kv"), layer);
  if (kvHeads === null) return null;
  if (kvHeads === 0) return 0;
  const heads = perLayer(key("attention.head_count"), layer);
  const embedding = positiveInt(key("embedding_length"));
  const defaultLength =
    heads !== null && heads > 0 && embedding !== null && embedding % heads === 0
      ? embedding / heads
      : null;
  const keyLength = positiveInt(key("attention.key_length")) ?? defaultLength;
  const valueLength = positiveInt(key("attention.value_length")) ?? defaultLength;
  if (keyLength === null || valueLength === null) return null;
  return kvHeads * (keyLength + valueLength);
}

/** One number for every layer, or this layer's entry of a per-layer array. */
function perLayer(value: GgufValue | undefined, layer: number): number | null {
  const entry = Array.isArray(value) ? value[layer] : value;
  return typeof entry === "number" && Number.isSafeInteger(entry) && entry >= 0 ? entry : null;
}

function positiveInt(value: GgufValue | undefined, max = Number.MAX_SAFE_INTEGER): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max
    ? value
    : null;
}

function unknown(trainedContext: number | null, reason: string): GgufCacheCost {
  return { cacheBytesPerToken: null, trainedContext, reason };
}

/**
 * Reads a model file's header and works out its cache cost and weights. Never rejects: a file
 * that cannot be read, is not a sound GGUF, or is part of a split model with parts missing gives
 * a null cost and the reason.
 */
export async function readModelFileCache(file: string): Promise<ModelFileCache> {
  try {
    const header = await readGgufHeader(file, headerOptions);
    const size = (await stat(file)).size;
    const parts = header.metadata.get("split.count");
    if (parts === undefined || parts === 1 || parts === 0) {
      return { ...cacheCostFromHeader(header, header.tensors), weightsBytes: size };
    }
    return await readSplit(file, header, parts);
  } catch (error) {
    return {
      cacheBytesPerToken: null,
      trainedContext: null,
      weightsBytes: null,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * A split model: the metadata is in the first part, the tensors spread over all of them, and the
 * weights are every part's size together. Every part must sit beside the first under llama.cpp's
 * names; otherwise nothing is known.
 */
async function readSplit(
  file: string,
  picked: GgufHeader,
  parts: GgufValue,
): Promise<ModelFileCache> {
  const missing = (reason: string): ModelFileCache => ({
    cacheBytesPerToken: null,
    trainedContext: null,
    weightsBytes: null,
    reason,
  });
  if (
    typeof parts !== "number" ||
    !Number.isInteger(parts) ||
    parts < 1 ||
    parts > MAX_SPLIT_PARTS
  ) {
    return missing(`split.count ${String(parts)} is not a part count`);
  }
  const name = SPLIT_NAME.exec(path.basename(file));
  if (!name || Number(name[3]) !== parts) {
    return missing(`the file is one of ${parts} parts but is not named like one`);
  }
  const prefix = path.join(path.dirname(file), name[1] as string);
  const partPath = (n: number) =>
    `${prefix}-${String(n).padStart(5, "0")}-of-${String(parts).padStart(5, "0")}.gguf`;

  let weightsBytes = 0;
  const tensors: GgufTensorInfo[] = [];
  let first: GgufHeader | null = null;
  for (let n = 1; n <= parts; n++) {
    const part = partPath(n);
    const info = await stat(part).catch(() => null);
    if (!info?.isFile())
      return missing(`part ${n} of ${parts} (${path.basename(part)}) is missing`);
    weightsBytes += info.size;
    const header = part === file ? picked : await readGgufHeader(part, headerOptions);
    if (n === 1) first = header;
    tensors.push(...header.tensors);
  }
  return { ...cacheCostFromHeader(first as GgufHeader, tensors), weightsBytes };
}
