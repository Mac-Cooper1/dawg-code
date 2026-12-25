# Intel MacBook Pro measurements, 25 December 2026

How the catalog's smallest model starts and works on a slow Mac: the wait for the first reply with each prompt set, with and without a saved start; how fast the machine reads and writes; and the eight easy coding tasks.

**This is not the reference Mac, and not a Mac the app is built for first.** It is a 2019 Intel laptop. The bundled runtime finds no graphics chip it can use there and runs on four CPU cores, so the times below are near the slowest anyone will see. The Mac mini M4 in [`../mac-mini`](../mac-mini/README.md) read 58 tokens a second with a model several times this size.

| Carries over to other Macs | Does not carry over |
| --- | --- |
| The size of each start in tokens, and the tools' share of it | Tokens per second, and every time in seconds |
| That a restored start costs a fraction of a second, plus the first message | Pass rates as a score: each task ran once |
| What llama-server b12359 sends while it reads | |

## Main results

1. **From cold, the first reply takes minutes.** 7 min 41 s with the full set and 4 min 9 s with the lean set. Nearly all of it is reading the start: 9,571 and 5,295 tokens at about 22 tokens a second.
2. **With a saved start it takes seconds.** 20 s and 16 s. Restoring the file took 0.42 s and 0.22 s. The rest is the first message (about 200 tokens) and the model's own thinking and writing.
3. **The lean set is 55% of the full one.** It is what this model starts with unless told otherwise.
4. **Tools are most of every start:** 7,736 of 9,571 tokens (81%) in the full set and 3,977 of 5,295 (75%) in the lean set.
5. **The 4B model passed 7 of the 8 easy tasks** with the lean set, each run once. It made 28 tool calls and none was malformed.
6. **This laptop reads about 23 tokens a second and writes 5 to 6.**

## The machine

| | |
| --- | --- |
| Mac | MacBook Pro 13-inch, 2019 (MacBookPro15,4) |
| CPU | Intel Core i7-8557U, 1.7 GHz: 4 cores, 8 threads |
| Graphics | Intel Iris Plus 645. Not used: `llama-server --list-devices` names only Accelerate |
| Memory | 16 GB |
| macOS | 15.7.9 (24G830) |

## Method

- Dawg Code at main `1a164fa2` with pull requests 65 (evals), 66 (prompt sets) and 67 (saved starts) merged in. llama-server b12359, the x64 build that `scripts/fetch-runtime.ts` installs, on 4 threads.
- Model: the catalog's `qwen3.5-4b-q4`, `Qwen3.5-4B-IQ4_XS.gguf` (2,477 MB), checksum as in the catalog. Window 32,768.
- Server arguments as `buildLaunchArgs` gives them: `-c 40960 -np 2 -ngl all --cache-ram 4096 --ctx-checkpoints 8 --checkpoint-min-step 256 --kv-unified --kv-unified-per-slot 32768 --no-cache-idle-slots`.
- **First reply:** `dawg -p "Say hi in one short sentence." --model-file <file> --model qwen3.5-4b-q4 --prompt-set <set>`, in a new project with an empty home folder. So no instruction file, memory or skill of a person is in the start. "From cold" is the first run with an empty data folder. "Restored" is the next run with the same one. Each of the four cases ran once.
- Times are from sending the prompt, with the model loaded. Loading took 5.0 to 6.6 s each time, with the file in macOS's file cache.
- **Speed:** `speed --sizes 2000,6000 --runs 2` against a server that stays up, started with the arguments above.
- **Coding tasks:** `run --agent dawg --levels 1 --prompt-set lean --trials 1 --timeout-scale 3`, through the recording proxy to that server. There Dawg Code talks to the server as to any outside endpoint: it saves no start and gets no reading progress.
- The Claude desktop app was open and ran the measurements. Unit tests of another change ran on the machine during the first coding task, so its reading was slower than the rest.
- The desktop app itself was not run.

## First reply

| | Full set | Lean set |
| --- | --- | --- |
| The start: instructions and tools | 9,571 tokens | 5,295 tokens |
| From cold: reading the start | 440 s | 234 s |
| From cold: first thinking | 453 s | 245 s |
| **From cold: first word of the reply** | **461 s (7 min 41 s)** | **249 s (4 min 9 s)** |
| Saving the start | 1.1 s, 525 MB | 0.9 s, 384 MB |
| Restored: restoring the start | 0.42 s | 0.22 s |
| Restored: first thinking | 13.1 s | 11.0 s |
| **Restored: first word of the reply** | **19.9 s** | **15.8 s** |

What each start is made of, as the session counts it:

| Part | Full set | Lean set |
| --- | --- | --- |
| Instructions | 1,379 | 1,314 |
| Memory | 451 | none |
| Tools | 7,736 (21 tools) | 3,977 (10 tools) |
| The first message, with its note on the project | 229 | 217 |

