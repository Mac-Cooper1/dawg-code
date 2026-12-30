# Phase 2 — Engine core

_Draft spec. Roadmap: [PLAN.md](../../PLAN.md) section 9. Shared conventions: [README](README.md)._

## Outcome

A working coding agent with no UI of its own: `dawg -p "fix the failing test"` reads code, edits files, runs commands, asks permission, and finishes the job using a local model. It scores at least as well on the eval suite as the best existing harness on the same model. The desktop app in Phase 3 is a client of this engine.

## Scope

**In**

- The engine protocol (`packages/protocol`).
- The agent loop and the model client, with tool-call validation and repair.
- Tools: Read, Write, Edit, Bash, Glob, Grep, the task list, ask-the-user questions, and the plan-mode tools.
- Permission modes and rules; the layered settings loader.
- Instruction files (`CLAUDE.md`, `AGENTS.md`).
- Sessions on disk: create, resume, fork, rename.
- Compaction and context accounting.
- Core slash commands and the headless CLI.
- The full mock model server for tests.

**Out**

- Hooks, skills, custom commands, subagents, MCP, checkpoints, sandbox, web tools, memory (Phase 4).
- Any UI (Phase 3).

The task list and ask-the-user tools are listed as second-priority in PLAN.md section 8. They are built here because plan mode leans on them and they are small.

## Depends on

- Phase 0: eval harness and baselines.
- Phase 1: the `Endpoint` abstraction and the supervisor's cache hooks. Development can use a remote endpoint throughout.

## Design

### Protocol

JSON-RPC 2.0, schemas in `packages/protocol`.

**Requests (client → engine)**

| Method                                                       | Purpose                                           |
| ------------------------------------------------------------ | ------------------------------------------------- |
| `initialize`                                                 | Exchange protocol version and client capabilities |
| `session.create` / `session.resume` / `session.fork`         | Open a session in a working directory             |
| `session.list` / `session.rename` / `session.archive`        | Manage stored sessions                            |
| `session.prompt`                                             | Send a user message (text, file mentions, images) |
| `session.interrupt`                                          | Stop the current turn                             |
| `session.setMode` / `session.setModel` / `session.setEffort` | Change how the session runs                       |
| `session.command`                                            | Run a slash command                               |
| `permission.respond`                                         | Answer a permission request                       |
| `question.respond`                                           | Answer an ask-the-user question                   |
| `plan.respond`                                               | Approve or reject a proposed plan                 |

**Events (engine → client)**, each carrying a session id and a sequence number:

| Event                                                    | Carries                                                                          |
| -------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `session.status`                                         | `idle`, `working`, `waiting` (on the user), `error`                              |
| `message.started` / `message.delta` / `message.finished` | Assistant text as it streams                                                     |
| `reasoning.delta`                                        | Reasoning text as it streams                                                     |
| `tool.started` / `tool.progress` / `tool.finished`       | A tool call, its live output, its result (including a structured diff for edits) |
| `permission.requested`                                   | What is being asked, why, and the choices                                        |
| `question.asked` / `plan.proposed`                       | An ask-the-user question; a plan awaiting approval                               |
| `tasks.updated`                                          | The task list                                                                    |
| `usage.updated`                                          | Context used and available, tokens, speed, cache reuse                           |
| `prompt.progress`                                        | How much of the prompt the model has read                                        |
| `compaction.started` / `compaction.finished`             | Context being summarised                                                         |
| `error`                                                  | A typed, user-presentable error                                                  |

A client that reconnects asks for events after a sequence number and gets a replay from the transcript.

### The turn loop

```
receive prompt
loop:
  build request  = static prefix + tool schemas + history
  stream reply   → emit deltas; collect text, reasoning, tool calls
  if no tool calls: finish turn
  for each tool call:
    validate arguments          (repair or return an error to the model)
    decide permission           (allow / ask the user / deny)
    execute                     (read-only calls in parallel, others in order)
    append result to history
  if over the context threshold: compact
```

**Stop conditions:** a reply with no tool calls; the turn limit; an interrupt; an unrecoverable error.

**Interrupts.** The model stream is aborted, running commands get SIGINT then SIGKILL, and every tool call still without a result gets an "interrupted" result, because chat templates require each call to have one.

**Guards**

| Problem                                                | Response                                                   |
| ------------------------------------------------------ | ---------------------------------------------------------- |
| Empty reply (no text, no tool calls)                   | Retry once                                                 |
| The same call with the same result three times running | Append a note telling the model it is repeating itself     |
| Five times running                                     | Stop the turn and tell the user                            |
| Stream drops mid-reply                                 | Retry the request once; the cached prefix makes this cheap |

