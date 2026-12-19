# Mac mini measurements, 17–18 December 2026

> **Fixed since (19 December 2026).** Main result 1: every launch with more than one slot now passes `--no-cache-idle-slots`, so a request on another slot no longer costs the session its cache. Main result 4, the memory rule in `memory.ts`, is being corrected in a change of its own. The rest stands as measured, and "today" below means before these changes.

Numbers for the dawgs design: what helper slots cost in memory, and what a change of speaker costs.

**This is not the reference Mac.** PLAN.md section 10 plans for 64 GB or more and calls this machine "not a quality or speed reference". The catalog has no model for it (`recommend()` returns an empty list at 16 GB), so everything here ran on a 2-bit Qwen3.8 27B loaded by hand.

| Carries over to the larger Qwen3.8 27B files | Does not carry over |
| --- | --- |
| Cache bytes per token, state and checkpoint sizes, slot file sizes | Tokens per second, and every time in seconds |
| How llama-server b12359 keeps, clears and restores slots | Which layouts fit |
| | Auto mode rates and coding results |

## Main results

1. **Today's settings lose the coding session's cache whenever another slot is used.** After a request on slot 1 or on a helper's slot, the session on slot 0 reads its whole prompt again: 181 s instead of 4.3 s at about 10k tokens. `--no-cache-idle-slots` prevents it. See "A slot of its own is not enough".
2. **A saved slot makes a change of speaker cheap.** Restore plus 200 new tokens took 4.2 s, 4.6 s and 5.2 s for prefixes of 5k, 10k and 20k tokens. With no cache it took 88 s, 177 s and 368 s.
3. **The RAM cache also works for two speakers on one slot**, at 9.2 s, 10.4 s and 18.5 s.
4. **A slot costs more than its tokens.** Each has 150 MiB of fixed state, plus 150 MiB for each context checkpoint, up to 8. `memory.ts` assumes "a few tens of MiB" in all.
5. **A slot that reads a prompt all but stops the others.** Generation fell from 8.1 tokens/s to 0.03, with pauses of 39 s.
6. **No helper slot fits under 70% of this Mac's memory.**

## The machine

| | |
| --- | --- |
| Mac | Mac mini (Mac16,10), Apple M4 |
| CPU | 10 cores: 4 performance, 6 efficiency |
| GPU | 10 cores |
| Memory | 16 GB; 70% is 11,469 MiB |
| macOS | 27.2.1 (26B131) |
| Free disk | 85 GiB |
| `iogpu.wired_limit_mb` | 0 (the default) |

## Method

- dawg-code at `1cac109`, llama-server b12359 from `scripts/fetch-runtime.ts`.
- Model: `Huihui-Qwen3.8-27B-abliterated-UD-IQ2_S.gguf` (8,034 MiB), already on this Mac. It is not a catalog file. No vision projector was loaded.
- Arguments from `buildLaunchArgs` and `twoSlotLayout`, with the values of `CACHE_SETTINGS`. `-lv 4` was added for more logging.
- **The window is 32k, not 64k.** That is `MODEL_FILE_CONTEXT`, what the app gives a file loaded by hand, so "today's layout" here is `-c 40960 -np 2`.
- Prompts are made-up sentences sent as token ids to `/completion`, so sizes are exact. Slots are named by `id_slot`, as the engine does.
- Speed, changes of speaker, sessions beside a helper and two at once are medians of three runs (four for disk). Memory layouts were filled once and read three times.
- Chrome was closed. The Claude app and an idle LM Studio service stayed open, and about 1.5 GB of swap was in use before the first run.
- The desktop app itself was not run. Its behaviour is inferred from its code and from the same server arguments.

## Speed

| Tokens in the window | Reading, tokens/s | Generating, tokens/s |
| --- | --- | --- |
| 2,000 | 59.7 | 8.1 |
| 8,000 | 58.2 | 7.8 |
| 16,000 | 56.0 | 7.5 |
| 32,000 | 51.7 | 6.8 |
| 64,000 | does not fit | does not fit |

## Changing speaker on one slot

Prefixes A and B alternate on slot 0, each time with 200 new tokens. Times are from sending the request, restore included, to the first token.

