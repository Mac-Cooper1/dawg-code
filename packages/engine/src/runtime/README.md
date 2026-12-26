# Session runtime

The engine and the per-session runtime: what turns the building blocks (model client, tool-call
pipeline, permission engine, session store, tools, prompt assembler, compactor) into a working
coding agent. A protocol server and the command-line tool both sit on this API; it speaks the
protocol's shapes (`SessionSnapshot`, `SessionSummary`, events) so the server is a thin mapping.
Spec: `docs/specs/phase-2-engine-core.md`. The turn loop and the tool executor it drives live in
`../loop/`; the interactive tools in `../tools/interactive/`.

```ts
// Exported from src/runtime/index.ts. The package index (src/index.ts) does not re-export it
// yet; until it does, import it by path.
import { createEngine } from "./runtime/index.ts";

// One pool object per server, handed to every session: they share its slots.
const pool = { slots: [0] };
const titles = { slots: [1] };
const engine = createEngine({
  storeRoot: "~/.dawg",                    // absolute in practice
  homeDir: os.homedir(),
  models: { connect: async (modelId) => ({ client, pool, utility: { client, pool: titles } }) },
  capabilities: { permissionPrompts: false }, // headless: asks become denials
});
const session = await engine.createSession({ cwd: "/path/to/project" });
const stop = session.subscribe((event) => send(event.event, event.payload));
const outcome = await session.run({ content: [{ type: "text", text: "Fix the failing test" }] });
await engine.close();
```

## Engine

`new Engine(options)` takes every dependency by injection; `createEngine(options)` is the same
with the real prompt assembler, compactor and token estimator, and the default model profile,
filled in.

| Option | Meaning |
| --- | --- |
| `storeRoot` | Data root (`~/.dawg`); sessions under `projects/`, plan files under `plans/` |
| `homeDir` | User settings, `~/.claude/CLAUDE.md`, `~` in rules |
| `models` | `{ connect(modelId \| null) => ModelConnection }`: `{ client, pool?, slot?, utility?: { client, pool?, slot? } }`. `pool` is the server's conversation slots (see "Sharing the model"); `slot` a fixed slot, ignored with a pool. `utility` is where titles go; give it a pool (or slot) of its own on the bundled runtime |
| `assembler`, `compactor`, `estimator` | The `PromptAssembler`, `Compactor`, `TokenEstimator` contracts |
| `profile` | A `ModelProfile`, or `(endpoint) => ModelProfile` |
| `permissions?` | A `PermissionEngine`; default `createPermissionEngine()` |
| `tools?` | Fixed order; default `[...CORE_TOOLS, ...INTERACTIVE_TOOLS, ...WEB_TOOLS]`. A tool with `offered(services)` is listed only in sessions opened while it answers true (WebSearch: while a search service is set); a session's list never changes after it opens |
| `webSearch?` | `() => SearchProvider \| null`: the search service WebSearch uses, read when a session opens and on every search (default none). WebFetch's prompt goes to the session's `utility` model (`ToolContext.utility`), see `tools/web-fetch/web-fetch.ts` |
| `toolLimits?`, `limits?` | `ToolLimits`; `RuntimeLimits` (turn limit 200 requests, result spill at 100,000 characters, retries, repeat thresholds 3 and 5, compaction file copies, mention size) |
| `capabilities?` | `{ permissionPrompts, questions, planApproval, elicitation }`, each default true; a session may override |
| `checkpointRetention?` | How many of a session's latest checkpoints keep their files (default 100); see "Checkpoints and rewind" |
| `autoMemory?` | Auto memory (default false; the app and the CLI turn it on); see "Memory" |
| `trust?` | `CodeTrust`: consent for the code a setup supplies (`../trust/`). Default `NO_CODE_TRUST`, under which only the person's own `~/.dawg` hooks run; the app and the CLI pass `createTrustStore({ storeRoot, homeDir })` |
| `settingsFlags?` | Command-line settings (`--allowedTools`, `--permission-mode`, `--add-dir`) |
| `externalImports?` | Instruction-file imports from outside the project; default "block" |
| `ripgrepPath?`, `generateTitles?` (default true), `durability?` (default "batched") | |
| `backgroundWork?` | `{ behaviour?, clock? }`: what a foreground request does to background replies, `() => "stop" \| "finish" \| "share"`, asked for at each decision (default "stop"), and the clock their waits are measured on, for tests. See "Background sessions" |
| `clock?`, `newId?(kind)`, `environment?` | For tests: time, ids (`message`, `request`, `call`, `compaction`), session-context facts |

| Method | Protocol method | Notes |
| --- | --- | --- |
| `createSession(NewSessionOptions)`: `{ cwd, projectDir?, title?, mode?, model?, effort?, additionalDirectories?, capabilities? }` | `session.create` | Loads settings and instruction files, gathers the environment (git with read-only commands), builds the prefix, writes the session-context message. `projectDir` (default `cwd`) is the project a worktree session belongs to: see "Worktree sessions and personal settings" |
| `resumeSession(id, { capabilities? })` | `session.resume` | Returns the open runtime if there is one |
| `forkSession(id, { point?, title?, cwd?, capabilities? })` | `session.fork` | `point`: end (default; stops before a running turn), `beforeTurn`, `afterTurn`. Title defaults to the parent's plus " (fork)". A different `cwd` is refused |
| `listSessions({ projectDir?, query?, includeArchived?, limit?, cursor? })` | `session.list` | `{ sessions: SessionSummary[], nextCursor }`, newest activity first |
| `renameSession(id, title)`, `archiveSession(id, archived?)` | `session.rename`, `session.archive` | Open or not |
| `deleteSession(id)` | `session.delete` | Open or not. An open session's running turn or compaction is interrupted, then `session.deleted` goes out as its last event (never stored) and it closes. Removes the transcript, the session folder and its plan files; while forks exist, its `tool-results/` stay for them, and go with the last fork. `InvalidState` while another process has it open. While it runs, resuming, forking, renaming, archiving or deleting the session is `InvalidState` "This session is being deleted."; a delete that fails leaves the session as it was |
| `replay(id, afterSeq, limit?)` | `session.replay` | Open or not; `{ events, lastSeq, hasMore }` |
| `clearSession(id)` | `/clear` | Closes the session and opens a new one with the same mode, model, effort and directories |
| `get(id)`, `openSessions()` | | Open runtimes |
| `subscribe(listener)` | | Events of every open session |
| `close()` | | Closes every open session |

## SessionRuntime

| Member | Protocol | Notes |
| --- | --- | --- |
| `prompt(PromptInput) => Promise<{ turnId }>` | `session.prompt` | Resolves once the prompt is in the transcript; the turn runs on. `SessionBusy` while a turn or compaction runs |
| `run(PromptInput) => Promise<TurnOutcome>` | | `prompt` then `waitForIdle` |
| `waitForIdle() => Promise<TurnOutcome \| null>` | | `{ turnId, stopReason, finalText, error, usage, durationMs }` of the latest turn |
| `interrupt() => boolean` | `session.interrupt` | Turn or compaction; false when nothing ran |
| `setMode(mode)` | `session.setMode` | `InvalidState` when bypass is disabled by settings |
| `setModel(model)` | `session.setModel` | Not during a turn; resets an effort the new model lacks |
| `setEffort(effort \| null)` | `session.setEffort` | Must be one of the model's levels |
| `respondPermission(requestId, PermissionResponse)` | `permission.respond` | `RequestNotFound` when unknown or already resolved |
| `respondQuestion(requestId, QuestionResponse)` | `question.respond` | |
| `respondPlan(requestId, PlanResponse)` | `plan.respond` | |
| `addDirectory(path)` | `/add-dir` | |
| `rename(title)`, `setArchived(archived)` | | |
| `compact(focus?) => Promise<CompactionOutcome>` | `/compact` | Not during a turn |
| `checkpoints()` | `session.checkpoints` | One per prompt, oldest first, with the files and what a restore would do |
| `restoreFiles(checkpointId, overwrite)`, `summarizeFrom(checkpointId, focus)` | `session.rewind` | Not during a turn; `rewindSession(engine, runtime, input)` (`rewind.ts`) adds the fork |
| `memory` | `/memory` | MEMORY.md as the session opened (`MemoryIndex`), or null when auto memory is off |
| `contextUsage()` | `/context` | `{ contextWindow, contextUsed, measured, compactAt, breakdown }`: after a request the same numbers as `usage`, before one an estimate |
| `background() => BackgroundTask[]` | snapshot `background` | The session's background commands, oldest first; see "Background commands" |
| `readBackgroundOutput(taskId, offset, limit)` | `background.output` | `{ text, nextOffset, totalBytes, done }` |
| `stopBackground(taskId) => Promise<boolean>` | `background.stop` | Resolves once the command has ended; false when it had ended already |
| `snapshot() => SessionSnapshot` | create/resume/fork result | `commands` is left empty for the command registry |
| `summary() => SessionSummary` | | |
| `subscribe(listener)`, `eventsAfter(afterSeq, limit?)`, `lastSeq` | events, `session.replay` | |
| `setCapabilities(partial)` | `initialize` | When a different client attaches |
| `close()` | | Interrupts a running turn, stops background commands, flushes and releases the transcript |
| `id`, `cwd`, `projectDir`, `priority`, `mode`, `status`, `busy`, `closed`, `activeTurnId`, `modelSetting`, `effort`, `additionalDirectories`, `tasks`, `view`, `prefix`, `requestMessages()`, `modelInfo()`, `pending()`, `backgroundTasks()`, `capabilities` | | Read-only views |

Errors are `RuntimeError` with `code` `SessionNotFound`, `SessionBusy`, `InvalidState`,
`RequestNotFound` or `InvalidParams` (an unknown background task), named after the protocol
errors they map to.

## Events and their numbers

Events are the protocol's, in the protocol's order (README of `@dawg/protocol`). Every payload
carries `sessionId`, `seq` and `time`; `seq` starts at 1 and grows by one per event across
resumes.

