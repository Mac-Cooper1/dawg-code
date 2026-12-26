# Intel MacBook Pro measurements, 25 December 2026

How the catalog's smallest model starts and works on a slow Mac: the wait for the first reply with each prompt set, with and without a saved start; how fast the machine reads and writes; and the eight easy coding tasks with each set.

**This is not the reference Mac, and not a Mac the app is built for first.** It is a 2019 Intel laptop. The bundled runtime finds no graphics chip it can use there and runs on four CPU cores, so the times below are near the slowest anyone will see. The Mac mini M4 in [`../mac-mini`](../mac-mini/README.md) read 58 tokens a second with a model several times this size.

| Carries over to other Macs | Does not carry over |
| --- | --- |
| The size of each start in tokens, and the tools' share of it | Tokens per second, and every time in seconds |
| That a restored start costs a fraction of a second, plus the first message | Pass rates as a score: each task ran once |
| What llama-server b12359 sends while it reads | |
| That the full set's start differs from one project folder to the next, and that this model then reads all of it again | |

**Later measurements on the same machine**, each in its own file:

- [`faster-first-chat.md`](faster-first-chat.md) (25 and 26 December): a new chat after another chat, a start read while the person still types, a second project with the full set, and the project's text in the first note.
- [`wrong-paths.md`](wrong-paths.md) (26 December): the paths the model got wrong in these runs, what the file tools answer now, and which wording of that answer the model follows.

## Main results

1. **From cold, the first reply takes minutes.** 7 min 41 s with the full set and 4 min 9 s with the lean set. Nearly all of it is reading the start: 9,571 and 5,295 tokens at about 22 tokens a second.
2. **With a saved start it takes seconds.** 20 s and 16 s. Restoring the file took 0.42 s and 0.22 s. The rest is the first message (about 200 tokens) and the model's own thinking and writing.
3. **The lean set is 55% of the full one.** It is what this model starts with unless told otherwise.
4. **Tools are most of every start:** 7,736 of 9,571 tokens (81%) in the full set and 3,977 of 5,295 (75%) in the lean set.
5. **The 4B model passed the same 7 of the 8 easy tasks with either set,** each run once. None of its 60 tool calls was malformed.
6. **With the full set, every new project folder cost the whole read again.** The eight tasks took 82 minutes against 28 with the lean set, and 59 of the 82 were first reads. The full set's instructions name the project's memory folder, so its start differs from folder to folder, and this model then reads all of it again.
7. **This laptop reads about 23 tokens a second and writes 5 to 6.**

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
- **Coding tasks:** `run --agent dawg --levels 1 --prompt-set <set> --trials 1 --timeout-scale 3`, through the recording proxy to that server. There Dawg Code talks to the server as to any outside endpoint: it saves no start and gets no reading progress. The lean run came first. The full run followed with a newly started server.
- **The start in two folders:** `dawg -p` with each set in two new folders, against the scripted test model, and the two first requests compared byte by byte.
- **A second project:** the first-reply command once more for each set, in a second new folder, with the data folder that held the first folder's saved start.
- The Claude desktop app was open and ran the measurements. Unit tests of another change ran on the machine during the first lean coding task, so its reading was slower than the rest. Nothing else heavy ran during the full run.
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
- Restores were from macOS's file cache, as the files had just been written.

### A second project

The same command in a second new folder, with the first folder's saved start in the data folder:

| | Full set | Lean set |
| --- | --- | --- |
| The first project's saved start | Not used | Restored in 0.44 s |
| Reading the start | 435 s | Not needed |
| **First word of the reply** | **453 s (7 min 33 s)** | **19.0 s** |
| Saved starts in the data folder afterwards | 2 (1,049 MB) | 1 (384 MB) |

- **A start is one project's only when something of the project is in it.** With the lean set and no instruction file, the start is the same in every folder, and one saved start serves them all.
- **The full set's memory part names the project's memory folder,** so each project reads and saves a start of its own. The coding tasks below show the same thing on a server that stays up.

## Speed

| Tokens read | Reading, tokens/s | Generating, tokens/s |
| --- | --- | --- |
| 2,000 | 23.5 | 6.4 |
| 6,000 | 22.7 | 5.4 |

Medians of two runs, 64 tokens generated in each. The starts above were read at 21.8 (full) and 22.7 (lean) tokens a second.

## Memory

During the lean coding tasks the server's footprint was 2,487 MB (peak 2,838 MB), beside the 2,477 MB of weights, which are memory-mapped. The machine had 4.7 GB of swap in use at the time, from everything else that was open.

## Easy coding tasks

`qwen3.5-4b-q4`, one run of each level-1 task with each set, time limits times three: **7 of 8 passed with the lean set and 7 of 8 with the full set**, the same tasks.

### With the lean set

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
- **Later tasks found the start in the server's cache,** though each task has a folder of its own. Their first answer came after a median of 41 s. Each found 5,034 tokens there, 250 fewer than a saved start gives, and read about 490. 5,034 is 516 tokens before the end of the first task's first prompt: the one point before the first difference that the server could go back to.
- Each task ran once, so this says what the model can do, not how often.

### With the full set