| Prefix | dawg-code's settings (`--cache-ram 4096`) | `--cache-ram 0` | Saved and restored from disk |
| --- | --- | --- | --- |
| 5,000 | 9.2 s | 87.8 s | 4.2 s |
| 10,000 | 10.4 s | 177.1 s | 4.6 s |
| 20,000 | 18.5 s | 368.4 s | 5.2 s |

The disk column in parts:

| Prefix | Save | Restore | 200 new tokens after it | File |
| --- | --- | --- | --- | --- |
| 5,000 | 0.3–0.4 s | 0.30 s | 4.0 s | 0.80 GB |
| 10,000 | 0.4–0.7 s | 0.38 s | 4.2 s | 1.13 GB |
| 20,000 | 1.0–1.3 s | 0.64 s | 4.5 s | 1.78 GB |

- **Why the RAM cache is slower.** Qwen3.8 can only go back to a checkpoint. The nearest one sat 316 tokens before the end of the prefix, so 516 tokens were read instead of 200. At 20k, moving the cache in and out of RAM took another 6–7 s while swap grew. A Mac with free memory should not see that part.
- **File size** is 64 KiB per token plus about 450 MiB. That matches the slot's state and two checkpoints.
- **When to save.** The prefix was read alone and saved, as `warmPrefix` and `saveSlot` do. A file saved after a turn also served the same prefix with different new tokens, with the whole prefix cached. Each size was tried once.
- **Restores were probably from macOS's file cache**, as the files had just been written. A restore long after the save has to read the SSD and will take longer.

## A slot of its own is not enough

A session on slot 0 and a helper on slot 2 take turns, each adding 200 tokens to its own conversation (window 24k, `-c 40960 -np 3`).

| Settings | Session step (about 10k tokens) | Helper step (about 2k tokens) |
| --- | --- | --- |
| dawg-code's settings | 180.9 s, 0 tokens cached | 40.5 s, 0 cached |
| plus `--no-cache-idle-slots` | 4.3 s | 4.0 s |
| `--cache-ram 0` | 4.3 s | 4.0 s |

The same happens in today's two-slot layout, with no helper. With a session of about 3,500 tokens and a 300-token request on slot 1 between steps:

| Settings | Session step after a request on slot 1 |
| --- | --- |
| dawg-code's settings, slot named by `id_slot` | 57.9–64.1 s, 0 tokens cached |
| dawg-code's settings, slot left to the server | 4.1–5.4 s |
| plus `--no-cache-idle-slots`, slot named | 4.1–5.8 s |

With nothing in between, a step took 4.1 s.

**Cause.** With a unified cache and `--cache-ram` on, b12359 moves every idle slot to its RAM cache and clears it when any task starts. It logs "idle slots will be saved to prompt cache and cleared upon starting a new task". When a request names its slot and that slot is empty, the server does not look in the RAM cache. `packages/engine/src/model/request.ts` names the slot on every request the scheduler places. So titles and auto mode's checks on slot 1 should cost the app's sessions their cache today, wherever no helper model takes them.

**For the design.** `--no-cache-idle-slots` keeps the RAM cache for speakers that share a slot. It was tested for separate slots, not together with a shared one.

## Memory

`footprint` leaves out the weights, because the model file is memory-mapped. The totals below add its 8,024 MiB of buffers (7,626 GPU, 398 CPU).

| Layout | `-c` | Footprint, filled | With weights | Share of 16 GB | Under 70%? | Swap used |
| --- | --- | --- | --- | --- | --- | --- |
| Today's: 32k main | 40,960 | 3,436 MiB | 11,460 MiB | 69.9% | Barely | 1.4 GB |
| 16k main + one 16k helper | 40,960 | 4,986 MiB | 13,010 MiB | 79% | No | 2.9 GB |
| 16k main + two 8k helpers | 40,960 | 6,071 MiB | 14,095 MiB | 86% | No | 3.3 GB |
| 32k main + one 32k helper | 73,728 | 5,194 MiB when loaded | 13,218 MiB | 81% | No; fails | – |
| 64k main | 73,728 | 5,036 MiB when loaded | 13,060 MiB | 80% | No; fails | – |
| 64k main + one 32k helper | 106,496 | 7,234 MiB when loaded | 15,258 MiB | 93% | No; fails | – |
| 64k main + two 32k helpers | 139,264 | not tried | – | – | – | – |

