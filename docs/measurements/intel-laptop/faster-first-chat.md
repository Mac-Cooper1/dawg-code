# The faster first chat, measured (25 and 26 December 2026)

What the changes after the first measurements do on the same slow Mac: a new chat after another chat, a start read while the person still types, a second project with the full prompt set, whether a small model follows a project's instruction file from the first note, and the eight easy tasks with the project's text there.

The machine, the model (`qwen3.5-4b-q4`, the catalog's smallest) and the server build (llama-server b12359 on four CPU threads) are those of [`README.md`](README.md) in this folder. Every time here is this laptop's. The code is pull request 70 (early reads; the saved start put back on a change of conversation) and pull request 71 (a project's text in the first note).

## Main results

1. **A new chat after a chat that read files: 4 min 36 s before, 29 s now.** Before, the server read all 5,483 tokens of the new chat's prompt again, though its start was on disk. Now the start is restored first and 200 tokens are read.
2. **A start read while the person types.** From cold the first word took 4 min 9 s after sending. With the session open 120 s before the message it took 2 min 2 s, and with 280 s, 18 s.
3. **A second project with the full set: 34 s with the project's text in the first note,** and one saved start for both projects. With the text in the system message it was 7 min 33 s and a second file of 525 MB (measured the same afternoon).
4. **The model followed a project's instruction file as often from the first note as from the system message:** 2 of 3 tasks with either, one run each, the same tasks. After the first task of each run, which reads from cold, both later tasks began on the server's copy of the start with the note (first token after 43 s and 31 s). With the text in the system message one did (31 s) and one read everything again (301 s).
5. **The eight easy tasks with the full set took as long with the text in the note as with it in the system message: 82 min 54 s against 81 min 40 s, and 7 of 8 passed both times.** Reading fell from 64 to 39 minutes: 5 of the 7 later tasks began on the start the server still held (first token after 35 to 41 s, where it had been 440 to 445 s). The other 2 read everything again, each after a long task. Writing rose from 17 to 43 minutes, in two tasks.
6. **Going back to an earlier chat still reads its conversation again:** 66 s for one of 1,003 tokens. The start is restored; what came after it is kept nowhere.

## Method

- **A new chat after another chat:** one launch of the bundled server, driven through `dawg acp --model-file <file> --model qwen3.5-4b-q4 --prompt-set lean --permission-mode bypassPermissions`. A first session does some work; then a second session opens in another folder and is asked to say hi. The data folder already held the lean set's saved start. Times are from sending a prompt to the end of its turn.
- **The early read:** a session through the SDK's `query()` with a streamed prompt, so the first message can be sent some time after the session opened. Nothing was saved before. Times are from sending the message.
- **A second project:** the same, with `DAWG_PROJECT_TEXT=note` and the full set, in two folders with different `AGENTS.md` files and one data folder.
- **Tasks:** `run --agent dawg --prompt-set <set> --project-text <place> --trials 1 --timeout-scale 3` through the recording proxy to a server that stays up. There Dawg Code talks to the server as to any outside endpoint: no start is saved or restored, and what is reused is the server's own doing. The server runs with the options of the bundled runtime, eight checkpoints to a slot among them.
- Each case ran once. The desktop app itself was not run.

## A new chat after another chat

| | First chat | The new chat after it | Prompt tokens the server read for it |
| --- | --- | --- | --- |
| Before, small results | 3 min 12 s: five small files written and read back | 35 s | 199 |
| Before, large results | 14 min 15 s: ten files of about 1,200 tokens read | **4 min 36 s** | 5,483, all of them |
| Now, large results | 13 min 13 s: the same | **29 s** | 200 |

- **A saved start carries its checkpoints.** The server logged that it restored 3 context checkpoints with the file: at tokens 4,779 and 5,284 (the end of the start), and one after it.
- **The server dropped them during the first chat.** With eight checkpoints to a slot it erased the oldest as new ones came: the one at token 5,284 went during the fourth file. This model can only go back to a checkpoint, so from then on nothing of the start could be reused on that slot.
- **Before, the new chat read everything:** 5,483 tokens in 4 min 22 s.
- **Now the start is restored first,** over the old conversation: 1.6 s, then 200 tokens in 12 s.
- **After a chat with small results the checkpoint was still there,** and the new chat was quick before the change too (199 tokens read).
- **Going back to the first chat** (the first run's last step) read its whole conversation again from the end of the start: 1,003 tokens, 66 s. On the bundled runtime requests name their slot, and the server's in-memory prompt cache took no part.

## The early read

| First message sent | First thinking | First word of the reply |
| --- | --- | --- |
| With the session (before the change) | 245 s | 249 s (4 min 9 s) |
| 120 s after the query began | 115 s | **2 min 2 s** |
| 280 s after the query began | 11 s | **18 s** |

- **The session says what it does.** 4.2 s in, idle: "Reading its instructions, so the first reply comes sooner." It read for about 224 s and went back to plain idle.
- **A message sent during the read joins it.** The status became "Reading its instructions for the first time. Later chats start sooner.", with its progress, and the read was not started again: the turn waited for what was left.
- **A message sent after it finds the start saved:** 5,284 of 5,482 prompt tokens came from the cache.
- An early read acts only on a slot that has carried no request since the model was loaded, so it helps the first chat after the app or the model starts. Later chats get the saved start put back, as above.

## A second project with the full set

| | Project A, from cold | Project B, after it |
| --- | --- | --- |
| The start | 9,508 tokens, read and saved (523 MB) | Restored in 0.3 s |
| Prompt tokens from the cache | 9,497 of 9,974 | 9,497 of 9,971 |
| **First word of the reply** | 7 min 39 s | **34 s** |

- Each project had its own `AGENTS.md`, and memory was on. With the text in the first note the system message and the tools were the same in both, so project B used project A's file.
- The first note is longer for it: 474 tokens were read after the restore, where the default placement reads about 200.
- With the text in the system message (the default), the second project read all of its start again and saved a second file: 7 min 33 s and 525 MB, measured the same afternoon.

## Three tasks where the instruction file decides

`change-group-limit`, `write-up-recipe` and `list-tools-out` each have an `AGENTS.md` with one rule that the prompt does not mention and no other file shows. Lean set, one run each, in this order, each placement on its own launch of the server.

| Task | In the system message | Time | First token | From the cache, first request | In the first note | Time | First token | From the cache, first request |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `change-group-limit` | Passed | 561 s | 306 s | 0 of 5,757 | Passed | 597 s | 326 s | 0 of 5,803 |
| `write-up-recipe` | Failed | 358 s | 31 s | 5,241 of 5,777 | Failed | 291 s | 43 s | 5,284 of 5,828 |
| `list-tools-out` | Passed | 761 s | 301 s | 0 of 5,773 | Passed | 372 s | 31 s | 5,284 of 5,820 |

- **The same two rules were followed and the same one was not.** In `write-up-recipe` the model read an old recipe and copied its form both times; the old recipes do not have the line the file asks for.
- **The first task of each run read its start from cold,** whatever the place: 306 s and 326 s to the first token.
- **With the note both later tasks began on the first task's start:** 5,284 of about 5,828 prompt tokens came from the server's cache, and the first token after 43 s and 31 s.
- **With the text in the system message one did and one did not.** There the starts differ from the instruction file on, near the end of the system message. `write-up-recipe` found a checkpoint just before that point (5,241 of 5,777 tokens from the cache, 31 s). The server erased that checkpoint during request 9 of 9 of the same task, so `list-tools-out` found none and read everything (301 s).
- **Three tasks, one run each, are no pass rate.** They show no loss from the note here.

## The eight easy tasks, full set: the text in the first note against the system message

The same eight tasks, one run each: with the project's text in the system message (the default; the afternoon's run in [`README.md`](README.md)) and in the first note (`--project-text note`). These tasks have no instruction file, so the text is the memory folder and its index.

| Task | Result | First token: system message | First token: note | From the cache on the first request: note | Requests: system message, note | Time: system message | Time: note |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `add-default-parameter` | Passed | 460 s | 473 s | 0 of 9,939 | 4, 4 | 624 s | 637 s |
| `change-json-value` | Failed | 440 s | 35 s | 9,423 of 9,920 | 3, 3 | 519 s | 119 s |
| `change-value-in-two-files` | Passed | 442 s | 39 s | 9,423 of 9,935 | 5, 5 | 639 s | 241 s |
| `create-small-module` | Passed | 444 s | 36 s | 9,423 of 9,959 | 6, 24 | 763 s | 1476 s |
| `fix-one-line-bug` | Passed | 445 s | 594 s | 0 of 9,925 | 7, 8 | 738 s | 1614 s |
| `fix-syntax-error` | Passed | 441 s | 514 s | 0 of 9,917 | 4, 4 | 568 s | 636 s |
| `note-one-fact` | Passed | 445 s | 41 s | 9,401 of 9,933 | 3, 3 | 526 s | 141 s |
| `run-script-save-output` | Passed | 441 s | 37 s | 9,401 of 9,918 | 3, 3 | 522 s | 110 s |
| **All eight** | **7 of 8, then 7 of 8** | | | | **35, 54** | **81 min 40 s** | **82 min 54 s** |

- **The score did not move.** 7 of 8 both times, and `change-json-value` failed on the same edit, byte for byte. No tool call was malformed in either run (32 calls, then 53).
- **5 of the 7 later tasks did not read the start again.** Their first request took 9,401 to 9,423 of about 9,933 prompt tokens from the server's cache. The server went back to the checkpoint 516 tokens before the end of an earlier task's first prompt, which lies inside the start now that the start is the same for every project. With the text in the system message no task took any.
- **2 read everything again:** `fix-one-line-bug` (594 s) and `fix-syntax-error` (514 s). Each came after a long task, and the server's log shows why: it erased the checkpoint at token 9,423 during request 8 of 24 of `create-small-module` and the checkpoint at token 9,409 during request 6 of 8 of `fix-one-line-bug`. A slot keeps eight checkpoints, and the oldest goes first.
- **Nothing puts the start back on this path.** The tasks reach the server as an outside endpoint, where Dawg Code saves and restores nothing. On the bundled runtime the saved start is restored when the chat changes: 29 s for a new chat after one that read ten files (lean set, above), and 34 s to the first word in a second project with this set and placement. A new project after a long chat with the full set and the note was not run there.
- **Reading took 39 min 19 s where it had taken 64 min 0 s; writing took 43 min 9 s where it had taken 17 min 16 s.** The model wrote 9,476 tokens against 4,988, in 54 requests against 35. Two tasks hold all of the difference:
  - `create-small-module`: 24 requests where it had been 6. The model's first `Write` named a relative path that began with the end of the working folder's own path. The tool made the file in a nested copy of the folder and reported it created, and 22 more calls went on finding it and putting it right.
  - `fix-one-line-bug`: 3,119 tokens written where it had been 979. Its first fix was wrong, and both of its edits came after long thinking.
- **Wrong paths came with the full set under both placements.** With the text in the system message the model named a `/workspace` folder, which does not exist here, in 4 calls; all failed, and it then found the right path. With the note it repeated the working folder in 4 calls, and 2 of them succeeded in the wrong place. The lean set's run had 1 `/workspace` call.
- **One run each.** These runs do not show whether the place of the text had a part in the two slow tasks. What they show: the same seven tasks passed, and a wrong path that succeeds costs far more than one that fails.

## What the server does with checkpoints

From these runs, and from the source of llama-server b12359 (`tools/server/server-context.cpp`):

- A model whose memory cannot be cut at any token is given context checkpoints. This one is such a model.
- While a prompt is read, checkpoints are made 516 and 4 tokens before its end (4 plus the batch size of 512, and 4), at the start of the last user message, and at the start of another user message that comes more than `--checkpoint-min-step` tokens after the last checkpoint (we pass 256).
- A slot keeps `--ctx-checkpoints` of them (we pass 8; the server's default is 32) and erases the oldest first.
- When a request shares only its beginning with what the slot holds, the newest checkpoint at or before the shared part is restored and later ones are erased. With none, the whole prompt is read again.
- A slot saved to a file takes its checkpoints along, and a restore brings them back.

## Still open

- **The conversation itself is not kept.** Going back to a chat after another one has used the slot reads that chat's conversation again; only its start is restored. That is the parked conversation caches.
- **Eight checkpoints to a slot** is our own setting; the server's default is 32. In the task runs the start's checkpoint was gone by request 6 and by request 8 of a chat. On the bundled runtime the restore covers a change of chat. Against an outside server nothing does, and what that server keeps is its own setting. Each checkpoint is about 50 MB with this model.
- **A wrong relative path can succeed.** `Write` makes the folders a path names, so a relative path that repeats the end of the working folder's own path makes a nested copy of it. A check for that would have saved one task 22 calls here. It was built afterwards: [`wrong-paths.md`](wrong-paths.md).
- **Whether the place of the text changes how the model works** is not known from one run each. The planned run on a GPU server can repeat both placements several times, with larger models too.
- **The tasks' folders have long paths,** ten folders deep, from the benchmark's temporary folder. Whether the model slips less on a short path was not tested.
- A fork and its parent are one conversation. When their shared checkpoints are gone, turning from one to the other can read everything again.

## Files

| File | What |
| --- | --- |
| `new-chat.json` | The three runs of a new chat after another chat, with what the server read |
| `early-read.json` | The two early reads |
| `second-project-note.json` | The two projects with the full set and the text in the first note |
| `instruction-tasks.jsonl` | The six result rows of the three instruction-file tasks (folders shortened) |
| `instruction-tasks-first-requests.json` | Each of those tasks' first request with its cached tokens, and the checkpoints the server erased |
| `coding-level-1-full-note.jsonl` | The eight result rows with the full set and the text in the first note (folders shortened) |
| `full-set-note.json` | Those eight against the afternoon's eight: times, requests, the first request's cached tokens, the checkpoints the server erased, and wrong paths |
| `scoreboard-project-text.md` | `report` on those rows and on `coding-level-1-full.jsonl`, the afternoon's eight with the full set (rows from before the option show no place: the text was in the system message) |