### Model client

Speaks OpenAI Chat Completions with streaming to the session's `Endpoint`.

- **Request extras for the bundled runtime:** `cache_prompt`, `id_slot` (each agent pinned to its slot), `timings_per_token`, `return_progress`, `parallel_tool_calls` when the template supports it, and `reasoning_effort` when the template lists effort levels in `/props`.
- **Reasoning** arrives as a separate field and is stored in history, because current model cards require it to be sent back.
- **Usage** comes from the response; the `timings` block gives tokens reused from cache versus processed.
- Other endpoint kinds get the plain OpenAI request with none of the extras.

**Tool-call pipeline.** Every call the model makes goes through:

1. **Parse** the arguments as JSON. On failure, try a tolerant repair (trailing commas, unclosed brackets, stray text around the object).
2. **Validate** against the tool's schema. Coerce safe mismatches (a number sent as a string).
3. **On failure,** return a tool result that names the field, the problem and the expected shape. Do not run the tool.
4. **Recover prose calls.** If the reply contains no structured calls but its text holds a recognisable call (for example inside `<tool_call>` tags or a fenced JSON block naming a known tool), treat it as a call.

Tool schemas are linted at load for constructs known to break grammar-constrained decoding. The count of malformed calls is reported in `usage.updated` and to the eval harness.

### Prompt assembly and cache stability

The request is built so that everything before the newest message is byte-identical from one request to the next.

| Order | Segment                                                                           | Changes                                                                       |
| ----- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 1     | Core instructions                                                                 | Only with an app update                                                       |
| 2     | Tool guidance and tool schemas                                                    | Only when the tool set changes                                                |
| 3     | Instruction files (`CLAUDE.md` and friends)                                       | Only when those files change; picked up at session start and after compaction |
| 4     | Session context message: working directory, platform, date, git branch and status | Written once at session start, never rewritten                                |
| 5     | Conversation history                                                              | Append-only                                                                   |

Rules:

- Nothing volatile in segments 1–3: no timestamps, no counters, no reordered lists.
- Later facts (the date rolled over, a file changed on disk, the mode changed) are **appended** as short system-note messages, never edited into earlier text.
- History is never rewritten except by compaction.
- A test asserts that two consecutive requests in a session share an identical prefix up to the previous request's end.
- The start of a conversation (segments 1–3, as the server renders them) is saved to disk and restored after a launch. Built 2026-12-25; see "Saved starts" below.

**Saved starts** (built 2026-12-25; models `runtime/starts.ts`, engine `model/starts.ts`). Before a conversation request goes out on a slot of the bundled runtime:

1. The start's key is worked out: the model file, the chat template, the llama.cpp build, and the start itself with the settings a template may render (tool choice, reasoning effort, parallel tool calls, template options). Sampling, the output limit and grammars are not in it.
2. **No file for the key:** the start is sent alone, for one token, and the slot is saved. The request then reuses what was read. The session's status says that its instructions are being read for the first time.
3. **A file, and nothing has run on the slot since the server loaded the model:** it is restored.
4. **A file, and the slot holds another conversation than the request's:** it is restored too, over what the slot holds.
5. **A file, and the slot holds the request's conversation,** or its start with nothing after it: nothing is done.