| Task | Lean set | Time | First answer | Full set | Time | First answer |
| --- | --- | --- | --- | --- | --- | --- |
| `add-default-parameter` | Passed | 453 s | 308 s | Passed | 624 s | 469 s |
| `change-json-value` | Failed | 112 s | 41 s | Failed | 519 s | 448 s |
| `change-value-in-two-files` | Passed | 303 s | 44 s | Passed | 639 s | 455 s |
| `create-small-module` | Passed | 162 s | 58 s | Passed | 763 s | 453 s |
| `fix-one-line-bug` | Passed | 268 s | 38 s | Passed | 738 s | 453 s |
| `fix-syntax-error` | Passed | 181 s | 37 s | Passed | 568 s | 448 s |
| `note-one-fact` | Passed | 116 s | 42 s | Passed | 526 s | 452 s |
| `run-script-save-output` | Passed | 90 s | 39 s | Passed | 522 s | 450 s |
| **All eight** | **7 of 8** | **28 min 5 s** | | **7 of 8** | **81 min 40 s** | |

- **The same task failed, with the same edit.** Both runs changed the site's `interval_seconds` and left the greenhouse sensor's.
- **Tool calls:** 32 with the full set and 28 with the lean set. None was malformed.
- **Every task read the whole start.** The first request of each found 0 of its 9,845 to 9,889 tokens in the cache, and took 440 to 445 s to read. The first answer came after a median of 452 s, against 41 s with the lean set.
- **First reads were 59 of the full run's 82 minutes,** and 9 of the lean run's 28.
- **The rest took 22.4 minutes with the full set and 19.5 with the lean set.** The full run made 4 more tool calls and wrote a little slower: 4.7 to 4.9 tokens a second against 5.0 to 5.4.
- **The model shortened the task folder's long path to its last part** in 4 of the full run's 32 calls and 1 of the lean run's 28: `/workspace/...`, a folder that does not exist. Each such call failed with an error that names the project's folder, and the model went on with the right path, in `create-small-module` at the second try.
- **One run of eight tasks cannot rank the two sets.** It shows no gain here from the full set's eleven more tools.

### Why the full set read its start every time

- **The full set's instructions differ from one project folder to the next.** In two new folders the lean set's first request has the same instructions and the same tools, byte for byte. The full set's tools are the same too, but its instructions differ from character 6,715 of 8,593, where the Memory section names the project's memory folder.
- **Most of the start was still the same.** By the server's own count, the first 9,135 or so of each task's 9,850 or so tokens matched the task before (93%). That can only be so if this model reads the tools before the instructions. The folder's path then comes near the end of the start.
- **This model can only go back to a checkpoint,** and the server made its first one 516 tokens before the end of a prompt. Three measurements give that distance: the lean run's cached count (5,550 less 5,034), the first stop after the full batches while the first full task was read (9,873 less 9,357), and a checkpoint that the server's log names (9,854 less 9,338).
- **So the full set missed by about 200 tokens.** The first difference came at about token 9,135. The checkpoints of the task before began at token 9,329 to 9,373.
- **With the lean set the first difference comes in the first message,** at about token 5,350, after the checkpoint at 5,034.
- Where the server puts its checkpoints was read off these runs, not from its source. Another build or another model may differ.

## An outside server

Dawg Code stops waiting for a server that has sent nothing for five minutes, and asks once more (`DEFAULT_IDLE_MS`). Only the bundled runtime is asked for reading progress, so a slow first read on an outside server looked like it could run into that. With llama-server it does not:

- **The full set through `--endpoint` answered at the first attempt.** Right after the lean coding tasks, `dawg -p ... --endpoint http://127.0.0.1:<port>/v1 --prompt-set full` sent one request. The server read all 9,761 tokens in 457 s, and the first word came after 465 s.
- **llama-server keeps the connection alive itself.** Asked directly, with no `return_progress`, b12359 sent its headers after 0.3 s and then an empty SSE comment (`:`) every 30 s until the first token, 200 s in. Each one restarts Dawg Code's clock.
- **The person sees no progress there.** The session said "Working" for all 457 s. With the bundled runtime it says that it is reading its instructions, and how far it is.
- **None of the 9,761 tokens came from the cache,** though the slot held a conversation whose first 3,500 or so tokens were the same (the lean set's). So a change of prompt set cost a whole read with this model.
- A server that sends nothing while it reads was not tried.

## For the design

- **Read the start before the first chat.** The saved start only helps from the second chat on. Reading and saving it when a model is first loaded would move these minutes to a moment when nobody is waiting.
- **The tools are where the tokens are.** The lean set's ten tools cost 3,977 tokens, three times its instructions. Shorter descriptions for small models would cut the cold start and leave more of a 32K window for the work. Pass rates have to say whether they still work. On these eight tasks the full set's eleven more tools changed no result.
- **Keep a project's own text out of the start.** One folder path in the full set's instructions cost this model the whole read for every new project: 7 min 33 s here with the bundled runtime, and a saved start of 525 MB for each project. In the note that goes with the first message, where the working folder already is, the memory folder and its index would leave one start for every project. The same holds for a project's instruction files. Pass rates have to say whether a model follows them as well from there.
- **Ask an outside llama-server for reading progress too.** It answers `/props` like the bundled one, and today a person waiting minutes for it sees only "Working".

## Files

| File | What |
| --- | --- |
| `waits.json` | The four first-reply runs |
| `speed.json` | The speed runs, as `speed` wrote them |
| `coding-level-1-lean.jsonl` | The eight result rows of the lean run, as `run` wrote them (folders shortened) |
| `coding-level-1-full.jsonl` | The same for the full run |
| `scoreboard.md` | `report` on both |
| `start-between-folders.json` | What the two sets' starts share between project folders, and what the server reused |
| `second-project.json` | The first reply in a second project folder, with each set |
| `tool-calls.json` | Tool calls of the two coding runs that did not succeed, and those that named `/workspace` |
| `outside-server.json` | The session through `--endpoint`, and what the server sent while it read |