They are stored in `<session dir>/events.jsonl` (beside `tool-results/`), one line per event,
written synchronously as each is emitted, so the file is in `seq` order and survives the process
being killed. Streaming events (`message.delta`, `reasoning.delta`, `tool.progress`,
`prompt.progress`) are not written: the `*.finished` events carry the whole facts, and the
protocol lets a replay leave them out. While a message or tool is still running, its streaming
events are kept in memory and replayed; once it finishes they are dropped.

So that numbers given to unwritten streaming events are never handed out again after a crash,
the log reserves numbers in blocks of 256 (`{"reserve": n}`) and marks a clean close
(`{"closed": lastSeq}`). Reopening continues right after a clean close, so a client never sees a
gap across an ordinary restart; after a crash it continues above every number that could have
been used, leaving a gap, which replays allow.

On reopening, anything the crash left open (a turn, a message, a tool call, a request, a
compaction, a background command) is closed with the events a client expects
(`request.resolved` cancelled, `tool.finished` interrupted, `turn.finished` interrupted,
`background.updated` stopped with reason `session_end`, `session.status` idle).

The exception is a turn that was only waiting on the person (`waiting-turn.ts`): its requests
are open, no reply was streaming, and its reply's remaining calls have no results yet. Closing a
session in that state (the app quitting) lets the turn go without ending it, and reopening it,
after a close or a crash, brings it back as it was: the session is busy with that turn and
waiting, the same requests are in `pending()` and the snapshot, and no event is sent. The first
answer carries the turn on: the remaining calls run (each announced once; a permission answer
stands whatever the rules say by then), then the loop goes on. Interrupting it first ends it as
an interrupted turn, with its requests cancelled. Clients that cannot answer that kind of request
get the old behaviour. While it waits closed, `runtime.json` says `waitingOn`, so a listing
reports the session `waiting`. A session with
no event log (a fork, or a transcript written by another tool) gets events rebuilt from its
transcript, numbered from 1. `<session dir>/runtime.json` caches mode, model, effort, last `seq`,
whether the last turn failed and what a turn waits on, so listing never replays transcripts.

## Background commands

Bash with `run_in_background` starts a command in the session's registry
(`../tools/bash/background.ts`), which lives in memory for one run of the session. The runtime
turns it into events: `background.updated` with the whole task (`BackgroundTask`) when a command
starts, and again when it ends, whether it exited, was stopped (by `background.stop`, the model's
TaskStop, a time or output limit) or went with the session on close. The events are stored like
other non-streaming events, so a replay rebuilds the list; the latest event for a `taskId` is its
state.