- **Why restore over a conversation.** Some models can only go back to a checkpoint, not to any token. b12359 makes one at the end of the start, but keeps only 8 per slot and drops the oldest first. Measured 2026-12-25 with a 4B model: during the fourth file of about 1,200 tokens the start's checkpoint was gone, and the next chat on that slot read all 5,500 tokens of its start again, though they were on disk. The file brings its own checkpoints. What the restore throws away is lost anyway when another conversation's prompt is read on the slot.
- **What a conversation is.** A session's history between two compactions. Each request names it with a key (`ModelRequest.conversation`, never sent), and the store remembers for each slot whose request went out last. A fork goes on with its parent's conversation until one of them is compacted; a subagent with a start of its own has one of its own. After a compaction the next request is another conversation: the view is built again from the first note. Shortening one large result, or summarising only the end of the history, leaves it the same one.
- A request that went out without the store being asked leaves the slot with nobody's conversation, so the next one with a file is restored.
- Each launch of the server has a store of its own, which remembers the slots in use. Two sessions that need one unsaved start read it once. After its first request on a slot a session costs a lookup in memory.
- Nothing here fails a request that the server survives: a problem is logged, and the request goes out as it is. An abort, or a foreground request, stops the read, and nothing is saved.
- **A cut-off file ends the server.** b12359 refuses a file that is not a slot file, but aborts on one whose end is missing. So a slot is saved under another name, flushed, and renamed when it is whole; a file the server refused or did not survive is deleted. One whose restore only took too long is kept, and the request goes out without it: the file is not at fault, and the restore may still complete.
- **Templates that need a user message** (they refuse a system message alone, or render it inside the first user message) get the shortest one there is after the start.
- **The budget:** the files, in `<data root>/runtime/slots`, are kept within 8 GiB together (`DEFAULT_STARTS_BUDGET_BYTES`). After a save the least recently used go first, never the one just saved.
- Starts under 8,000 characters are not saved. `DAWG_SAVED_STARTS=0` turns all of it off, for diagnosis.
- **The server's idle unload** (`--sleep-idle-seconds`) empties the slots without a new launch, so after 30 quiet seconds on a slot the store asks `/props` whether the server sleeps, and `/slots` whether a request on another slot woke it, and then restores the start.
- A saved start holds the text of the person's instruction files and memory index, since they are part of the system message.

**Early reads** (built 2026-12-25; engine `model/early.ts`). The first message of a new session need not wait for all of this: its start is put on a slot as soon as the session is open, while the person types. It is restored, or read alone and saved, as above.

- **Only where nothing is lost.** An early read acts only on a slot that has carried no request since the model was loaded. On any other it does nothing, with or without a file: it would take away a conversation, idle or in mid-turn, for a session the person may never use. The first turn then does what a first turn does. A start read early counts as well, so a second new session does not read over the first one's. The session's own early read may be replaced.
- **When.** For a session made new (`session.create`, `/clear`) that a person codes in, on a connection with saved starts and a pool of slots. Never on resume, and never for a fork, a subagent, a dawg's session or a background session. A change of model or effort before the first turn stops the read and starts one for the new choice.
- **The same start.** It is made of the first request's own parts: the system message, the tools with those of the MCP servers, and the request settings. The MCP tools are still decided at the first turn. If the start is another one by then (a server was approved, for example), the turn ends the early read and reads its own.
- **A slot, as a request holds one.** It waits in line for a slot, the gate counts it as foreground work, and its time is model time. It sends no conversation request and writes nothing to the history.
- **It gives way.** When a request of another session has to wait for a slot, the read stops at once, nothing is saved, and it is not tried again. The first turn then reads the start as it did before. Two early reads do not stop each other: they take turns.
- **The session's own first turn joins it.** From the moment that turn starts, the read gives way to nobody. The turn's first request waits for the read, shows how far it is, and goes on with the same slot. Stopping the turn does not stop the read, which then gives way again.
- **The status.** While it reads and no turn runs the session is `idle`, with the message "Reading its instructions, so the first reply comes sooner." The sidebar and the terminal's prompt show that line, and nothing treats it as work.
- **It ends** when the session is closed or deleted, or the engine stops. What goes wrong is logged with the saved starts, and is never an error of the session.
- `DAWG_EARLY_START=0`, in the environment or the settings' `env`, turns early reads off, for diagnosis.

All prompt text is written for this project. Each instruction must earn its place on the eval suite.

#### Prompt sets (added later, 0.1.1)

What a session starts with grew with each phase, to about 10,900 tokens from the command line and 13,000 in the app. That is a third of a small model's 32K window, and minutes of reading on a slow Mac. A **prompt set** (`packages/engine/src/prompt/sets.ts`) says what a coding session starts with, so the start can be sized to the model. A set is data: the built-in tools it offers, and whether it has the memory segment, the skills (the Skill tool and the listing) and the preview.

- `full` is everything, for every model but the small ones.
- `lean` offers `Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`, `TaskStop`, `TodoWrite`, `AskUserQuestion` and `ExitPlanMode`, about 6,000 tokens in all. It has no web, scheduling, notebook, LSP, agent or workflow tools, no memory, no skills and no preview. The core instructions, instruction files, MCP servers, output style and structured output stay. The person's `/skill-name` commands still work: their text goes to the model as the prompt. A skill that asks for a subagent (`context: fork`) runs in the conversation instead.

A session's set is chosen when it opens, from the first of these that names one:

1. the engine option `promptSet` (`--prompt-set` on the command line);
2. `DAWG_PROMPT_SET` in the environment, then in the settings' `env`: `full`, `lean`, or `auto` for the model's. An unknown value is ignored, with a notice in the session;
3. the profile of the model it opens with: `lean` for the 4B and 9B models, `full` for all others and for models dawg does not know.

The set is **fixed while the session is open**, since the tools are part of the cached prefix: a model switch keeps it. Resuming a session opens it afresh, so it is chosen again. Sets are for main coding sessions. A dawg's sessions and subagents have their own rules for their tools, and no set. `SessionSnapshot.promptSet` tells clients which one a session has.

#### Where a project's text goes (added later, 0.1.1)

A project's own text is its instruction files (the person's and the project's), its memory folder's path with what `MEMORY.md` held, and the memory of an agent the session runs as. In the system message it makes the start of every request differ from one project to the next, so a slow Mac reads the start again for each project, and each project gets a saved start of its own. There are two places for it (`packages/engine/src/prompt/project-text.ts`):

- `start`: in the system message, as segment 3 above. The default for every model.
- `note`: in the session's first note, after the session context. The system message keeps how to keep a memory, in words that name no folder. The core instructions, tool guidance, skills, MCP servers and output style stay where they are.

