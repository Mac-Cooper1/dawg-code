# Model catalog

`catalog.json` lists the models the app can download with one click. The app reads the copy it
ships with, so a change here reaches people with the next release. (`loadCatalog` can also fetch
a newer copy, falling back silently to the last good cached copy and then the bundled one, but
neither the app nor the CLI gives it a URL yet.) The schema lives in
`packages/models/src/catalog/schema.ts` and the tests in
`packages/models/src/catalog/catalog.test.ts` check this file on every run.

## File format

```json
{ "schemaVersion": 1, "version": 1, "entries": [ ... ] }
```

| Field           | Meaning                                                                         |
| --------------- | ------------------------------------------------------------------------------- |
| `schemaVersion` | Format of this file. Always `1` for now.                                        |
| `version`       | Increase by one with every change. A fetched or cached copy is used only if its version is not older than the bundled one. |
| `entries`       | One object per downloadable model and quantization.                            |

## Entry fields

| Field                 | Meaning                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------- |
| `id`                  | Stable id, lowercase: `<model>-<quant>`, for example `qwen3.8-27b-q8`. Never reuse an id for other bytes. |
| `role`                | Optional. `main` (the default) is a model a person chats with; `helper` is a tiny model for side requests (see below). |
| `displayName`         | What the user sees.                                                                                       |
| `licence.spdx`        | SPDX identifier, or `LicenseRef-<name>` when the licence is not on the SPDX list.                         |
| `licence.url`         | HTTPS link to the licence text, shown before download.                                                    |
| `source.repo`         | Hugging Face repo, `org/name`. Ungated repos only: no login is needed.                                    |
| `source.revision`     | Full 40-character commit hash, never a branch, so an entry always means the same bytes.                   |
| `source.file`         | Path of the GGUF file in the repo. Single-file models only.                                               |
| `source.sha256`       | SHA-256 of the file (`lfs.oid` in the tree API). The download is checked against it.                      |
| `source.sizeBytes`    | Exact size in bytes (`size` in the tree API).                                                             |
| `projector`           | Vision projector (`mmproj`) from the same repo and revision: `file`, `sha256`, `sizeBytes`. Required exactly when `capabilities.vision` is true. |
| `minMemoryBytes`      | Smallest unified memory (as `hw.memsize` reports it, so 32 GB is `34359738368`) the entry is offered on.   |
| `chipClasses`         | Optional. Restricts the entry to these chip classes (`base`, `pro`, `max`, `ultra`). Omit for any Apple Silicon. |
| `context.default`     | Context the runtime starts with. Must satisfy the memory rule below at `minMemoryBytes`.                  |
| `context.max`         | The model's native maximum context.                                                                       |
| `capabilities`        | `tools`, `vision`, `reasoning`, from the model card.                                                      |
| `profile`             | Id of the per-model profile (sampler, reasoning, template settings).                                      |
| `rank`                | Order among entries that fit the same machine. Higher wins; the top fitting entry is the recommendation.  |

## The memory rule

From PLAN.md section 6: **model file + projector + cache at `context.default` + 2 GiB must fit in
70% of `minMemoryBytes`.** The cache size per token is an estimate per repo in
`CACHE_BYTES_PER_TOKEN` (`packages/models/src/catalog/memory.ts`): f16 keys and values for every
full-attention layer, `2 × kv_heads × head_dim × 2 bytes`, read from the model's `config.json`.
Sliding-window and linear-attention layers keep a fixed-size state that the 2 GiB covers.

Model files added by hand get the same rule with the cost read from their GGUF header instead
(`packages/models/src/gguf/`): every layer with `attn_k` and `attn_v` tensors counts in full
(sliding-window layers too, which over-counts and is safe), layers without attention, or named
recurrent by `attention.recurrent_layers` or `full_attention_interval` as llama.cpp decides it,
count nothing, and anything uncertain (multi-head latent attention, missing keys) leaves the file
at 32K.

## Helper models

An entry with `"role": "helper"` is a tiny model that answers side requests: session titles and
WebFetch's page summaries. It runs in a second llama-server beside the main model, whatever the
main model is (the bundled runtime, Ollama, LM Studio or a remote server), so those requests
never wait for the main model or take its slots. A helper is never recommended or offered as the
main model, never becomes the default, and is listed apart (the first-run screen adds it to the
recommended download; Settings → Models has its own section).

Rules the schema and the tests check for a helper:

- Text only: no projector, `capabilities.vision` false.
- `context.default` at most 65,536. It is the helper's window (one slot), and it sizes what
  WebFetch hands it: about three characters per token, less room for the answer.
- Its licence is Apache-2.0 or MIT, and its GGUF comes from the model's own publisher.
- Thinking can be switched off: its profile sends the template option that does it.
- `minMemoryBytes` is the smallest Mac where it runs beside that Mac's recommended main model
  and still leaves the main model at least 90% of its context. The app counts the helper's
  memory (weights + cache at `context.default` + 512 MiB, `helperWorkingSetBytes`) before it
  chooses the main model's window.
- `rank` orders helpers among themselves; the app uses the best-ranked one.

## Adding an entry

1. Pick an ungated repo and get the commit hash: `GET https://huggingface.co/api/models/<repo>` → `sha`.
2. List the files at that commit: `GET https://huggingface.co/api/models/<repo>/tree/<sha>?recursive=true`.
   Copy the file's `path`, `size` and `lfs.oid` exactly. Do the same for the `mmproj` file if the
   model has vision (prefer the F16 projector).
3. Read the model card for the licence, native context length and capabilities.
4. Add the repo's cache-per-token estimate to `CACHE_BYTES_PER_TOKEN` if it is a new architecture,
   with the arithmetic in a comment.
5. Set `minMemoryBytes` to a real Mac memory size (8, 16, 18, 24, 32, 36, 48, 64, 96, 128 GiB …) where the
   memory rule holds at `context.default`; choose the highest precision that fits and never go
   below 4-bit.
6. Set `rank` so it orders correctly against existing entries on every machine it fits, and bump
   `version`.
7. Run the catalog tests. Never guess a hash, size or file name: if a value cannot be read from the
   Hugging Face API, leave the entry out.

No model enters the default catalog without passing the eval suite (PLAN.md section 6).

## Current entries (checked against the Hugging Face API on 2026-11-20; the helper on 2026-11-27; the 8 and 16 GiB entries on 2026-12-23)

| Id                   | Repo and file                                                  | Size     | Tier        | Notes |
| -------------------- | -------------------------------------------------------------- | -------- | ----------- | ----- |
| `qwen3.5-4b-q4`      | `unsloth/Qwen3.5-4B-GGUF` / `Qwen3.5-4B-IQ4_XS.gguf`           | 2.5 GB   | 8 GiB       | Text only, 32K |
| `ornith-1.5-9b-q5`   | `ornith-ai/Ornith-1.5-9B-GGUF` / `Ornith-1.5-9B-Q5_K_M.gguf`   | 6.6 GB   | 16 GiB      | Text only, 64K; MIT licence |
| `qwen3.5-9b-q4`      | `unsloth/Qwen3.5-9B-GGUF` / `Qwen3.5-9B-Q4_K_M.gguf`           | 5.7 GB   | 16 GiB      | Plus `mmproj-F16.gguf` (0.92 GB), 64K |
| `gpt-oss-20b-q4`     | `unsloth/gpt-oss-20b-GGUF` / `gpt-oss-20b-Q4_K_M.gguf`         | 11.6 GB  | 24 GiB      | Text only, 64K default context |
| `qwen3.8-27b-q4`     | `unsloth/Qwen3.8-27B-GGUF` / `Qwen3.8-27B-UD-Q4_K_M.gguf`      | 16.6 GB  | 32 GiB      | Plus `mmproj-F16.gguf` (0.93 GB), 64K |
| `qwen3.6-35b-a3b-q4` | `unsloth/Qwen3.6-35B-A3B-GGUF` / `Qwen3.6-35B-A3B-UD-IQ4_NL.gguf` | 18.0 GB | 32 GiB, base and Pro | Sparse; plus `mmproj-F16.gguf` (0.90 GB), 128K as its card advises |
| `laguna-xs-2.1-q4`   | `poolside/Laguna-XS-2.1-GGUF` / `Laguna-XS-2.1-Q4_K_M.gguf`     | 20.3 GB  | 36 GiB, base and Pro | Sparse, text only, 64K; OpenMDW-1.1 licence |
| `qwen3.8-27b-q6`     | `unsloth/Qwen3.8-27B-GGUF` / `Qwen3.8-27B-UD-Q6_K.gguf`        | 22.0 GB  | 48 GiB      | Plus projector, 128K |
| `qwen3.8-27b-q8`     | `unsloth/Qwen3.8-27B-GGUF` / `Qwen3.8-27B-Q8_0.gguf`           | 29.0 GB  | 64 GiB and up | Plus projector, 200K |
| `minicpm5-1b-q8`     | `openbmb/MiniCPM5-1B-GGUF` / `MiniCPM5-1B-Q8_0.gguf`           | 1.15 GB  | Helper, 48 GiB and up | Side requests only; 32K window, thinking off (`enable_thinking: false`) |