- `background()` (the snapshot's `background`) lists this run's commands, a running one with its
  output so far, and those of earlier runs, rebuilt from the stored events. Those have all ended:
  closing a session stops its commands. Oldest first.
- Task ids (`bash-<n>`) continue across resumes and forks, after the highest id the stored events
  name, so the model and clients never see one id used for two commands.
- `readBackgroundOutput(taskId, offset, limit)` reads the command's output file: at most `limit`
  bytes from byte `offset`, as plain text (control sequences were removed as it was written),
  never splitting a UTF-8 character. A page ends before a character cut off at the limit, an
  offset inside a character moves on to the next one, and a page holds at least one whole
  character, so paging by `nextOffset` always moves on. `totalBytes` is the file's size; `done`
  is true once the command has ended and the page reaches the end. Commands of earlier runs are
  read from the output file the Bash call's result named.
- `stopBackground(taskId)` stops the command and everything it started, as TaskStop does (reason
  `requested`), and resolves once it has ended. False when it had ended already. The model hears
  of it through the usual note at the next safe point.
- An unknown task id is `InvalidParams`.

## Turns, history and persistence

- A turn is named after the sequence number of its prompt record: `turn-<seq>`. That keeps ids
  stable across resume and fork, and lets a fork point name a turn without an index.
- Every message enters the transcript as it enters history: the prompt, each reply, each result
  (in call order, as soon as all earlier results are in), each note, each state change. A crash
  loses nothing that was complete. On reopening, calls left without results get "interrupted"
  results and an `interrupted` note, so history is valid for chat templates.
- The prefix (system message and tool schemas) is built from the tools and instruction files at
  start and again only after compaction. It is not stored; resuming rebuilds the same bytes from
  the same files, so the next request after a resume is the one the original would have sent.
- Later facts reach the model as notes (`PromptAssembler.note`) appended at safe points: at the
  start of a turn (before the prompt) and after a batch's results are all in, never between a
  call and its result. Mode changes, date changes, plan approval, finished background commands,
  added directories, instruction files for newly touched directories, repetition and cut-off
  replies. What the model was last told (mode, date) is read back from the view by matching the
  assembler's rendering of each possible note, so a live session and a resumed one agree. So is
  the project's text, when a session has it in its notes and not in the prefix
  (../prompt/project-text.ts).
- Prompts go through `PromptAssembler.prompt` and every tool result's text through
  `PromptAssembler.quote` before it is stored, so nothing from outside can pass for a note.
- Requests carry the profile's sampling, `maxOutputTokens`, effort (when the model has levels),
  parallel calls (when profile and template allow), the slot, and `chat_template_kwargs` from the
  profile; the compactor gets the same settings.

## Permissions and the person

Each call's subject goes to the permission engine with the session's live mode and rules. An ask
emits `permission.requested`, sets the status to `waiting`, and waits; an interrupt cancels it.
"Allow always" saves the rules (the response's, else the suggestions) to
`.dawg/settings.local.json` through `addPermissionRules` and adds them to the running session at
once; if the file cannot be written the rule still applies for the session and an `error` event
says so. With `permissionPrompts` off, an ask is a denial. Questions and plans work the same way
through `SessionServices`; with `questions` or `planApproval` off the tool is told nobody can
answer. Approving a plan switches to the mode the answer names, else to the mode before plan mode,
and appends a `plan_approved` note; plans are also saved under `<storeRoot>/plans/`. The plan
request (`plan.proposed`, and `pending` in the snapshot) carries `modeBeforePlan`, the mode an
approval without a mode leads to: the mode before plan mode, or "default" when that was plan mode
itself or settings turn it off. It is read back from the transcript's state records on resume.

### Settings changes in an open session

At the start of each turn the session stats its settings files (`settings-reload.ts`) and loads
them again only when one appeared, went or changed (modification time, size or inode); the
engine stamps them just before the first load, so an edit made meanwhile is still seen. Live
from the next turn: the allow, ask and deny rules; `disableBypassPermissionsMode` (a session in
bypassPermissions mode drops to "default", is told so, and an `error` event says why); and `env`
for the turn's commands. "Allow always" rules follow the file they were saved to, so removing one
in the settings stops it; one that could not be saved holds for the rest of the session. Not
live: `additionalDirectories` (part of the session's state and of what the model was told; use
`addDirectory`) and `defaultMode` (it only picks a new session's mode). If a file that was
readable no longer is (half-saved, not JSON), the session keeps the settings it had, says so once
with an `error` event, and tries again next turn.

### Worktree sessions and personal settings

A session created with a `projectDir` other than its `cwd` (a worktree of that project) belongs
to the project: it is the summary's `projectDir`, kept in the side folder's `runtime.json` across
resumes, and passed on to forks and `/clear`. Its personal settings (`.dawg/settings.local.json`
and `.claude/settings.local.json`) are the project's, and "Allow always" saves there, so a rule
outlives the worktree and applies to the project's other sessions from their next turn. The shared
files (`.dawg/settings.json`, `.claude/settings.json`) still come from `cwd`, since they are
committed and the branch may change them; the user's files are the same for every session. The
reload stamps exactly these files. Rules keep their meaning: a project-relative rule such as
`Edit(/src/**)` is read against the session's `cwd`, so it covers the worktree's own files.

## Sharing the model

With one local model, sessions running at once share it. llama-server keeps one prompt cache per
slot; two requests sent to one slot are served one at a time anyway and evict each other's cache,
but the engine would not know who waits. So the engine schedules slots itself
(`../model/slots.ts`):

- A provider that owns a server's slots (the bundled runtime) returns the same `pool` object,
  `{ slots: number[] }`, with every connection to that server. The engine keeps one
  `SlotScheduler` per pool object. Servers whose slots are not ours (Ollama, LM Studio, a remote
  API, a llama-server someone else runs) get no pool, and their requests go out at once.
- Every conversation request, turn or compaction, takes a slot before it is sent (`id_slot` is
  set to it) and gives it back when its stream ends: finished, failed, aborted, or abandoned. A
  session holds no slot while its tools run.
- First come, first served. A session gets the slot it used last when that one is free (its
  cache is there), else the free slot used longest ago.
- While a request waits, the session's status is "working" with the message "Waiting for the
  model" and `queuePosition` (1 = next), in `session.status` and in `summary()`. A new
  `session.status` goes out each time the position moves, and "Working" again once the request
  has its slot. An interrupt ends the wait at once; nothing is sent and no slot is held.
- A new session's start is read before its first turn where the server keeps starts
  (`../model/early.ts`): `createSession` begins it and does not wait for it. It holds a slot as a
  request does, gives way when another session's request has to wait (`SlotRequest.giveWay`), and
  hands its slot to the session's own first request (`ScheduledClientOptions.held`). The session
  stays "idle" meanwhile, with a message that says so. On a slot that has carried a request it
  does nothing.
- Each request names its conversation (`EngineContext.conversations`), so that the server's saved
  starts know when a slot turns to another one and put its start there first
  (`../model/starts.ts`).
- Titles go through the scheduler of the `utility` pool, so two sessions' titles take turns on
  the title slot too; a session never shows as queued for one.
- A helper model (a tiny model in a server of its own) can take every side request instead:
  `sideClient({ routes, endpoint, onFallback })` (`model/side.ts`) is a `utility.client` with no
  pool that asks per request where to go, takes a slot on the helper's or the main model's side
  scheduler, and sends a request the helper does not start answering (unreachable, an error, or
  nothing within 60 s) to the main model instead. Its `endpoint` is the helper's while there is
  one, so WebFetch sizes the page to the helper's window and the helper's profile shapes the
  request. The app's engine host and the command line both use it.
- The owner of a lease is a string: the session's id, or a subagent's session id. A fork's
  first request prefers its parent's last slot (`SlotRequest.prefer`), where its start is cached.
- The parts: `SlotScheduler.acquire({ owner, signal?, onQueue?, priority?, gate?, stop?,
  giveWay? })` resolves with a lease `{ slot, release() }`; `scheduledClient(client, scheduler,
  { owner, onQueue?, gate?, held? })` wraps a `ModelClient` so each `stream` takes and gives back
  a lease, and reports the place in line (null once the wait ends).

### Background sessions

Phase 6, milestone 10. A session opened with `priority: "background"` (`createSession`,
`resumeSession`, `forkSession`) works while nobody watches, on the model the person codes with.
Coding comes first: its requests wait for foreground ones and give way to them. Everything it
starts is background too, at any depth: subagents, forks, workflows and their agents, compaction,
side requests. So is a session made from an open one by a fork, a rewind or `/clear`, unless the
opener says otherwise. The priority is fixed while the session is open, is not stored, and no
protocol method or flag sets it.

- **One gate per server** (`../model/gate.ts`, `BackgroundGate`): per pool object, or per scheme,
  host and port where the slots are not ours. It is told of each foreground request from its
  arrival to its end, side requests included. While one is there no background request starts.
- **Order.** In a line for a slot, foreground requests go before background ones, each class first
  come, first served. The place in line a request is told is its place in that order.
- **Stopping.** When a foreground request arrives, background requests in flight are aborted. The
  stream ends with a `ModelError` of kind `preempted`, and its slot is given back only then, so
  the foreground request is not sent to a slot that is still written to. A reply ends one way: with
  its last event or with `preempted`. The person's own interrupt wins over both.
- **Sending again.** The turn loop sends the same request again, as often as it happens: no retry
  is used up, nothing is stored and no error is shown. A message that had begun ends with no text
  (`message.finished`, which replaces its deltas) and the next one has an id of its own; progress
  through a prompt is set back with a `prompt.progress` of 0 of 0. Compaction and side requests
  are sent again by their client (`wholeReplyClient`, `../model/background.ts`), which passes on
  only the last event of the reply that came to its end: whoever asked sees one answer, once.
- **Starting again.** Once no foreground request has been there for 30 seconds (`QUIET_MS`) and no
  foreground session has a draft (`holdScheduledTurns`, the protocol's `schedules.hold`). A draft
  counts for 5 minutes from when it was first reported (`DRAFT_HOLD_MS`). A request sent again goes
  behind the background requests already waiting.
- **Side requests** (titles, page summaries, auto mode's checks, hooks' prompts) follow the same
  rule as replies: a page summary may read 100,000 characters and write 2,048 tokens, and one let in
  between two requests of the person's turn would make them wait for all of it. A client that
  picks a server for each request (`sideClient`, `ModelClient.picksServer`) puts the gate before
  the server it picked (`ModelRequest.through`), so a request a failed helper passes on is counted,
  or waits, on the main model's server.
- **Servers whose slots are not ours** have no line: foreground requests go out at once, as ever,
  and background ones wait for the gate and then go together.
- **Behaviours.** `stop` is the above. `finish` lets the reply in flight end first; nothing new
  starts. `share` stops and holds back nothing; only the line's order is left.
- **Time limits** on hooks that ask the model, on auto mode's check and on a helper's first word
  leave out the time their own requests waited and the replies of theirs thrown away
  (`../model/deadline.ts`, `ModelRequest.waits`), or a hook that guards a call would time out, and
  so not guard it, whenever the person works. Other requests' waits count as time. WebFetch's own
  limit is on the download only, which is never held.
- With no background session a gate only counts requests: no timer, no wait, no change to a
  request or an event (`foreground-unchanged.test.ts` compares both with recordings made before).

## Usage

`usage` (in the snapshot, `usage.updated` and a turn's outcome) is the protocol's `Usage`:
`contextUsed` is the endpoint's count at the last request (prompt and reply), or the estimated
size a compaction left. `compactAt` is the size above which the session compacts before a turn
(the profile's threshold of the window), null when the window is unknown. `breakdown` splits
`contextUsed` into `systemPrompt`, `instructions` (the instruction files rendered into the
prefix, or in a note that gives the project's text; ones added later for a folder count as
messages), `tools` and `messages`, each estimated with the engine's token estimator and scaled to
add up exactly to `contextUsed` (the remainder goes to `messages`). `usage.updated` goes out after each request, after a compaction (which reads
the instruction files again and rebuilds the prefix) or a trim, and after a model switch. On
resume the figures are rebuilt from the transcript and split again. `/context` shows the same
numbers, through `contextUsage()`.

## Compaction

Before each request the next request's size is predicted (the last reported prompt size plus an
estimate of what was appended since, or an exact count when there is no report). Past the
profile's threshold, one oversized result is trimmed if that is enough, otherwise the compactor
runs (`compaction.started`/`finished`, a `compact` record, instruction files reloaded and the
prefix rebuilt). It is skipped while history is under a tenth of the window or has grown less
than that since the last compaction, and never runs while calls wait for results. A context
overflow from the model forces a compaction and one retry. `/compact` runs it between turns.

## Skills and custom commands

The session's skills and custom commands (`../skills/`, read by `@dawg/compat`) are loaded when it
opens: the person's (`~/.claude`, `~/.dawg`), then the project's from the repository root down to
`cwd` (`.dawg` over `.claude`). Their listing (name and description of each the agent may load,
sorted) is a segment of the static prefix, before the instruction files, and the `Skill` tool is
offered when there is at least one; both stay as they are for the whole session, so the cache
survives a skill added meanwhile (it appears in the next session). Folders inside the project add
their skills as a note once the agent reads or edits a file there.

- `prompt(input, options?)`: `options.command` shows the command as typed in `turn.started`;
  `options.invocation` grants the skill's `allowed-tools` (allow rules) and `disallowed-tools`
  (deny rules) until the person's next message, through `#permissionState`.
  `options.workflowCall` (round 7 follow-up: a saved or plugin workflow run as a command) starts
  the turn with that `Workflow` call, made for the person (`runTurn`'s `seed`): it is recorded as
  an assistant message with no text and goes through the executor as a model's call does (hooks,
  rules, auto mode's check, the prompt with the plan, the digest check and consent at launch). A
  note before it tells the model the call came from the command.
- The `Skill` tool renders a body (arguments, `${CLAUDE_*}` variables, `!` commands judged by the
  permission engine and never asking, `@` files when reading them needs no asking) and grants
  likewise. An identical reload answers "already loaded".
- Project code (a skill or command from the project's files with inline shell or
  `allowed-tools`, compat's `isProjectCode`) needs `ctx.trust.allows` (principle 3): until the
  project is approved its shell does not run (it answers with where to approve) and its grants
  do not apply. The person's own skills need no approval.
- After compaction the latest invocation of each skill is re-attached right after the summary,
  newest first within 5,000 tokens each and 25,000 in all (less on a small window); on reopening,
  what is in the view is found again (`SessionSkills.restore`).
- `runtime.skills` is what the host builds each session's command registry from
  (`sessionCommandRegistry`), so the snapshot's `commands` and `/name` include them.

## Hooks

Tier 1 events with `command` handlers (`../hooks/`, read by `@dawg/compat`), as the hooks
reference documents them: PreToolUse, PostToolUse, UserPromptSubmit, Stop, SessionStart,
SessionEnd, Notification. Each handler that runs is reported with `hook.ran`.

- They come from every settings file and change with them: at the start of a turn, when the
  settings reload, the hooks are read again. `disableAllHooks` is read after precedence.
- Consent: a handler runs only when `ctx.trust.allows(source, projectDir)` and its definition is
  still the one on disk; held-back hooks get one `hook.skipped` per session for each state of the
  definitions. The person's switches (`CodeTrust.switches`) turn single hooks off.
- **PreToolUse** runs before the permission check (executor `preToolUse`): deny wins over
  everything; allow skips the prompt but not deny rules; ask forces a prompt showing the hook's
  reason; `updatedInput` replaces the input, is validated against the tool's schema, and is what
  the rules judge and the tool runs with. **PostToolUse** runs after a call that succeeded.
  Their context and feedback are notes at the next safe point.
- **UserPromptSubmit** runs in `prompt()` before anything is written: a block rejects with
  `InvalidState` "A UserPromptSubmit hook blocked this prompt: …" and the prompt never enters the
  transcript; context is a note right after the prompt.
- **Stop** runs when the model ends its turn (`onStop`): a block or added context keeps the turn
  going with a note; `stop_hook_active` is true once a Stop hook has done so this turn, and after
  8 continuations without a tool call the next block is overridden.
- **SessionStart** runs when the session opens (`startup`, `resume`, `clear`, `fork`) without
  holding `session.create` up, and after a compaction (`compact`); the first prompt waits for it,
  so its context goes in first. **SessionEnd** runs in `close()` (`clear` for `/clear`, else
  `other`), within its 1.5 s budget. **Notification** fires when a permission request is still
  waiting after `limits.permissionNotificationMs` (6 s), and when no prompt follows a turn
  within `limits.idleNotificationMs` (60 s).
- `continue: false` ends the turn at the next safe point, with the stop reason as a note.

## MCP servers

The session's MCP servers (`../mcp/`, configuration read by `@dawg/compat`): a session's own
(`NewSessionOptions.mcpServers`), the person's for this project (`~/.dawg/mcp.json` →
`projects`), the project's `.mcp.json`, then the person's for every project (`~/.dawg/mcp.json`);
Claude Code's `~/.claude.json` only through the import (`mcp.importPreview`, `mcp.import`,
`/mcp import`). `${VAR}` and `${VAR:-default}` expand from the environment and the settings' `env`.

- They start when the session opens (`SessionMcp.open`): a project's only with
  `ctx.trust.allows` (or the person's own `enableAllProjectMcpServers` / `enabledMcpjsonServers`),
  none that `disabledMcpjsonServers`, `deniedMcpServers`, `allowedMcpServers` or the person's
  switch keeps off. The engine's `McpManager` shares one connection between sessions of one folder
  with the same expanded definition, restarts a failed one with growing pauses
  (`MCP_RESTART_DELAYS_MS`), and stops one a few seconds after the last session lets go.
- Before the first request (`#settleMcp`, in `prompt()`, or when a turn brought back carries on)
  the session waits up to `MCP_START_WAIT_MS` for servers still starting, then decides its tool
  list once: the tools themselves (`mcp__server__tool`) when their schemas take less than
  `MCP_SCHEMA_SHARE` of the window, otherwise `ToolSearch` and `CallMcpTool` with a sorted
  listing in the prefix's MCP segment; either way the two fixed tools are added while some server
  was not ready, so one that connects later is reached by search. Server instructions go into the
  segment. The list never changes afterwards.
- `CallMcpTool` hands each call to the tool it names (`ToolDefinition.resolve`), so PreToolUse
  hooks, permission rules and the run see `mcp__server__tool` and its checked arguments; a call by
  an MCP tool's own name where only the dispatcher is offered goes through it (toolcall pipeline).
- Results over `MCP_RESULT_MAX_CHARS` (or `MAX_MCP_OUTPUT_TOKENS`) are saved to `tool-results/`
  and replaced by their start and the path. `@server:scheme://…` in a prompt attaches that
  resource; prompts are `/mcp__server__prompt` commands (the host adds them to the session's
  registry as servers connect).
- **Signing in** (`../mcp/oauth.ts`, `../mcp/credentials.ts`): a remote server without an
  Authorization header of its own takes its token from the engine's `McpCredentialStore`
  (`EngineOptions.mcp.credentials`; the CLI and the app pass `createCredentialStore`, the
  Keychain on macOS) through the transport's auth provider, which renews a refused token with
  the refresh token, one renewal at a time. Without one it is "needs sign-in";
  `McpManager.signIn` (`mcp.signIn`, `/mcp login`) starts the browser step and restarts the
  server's connections once it finishes, so an open session reaches it by search. A session's own
  servers can be the only ones (`NewSessionOptions.strictMcpConfig`).
- `ListMcpResourcesTool` and `ReadMcpResourceTool` (`../mcp/resource-tools.ts`) are in the list
  whenever the decision gave the session MCP at all; no permission asked, rules naming them apply.
  Results are wrapped as `<mcp-resource>` data and capped like other MCP results; blobs are saved
  to `tool-results/` (an image also goes to a model that can see).
- **Requests for input** (`../mcp/elicitation.ts`): the connection declares form and URL modes.
  Each call (`callTool`, `readResource`) carries an `McpCaller` (session, call, the session's
  `SessionServices.elicit`), so a server's `elicitation/create` is raised in the session whose
  calls are in flight: `elicitation.requested`, answered by `respondElicitation` (content checked
  with the protocol's `elicitationIssues`), then `request.resolved`. A subagent's goes to its
  parent (`SubagentRole.elicit`), labelled with the agent (`agent`), the parent's hooks run on it;
  it outlives the parent's turn unless that turn is interrupted. Calls of two sessions in flight,
  none at all, a client without the `elicitation` capability (the parent's, for a subagent), a
  URL that is not http(s) or is over 8,192 characters: declined, with a note in the call's
  result. An
  interrupt answers "cancel". The call's clock stops while the person is asked. A turn waiting on
  one is not kept across a close (`waiting-turn.ts` cannot bring a server's request back).

## Subagents

The `Agent` and `SendMessage` tools and what they start (`../agents/`, spec: Phase 4,
"Subagents"); `EngineOptions.subagents` (default true) turns them off.

- **Definitions.** The built-ins Explore and Plan (read-only: no write tools, plan mode whatever
  the parent's mode, and a shell call that could change something is refused rather than asked)
  and general-purpose, then the agent files compat reads (`~/.claude`, `~/.dawg`, the project's
  `.claude` and `.dawg` from the repository root down; project over person, nearer over higher,
  `.dawg` over `.claude`). A file named like a built-in replaces it. The list is in the per
  session `Agent` tool's description and its `subagent_type` enum, fixed when the session opens.
  `fork` is a copy of the conversation.
- **A child session.** Each agent runs in an ordinary `SessionRuntime` given a `SubagentRole`:
  its transcript is `<session dir>/subagents/<id>-agent-<n>.jsonl` with its own side folder;
  `engine.replay` serves it (live or stored), listings never see it. A typed agent's prefix
  replaces the core instructions with `SUBAGENT_CORE` and its role (`PromptAssembler.prefix`'s
  `agent`), with its tool subset; a fork keeps its parent's prefix and tools and starts from a
  copy of its view (every open call given a result), so it shares the cache. The child is closed
  after each task and reopened by `SendMessage`, which an agent the person stopped refuses.
- **MCP** (`../agents/mcp.ts`). A typed agent's session opens the parent's servers (its own
  `mcpServers` and `--strict-mcp-config` included) through a filter (`SessionMcpOptions.filter`)
  and decides its MCP tools before its first request like any session: all of them with no
  `tools` list; with one, the names it lists (`mcp__s__t`, `mcp__s__*`, `mcp__*`, `mcp__s`);
  every tool of a server `mcpServers` names; less `disallowedTools`. ToolSearch, CallMcpTool and
  the resource tools see only that. An inline `mcpServers` definition is the child's own server
  (started with it, let go when it closes); from a project file it needs the project's code
  approved (trust hash) and never gets the withheld variables, and from `~/.claude/agents` it
  needs approval once for every project (user scope), as Claude Code's user hooks do. Read-only agents get none.
- **Memory** (`../agents/memory.ts`). `memory: user | project | local` with auto memory on: the
  folder's MEMORY.md (200 lines, 25 KB) and how to keep it are the child's memory segment, Read,
  Write and Edit join a `tools` list, and the folder is its `memoryDirectories`. Loaded at the
  agent's first task and kept for its later ones, so its prefix holds.
- **Permissions.** Calls are judged by the parent's rules, live, plus a file's `Tool(spec)`
  grants; the mode is the parent's unless the file sets one (`agentMode`: a parent in bypass,
  acceptEdits or plan keeps its mode). Project files' grants and a mode looser than the parent's
  need the project's code approved (they are in the trust hash). Prompts are raised in the parent
  with `PermissionRequest.agent`; "allow always" saves for the parent.
- **Scheduling.** `AgentSeats` per slot scheduler: as many seats as the pool's conversation
  slots. A main conversation holds one while its turn runs and lends it while it waits on its
  foreground agents; an agent waits for a seat (status queued, `queuePosition`). No pool, no
  limit. A background session's agents are background too, and neither they nor it keep a
  foreground agent from a seat ("Background sessions").
- **Background.** The call returns at once; when the agent ends the parent gets a note, and an
  idle parent is woken with a turn whose prompt is "Background agent agent-N finished."
- **Hooks.** SubagentStart (its context goes into the agent's history) and SubagentStop (a block
  keeps the agent going, at most 8 times) fire from the parent's settings; in the child only
  PreToolUse and PostToolUse fire, with `agent_id` and `agent_type`.
- **Isolation.** `isolation: "worktree"`: the engine makes `<repo>/.dawg/worktrees/agent-…` on
  `dawg/agent-…` itself (the CLI has no worktree service, and headless runs have nobody to ask),
  and removes it with its branch after a task that left no changes.
- **Skills.** A `context: fork` skill loaded with the `Skill` tool runs as a subagent of its
  `agent` type; run by the person, the turn asks the model to start it.

## Checkpoints and rewind

`../checkpoints/` and `rewind.ts`; spec "Checkpoints and rewind".

- **A checkpoint per prompt.** `prompt()` opens one, named by the turn's id, as soon as the
  prompt is in the transcript. Just before a call that changes files runs, the executor tells the
  session (`ExecutorHost.fileChanges`) which files the tool's permission subject names (`edit`:
  Write and Edit today, and any later tool that reports one); the first time a checkpoint changes
  a file, its content is saved, or the fact that it did not exist. After the call, whatever its
  outcome, the file's new content is noted as a hash. Shell commands are not tracked.
- **Subagents.** An agent's file changes, foreground or background, go to the parent's
  checkpoint for the turn that started it (or sent it its latest task), marked with the agent
  (`SubagentRole.fileChanges`, through `AgentHost.fileChanges`), so rewinding the parent puts them
  back and the listing names the agent (`CheckpointFile.agents`). Restoring goes by when each
  file was first changed, not by checkpoint order, since a background agent can change files
  after later turns did. A rewind is refused (`InvalidState`) while an agent still works in the
  background: the person stops it or lets it finish first.
- **On disk**, beside the session's other side files: `<session dir>/file-history/checkpoints.jsonl`
  (append-only records: checkpoint, backup, state) and `file-history/blobs/<sha-256>` (each content
  stored once). So it survives quitting and resuming, and goes when the session is deleted.
  `checkpointRetention` (100) latest checkpoints keep their files; older ones are dropped with the
  contents nothing else uses. They stay listed (`tracked: false`) for rewinding the conversation.
- **Listing** (`session.checkpoints`) is built from the log's `turn.started` events, so every
  prompt of the conversation is a point, with its files from the file history.
- **Restoring files** puts each file changed from the checkpoint on (by that turn or a later one)
  back to its content at the first change at or after it, and deletes files made since. A file
  whose content is not what the file tools last left (the person, another program or a shell
  command changed it) stops the restore before anything changes, unless `overwrite`. Folders and
  files that are no longer regular files are skipped with a reason. The model is told at the next
  safe point which files changed under it.
- **Rewinding the conversation** forks the session `beforeTurn` the checkpoint's turn (titled
  "… (rewound)"); the client shows the fork in the original's place, the original is kept. A fork
  copies its parent's file history (contents hard-linked): checkpoints of turns it copied stay
  listed, the others come along hidden, never listed, but restoring to an earlier checkpoint still
  undoes them, since restoring goes by when changes happened, not by which conversation made them.
- **Summarising from a point** is a manual compaction with `from`: the summarising request sends
  the whole view (the cache holds) and asks about the part from that prompt on; the view keeps
  what is before it word for word and ends with the summary note. Refused when an earlier
  compaction already took that prompt out of the view.

## Memory

`../memory/`; spec "Memory". On with `autoMemory`, unless the highest-precedence settings file
that sets `autoMemoryEnabled` sets it false.

- **The folder** is `<storeRoot>/projects/<project key>/memory/`, `MEMORY.md` its index. The key is
  the session folders' (`projectKey`, with its collision handling) of the project's root: the main
  working tree of the git repository the session's `projectDir` is in (read from `.git`, no git
  command), else `projectDir`. A session in a subfolder, and a worktree session (its `.git` file
  leads to `<main>/.git/worktrees/<name>`), share the project's memory. Claude Code's own memory
  under `~/.claude/projects/` is not read.
- **Loading.** When a session opens (created, resumed or forked), the first 200 lines of MEMORY.md,
  at most 25 KB, go into the prefix's last segment with instructions on when to save and when not
  to. They stay as they were for the runtime's life, compactions included, so the cached prefix
  holds; changes appear the next time a session opens. Topic files are read on demand.
- **Permissions.** The folder is the permission state's `memoryDirectories`: the file tools read
  and change files in it without asking, in every mode but plan, while deny and ask rules and
  protected names inside it still apply; shell commands get nothing from it.
- **Subagents** with `memory` in their file get their scope's folder from
  `agentMemoryDirectory({ scope, agentName, storeRoot, projectDir })` (`user`:
  `<storeRoot>/agent-memory/<agent>`; `project` and `local`:
  `<project root>/.dawg/agent-memory[-local]/<agent>`) as their own memory (see "Subagents");
  they never get the project's.
- `/memory` makes the folder and an empty MEMORY.md when there are none, and lists them with the
  instruction files.

## Dawgs

Phase 6 (docs/specs/phase-6-dawgs.md); the code is in `../dawgs`.

- **`engine.dawgs`** is the roster: `store` (`DawgStore`, which `dawg dawgs` uses without an engine),
  `watch(listener)` (the list, then every change, whichever process made it) and `changed()`, to call
  after a write through the store so that watchers hear of it at once. While nobody watches there is
  no timer and nothing is read.
- **On disk**: `<storeRoot>/dawgs/<id>/dawg.json` and `INSTRUCTIONS.md`. `store.ts` says how several
  processes share them, `record.ts` what the record holds and how it may grow: a field a version does
  not know is kept, so a change is written over `StoredDawg.raw`, never from the parsed record.
- **The Dawgs tab** (milestone 4): `settings.json` beside the dawgs' folders holds the person's order
  (`shared-settings.ts`: version 1, read with a size limit and a schema, fields it does not know kept, a
  newer or broken file left alone and said). A picture of the person's own is `picture.png` in the
  dawg's folder: `png.ts` takes only what the window's canvas writes (a 256 by 256 PNG, 8-bit RGB or
  RGBA, no palette or transparency chunk, every row's filter one PNG has), checks every chunk, and
  writes it again with only the header and the pixels, so nothing else the file held is kept. `dawg.delete` hands the folder to
  `EngineOptions.takeDawgAway` when the app gives one (the desktop moves it to the Trash). If the
  folder is still there afterwards, nothing is deleted and the refusal's `data` is
  `{ notTrashed: true }`; `forGood` then removes it as the command line does. When the app's answer
  came late, the engine looks for the folder to go for a while before saying either. A refusal of one field says which in its error's
  `data.field`.
- **Words**: every text a person can read about dawgs is in `words.ts`, the starting roles and the
  output of `dawg dawgs` included. A test there refuses the two words a dawg is never called.
- **Protected paths** in every session, wherever `storeRoot` is: `dawg.json`, `INSTRUCTIONS.md`,
  `jobs.json`, `group.json`, `ABOUT.md`, `picture.png`, `settings.json` and `host.lock` at their places under `dawgs/`, and the folders
  that hold them. The permission check asks in every mode, bypassPermissions too
  (`../permissions/dawgs.ts`). A sandboxed command cannot write them (`../sandbox/dawgs.ts`): `dawgs/` is
  closed to it or, in a session that works inside a dawg's folder, each record is.
- **Only the person** changes a dawg (review). These ask every time, in every session and mode, and
  no rule, PreToolUse or PermissionRequest hook, or auto mode's check answers in the person's place,
  nor is an "always" offered (`onlyThePerson`):
  - a file tool's write to a record;
  - a command that writes one, or names a record or the data root and may change it: a copy, a move
    or an archive into or onto the data root, `ln`, `sed -i`, `perl -pi`, `patch`, `find -delete`,
    `git -C`, braces and globs included, or an interpreter or unknown program whose line names one
    (`python3 -c 'open(".../dawg.json", "w")'`, a path in a variable, a `cd` into a dawg's folder)
    (`../permissions/shell/dawg-use.ts`);
  - `dawg dawgs` with anything but `list`, `show` and the help, run by its name or a path, through
    `npx`, `pnpm` or `npm run`, `env`, `bash -c`, `xargs` or `sudo`, as `node main.ts dawgs rm`,
    or as text a shell reads from its input or a git alias runs (`printf '…' | sh`).
  The rule offered for a `dawg` command names a command that only reads (`Bash(dawg dawgs list *)`),
  never `Bash(dawg *)`. **Not promised:** what a script file, code piped into an interpreter, or a
  hard link made before does once it runs cannot be read from the command line. The sandbox, where it
  is on, closes the records to every command whatever it runs.

## Chats with dawgs

Phase 6, milestone 2 (docs/specs/phase-6-dawgs.md, "Chats"); the code is in `../dawgs`.

- **`engine.chats`** (`DawgChats`) makes and opens every chat: `open(dawgId, {kind: "main" |
  "new" | "saved"})`, `list(dawgId)`, `clear`, `setMode`, `delete`. `resumeSession` and
  `forkSession` find a chat by its id and hand it there, so it always runs as its dawg; `createSession`
  never makes one, and `listSessions` never lists one.
- **Where:** `<storeRoot>/dawgs/<id>/chats/`, through `SessionStore`'s `folder` form (the same
  records, lock, index and side files). The session's `cwd` is the dawg's home as it is now
  (`<id>/home`), whatever the meta record says. `runtime.dawg` is the `DawgRole`, `runtime.store`
  the store it is kept in.
- **The prompt** is the assembler's, with `DAWG_CORE` in place of the core, the dawg's own part
  (who it is, `INSTRUCTIONS.md`, `ABOUT.md`) as the instructions and its index as the memory. Its
  start is kept in `chat.json` and sent as the same bytes until the chat is compacted, across
  restarts too; before the first message it is made afresh. Later changes reach the model as notes:
  the index changed elsewhere, the data root moved, the mode changed.
- **Memory** is the dawg's `memory/` folder in place of auto memory, kept by the file tools without
  asking while the folder is itself. A compaction appends its summary to `memory/log/<date>.md`.
- **The mode** is the dawg's: `engine.setMode(runtime, mode)` (what `session.setMode`, `/mode` and
  `/plan` use) writes the record and gives it to every chat open here; `runtime.setMode` refuses a
  chat. A chat that entered plan mode by itself is there alone until its plan is answered.
  A program's mode (milestone 19, `takeOwnMode`) is that session's alone, the stricter of it and the
  dawg's, worked out again when the dawg's changes; `/clear` carries it on. Its yes to a plan (`once`)
  ends the plan there, and where the dawg's own mode is plan, until the next turn. So does the
  person's yes that names no mode, to a plan the chat made by itself; a mode it names that the chat
  cannot have counts as none.
- **What a chat does without:** output styles, the status line, the pull request, durable tasks,
  the person's instruction files, MCP servers it was not granted. Its subagents get none of what
  the dawg has not, and no memory of an agent file's own (`memory` is not loaded in a chat).
- **The home** is in the permission state's `ownDirectories` for the chat and its subagents, while
  it is itself: only names below it are protected there. To every other session it is a path in a
  `.dawg` folder.
- **Proposals** (milestone 9, `../dawgs/proposals.ts`). A chat has two more tools, whatever its
  list says: `DawgCreate` suggests a new dawg, `DawgEdit` a change to its own name, role,
  description or instructions. Neither makes anything, and neither asks a permission of the
  ordinary kind: the tool raises its own card through `SessionServices.askThePerson`, which only a
  chat has (not its subagents, forks or a workflow's steps, nor a coding session), so no rule,
  hook, mode, auto mode's check or "always" answers it. Where nobody can answer it waits; after a
  restart the tool takes its card back. A deny rule on the tool's name still refuses it.
  - The card (`PermissionRequest.dawg`, `.dawgEdit`) shows every text written out. A yes is checked
    by the host when it comes (a refused field leaves the card open) and again before anything is
    written; what is saved is the card as shown, or as the person changed it. A new dawg starts in
    `default` mode, keeps who suggested it in `createdBy`, and gets only the grants ticked,
    each as `dawg.grant` gives one, with confinement's checks (`../dawgs/proposal-grants.ts`); the
    host refuses a ticked one those checks refuse, with `data.grant`. A folder box names exactly the
    folder granted: one asked for through a link, `..` or in the data root cannot be ticked. A
    change is written only over the text the card showed (`seen`; a newer one is refused with
    `data.now`), checked under the store's lock. A change applies from the dawg's next chat or compaction: the
    chat under way keeps its start.
  - Limits: 24 dawgs, three proposals of one dawg waiting in this engine, 32 KB of instructions.
    Over one, nothing is asked and the model is told why. In `dontAsk` mode nothing is suggested.
  - `dawg.export` and `dawg.importPreview` (`../dawgs/transfer.ts`): a dawg's record and
    instructions as a folder, and such a folder read bounded, without links, as the same card.

### Confinement

Milestone 3 (docs/specs/phase-6-dawgs.md, "The workspace"); the code is `../dawgs/confinement.ts`
and what asks it. A chat's `DawgRole.confinement` (`SessionConfinement`) is handed to every session
it starts (`RuntimeInit.confinement`, `openChildRuntime`'s `parent.confinement`), and the session
keeps a `ConfinedSession` (`../dawgs/confined-session.ts`) that it asks at each call:

- **The permission state** gets the record's rules beside the person's (allow rules from files in
  the home left out), the home and folders granted for writing as its working directories, and a
  `confinement` the judge reads (`../permissions/confined.ts`): its own folders, those it reads, the
  data root it is refused, and whether text from outside is in the turn.
- **The sandbox** (`SessionSandbox`'s `confined`) places every command by the confinement alone:
  always on and failing closed, writes in the home, its own temp folder and granted folders, reads
  closed for every home folder, other disks and the data root but its own folders and the
  toolchains, granted hosts only. `tempFolder()` is where the shell keeps its own files. Each
  command starts from `env -i` with the variables its confinement passes and HOME its home, and
  its profile ends closing the Keychain's services. `dropHosts()` takes the hosts of the commands
  still running when a grant is taken back.
- **Settings** come from `loadDawgSettings` (`../dawgs/settings.ts`) when a chat opens and at each
  reload: the person's own files, and only the ask and deny rules of the files in the home. Allow
  rules from flags (`allowedTools`, a program's) are set aside too (milestone 19). What was set aside
  is said once, as a notice.
- **Files** the file tools read and write go through `confinedFiles` (the session's file access,
  `../contracts/client-access.ts`), and Grep's ripgrep and Glob's listing run in the sandbox too
  (`../sandbox/inside.ts`); so do mentions, the files kept after shortening, a skill's referenced
  files, nested instruction files (`readThrough`) and the shell's cwd report. Glob, Grep and `@`
  mentions leave out what it may not read unasked. `addDirectory` is refused; "always allow" saves
  to the record.
- **Off** in a dawg's session: git for the context (`environment` with `git: false`), worktrees
  (`worktreesOff`), language servers, the preview, file checkpoints, workflows from its folders or
  a file, and an editor's access (`setClientAccess` throws). Command hooks run in its sandbox
  (`SessionHooksOptions.wrap`) with the person's HOME, and only make things stricter
  (`stricterOnly`). A grant taken back, here or in another process (`DawgChats` looks at an open
  dawg's record stamp four times a second), stops its background commands and monitors, drops their
  hosts, and stops a running turn (`confinementChanged(true)`).
- **MCP:** the chat's view holds the person's own servers in the record (`SessionMcp`'s `only`),
  reached through `ToolSearch` and `CallMcpTool`. `engine.chats.grant` and `revoke` write the record
  and call `confinementChanged()` on the dawg's open chats.

## Handoffs

Phase 6, milestone 6 (docs/specs/phase-6-dawgs.md, "Handoffs"); the code is `../dawgs/handoffs.ts`,
with `team.ts` (the teammates in the prompt, `DawgList`) and `line.ts` (one at a time per teammate).

- **The tools.** A dawg's chat and its runs offer `DawgList` and `DawgSend` (`RuntimeInit.team`),
  after its list of tools; nothing else does. A subagent never gets them; a fork keeps its parent's
  tool list for its cache, and its `DawgSend` is refused, as a subagent's `Agent` call is.
- **A run.** `DawgSend` waits: the work is a run of the teammate, a session the engine opens in the
  teammate's `runs/` with `DawgChats.openRun` (`dawg: {id, kind: "run"}` in its meta record), as
  the teammate is: its prompt, tools, mode, rules, confinement and memory. It is held by the handoff
  (`RuntimeInit.run`), never in the engine's open sessions, so no connection resumes, forks, renames
  or deletes it; `replay` reads it while it works and from its folder after. Its first turn's note
  says whose words follow, and `turn.started.dawgRun` marks it; that turn begins as holding text
  from outside, and auto mode's check reads the person's messages of the chat that started the
  chain, never the run's prompt. Nothing the prompt names is read into it (review: an `@server:`
  mention), and UserPromptSubmit hooks get `dawg_run`. In every session, only words the person
  wrote are read for what they mention: a prompt a client sent, or a `/loop` run whose prompt is
  exactly the one the person gave; never one the model scheduled or wrote with ScheduleWakeup, a
  bare `/loop`'s `loop.md`, a wake or a monitor's lines. Milestone 12 (review): nor do any other
  words name a skill only the person may start (`disable-model-invocation`).
- **Asks.** Nothing is raised in a run itself. Its permission requests (and its subagents') go to
  the chat that started the chain, labelled `request.askedBy`; one unanswered after the wait limit
  (`limits.handoffWaitMs`, 60 minutes) is refused and the run goes on. An MCP server's request for
  input goes there too; questions, plans and suggestions are not raised. A run is not offered
  `DawgCreate` or `DawgEdit`: it puts a suggestion in its answer, and a call that comes anyway is
  refused in words.
- **The grant and the card.** A teammate the sender's record does not name in `grants.dawgs` raises
  `request.dawgGrant` in the chat that started the chain, from the tool itself: no rule, hook, mode or
  check sees it. "Always" writes the grant to the sender's record. Nobody to ask, or `dontAsk`:
  refused. One brought back after a restart is answered as itself (`AskTarget.restored`); a
  teammate's ask is never brought back.
- **Limits.** A chain is one turn of a chat and everything it sets off. A run at the chain's hops
  (the Dawgs settings' `hopsPerChain`, or the origin dawg's `budgets.hopsPerChain`, at most 4)
  cannot hand on; no dawg is in a chain twice; at most `budgets.handoffsPerChain` (8) handoffs. A
  paused teammate refuses. Each call's checks and card come one at a time, in the order of the
  calls; the runs then go side by side where the model has seats (`../agents/seats.ts`), the sender
  lending its own. Handoffs to one teammate run one at a time; one still in line at the wait limit
  returns to its sender, and one whose wait would close a circle of lines (chains that cross) is
  refused at once. Every wait is kept within a week (`waitLimit`).
- **Shown.** Each handoff is a `subagent.updated` in the sender's session with `agent.dawg`; the
  subagent manager leaves those to the handoffs. The roster says "Working for Rex" for the teammate
  and "Waiting for Scout" for the sender. When a run ends, the teammate's work log gets an entry
  (`DawgChats.ran`), and its chats a note at their next turn, from what this engine ran.
- **Not waiting** (milestone 14). `DawgSend` with `wait: false` makes the same checks, raises the
  same card and counts in the same chain; then the message goes to the teammate's inbox
  (`HandoffTeam.leave`, `InboxMessage.handoff`: how deep in the chain, its hops, its count, its
  dawgs, and whether the person let it by a grant or a card) and the call returns at once. The
  runner runs it as the teammate's own (`UnattendedRun.chain`: a run in that chain, never the first
  of its own), its prompt after `NO_WAIT.fromTeammate`; one let by a grant starts only while the
  grant still holds. Its row is a background one with `dawg.runId`, which follows the runner
  (`followRuns`, `runPlace`), and is followed again when the session opens after a restart. When
  the run ends, the sender hears (`../dawgs/wakes.ts`): the report as Dawg Code's note, the
  teammate's words quoted line by line, and an idle chat of an unpaused dawg woken with a turn of
  its own (`wake`, `turn.started.dawgWake`; hooks get `dawg_wake`). A run or a member session is
  never woken; a session closed here takes the note at its next turn here (`HandoffTeam.woken`).
  Milestone 16: with the battery holding what starts by itself, an idle chat is not woken until the
  Mac is plugged in (`DawgWakes.pluggedIn`), unless its next turn takes the note first.
  Review: such a note (and a background subagent's or a workflow's result) marks the turn it enters
  as holding text from outside; a wake goes on in the chain the work was handed over in
  (`DawgHandoffs.continueChain`) as background work (`withTurnPriority`); Stop on the row stops
  the run (`HandoffTeam.stopRun`); the message is `v: 2`, and names the run's session beforehand.
  Second look: from its first handoff that does not wait, a chain has an id (`Chain.id`,
  `handoff.chain`) and a record, `<storeRoot>/dawgs/chains/<id>.json` (`../dawgs/chain-record.ts`):
  its dawgs, its count and its runs not yet ended, which every handoff in it reads and changes under
  the record's lock, in any process, before or after a restart (`DawgHandoffs`'s `#count`); a run
  starts from it, a wake carries what it held at the run's end, and it goes with its last run. A
  run whose chosen session id is taken (a crash, or a file put there) takes one of its own and
  never opens that file; what a woken turn starts is background work (`SessionRuntime.priorityOf`).
- **A Workflow's step** (milestone 14, `agent()`'s `dawg`, `DawgHandoffs.step`): a handoff that
  waits, held by the workflow, not the sender's turn (it lends no seat), shown with the workflow
  (`WorkflowAgent.dawg`). In a dawg's session it is under that dawg's grants and card and the chain
  of the turn that started the workflow (`#chains` keeps the latest turns'); asks of a chain are
  raised under its turn (`Chain.turnId`), which the step may outlive. In a coding session the
  workflow is the person's own (`EngineContext.dawgTeam`, a `DawgHandoffs` with no record): no grant
  is asked for, the chain's limits hold, and the run is `{cause: "send", from: null}`.

## Group chats

Phase 6, milestone 7 (docs/specs/phase-6-dawgs.md, "Group chats"); the code is `../dawgs/groups.ts`
(`engine.groups`), `group-chat.ts` (the loop), `group-member.ts` (what a member is told),
`group-store.ts` and `group-state.ts` (on disk), and the protocol's `dawg-group-rounds.ts` (who
speaks).

- **On disk.** `<storeRoot>/dawgs/groups/<id>/group.json` (v: 1: name, members, lead, who answers,
  limits, the session's id) and `chat/`, a session store of one folder holding the conversation:
  its transcript (the person's messages as prompts, each member's as an assistant record with
  `dawg`), its event log, its lock, and `rounds.json` beside them (each member's session and the
  lines it has seen, where the rounds paused, whether a member handed the decision to the person).
  Every write takes the dawgs' one lock; the record is a protected path, and the data root is closed
  to every dawg.
- **A session to clients, not a `SessionRuntime`.** `GroupChat` keeps the transcript, the log and
  `seq`, the status and the asks itself, and calls no model. The host sends it `session.prompt`,
  `session.interrupt`, the answers to its asks, `subagent.stop` and `session.replay`; every other
  session method is refused in words. Several connections may hold one; their capabilities together
  say whether members' asks are raised; with none left it closes, after the host's grace time while
  its rounds run.
- **A turn** is the rounds after the person's message (or Continue): at each step the protocol's
  rules say who speaks next, or that the rounds are done, paused at a limit, or handed to the person
  (`@you`); `@` names count only in what a message shows, outside code, and the lead's closing is
  owed once. Members, lead and limits are read at each step; a change of members or lead while the
  rounds run is refused. Only `continue` goes on after a pause: no member's text, tool, hook or rule
  reaches it.
- **A member's turn** runs in its member session, in its own `chats/` (meta `dawg: {id, kind:
  "member"}`), opened by `DawgChats.openMember` as the dawg is now and closed after each turn, held by
  the group chat and never by a connection (`RuntimeInit.member`). Its prompt is `linesMessage`: the
  lines said since it last spoke, each labelled, a teammate's quoted line by line and written out,
  after Dawg Code's note (`prompt`'s `dawgGroup`): the group's note on its first turn, then whose
  turn it is. The turn is `turn.started.group`: never read for what it mentions, no person's words
  to auto mode's check (which reads the group chat's person messages through the link), told to
  UserPromptSubmit hooks as `dawg_group`, and holding text from outside when a teammate's lines are
  in it. Its whole message `pass` adds nothing; a paused member is passed over. The note counts as
  given once a turn has started with it. A member's session goes when the group chat is deleted, or
  when the member is taken out of it.
- **What the group chat shows.** Each member's turn is a `subagent.updated` with `agent.member`
  (`member-N`, its session, what it is doing); its message joins with `message.started.dawg`. Its
  permission requests, questions, plans and MCP requests for input are raised in its own session,
  which asks as any chat does, and raised again here with `askedBy` (an elicitation with `agent`);
  the answer goes back to the member's session, and a yes to its proposal is checked as in a chat.
- **Remembered.** A member writes its memory as in a chat; the change's record names the group chat
  (`DawgMemoryChange.group`). Its work log gets one line a day for each group chat it spoke in, and
  its chats a note at their next turn (`DawgChats.spoke`, with the runs' note).
## Runs with nobody there

Phase 6, milestone 12 (docs/specs/phase-6-dawgs.md, "Runs, jobs and reports"); the code is
`../dawgs/runner.ts`, with `inbox.ts`, `activity.ts`, `budgets.ts` and `unattended.ts`.

- **`engine.runner`** (`DawgRunner`) is the one place that starts a dawg's runs with nobody there.
  It works only once `start()` is called, which the app's engine host does; `close()` (the engine's
  first step on closing) stops it. Options: `EngineOptions.dawgRuns` (`slots`, the runs at work at
  once across dawgs, at least one, until milestone 11 sizes the model's background room; `lookMs`;
  `tickMs`; `host`, what kind of process this is in the host lock).
- **One host** (milestone 16, `../dawgs/host-lock.ts`). A started runner walks the inboxes only while
  its process holds `dawgs/host.lock`: the session store's lock, which also says `by` (app or
  terminal). `start()` takes it; while another live process holds it the runner starts nothing, and
  takes it over as soon as that one lets go (the lock file is watched) or within 5 seconds of its
  death. One whose lock was only removed takes it again; one that finds another process's in its
  place stops what it runs, within a second. `hostLock.take()` says who holds it, for a process that should refuse
  instead of waiting (`dawg dawgs host`).
- **On battery** (`holdForBattery`): no run starts by itself; one at work goes on. The process that
  knows the power says so: the app's main (`dawg-hold`), or `dawg dawgs host`.
- **Before the model goes** (`stopRuns`): the run at work ends stopped, one that waits on the person
  is let go as it is, and nothing else starts. Whoever stops the model waits for it: a runner left
  going fails every message that waits. A message whose run had not begun its turn is put back.
- **The inbox** (`<id>/inbox/`): `dawg.send` and `dawg dawgs send` leave one file per message
  (`DawgInbox.leave`: at most 100 waiting, 20,000 characters each). A process runs a dawg's messages
  only while it holds `inbox/run.lock` (the session store's lock, taken over from a dead holder), so
  two processes never both run one, and a dawg has one run from its inbox at a time. Oldest first,
  across dawgs. A paused dawg, or the settings' `pauseAll`, starts nothing.
- **Admission.** Before a run starts, the day's runs and minutes (read back from `activity.jsonl`)
  and the home's size (`measureHome`, no link followed, bounded; a walk that stops at its bound
  counts as over) are measured in the runner's look (`#admitted`), the home walked on its own,
  holding no room, and only once there is room for the run; a walk serves until a run starts, and
  for `walkFreshMs`. Over a limit the message stays in the inbox, the roster says why ("At today's
  limit…", "Needs you: no room in its home…"), and it is looked at again every `recheckMs`; after a
  walk that could not measure the whole home, after `walkWaitMs`, doubling to an hour. Settings with
  a `problem` start no run nobody watches (they fail closed); a handoff takes `DAWG_RUN_BUDGETS`.
- **The run** is a session of the dawg in its `runs/` (`DawgChats.openUnattended`, meta `dawg:
  {id, kind: "run"}`), background work on the model, held by the runner and in no connection's open
  sessions. It is opened with `RuntimeInit.unattended`: the session is the first of its own chain
  (`ownRunLink`), with its prompt after Dawg Code's note (`RUNS.fromElsewhere`), its turn holding text
  from outside from the start, no mention read, auto mode's check given no words of the person's, and
  no `DawgCreate` or `DawgEdit` (a run suggests nothing). It may hand work on one hop; its teammates'
  asks are raised in it.
- **Asks wait.** Permission requests, MCP servers' requests for input and the first-handoff card
  are raised in the run (questions and plans are not: nobody is there to talk them through), the
  dawg shows "Needs you", and each waits `budgets.askWaitMinutes`, else the settings' default, else
  `limits.handoffWaitMs` (60 minutes); then it is refused with Dawg Code's note and the run goes on.
  A waiting run holds no room. `permission.respond` answers by the run's session id from any
  connection (`engine.runner.session(id)`).
- **Budgets** (`budgets.ts`): a dawg's own (`record.budgets`, `dawg.update`), else the settings'
  (`DawgSettings.budgets`), else `DAWG_RUN_BUDGETS`. `RunMeter` counts minutes while the turn works
  with the model and no ask of it waits (`session.asking`, `whileAsking`, an ask raised in the run
  or in the chat that started its chain), and always while work it started goes on beside its turn
  (`session.workingBeside`: a background command or monitor, a subagent, a workflow, one that waits
  on the person left out), which also keeps its room. Tokens are prompt plus written, cached free; at a limit the turn is interrupted.
  Its minutes are kept as it goes (`keepMs`). They cover a handoff's run too
  (`HandoffTeam.account`): refused while the teammate's day or home is over, stopped at its minutes
  or tokens, reported. A member's turn in a group chat is measured against its dawg's minutes and
  tokens in a turn too (`DawgChats.meterTurn`), and is no run: no day's count, no report.
- **Paused.** While its dawg is paused or "Pause all" is on, a run that waits keeps only its ask
  open: an answer carries it on; a wait that runs out ends its turn (`UnattendedRun.stopWhenPaused`).
  Milestone 13 (the approved design): turning "Pause all" on stops a run at work where it is, at
  the runner's next look; it ends `stopped`, its `why` saying so (`RUNS.stoppedPausedAll`). A run
  being let start when it comes on does not start, and its message stays in the inbox. Review: a
  run whose session is still opening is looked at again at each look, and the settings are read
  again after its session opens and before its turn: paused, the session goes (`chats.dropRun`)
  and the message waits.
- **Reports to read** (milestone 13, `../dawgs/reads.ts`): `<id>/activity-read.json` keeps the ids
  of the runs whose report the person opened (`dawg.markRead`), pruned to the newest 200 the
  activity holds; read bounded and checked, written whole, a protected path closed to sandboxed
  commands. `dawg.runs` and `dawg.run.updated` carry `read`. A run the person ended (`dawg.stop`,
  "Pause all") is read from the start, and so is a handoff's run that finished or was stopped,
  whose answer is in the sender's chat. A report's `offers` (review) name the grant that would let
  an unanswered first handoff, or a site a fetch would open, through from now on.
  The roster (`DawgRoster.followReports`) shows a resting, unpaused dawg with a report to read as
  `finished` ("A report to read", "Stopped at a limit") or `failed`, looking again only when the
  activity's or the marks' stamp changed.
- **Closing.** A run waiting on the person when the engine closes is let go as it is (its work so far
  kept in `inbox/<run>.started.json`); the next runner to hold the inbox brings its turn back, and an
  ask whose wait ran out meanwhile is refused at once (`#timeRestored`). A run at work ends stopped.
- **The report** is one line of `<id>/activity.jsonl` (`DawgActivity`, at most 64 KB, appended,
  never rewritten): the cause, the times, the outcome, the answer, minutes and tokens, files changed in
  the home, what was remembered, what went unanswered, hooks and other project code
  (`session.heldBack()`) not run for want of approval. Its texts are written out. The work log gets an entry, and the dawg's chats a note at their next turn. Run
  transcripts are kept for the last 200 runs or 90 days, whichever keeps more (`pruneRuns`).
- **Protected:** `inbox/` and `activity.jsonl` join the dawgs' protected paths in every session, and
  are closed to sandboxed commands.
- **One message by itself** (milestone 19, `runOne`): for a terminal that waits for a report with no
  Dawg Code to run it. Started or not, the runner runs that one message under its inbox's lock and the
  usual limits, looks at no other, and fires no job. Its asks are refused at once (`NO_WAIT_MS`), since
  no connection reaches that engine. It takes no host lock (milestone 16) and minds no battery: the run
  is the work of a person who waits for it. A host that opens meanwhile leaves it alone, and its
  `dawg.runs` gives the run as `elsewhere`, so the app's question about quitting leaves it out. It answers with the run as it ended, `elsewhere` when another
  process has the inbox or ran it, or `waits` with why it may not start: the message stays.
- **With no engine** (milestone 19, `../dawgs/desk.ts`): `DawgDesk` is the dawgs' state, runs, jobs and
  group chats read and changed from the same files, for `dawg dawgs` and `@dawg/sdk`'s `listDawgs()`.
  Reading writes nothing and takes no lock (`../dawgs/stored.ts` reads transcripts and event logs
  bounded, without the session store's index); changing takes the locks the engine takes.

## A dawg's workspace

Phase 6, milestone 17 (docs/specs/phase-6-dawgs.md, "The workspace"); the code is
`../dawgs/workspace.ts` (`engine.workspace`), with `clone-git.ts` (git in a dawg's sandbox),
`bring.ts` (bringing a branch in) and `clones.ts` (where each copy came from).

- **The view** (`view`): the home walked by `measureHome`, the walk a run's disk limit uses, with
  each entry at its top (`HomeMeasure.tops`), so the meter and the files' sizes are one measure; the
  limit as `budgetsOf` gives it; the granted folders; and each copy, read by git in the dawg's
  sandbox. One walk at a time per dawg, shared by the views asked for while it goes, none kept.
- **Nothing of the app's runs in a dawg's folder** (milestone 4): every git that reads or writes a
  copy runs inside the dawg's sandbox (`runInside`, a `SessionSandbox` made from its confinement
  and the person's deny lists), with no global or system config, no replacement objects or grafts,
  no external diff, text conversion, hooks, fsmonitor, commit graph or lazy fetch, changes read as
  text whatever the copy's attributes say, and its output read as data, bounded and written out. A
  branch is looked up once and read by its commit's id. Where the sandbox cannot run, no copy is
  made, read or brought in.
- **A copy** (`make`) is the person's act: a folder with a `.git` folder, one a dawg may be
  granted, cloned with git's transport (`--no-local`: objects copied, never linked) in the sandbox,
  the repository readable for that one run, so nothing in it can be written. It is then granted for
  reading if it was not; a repository the dawg may change (it, or a folder in it, granted for
  writing) is refused. A sparse checkout leaves out of the copy's files the names the sandbox keeps
  from a dawg's commands (`PROTECTED_FILES`, `PROTECTED_DIRS`: settings, MCP servers, skills,
  editor folders...): they stay in the repository, unchanged on every branch, and `leftOut` names
  them. So a copy's hooks, skills and MCP servers are not there to load, and no session of the dawg
  runs them. A commit can still change one through git's index: `DawgChange.code` flags it.
- **Bringing a branch in** (`bring`) is the person's act, with the name and commit they were shown
  (`as`, `commit`; anything else is refused, nothing changed), and refused while the dawg may write
  the repository or a folder in it. Git in the sandbox prints a bundle of
  the branch (without the commit the copy started from, when the repository still has it) into a
  folder of the engine's own; git as the person, in their repository, checks it holds exactly that
  branch at that commit, fetches it with `fsckObjects`, no tags, no submodules, no FETCH_HEAD, no
  maintenance and no hooks (`core.hooksPath=/dev/null`), and creates `refs/heads/dawg/<handle>/
  <branch>` only if it is absent (`update-ref` with an empty old value). The name gets `-2`, `-3`…
  once it was brought before.
- **No coding session in a dawg's folder** (`../dawgs/coding-refused.ts`, second review):
  `createSession`, `resumeSession`, `forkSession` and `addDirectory` refuse a folder inside
  `<data root>/dawgs`, known by identity (device and inode at each level of its real path, so any
  name the Mac gives it counts), and `--add-dir`; a project's settings naming one are left out;
  and `ctx.environment` asks git nothing about one. Git there would run as the person what the
  dawg wrote in its copy's config.
- **A branch's name beside the person's**: bringing in refuses any branch of theirs, packed or
  loose, checked out or in a worktree, that a Mac's disk would take for the new one or for a folder
  on its way (`clashes`), and `bringName` compares as the disk does.
- **`clones.json`** (`<id>/clones.json`, v: 1) names each copy's folder, its repository, the branch
  and commit it started from and what was brought in. It is Dawg Code's: a protected path to every
  session, closed to sandboxed commands, read bounded without following a link; one that cannot be
  read or is newer stops copies being made or brought until it reads again.

## Jobs

Phase 6, milestone 15 (docs/specs/phase-6-dawgs.md, "Jobs"); the code is `../dawgs/jobs.ts`,
`job-tool.ts` and `job-handlers.ts`.

- **Asked for in a chat.** A dawg's sessions have their own `CronCreate`, `CronList` and `CronDelete`
  (`DawgRole.tools` puts them in place of the coding ones, under the same names; their texts are in
  `ownTexts`). `durable: false` is a scheduled prompt of the chat. `durable: true` (with `name`, and
  `job` to change one) raises the job's own card through `askThePerson`: `PermissionRequest.dawgJob`,
  the prompt written out, which is what is kept. No rule, hook, mode or auto mode's check is asked.
  Only a chat has the place it needs (`setJobPlace`, from `DawgChats` with the runner's jobs): never a
  run of any kind or a member session. A turn the chat's scheduler started (`selfStartedTurn`), plan
  mode and `dontAsk` are refused in words. Its cards count with its proposals (three waiting).
  `CronDelete` refuses a job's id: pausing and deleting are the person's.
- **Kept** in `<id>/jobs.json` by `DurableTaskStore` with a `DurablePlace` (the file keyed by the
  dawg's id), each task with its `job` (`name`, `paused`, `lastRunId`, `caughtUp`) and no 30-day
  limit; at most 50. The file and its lock are protected paths, closed to sandboxed commands.
- **Fired** by the runner: each of its looks first calls `jobs.tick()`. What is stale moves on
  (`staleness`, `replanned`: one run for a time missed within 7 days; a one-off missed longer ends
  with a failed line in the activity). What is due, not paused, of a dawg that is not paused, with
  "Pause all" off and the settings readable, is claimed under the file's lock (`claimedRun`) and left
  in the inbox with its run's id chosen first, `run.job` and the job's `mode`; a run of it still
  waiting there stands for this time too. The claim counts the times it stood for (`caughtUp`).
- **Its run** (`runner.#run`) is told `JOBS.fromJob` before the prompt, is titled and logged by the
  job's name, and works in `stricterMode(job's mode, dawg's mode)`, also when the person changes the
  dawg's mode meanwhile (`UnattendedRun.mode`, `SessionRuntime.takeMode`).
- **The person's client:** `update` (pause, resume, a new schedule), `remove` and `runNow`; pausing
  and removing stop the job's run still in the inbox (`runner.stop`).
- **The roster** (`followJobs`) looks at each dawg's file with its other files: `dawg.jobsChanged`
  when its stamp changed, and `Dawg.nextJobAt`.

## Triggers

Phase 6, milestone 18 (docs/specs/phase-6-dawgs.md, "Triggers"); the code is `../dawgs/triggers.ts`
(`engine.runner.triggers`) and the `trigger-*.ts` beside it. A trigger is a job that starts on an
event; what is said under Jobs holds for it but for its schedule.

- **Asked for** by the same `CronCreate` (`trigger-tool.ts`): `folder`, `command`, or `pull_request`
  with `repository`. The card carries the event whole (`DawgJobAsk.trigger`), and that is what is
  kept. `checkJobAnswer` refuses a yes there is no room for (`DAWG_TRIGGER_LIMITS`), the card staying.
- **Kept** in the `triggers` list of `<id>/jobs.json` (`../schedule/durable-trigger.ts`), under the
  same lock, checked strictly: the event, the prompt, the mode, `seen` (how a pull request's checks
  stood) and `pending` (what happened and started no run yet).
- **Watched** by the looks of the one host's runner (`triggers.tick()`, after `jobs.tick()`); a runner
  that is not the host, or no longer is, calls `triggers.rest()`. One that is on has a `FolderWatch`, a `CommandWatch` or a `ChecksWatch`; each gathers what
  happens, bounded, and says when it has settled. Paused (itself, its dawg, all), or when what it needs
  is gone, its watch is closed.
- **`TriggerPlace`** is what a dawg may watch and run with no session of it open: its `Confinement`,
  its settings as a session reads them, a `SessionSandbox` from the two, and the permission engine's
  judgement of a Monitor call. It is made again every 5 seconds, and when the record changes.
- **Fired** under the file's lock: the run is left first (`triggerRunId`, from how often it fired),
  with cause `trigger`, `run.job` and `happened`, then claimed. Nothing is left while a run of it waits
  or works.
- **What the file does not take** (a full disk, its lock held) is kept in memory (`#owed`) and tried
  again a minute later; a pull request's checks count as seen only once the file has them. Every write
  that adds to `pending` first claims a run left without its claim, so the claim drops only what that
  run was told of.
- **What a watch command leaves running** is found by its sandbox, not by its parents
  (`../sandbox/marks.ts`), by the mark each start has, written down in `dawgs/watching.json` while
  anything of it may run (`trigger-running.ts`). No command starts while it is not certain that
  nothing is left, at a launch too. `TriggersOptions.search` stands in for the search in tests. A
  real one stops nothing outside the test's folder (`DAWG_TEST_STOP_WITHIN`, set by the harness): a
  test or a probe that does not use the harness sets it itself.
- **Its run** is told `TRIGGERS.fromEvent`, then gets one message: what happened (`happenedText`, in a
  monitor's fence) as an attached part, then the prompt.
- **Its own changes:** `triggers.follow` gets every run of a dawg's opened here (the runner's, a
  handoff's), and a run in another process (a terminal's `send --wait`) is told by who holds the
  dawg's inbox. While one works, and 3 seconds after, a folder the dawg may write tells nothing, and
  is then walked afresh.
- **With no engine** (`../dawgs/desk.ts`) a trigger is listed, paused, resumed, run now and deleted as
  here, by the one path both use (`../dawgs/every-job.ts`). Whoever hosts reads the file each second.
- **Stopped** first when the engine closes: `close()` waits for every command to end.

## Not here

Slash commands (`session.command`) and their registry; filing worktree sessions under a separate
`projectDir` (accepted, but sessions are filed under `cwd`); warming the prompt cache through the
supervisor at session start.