With `note`, two projects have the same system message and tools, as long as neither has skills, agents, MCP servers or an output style of its own: those are still in the start (a project's agents are listed in the `Agent` tool). The note says that the instruction files are part of the model's instructions and win over the defaults in the system message. Note markers in the text are quoted, as in every note.

The place is chosen when a session opens, in the order of a prompt set: the engine option `projectText` (`--project-text`), then `DAWG_PROJECT_TEXT` (`start`, `note` or `auto`) in the environment and in the settings' `env`, then `ModelProfile.projectText`. It is for main coding sessions. A subagent and a dawg's sessions have their text in the system message as before. A fork has its parent's start and history, so it has the note.

**The model's newest copy is the current one.** What it was given is read back from its view and compared with the text as it is now:

- **A new session** has it in the first note.
- **A resumed session** whose newest copy is another one, or which has none because it was made with `start`, gets a note with the whole text. The note says that it replaces every earlier copy. It is written at the next safe point, so a session that is only opened and looked at gets nothing.
- **A compaction** reads the instruction files again and puts the text into the first note, in place of the old copy. Copies given since are left out of the turns it keeps. "Summarise from here" leaves the first note alone and adds a note when the text changed.
- **Memory** is read when a session opens or is resumed, never at a compaction.
- With nothing changed, a resume and a compaction add nothing.

A session made with `note` and resumed with `start` has the text in both places. The context breakdown counts the text as instructions wherever it is, and `SessionSnapshot.contextPrefix` includes it, since every request carries it. Clients are not sent it, and `/export` leaves it out. `start` stays the default until the eval suite has compared the two (`evals/README.md`, `--project-text`).

### Tools

Names and input fields follow Claude Code's public tool reference so that permission rules and, later, hooks written for it keep working. Limits below are the documented ones; they are settings, not constants.

| Tool                             | Inputs                                                                        | Behaviour                                                                                                                                                                                                                           |
| -------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Read`                           | `file_path`, `offset`, `limit`                                                | Returns numbered lines. Default cap 2,000 lines; large files must be read in ranges. Images are returned as images for vision models. Records the file as "read" for the edit rules.                                                |
| `Write`                          | `file_path`, `content`                                                        | Creates or overwrites. Overwriting an existing file requires a prior `Read` of its current contents.                                                                                                                                |
| `Edit`                           | `file_path`, `old_string`, `new_string`, `replace_all`                        | Replaces text. See matching below.                                                                                                                                                                                                  |
| `Bash`                           | `command`, `timeout`, `run_in_background`, `description`                      | Runs in the project. Default timeout 120 s, maximum 600 s. Output over about 30,000 characters is cut to head and tail and the full text saved to a file. The working directory persists between calls; environment changes do not. |
| `Glob`                           | `pattern`, `path`                                                             | File paths matching a pattern, newest first, capped.                                                                                                                                                                                |
| `Grep`                           | `pattern`, `path`, `glob`, `type`, `output_mode`, context flags, `head_limit` | Regex search using the bundled ripgrep.                                                                                                                                                                                             |
| `TodoWrite`                      | `todos[]`                                                                     | Replaces the session's task list; emits `tasks.updated`.                                                                                                                                                                            |
| `AskUserQuestion`                | `questions[]` with options                                                    | Pauses the turn until the user answers.                                                                                                                                                                                             |
| `EnterPlanMode` / `ExitPlanMode` | — / `plan`                                                                    | Switches to read-only planning; presents the plan for approval.                                                                                                                                                                     |

**Edit matching.** Tried in order, stopping at the first that yields exactly one match (or any number with `replace_all`):

1. Exact.
2. Ignoring trailing whitespace on each line.
3. Ignoring differences in leading indentation, re-indenting the replacement to fit the file.
4. Normalising line endings and common Unicode look-alikes (smart quotes, non-breaking spaces).

The implementation adds three tolerant steps after these, each for a failure seen on the eval fixtures: differences in spacing inside a line, `old_string` pasted with the line-number prefixes `Read` prints, and literal `\n` escapes. Whichever step matches, the change is applied to the file's own text, so untouched bytes, line endings and indentation style are kept, and the result tells the model what had to be ignored.

Zero matches returns the closest region of the file with a short diff against `old_string`. Several matches returns their line numbers and asks for more context. A file changed on disk since it was read is refused with a request to read it again.

**Shared behaviour.** Every tool returns either a result or a structured error the model can act on. Oversized results are saved under the session's `tool-results/` folder and replaced by a summary plus the path. Read-only tools (`Read`, `Glob`, `Grep`) may run concurrently; everything else runs in the order the model emitted it.

**A path that starts with the working directory's end (added with the benchmark, December 2026).** A small model that is given a long working directory sometimes writes only the end of it. In `/Users/kim/code/app` that is `code/app/src/main.ts`, which as a relative path names `/Users/kim/code/app/code/app/src/main.ts`, or `/app/src/main.ts`. In the first benchmark runs, 18 of the 97 paths the 4B model gave to a file tool were of this kind, and two files were written into a nested copy of the working directory ([`../measurements/intel-laptop/wrong-paths.md`](../measurements/intel-laptop/wrong-paths.md)). `tools/files/shortened-folder.ts` reads such a path as the working directory plus the rest of the path:

- `Write`, and `Edit` when it would create the file, refuse a new file at such a path while the path's first folder does not exist. Nothing is created.
- **The answer says what to call instead, with the tool, the parameter and the whole path:** `Call Write again with file_path "/Users/kim/code/app/src/main.ts".` Of the wordings tried on the 4B model this is the one it followed (12 of 12 next calls over three kinds of wrong call, against 4 of 12 for an explanation followed by "Did you mean …?" and 1 of 8 for the answers before). That path is the only one inside a working directory the answer spells out, since a small model copies a path it is shown. For a relative path one more line says how to get the nested folders after all, so that the rare path that was meant as written is not sent elsewhere.
- A path whose first folder is there is taken as written: `src/app/page.tsx` in `/Users/kim/src/app` is an ordinary path once the project has a `src` folder. One repeated name (`app/…`) is refused only when the rest of the path leads into a folder the working directory already has, since a project often gets a folder of its own name. A file that is created in a new folder that repeats the working directory's end has that said in its result.
- A path that is the working directory's end and nothing more names no file and is refused, again only while its first folder does not exist. A single relative name is an ordinary file.
- The refusal comes after the rules and the mode have had their say (a call they deny stays denied) and before anyone is asked to allow the call: the person, a PermissionRequest hook or auto mode's judge (`ToolDefinition.refuse`). The call never ran, so PostToolUseFailure hooks do not hear of it. An input set later, by a PermissionRequest hook or the person's own answer, runs as it is.
- To say that the folder is wanted: for a relative path, give the full absolute path or make the folder first; for an absolute one, make the folder first.
- A missing file's message (`Read`, `Edit`, `NotebookEdit`, `LSP`) offers that reading right after the path taken as relative to a working directory, then the longest ending of the path that is a file in a working directory, then what it offered before.
- `Glob` and `Grep`, for a search path that does not exist: when the path is a working directory's end, or an absolute path whose first folder does not exist at all (a folder made up for the project), they name the working directory and say what to call instead (`Call Grep again without path to search it.`, or with the folder that was meant).
- When the folders of a new file cannot be made, the answer says which folder is missing. For an absolute path whose first folder does not exist at all (a made-up `/workspace`, whatever the project's own folder is called) it adds what to call instead: the whole path taken as relative to a working directory, else the longest ending of it that leads into a folder a working directory has, else the working directory itself. Before, this came back as the system's own words: `ENOENT: no such file or directory, mkdir '/workspace'`. A path into a real folder elsewhere gets no guess, and a dawg's sandbox answers in its own words, as before.

### Permissions

**Modes**

| Mode                | File edits                           | Shell commands                         | Notes                                                                   |
| ------------------- | ------------------------------------ | -------------------------------------- | ----------------------------------------------------------------------- |
| `default`           | Ask                                  | Ask, except read-only commands         | Read-only tools never ask                                               |
| `acceptEdits`       | Allow inside the working directories | Ask, except read-only commands         |                                                                         |
| `plan`              | Blocked                              | Read-only commands run; others ask     | Leaves via `ExitPlanMode` approval                                      |
| `dontAsk`           | Deny whatever would have asked       | Same                                   | For unattended runs                                                     |
| `bypassPermissions` | Allow                                | Allow                                  | Deny rules still apply; cannot be enabled from a project's own settings |

A **read-only command** is one on a conservative allow-list of programs and flags that cannot change anything (listing, reading, searching, read-only git subcommands). Such commands run without a prompt inside the working directories, as Claude Code's public docs describe, and still obey deny and ask rules. Anything that writes a file, runs another program or is not on the list is not read-only.

A **redirection that writes a file** (`>`, `>>` and the like) is judged as a file edit in its own right, whatever rule allowed the command. So `Bash(echo *)` does not let `echo x > src/a.ts` through in `default` mode. Files a program writes through its own operands (`cp`, `tee`) stay covered by an explicit rule for that program.

In `bypassPermissions`, explicit ask rules still ask, and so do commands that cannot be parsed and removals of the filesystem root, a home directory or a working directory.

**Rules** use the documented `Tool(specifier)` form in `permissions.allow`, `.ask` and `.deny`:

| Example                | Matches                            |
| ---------------------- | ---------------------------------- |
| `Bash(npm run test *)` | Commands starting with that prefix |
| `Read(./secrets/**)`   | Paths, in gitignore-style patterns |
| `Edit(src/**)`         | Edits and writes under `src/`      |
| `Bash`                 | Every use of the tool              |

**Decision order:** deny rules, then ask rules, then allow rules, then the mode's default. Precedence details are confirmed against the public permissions page during implementation.

**Shell command matching** parses the command first. A command joined with `&&`, `;`, `|` or containing substitutions is split, and _every_ part must be allowed, so an allowed prefix cannot smuggle a second command. A command the parser cannot read with confidence is never allowed by a rule: it asks. Commands always run in bash, never the user's login shell, because the parser models bash and zsh reads some constructs differently.

**Rules are not a sandbox.** An allowed `python -c` or package script can do anything. A broad rule such as `Bash(cat *)` allows reading any file; deny rules such as `Read(./.env)` win over it and are the way to protect secrets. Real isolation is the sandbox in Phase 4.

**Asking.** A request emits `permission.requested` and sets the session to `waiting`. The answers are: allow once; allow always (a rule is written to `.dawg/settings.local.json`); deny, optionally with a message that is given to the model.

**Always asked, whatever the mode except bypass:** writes to `.git/`, to settings files under `.dawg/` and `.claude/`, and outside the working directories.

Review (2026-12-16): names are compared as the Mac's disk compares them (`permissions/fold.ts`): case, the two ways of writing an accent, the letters APFS takes for others (`ſ` for `s`, `ß` and `ẞ` for `ss`, the ligatures `ﬀ` `ﬁ` `ﬂ` `ﬃ` `ﬄ` `ﬅ` `ﬆ`, the Kelvin sign for `k`) and the invisible characters Mac OS Extended ignores. So `.mcp.jſon` and `.gitconﬁg` ask as `.mcp.json` and `.gitconfig` do. The table of letters is kept by hand from what the disk did; Unicode's data files are not under a licence the project takes.

### Settings

Merged from highest to lowest precedence:

1. Command-line flags
2. `<project>/.dawg/settings.local.json`, then `<project>/.claude/settings.local.json`
3. `<project>/.dawg/settings.json`, then `<project>/.claude/settings.json`
4. `~/.dawg/settings.json`, then `~/.claude/settings.json`

Permission lists are combined across levels; single values are overridden. From `.claude` files only the keys we implement are used (in this phase: `permissions`, `env`, additional directories). Keys that only make sense for Anthropic's service, such as model names and API settings, are ignored. Unknown keys are logged at debug level.

### Instruction files

Loaded as documented for Claude Code's memory files:

- `~/.claude/CLAUDE.md`, then each `CLAUDE.md` and `CLAUDE.local.md` from the filesystem root down to the working directory.
- `AGENTS.md` files are read only when no `CLAUDE.md` exists in the working directory or anywhere above it, as the public docs describe. The check is made once for the session, not per directory.
- `@path` imports inside those files, up to five files deep (four hops).
- `.claude/rules/**/*.md`, with optional `paths:` front matter limiting when a rule applies.
- A `CLAUDE.md` in a subdirectory is added (as an appended note) the first time the agent reads a file there.
- An import that points outside the project is blocked and reported until the person allows it. Imports in the user's own files are trusted.

### Sessions

One append-only JSONL file per session. This is our own format; it is not meant to be byte-compatible with any other tool's.

| Record        | Holds                                                                             |
| ------------- | --------------------------------------------------------------------------------- |
| `meta`        | Session id, working directory, title, created time, protocol version, forked-from |
| `user`        | A user message and its attachments                                                |
| `assistant`   | Text, reasoning and tool calls of one reply                                       |
| `tool_result` | The result of one tool call                                                       |
| `note`        | A system note appended to context                                                 |
| `state`       | Mode, model, effort or task-list changes                                          |
| `compact`     | A compaction boundary and its summary                                             |

- **Resume** replays the file to rebuild history and state. **Fork** copies records up to a chosen point into a new file that names its parent.
- A small index per project caches titles, status and last-activity time for fast listing. It can always be rebuilt from the files.
- Titles are generated from the first prompt by a short model call after the first turn.

### Context accounting and compaction

- Context size comes from the endpoint's reported window, never an assumption. Usage is taken from server-reported counts; `POST /v1/chat/completions/input_tokens` gives exact counts on the bundled runtime, with a character-based estimate elsewhere.
- **Compaction** runs automatically and on `/compact [focus]`. Before a turn starts it runs once the context passes the profile's threshold (default 65% of the window). Within a turn it waits until the next reply might not fit (less than a quarter of the window, at least 4,096 tokens, is left): compacting just before a turn's last step costs a summary and a re-read of the prompt and gains nothing. A context overflow reported by the model forces it at any time. Each request also asks for no longer a reply than the window has room for.
  1. Ask the model for a structured summary of the conversation so far: goal, decisions, files touched, current state, open tasks.
  2. Start a new history holding the summary, the task list, the last few turns verbatim, and fresh copies of the most recently read files.
  3. Write a `compact` record. The transcript keeps everything; only the model's view shrinks.
- Because the static prefix (segments 1–3) is unchanged, its cache survives compaction. Only the summary and the kept turns are processed again.
- A single oversized tool result is trimmed before compaction is considered.

### Slash commands

Built in this phase: `/help`, `/clear`, `/compact`, `/context`, `/model`, `/effort`, `/mode` (also `/plan`), `/resume`, `/rename`, `/export`, `/add-dir`, `/init`, `/status`, `/permissions`. Commands are a registry in the engine, so Phase 4 can add user-defined ones.

### Headless CLI

```
dawg -p "<prompt>" [--output-format text|json|stream-json] [--model <id>] [--endpoint <url>]
     [--permission-mode <mode>] [--allowedTools <rules>] [--disallowedTools <rules>]
     [--max-turns <n>] [--effort <level>] [--continue | --resume <id>] [--cwd <dir>]
```

- `text` prints the final message. `json` prints one object with the result, usage and session id. `stream-json` prints protocol events as newline-delimited JSON.
- With no one to ask, a permission request is denied unless a rule allows it.
- Exit codes: 0 completed, 1 model or engine error, 2 bad usage, 3 turn limit, 130 interrupted.
- `dawg` with no `-p` starts a minimal interactive prompt, enough for development before the app exists.
- The model comes from `--endpoint <url>` (any OpenAI-compatible server, probed for its real context window) or `--model-file <path.gguf>` (run through the bundled runtime). The API key is read only from the `DAWG_API_KEY` environment variable and is removed from the environment before any command runs.
- `dawg serve` runs the protocol server on standard input and output, so another process can drive the engine.
- The command runs the engine in-process but talks to it through the protocol, the same path the app uses. Full reference: `packages/cli/README.md`.

### Mock model server

A scripted OpenAI-compatible server used by tests in this and later phases. A script is a list of replies (text, reasoning, tool calls, or faults such as malformed JSON, a dropped stream, an empty reply), matched to incoming requests in order. It records every request so tests can assert on what the engine sent.

### Findings from the first implementation

Settled while building, on the pinned runtime (llama.cpp build `b12359`):

- **Packages import each other's source directly.** Each package's `exports` points at `src/index.ts`; Node runs it as is. No build step sits between packages.
- **The mock model server is its own package**, `packages/mock-model`, so later phases can use it without the engine.
- **Ripgrep is pinned and fetched** like the runtime: `ripgrep.lock.json` and `pnpm fetch-ripgrep`, into `apps/desktop/resources/bin/<platform>-<arch>/`.
- **Forcing a tool call is not available.** `tool_choice: "required"` was not enforced, and a custom grammar cannot be sent together with tools. Reliability rests on the repair pipeline. Seen with the small test model; to be re-checked with a catalog model.
- **Stored tool-call arguments must always be valid JSON.** The server rejects a history that holds a call with unparseable arguments. An unusable call is stored with `{}` and the raw text kept beside it.
- **A streamed tool call cut off by the output limit arrives as an empty reply** with finish reason `length`. The loop treats that as "output cut off", not as an empty reply.
- **A cut-off call is never repaired.** Only purely structural closers are added; a call that ends inside a string, or arrives with finish reason `length`, is refused.
- **`GET /props` needs the API key**, like `/v1/models`. A context overflow is an HTTP 400 that reports the prompt size and the window.
- **`TaskOutput` is gone from the public tools reference.** A background command's output is read from its file with `Read`; `TaskStop` stops it.
- **Hybrid models limit prompt reuse.** Qwen3.8 (and Qwen3.6) mix linear-attention layers with full attention: 48 of Qwen3.8-27B's 64 layers are linear. llama-server can rewind such a model only to a saved context checkpoint (`--ctx-checkpoints`, default 32 per slot; `--checkpoint-min-step`, default 8,192 tokens apart). After compaction the new prompt shares only the static prefix and the session context with the cached one, so unless a checkpoint sits at that boundary the whole prompt is processed again. Seen on a 16 GB Mac mini with 4 checkpoints per slot. The fix is the planned warm-up plus slot save and restore at the end of the static prefix.
- **Effort is the main speed lever on slow machines.** `dawg --effort <level>` sets it for headless runs and evals; llama-server's `--reasoning-effort` sets a default for every client, and `--reasoning-budget` caps thinking per reply.
- **Session files are flushed in batches.** Every record is written before `append` returns, so a crash or kill loses nothing; a power cut can lose about the last second.

## Work breakdown

1. Protocol schemas and the transport interface (message port and stdio).
2. Mock model server.
3. Model client with streaming and the tool-call pipeline.
4. Turn loop with interrupts and guards.
5. `Read`, `Glob`, `Grep`; then `Write`, `Edit`; then `Bash` with timeouts and background runs.
6. Settings loader and the permission engine.
7. Prompt assembly, instruction files, the prefix-stability test.
8. Sessions: write, resume, fork, index.
9. Context accounting and compaction.
10. Task list, ask-the-user, plan mode.
11. Slash commands; headless CLI; the `dawg` eval adapter.
12. Eval runs, prompt and tool iteration until the bar is met.

## Testing

| Layer         | What                                                                                                                                                                          |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit          | Each tool, including an edit-matching table of awkward cases; permission rule matching, including command-splitting attacks; settings merge order; instruction-file discovery |
| Scripted loop | Whole turns against the mock server: multi-step tool use, malformed calls, empty replies, dropped streams, interrupts mid-tool, repeat detection                              |
| Property      | Prefix stability across a long scripted session; resume reproduces the exact request the original session would have sent next                                                |
| Eval          | The Phase 0 suite, tasks 1–10, three trials each                                                                                                                              |

## Done when

- Overall pass rate on the suite is at least that of the best baseline harness on the same model and endpoint.
- The prefix-stability test passes, and on the bundled runtime the cache reuse ratio across a long session stays above 0.95 outside compactions.
- A session can be interrupted, quit, resumed and forked without losing or corrupting history.
- Every permission mode behaves as its table row says, verified by tests.
- If the first criterion is not met within the phase's timebox, the engine path is reconsidered as described in PLAN.md section 4.

## Open questions

- Whether grammar-constrained tool arguments can be had at all on the pinned runtime (see the findings above). Re-check with a catalog model on the reference Mac.
- Workspace trust: a project's own allow rules and extra directories apply at once. Claude Code holds them back until the folder is trusted.
- Whether commands should see the user's shell startup files (aliases, functions, `PATH` additions), and how the app builds a full `PATH` when launched from Finder.
- How many recent turns to keep verbatim through compaction.
- Whether reasoning from older turns can be dropped at compaction for models whose cards allow it.