- **The saved start did its job with a catalog model.** The request after a restore found 9,560 of 9,758 tokens in the cache (full) and 5,284 of 5,483 (lean).
- **This template refuses a system message with no user message.** The start is then read with a one-character user message, as `readAlone` does. The server logs the refusal once per start.
- **A restored start still waits for the first message.** Its 200 or so tokens took 11 to 13 s here, more than their share at the machine's reading speed.
- **A start is one project's only when something of the project is in it.** With the lean set and no instruction file, the start is the same in every folder. The full set's memory part names the project's memory folder, so each project reads its own.
- Restores were from macOS's file cache, as the files had just been written.

## Speed

| Tokens read | Reading, tokens/s | Generating, tokens/s |
| --- | --- | --- |
| 2,000 | 23.5 | 6.4 |
| 6,000 | 22.7 | 5.4 |

Medians of two runs, 64 tokens generated in each. The starts above were read at 21.8 (full) and 22.7 (lean) tokens a second.

## Memory

During the coding tasks the server's footprint was 2,487 MB (peak 2,838 MB), beside the 2,477 MB of weights, which are memory-mapped. The machine had 4.7 GB of swap in use at the time, from everything else that was open.

## Easy coding tasks

`qwen3.5-4b-q4` with the lean set, one run of each level-1 task, time limits times three: **7 of 8 passed.**

| Task | Result | Time | Requests | Tool calls | What the model did |
| --- | --- | --- | --- | --- | --- |
| `add-default-parameter` | Passed | 453 s | 4 | 4 | Read both files, then edited each: the parameter with its default, and the one call that passes it |
| `change-json-value` | Failed | 112 s | 3 | 2 | Changed the site's `interval_seconds`, the first in the file, not the greenhouse sensor's |
| `change-value-in-two-files` | Passed | 303 s | 5 | 6 | Searched for the number, read and edited the two files, then searched again to check |
| `create-small-module` | Passed | 162 s | 3 | 2 | Wrote the file, then tried it with `python3` |
| `fix-one-line-bug` | Passed | 268 s | 6 | 6 | Ran the tests, read the test and the code, changed `Math.floor` to `Math.ceil`, ran the tests again |
| `fix-syntax-error` | Passed | 181 s | 5 | 4 | Named a folder that does not exist; the error named the right one. Then read the script, added the missing bracket and ran it |
| `note-one-fact` | Passed | 116 s | 3 | 2 | Read the handbook and wrote the current pump's part number |
| `run-script-save-output` | Passed | 90 s | 3 | 2 | Ran the script into the file, then read the file |

- **Tool calls were well formed:** none of the 28 was malformed.
- **The first task read the whole start,** 5,550 tokens in 296 s.
- **Later tasks found the start in the server's cache,** though each task has a folder of its own. Their first answer came after a median of 41 s. Each found 5,034 tokens there, 250 fewer than a saved start gives, and read about 490. The server's log at this level does not say why; the Mac mini notes describe a model that can only go back to a checkpoint.
- Each task ran once, so this says what the model can do, not how often.

## An outside server

Dawg Code stops waiting for a server that has sent nothing for five minutes, and asks once more (`DEFAULT_IDLE_MS`). Only the bundled runtime is asked for reading progress, so a slow first read on an outside server looked like it could run into that. With llama-server it does not:

- **The full set through `--endpoint` answered at the first attempt.** Right after the coding tasks, `dawg -p ... --endpoint http://127.0.0.1:<port>/v1 --prompt-set full` sent one request. The server read all 9,761 tokens in 457 s, and the first word came after 465 s.
- **llama-server keeps the connection alive itself.** Asked directly, with no `return_progress`, b12359 sent its headers after 0.3 s and then an empty SSE comment (`:`) every 30 s until the first token, 200 s in. Each one restarts Dawg Code's clock.
- **The person sees no progress there.** The session said "Working" for all 457 s. With the bundled runtime it says that it is reading its instructions, and how far it is.
- **None of the 9,761 tokens came from the cache,** though the slot held a conversation whose first 3,500 or so tokens were the same (the lean set's). So a change of prompt set cost a whole read with this model.
- A server that sends nothing while it reads was not tried.

## For the design

- **Read the start before the first chat.** The saved start only helps from the second chat on. Reading and saving it when a model is first loaded would move these minutes to a moment when nobody is waiting.
- **The tools are where the tokens are.** The lean set's ten tools cost 3,977 tokens, three times its instructions. Shorter descriptions for small models would cut the cold start and leave more of a 32K window for the work. Pass rates have to say whether they still work.
- **Keep a project's own text out of the saved start.** Then one start serves every project, whatever its instruction files and memory.
- **Ask an outside llama-server for reading progress too.** It answers `/props` like the bundled one, and today a person waiting minutes for it sees only "Working".

## Files

| File | What |
| --- | --- |
| `waits.json` | The four first-reply runs |
| `speed.json` | The speed runs, as `speed` wrote them |
| `coding-level-1-lean.jsonl` | The eight result rows, as `run` wrote them (folders shortened) |
| `scoreboard.md` | `report` on those rows |
| `outside-server.json` | The session through `--endpoint`, and what the server sent while it read |