### Why MiniCPM5 1B is the helper

Chosen on 2026-11-27 from the tiny instruct models (0.5–2B) with an Apache-2.0 or MIT licence
and a GGUF from their own publisher: Qwen3 0.6B and 1.7B (`Qwen/Qwen3-*-GGUF`), Qwen3.5 0.8B
(`ggml-org`; Qwen3.5 2B has no publisher or llama.cpp GGUF), Granite 4.0 H 1B
(`ibm-granite`), SmolLM2 (8K context, too small for a page) and MiniCPM5 1B and 2B (`openbmb`).
MiniCPM5 1B is the newest (May 2026), has a documented no-think mode switched by the same
`enable_thinking` option Qwen uses, a 128K native context, and a small cache: 24 KiB a token
against Qwen3 1.7B's 112 KiB, so a 32K window costs 768 MiB instead of 3.5 GiB. The 2B is
stronger but documents only its thinking mode. Its quality on our own side-request tasks is not
measured yet.

### Why these models for 8 and 16 GB Macs

Added on 2026-12-23, at the owner's request, so that every Apple silicon Mac has a catalog model.
Each ranks below every larger entry (ranks 1, 4 and 5 against gpt-oss's 10), so it is the
recommendation only where nothing larger fits, and is listed under More options elsewhere.

Candidates were the small instruct models with tool calling, a permissive licence, an ungated
GGUF and llama.cpp support in the pinned build. All three chosen use llama.cpp's `qwen35`
architecture, as Qwen3.8-27B does, and Qwen3.5's tool-call format. One in four of their layers
keeps keys and values (the rest are Gated DeltaNet), so a token of context costs 32 KiB.

- **8 GiB: Qwen3.5-4B, IQ4_XS.** The memory rule leaves 3.6 GiB for weights and cache. IQ4_XS
  (2.48 GB, 4.25 bits a weight) is the most precise file that keeps the whole 32K window beside
  the app's 8K utility slot; Q4_K_M (2.74 GB) would cut it to 25K. Text only: the 0.67 GB
  projector would cut it to 13K.
- **16 GiB: Ornith-1.5-9B, Q5_K_M.** Qwen3.5-9B further trained for coding agents by its
  publisher, under MIT. Its card reports 47 on Terminal-Bench 2.1 with Claude Code as the harness
  and 70.6 on SWE-bench Verified, against 18.9 and 53.2 for Qwen3.5-9B; those are the
  publisher's own figures, and no independent run confirmed them. Q5_K_M (6.64 GB) is the most
  precise file whose whole 64K window fits beside the utility slot (Q6_K would get 61K). Text
  only: its projector is published only in BF16. Its chat template is Qwen3.5's except that it
  keeps the reasoning of every earlier reply. The Hugging Face repos have no licence file (the
  card's metadata says MIT), so the entry links the licence in the publisher's GitHub repo.
- **16 GiB: Qwen3.5-9B, Q4_K_M with the F16 projector.** The official model, for anyone who
  wants Qwen's own weights or image input. With the 0.92 GB projector, Q4_K_M keeps the whole
  64K window; Q5_K_M would get 63K.

Left out (sizes and configs read on 2026-12-23):

- Gemma 4 12B (Apache-2.0): behind Qwen3.5-9B on SWE-bench Verified in other labs' comparisons
  (30.6 against 50.8 in K2-Horizon's card). Gemma 4 E4B: 4.4 GiB even at IQ4_XS, too large for
  8 GB.
- K2-Horizon 3.7B and 7B (Apache-2.0, strong published scores): every one of their 36 layers
  keeps keys and values (144 KiB a token for both), so a 32K window alone is 4.5 GiB. They also
  use their own tool-call format.
- Granite 4.2 8B: every layer keeps keys and values (160 KiB a token), so 4-bit weights and a
  32K window need 10 GiB against the 9.2 GiB a 16 GB Mac has.
- MiniCPM5 15B-A2.5B: 8.5 GiB at Q4_K_M, which leaves too little for a 32K window on 16 GB.

None of the three chosen has passed the eval suite yet.