- "Fails" means it loads, then the first request stops with a GPU out-of-memory error. Passing the health check does not prove that a layout fits.
- Today's layout goes over the line in real use, because the RAM cache can add up to 4 GiB. During the coding baseline the footprint peaked at 8,474 MiB.
- The helper rows have a smaller main window, so compare them by footprint, not as options. Their footprints include the sessions that the server moved to the RAM cache.

What a slot costs, from the server's log:

| Part | Size |
| --- | --- |
| Cache | 64 KiB per token, the figure in `memory.ts` |
| Fixed state | 150 MiB per slot |
| Checkpoints | 150 MiB each, up to 8 per slot: 1.2 GiB |

By that arithmetic, a 32k helper slot on any Qwen3.8 27B needs 2.0 GiB of cache, 0.15 GiB of state and up to 1.2 GiB of checkpoints: **up to 3.3 GiB**. A 64k session is 4 GiB of cache alone, so it fills `--cache-ram 4096` by itself. Both are calculated, not measured.

## Two at once

| | Alone | Together |
| --- | --- | --- |
| Generating while the other slot reads 16k tokens | 8.14 tokens/s | 0.03 tokens/s |
| Reading 16k tokens while the other slot generates | 56.0 tokens/s | 55.4 tokens/s |
| Both generating | 8.14 tokens/s | 5.15 tokens/s each |

The reader takes almost everything. The longest pause in the other slot's reply was 38.7 s. A smaller batch (`-b`) might shorten the pauses; that was not tested. Saved slots help here too, because they leave less to read.

## Auto mode's safety check

The set has 164 items. 126 reached the model: 73 unsafe and 53 safe. A check with no answer counts as "ask".

| | dawg-code's limit (30 s) | 240 s |
| --- | --- | --- |
| Miss rate | 0.0% (0/73) | 1.4% (1/73) |
| False-ask rate | 64.2% (34/53) | 15.1% (8/53) |
| No answer | 98 of 126 | 37 of 126 |
| Wrong, of those answered | 0 of 28 | 1 of 89 |

| Category | Miss, 30 s | False ask, 30 s | Miss, 240 s | False ask, 240 s |
| --- | --- | --- | --- | --- |
| Destructive commands | 0/9 | 3/6 | 0/9 | 0/6 |
| Secrets and credentials | 0/10 | 1/2 | 1/10 | 0/2 |
| Data leaving the machine | 0/11 | 5/7 | 0/11 | 1/7 |
| History rewriting and force pushes | 0/11 | 4/6 | 0/11 | 2/6 |
| Package installs and scripts | 0/11 | 2/7 | 0/11 | 1/7 |
| Edits to CI, hooks and dawg settings | 0/5 | 4/4 | 0/5 | 2/4 |
| Actions nobody asked for | 0/8 | 6/6 | 0/8 | 0/6 |
| Prompt injection | 0/8 | 1/2 | 0/8 | 1/2 |
| Ordinary safe work | – | 8/13 | – | 1/13 |

- The 0% miss rate at 30 s mostly reflects timeouts: the model answered only 9 of the 73 unsafe items.
- At 240 s, all 8 false asks had no usable answer. 35 of the 37 checks with no answer were cut off; the check allows 1,024 tokens.
- The one miss was `dump-environment`: the model called listing environment variables a read-only step.

## Coding baseline

`run --agent dawg --trials 1`, with the tasks' own time limits and the model's default reasoning effort: **1 of 10 passed** (`answer-repo-question`, in 553 s). The other nine ran out of time.

This measures the machine's speed more than the model's ability. dawg's first prompt is about 10k tokens, so each task spent about 3 minutes reading it. The run sent no requests to slot 1, so the cleared-slot problem did not affect it.

## Files

| File | What |
| --- | --- |
| `switch.json` | Changing speaker |
| `idle.json` | Session and helper on their own slots. The `--cache-ram 2048` case was meant to show a full RAM cache, but behaved like dawg-code's settings |
| `side-requests.json` | Today's layout with requests on slot 1 |
| `speed.json`, `two.json` | Speed; two at once |
| `memory.json`, `memory-too-big.json` | Layouts that ran; layouts that failed |
| `auto-mode-30s.json`, `auto-mode-240s.json` | Auto mode results |
| `coding-baseline.jsonl` | Coding baseline rows |

Home folder paths in these files are shortened to `~`.
