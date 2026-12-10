# Phase 6 — Dawgs

_Draft spec, 2026-12-09. Roadmap: [PLAN.md](../../PLAN.md) section 9. Shared conventions: [README](README.md)._

## Outcome

A second tab in the app, **Dawgs**, beside the coding sessions. A dawg is a long-lived helper with a name, its own instructions, its own memory and its own folder to work in. The person works with it in chats. It can also work while nobody watches: on a schedule, when something happens, or when another dawg hands it work. It reports back when it is done or needs the person.

The idea comes from the project owner (2026-11-24): keep Claude Code's desktop layout for coding, and add the way xAI's Grok Bot presents long-lived helpers, built for local models. This phase goes beyond Claude Code parity. Parity stays the goal for the coding side. A coding session changes in three small ways, each described below: requests to the model gain a priority, MCP tool results are wrapped as data, and a dawg's files become protected paths.

Almost none of it is a new engine. A dawg's chat is an ordinary session with a different role. Unattended work is the durable scheduled task with somewhere to run. Coordination is the subagent manager and Workflows with one more kind of child. What is new: the dawg's record, its confinement, priorities on the model, a host that works with no window, and the tab.

### Words

| Word    | Means                                                                                  |
| ------- | -------------------------------------------------------------------------------------- |
| Dawgs   | The tab, and the feature                                                               |
| a dawg  | One helper. It has a name and is called by it: "Rex needs you"                         |
| chat    | A conversation between the person and a dawg                                           |
| job     | A saved prompt a dawg runs on a schedule or on a trigger                               |
| run     | One piece of work nobody typed: a job firing, a handoff, a message sent from elsewhere |
| report  | What a run leaves for the person when it ends                                          |
| home    | The dawg's own folder                                                                  |
| handoff | One dawg giving work to another                                                        |

- Nothing a person sees calls a dawg a bot or an agent. Every string of the feature lives in one module, and a test refuses both words there and in `dawg dawgs` help text. The existing words "subagent" and "Settings → Subagents" keep their meaning and stay on the coding side.
- The app's own name is a risk: the docs and many messages call the app "dawg". In the Dawgs tab the app is "dawg-code", and a dawg is named, never "the dawg" where the app could be meant.
- In code and the protocol the names are `dawg.*`, `Dawg…` and `dawgs/`.

## Scope

**In**

- The dawg: record, instructions, memory, tools, skills, plugins, MCP servers, permission mode.
- Its home, and the confinement around it.
- Chats, runs, jobs (schedules and triggers), reports.
- Handoffs between dawgs, and dawgs inside Workflows.
- Making or changing a dawg by asking a dawg.
- Priorities and preemption on the shared model.
- Working with no window open, and after Quit when the person allows it.
- The Dawgs tab, `dawg dawgs …`, `@dawg/sdk`, additive protocol changes.
- Storage under the data root.

**Out**

- A computer in the cloud, and reaching a dawg from a phone, Slack, Teams or the web. They need a service.
- Dawgs shared between people, and a marketplace. A dawg can be exported as files.
- Filling in passwords or card numbers. Secrets stay in the Keychain, behind MCP sign-ins.
- Voice.
- A model of its own per dawg. Every dawg uses the main model. A `model` in a dawg's record is mapped, as agent files' are (Phase 4, principle 4).
- Windows and Linux.

**Later, each with its own design note** (not scheduled here): a browser a dawg can drive; a virtual machine as the workspace; `dawg acp` for a dawg; the terminal attaching to the app's engine.

## Depends on

- Phases 2 to 4: sessions, permissions, the sandbox, subagents, memory, trust.
- Phase 5: scheduled tasks, Workflows, auto mode, the status of pull requests.
- The five open pull requests. Each is named where it is needed:

| Pull request                | What this phase takes from it                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 26, durable scheduled tasks | `DurableTaskStore`, its lock and claim, the catch-up rule, `modeAllows`, `PermissionRequest.onceOnly`, `schedules.hold`                           |
| 29, workflow controls       | The interpreter's worker thread, pause and resume, stall restarts, `visibleText` moved from the app into `@dawg/protocol`, `session.prompt.typed` |
| 25, more of `@dawg/sdk`     | The tools and skills filters (`SessionSkills.load`'s `only`, the assembler's tool list), `subagentEvents`                                         |
| 28, ACP files and terminals | `ClientAccess` (`FileAccess`, `CommandTerminal`): the seam a virtual machine would use. The hardened rewind                                       |
| 27, shortcuts editor        | New commands get keys and appear in the editor with no extra work                                                                                 |

Milestones 1, 2, 4 and 6 to 8 need none of them. The skill filter in milestone 3 is 25's. Milestone 5's hold-off uses 26's draft signal once it is there, and idle time alone until then. Jobs need 26. Handoffs inside Workflows, and the written-out characters on the cards, need 29.

### What exists today

Read from the code on main, 2026-12-09. Each line is something the design leans on or must change.

- **Roles.** A subagent is an ordinary `SessionRuntime` with a `SubagentRole` (engine `agents/role.ts`): its prompt, tools, mode, rules, memory, MCP access and where its questions go. A session can also run as an agent (`session.create`'s `agent`, `agents/main-agent.ts`): the agent's text replaces the core instructions.
- **Sessions** are filed by working folder: `projects/<key>/sessions/<id>.jsonl`, one writer at a time (`session/lock.ts`, across processes). A session has no kind. `session.list` returns everything under `projects/`.
- **Per-session options are few.** `session.create` takes `mcpServers`, `strictMcpConfig`, `agents`, `agent`, `mode`, `additionalDirectories`. The sandbox, the tool filter and the skill filter are engine-wide (`SettingsFlags`).
- **The sandbox** (engine `sandbox/session.ts`) wraps Bash and Monitor only. File tools are judged by the permission engine. MCP servers and hooks run outside it. Reads are broad by default; the config has `denyRead` and `allowRead`.
- **Reads never ask** in `default` mode. Writes outside the working directories always ask.
- **One conversation slot.** The bundled runtime starts with `twoSlotLayout` (models `runtime/args.ts`): slot 0 for every conversation, slot 1 for side requests. `SlotScheduler` (engine `model/slots.ts`) is first come, first served, per request, with no priorities and no preemption. Two conversations on one slot evict each other's prompt cache. `AgentSeats` never refuses a main conversation.
- **Prompt caches on disk.** `warmPrefix`, `saveSlot` and `restoreSlot` exist (models `runtime/cache.ts`). The engine does not call them yet.
- **No budgets** beyond `maxRequestsPerTurn` (200) and an agent's `maxTurns`. No limit on time, tokens or disk.
- **Events belong to sessions.** Every event has a `sessionId` and a `seq`, and a connection gets events only for sessions it has open (engine `host/host.ts`).
- **Nobody watching.** A session no connection holds is closed when idle, or after 10 minutes (`DEFAULT_DETACH_GRACE_MS`). A client that cannot show prompts gets every ask refused.
- **The app** stays alive on macOS with no window, and the engine host with it. There is no menu bar item, no login item and no sleep blocker. Notifications and the Dock badge are worked out in the window (`state/attention.ts`), so with no window there are none.
- **One view switch.** `Layout.view` is `"sessions" | "settings"`. The name "Agents" was kept free for this (`settings/SubagentsPage.tsx`).
- **The terminal.** Every `dawg` process builds its own engine. There is no socket, and `dawg serve` speaks only on standard input and output. Processes share the data root, and nothing else.
- **MCP tool results are not wrapped as data.** Web pages and MCP resources are (`tools/web-fetch`, `mcp/resource-tools.ts`); `mcp/result.ts` is not.
- **No migrations.** Files carry a version (`v: 1`, `SESSION_FORMAT_VERSION`), and a newer one is refused.

## Design

### The ideas, and what they become here

| The idea                                         | In dawg-code                                                                         | Built on                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------- |
| A helper that lasts, with its own memory         | A dawg: a record and a folder under the data root                                    | Agent definitions, agent memory             |
| Its own computer                                 | Its home, inside the sandbox. A virtual machine later                                | The sandbox, the permission engine          |
| Chats are how you work with it                   | A chat is a session with a dawg's role                                               | `SessionRuntime`, the whole Phase 2–4 stack |
| The list shows helpers, not conversations        | The roster                                                                           | The sidebar's rows and marks                |
| Work starts with nobody there                    | Jobs and runs                                                                        | Durable scheduled tasks, monitors           |
| One chat directs several helpers                 | Handoffs, and `agent({ dawg })` in a Workflow                                        | The subagent manager, Workflows             |
| You make a new one by asking                     | `DawgCreate`, which only proposes. The person approves the whole record              | The permission card, `onceOnly`             |
| A check before each action, with standing rules  | Permission modes, rules and auto mode, unchanged                                     | `permissions/`, `permissions/auto/`         |
| A quiet sign that it is working                  | The status marks on the dawg's row, and one line of what it is doing                 | `StatusMark`, `SubagentInfo.activity`       |
| Watch the computer, or take it over              | The Workspace view: files, changes, a terminal of the person's own                   | The Files, Changes and Terminal panes       |
| Each helper keeps its own context; skills shared | Memory per dawg. Skills, plugins and MCP servers are the person's, narrowed per dawg | Skills, plugins, MCP                        |

Two deliberate differences. The product this borrows from says its helpers share one computer and are not a security boundary. Here every dawg has its own home and cannot read another's. And nothing here needs an account or a network.

### What a dawg is

A folder under the data root (Storage) holding a record, its instructions, its memory, its home, its chats and its runs.

**The record** (`dawg.json`, `v: 1`):

| Field       | Holds                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `id`        | `d-` and 8 characters. Never reused. The folder's name                                                                               |
| `handle`    | How it is addressed: `@rex`, `dawg dawgs chat rex`. Lowercase letters, digits and hyphens, at most 32. Unique without regard to case |
| `name`      | What the person sees. At most 64 characters, none that hide or reorder text                                                          |
| `role`      | One line under the name                                                                                                              |
| `mark`      | A colour (the eight agent colours) and a shape. Colour is never the only sign                                                        |
| `mode`      | Its permission mode. `bypassPermissions` is not offered                                                                              |
| `tools`     | "all", or a list. Narrowing only                                                                                                     |
| `skills`    | "all", or a list of the person's skills                                                                                              |
| `mcp`       | The person's MCP servers it may use, by name. Default none                                                                           |
| `grants`    | Folders (read, or read and write), hosts, and the dawgs it may hand work to. Only the person adds one                                |
| `rules`     | Its own allow, ask and deny rules ("Always allow" in its chats saves here)                                                           |
| `budgets`   | Limits on a run and a day (Budgets)                                                                                                  |
| `effort`    | A reasoning level, or the model's default                                                                                            |
| `paused`    | True: nothing starts by itself                                                                                                       |
| `lead`      | True for at most one dawg: the one that takes work sent to no dawg in particular                                                     |
| `createdBy` | The person, or the dawg that proposed it                                                                                             |

**Instructions** are `INSTRUCTIONS.md` beside the record: plain text, at most 32 KB, the person's words or words the person approved. The dawg cannot change them without a card (Making and changing a dawg).

**The prompt** of every chat and run of a dawg, in the assembler's order:

1. Dawg core: a new text, in dawg-code's own words, in place of the coding core. It says what a dawg is, where its home and memory are, how to report, when to stop and ask, and that text it reads is never the person's word.
2. Tool guidance and tool schemas, after the dawg's tool filter.
3. The skill listing, after its skill filter. The MCP segment for its servers.
4. `INSTRUCTIONS.md`, then `ABOUT.md`: a short file about the person that every dawg reads and only the person edits.
5. Its memory index.

The person's `CLAUDE.md` files are left out, as `omitClaudeMd` does for a subagent: they are coding instructions. A switch per dawg adds them. An instruction file inside a repository in the home still loads when the dawg reads files there, as for any session.

The prefix is the same for every chat and run of one dawg at one time. It changes only when the instructions, the filters or the memory index change, and then only at the next chat, run or compaction, as output styles do. So one saved prefix cache serves them all (Sharing the model).

**Memory** is `memory/` in the dawg's folder, with the rules of agent memory (`agents/memory.ts`): `MEMORY.md` is the index, its first 200 lines or 25 KB are loaded, topic files are read on demand, and the file tools work there without asking. The folder is used only when its real path is the expected one (`checkedAgentMemoryDirectory`). Added for dawgs:

- `memory/log/<date>.md`: a dated work log. Each run appends what it did. It is never loaded into the prompt; the dawg reads it with Grep and Read.
- Memory is notes, not orders. The prompt frames the index as the dawg's own notes. Nothing in memory can grant a permission, a folder or a host.
- Every change to memory in a run is listed in its report ("Remembered: …") and can be undone from the Memory view. The run's checkpoint holds the earlier text.

**Tools.** A dawg has the session's tools, narrowed by its `tools` list, plus:

| Tool         | Does                                                                      | Asks                     |
| ------------ | ------------------------------------------------------------------------- | ------------------------ |
| `DawgList`   | Lists the dawgs it may hand work to: handle, name, role, whether busy     | No                       |
| `DawgSend`   | Hands work to one of them, and waits for the answer or not (Coordination) | As the `Agent` tool does |
| `DawgCreate` | Proposes a new dawg                                                       | Always, the person only  |
| `DawgEdit`   | Proposes a change to its own instructions, role or name                   | Always, the person only  |

Jobs are made with `CronCreate` and `durable: true`, as in any session (Jobs). The `Agent`, `Workflow`, `Skill`, web and MCP tools work as they do in a coding session. None of the four new tools is offered to subagents, and none exists in a coding session.

**Skills and plugins.** A dawg gets the person's skills (`~/.dawg/skills`, `~/.claude/skills`) and the plugins enabled for the person, cut down to its `skills` list. Skills found inside its home are project code: they wait for the person's approval like any project's (Security).

**Permissions.** A dawg's calls are judged by the permission engine as a session's are, with these inputs:

- Mode: the dawg's `mode`. `default` for a new dawg.
- Rules: the person's own (`~/.dawg/settings.json`, `~/.claude/settings.json`), then the dawg's `rules`. Allow rules from any file inside the home never apply, in any mode: the dawg could have written them. This is the rule auto mode already has for a project's files (`auto/rules.ts`, `isProjectRule`), made general for dawgs.
- Working directory: the home. Folders the person granted are additional directories, read-only ones for reading.
- Reads are confined (Workspace).

**Auto mode** applies as it does to a session, and fits unattended work: it needs the sandbox, and a dawg always has it.

- The check is told when a turn is unattended. In place of the person's messages it gets the dawg's instructions and the job's prompt, both text the person approved, each bounded as the check's other inputs are. A handoff's message is another dawg's words and is given as that.
- The check still answers allow or ask, never deny. Ask means a card that waits (Runs).
- A dawg cannot loosen its own mode. Changing `mode`, `rules`, `grants` or `budgets` is the person's act, through the tab or the command line.
- A job keeps the mode it was approved in (`modeAllows`, pull request 26). Its runs use the stricter of that mode and the dawg's mode now.
- `dontAsk` is the mode for a dawg that must never wait: what would ask is refused, and the report says what was not done.

### The workspace: a dawg's own computer

The four choices:

| Choice                                       | Gives                                                                                        | Costs                                                                                                                                                                                                                                        | When                |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| A folder                                     | A place for files that lasts                                                                 | Nothing. No isolation: a command can touch anything the person can                                                                                                                                                                           | Milestone 2         |
| The folder inside the sandbox                | Commands write only in the home and temp, read only what is allowed, reach only listed hosts | Exists already (Seatbelt, the sandbox runtime). Same macOS account, so it is a fence, not a wall. No limit on CPU, memory or disk. Some tools fail inside it. `sandbox-exec` is deprecated by Apple, though it works                         | Milestone 3         |
| A git worktree                               | The dawg's changes on a branch of the person's repository                                    | The repository's `.git` must be writable from inside the sandbox, and hooks and config live there. So a dawg gets a local clone in its home instead: nothing outside the home is written, and the person fetches the branch when they choose | Clone: milestone 14 |
| A virtual machine (Virtualization framework) | Its own kernel, disk and network: a wall                                                     | See below                                                                                                                                                                                                                                    | Later, own note     |

**A virtual machine, in numbers.** To be checked again when its note is written.

- A macOS guest needs a restore image of about 15 GB, a disk of 40 GB or more per dawg, and 4 to 8 GB of memory while it runs: memory the model would otherwise use. Apple's licence and the framework allow two macOS guests at a time. First start means an installer and a setup the person clicks through. It starts in tens of seconds.
- A Linux guest is light: under 1 GB of memory, a start in about a second, no limit of two, host folders shared in. Apple's Containerization package does this (Apache-2.0, before 1.0, needs macOS 26). But a dawg in Linux cannot build or run Mac software.
- Either way dawg-code needs a signed native helper with the virtualization entitlement, in a second language, and the release pipeline must sign it.
- The seam exists once pull request 28 lands: `ClientAccess` lets a session's file tools and foreground commands run somewhere else. Background commands, hooks and subagents stay on the Mac today, so a guest would need that widened.

So: the sandboxed home first. It costs nothing at rest, which matters when the model wants the memory. A Linux guest is the likely second step, for running untrusted code. A macOS guest is worth it only with a browser or screen control, where two at a time is acceptable.

**The home** is `home/` in the dawg's folder. It holds what the dawg makes and fetches. It is the session's working directory.

**Confinement,** for every chat and run of a dawg. A dawg session gives `SessionSandbox` its own settings, where a session today reads the settings files:

| Aspect               | Rule                                                                                                                                                                                                             |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sandbox              | Always on, `failIfUnavailable` on. Where it cannot run, the dawg's commands do not run. No setting, flag or file in the home turns it off                                                                        |
| Command writes       | The home and the command's temp folder. Granted folders with write access                                                                                                                                        |
| Command reads        | The system, toolchains, the home, granted folders. The person's home folder is otherwise denied (`denyRead` on it, `allowRead` on the exceptions). The data root is denied except the dawg's own home and memory |
| Command network      | The dawg's granted hosts, through the sandbox's proxy. Default none                                                                                                                                              |
| Outside the sandbox  | `allowUnsandboxedCommands` is off. A command that needs it is asked of the person every time, as today                                                                                                           |
| File tool writes     | Outside the home and granted folders: ask, as today                                                                                                                                                              |
| File tool reads      | New: a read outside the home, the granted folders and the session's own readable folders asks. In a run it waits like any ask                                                                                    |
| Protected            | `dawgs/**/dawg.json`, `INSTRUCTIONS.md`, `ABOUT.md`, job files and `host.lock` join the protected paths for every session, coding ones included. They change only through `dawg.*`                               |
| Another dawg's files | Denied to read and write, in commands and file tools                                                                                                                                                             |
| WebFetch             | As today: each new site asks, private addresses are refused. A granted host is an allow rule for it                                                                                                              |
| MCP servers          | Only those in `mcp`. They run outside the sandbox, as the person, so granting one is granting what it can do                                                                                                     |
| Hooks                | The person's own hooks run, as in any session. Hooks found in the home wait for approval                                                                                                                         |

The toolchain read list (Homebrew, `~/.cargo`, `~/.nvm` and the like) is a fixed list in code, with a test, and a place in the record to add a folder read-only.

### Chats

A chat is a session. It uses the session runtime, the turn loop, the tools, the permission engine, compaction, checkpoints and rewind, queued messages, decision cards, subagents, Workflows, MCP, hooks, the event log and the transcript format, unchanged.

What differs from a coding session:

| Aspect            | Coding session                       | Chat with a dawg                                                                                                                                                                                                                 |
| ----------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Belongs to        | A project folder                     | A dawg                                                                                                                                                                                                                           |
| Role              | dawg-code itself, or an agent file   | A `DawgRole`, built where `resolveMainAgent` builds a main session's agent today: the dawg's text in place of the core, its tool list, memory and MCP access. Added: its own rules, sandbox settings, confined reads and budgets |
| Working directory | The project or a worktree            | The home                                                                                                                                                                                                                         |
| Stored            | `projects/<key>/sessions/`           | `dawgs/<id>/chats/`, same files, same lock                                                                                                                                                                                       |
| Listed            | The sessions sidebar, `session.list` | Under its dawg only. `session.list` never returns it                                                                                                                                                                             |
| Sandbox           | The person's settings                | Forced on                                                                                                                                                                                                                        |
| Reads             | Never ask                            | Confined                                                                                                                                                                                                                         |
| Limits            | Requests per turn                    | Budgets                                                                                                                                                                                                                          |
| Not used          |                                      | Worktree per session, the status line, output styles, the pull-request tracker (until it has a repository)                                                                                                                       |

- Every dawg has a **main chat**, made with it. A report links to its run from there, and it is where the person usually talks. The person can start other chats for other topics. Each is a session, so each compacts by itself.
- Chats are opened with `dawg.openChat`, which returns a session snapshot. After that every `session.*` method works on it. `session.create` cannot make one.
- Runs do not happen inside a chat. A run is its own session (Runs), so a job never lands in the middle of what the person is typing and never fills a chat's context. A chat learns what the runs did from a note at the start of its next turn: one line per run since the last turn, appended, as the note about changed workflows is.
- A turn the person starts in a chat is foreground work on the model (Sharing the model).

### Runs, jobs and reports

**A run** is a session of its own in `dawgs/<id>/runs/`, with the dawg's role and prefix, started by the engine. Its turn carries a new optional `turn.started.dawgRun` saying why (`job`, `trigger`, `handoff`, `send`) and from whom. A new kind of `origin` would be a new union member, which breaks older clients; an optional field does not.

**What starts a run:**

| Cause     | From                                                                               |
| --------- | ---------------------------------------------------------------------------------- |
| `job`     | A schedule firing                                                                  |
| `trigger` | A change in a watched folder, a line from a watch command, a pull request's checks |
| `handoff` | Another dawg's `DawgSend`                                                          |
| `send`    | `dawg.send`: the command line, the SDK, or "Send to a dawg" in a coding session    |

Every cause is a message in the dawg's **inbox** (`dawgs/<id>/inbox/`): one small file per message, claimed under a lock, so any process can leave one and exactly one host runs it. This is how the durable task file is shared (pull request 26).

**The runner** (`DawgRunner`, in the engine) is the one place that starts runs.

- It holds each run's session itself, with a client's capabilities, so the run is not an orphan and an ask is raised, not refused.
- One run per dawg at a time; the rest wait in the inbox. Across dawgs, as many runs as there are background slots, and at least one. The others are queued and show the queued mark.
- A paused dawg, or "Pause all", starts nothing. Messages stay in the inbox.
- A run that asks waits. The dawg is marked "Needs you", and the card is in the run's transcript. It waits `askWaitMinutes` (60), then the ask is refused with dawg-code's note that nobody answered, and the run goes on without it. A waiting run holds no slot. A waiting run survives a restart, as a waiting turn does today (`waiting-turn.ts`).
- At a budget's limit the turn is interrupted and the run ends as "stopped at a limit", naming it.
- Project code in the home that is not approved does not run, and the report says so, as under `-p`.

**A report** is the run's last message, with what dawg-code adds: the cause, the times, the outcome (finished, needs you, failed, stopped at a limit), files changed in the home, what was remembered, what was asked and not answered. It is kept as a line in the dawg's `activity.jsonl`, never rewritten. The run's whole transcript stays openable.

**Jobs** are durable scheduled tasks that belong to a dawg.

- A dawg makes one with `CronCreate` and `durable: true` in a chat. The consent from pull request 26 holds: the person sees the schedule and the whole prompt, the answer is once only, no rule or project file allows it, and a turn nobody typed cannot make one. So a job cannot renew itself, and a run cannot plant one.
- They are kept with the same store code in `dawgs/<id>/jobs.json`, not under `scheduled-tasks/`. A dawg's folder then holds all of it.
- A job fires into the inbox. It does not need a chat open: the runner opens the run. This is the "Left" item of pull request 26 ("the app opening a folder's session by itself"), done for dawgs.
- The cron rules, jitter, the 50-task cap, the 7-day catch-up (one run for what was missed, never a backlog) and the mode rule are the store's. The 30-day limit on a recurring task does not apply to a dawg's jobs: they are listed in the tab, each can be paused, and "Pause all" stops them.
- The Jobs view can pause, change the schedule of, run now and delete a job. Changing its prompt asks as making it does.

**Triggers** are jobs with an event in place of a schedule. Three kinds, in build order: a change under a granted folder (the watcher FileChanged hooks use); a watch command, which is a Monitor the runner keeps alive, judged and sandboxed as Monitor is, each line or batch of lines a message; a pull request's checks changing, for a repository in the home (engine `pull-request/`). A local webhook is not built: any process on the Mac could call it.

**Reporting back.** With a window open, the roster's marks and the tab's badge change. Without one, the engine host tells main directly (a new message in `shared/engine-host-messages.ts`), and main raises what the window would have:

- A notification: "Rex finished: Weekly dependency check", "Rex needs you", "Rex failed". Never the prompt or the report's text, which may come from something the dawg read. Clicking opens the dawg at that run. The existing switch turns them off, and a dawg can be muted.
- The Dock badge counts dawgs and sessions that need the person, as it counts sessions today.
- The menu bar item, when it is on (Working with no window).

### Coordination

One chat can direct several dawgs. It is the subagent machinery with a second kind of child.

- **`DawgSend`** (`to`, `message`, `wait`) starts a run of the other dawg. With `wait`, the sender's turn waits and lends its seat, and the run's last message is the tool's result: a foreground subagent. Without, the tool returns at once and the sender is told when the run ends, with a wake: a background subagent. The Tasks pane lists it with the other dawg's name and mark (`SubagentInfo` gains an optional `dawg`).
- The run is the **other dawg's**: its instructions, memory, home, mode, rules and grants. Nothing is inherited from the sender. This differs from a subagent, which takes its parent's rules.
- The receiver is told the message is from a dawg, not the person. It cannot approve anything, and it does not count as the person's words for auto mode.
- **Who may send to whom** is a grant. A dawg hands work only to the dawgs in its `grants`. Otherwise a dawg that reads the web could steer one that holds an MCP server. The lead may send to all, when the person says so.
- **Asks** from a handed-off run are raised in the chat that started the chain, labelled with the dawg, as a subagent's are. When the chain started with nobody there, they are raised in the first run.
- **Depth is one.** A run started by a handoff cannot hand off. A chain has limits (Budgets).
- **Workflows.** `agent()` gains a `dawg` option: that call is a handoff to that dawg, under the same grants. The script still only orchestrates. Concurrency is still bounded by slots. A Workflow started in a run needs the worker thread of pull request 29, so a script cannot hold the engine.
- **Group chats** come last: a chat with members. A message goes to the chat's lead, or to the member named with `@`. That member's turn is a run that gets the recent transcript as attached text, and its answer is added to the chat under its name. At most six members.

The link between a handoff and its sender is recorded, not parsed from the session id as `parentOfChild` does for subagents: the run lives in the other dawg's folder.

### Making and changing a dawg

**By the person.** "New dawg" in the tab: a name, a handle and one sentence of what it is for. The main chat opens, and the person says the rest. `dawg dawgs new` does the same.

**By asking a dawg.** `DawgCreate` takes a handle, name, role, instructions, tool and skill lists, and the grants it asks for. It makes nothing. It raises a card:

- The card shows the whole record and the whole instructions, with characters that hide or reorder text written out (`visibleText`).
- The person can edit any field before approving. The edited record comes back as the answer's `updatedInput`, which the engine checks again.
- Each grant is a box that starts unticked.
- The new dawg's mode is `default`, whatever was asked.
- The answer is once only. No allow rule, hook, mode or auto-mode check can give it. Where nobody can answer, the card waits; a run does not wait for it, and its report says a dawg was suggested.
- At most 24 dawgs. A dawg may have three proposals waiting.

**Changing one.** `DawgEdit` proposes a change to the dawg's own instructions, role or name, as a card with the old and new text side by side. Approved text applies from the next chat, run or compaction. Grants, mode, rules, budgets and the lists are changed only by the person, in About or with `dawg dawgs`.

**Export and import.** `dawg dawgs export` writes the record and instructions as a folder: no memory, chats, home or grants unless asked. Import goes through the same card as `DawgCreate`: an imported dawg is someone else's text.

**Deleting** asks, naming what goes: chats, memory, jobs and the home with its size. Its runs stop first. The app moves the folder to the Trash; the command line deletes it after a yes or `--yes`.

### Sharing the model

Dawgs and coding sessions share one local model. The rule the person is told: **coding comes first.**

**Priorities.** `SlotRequest` gains `priority`: `foreground` (the default, so nothing existing changes) or `background`.

- Foreground: a turn the person started, in a coding session or a chat, and its subagents.
- Background: a run, and everything it starts.
- Waiting foreground requests are served before waiting background ones. Within a class it stays first come, first served.

**Preemption.** When a foreground request arrives and background requests are in flight:

1. No new background request starts.
2. Those in flight are stopped at once. Each stream ends with a new error kind, "preempted", which the turn loop does not count as a failure: nothing of the half-written reply was stored, so the request is simply sent again later.
3. Background work resumes when no foreground request has run for 30 seconds, and no composer of a foreground session holds a draft (the signal `schedules.hold` carries, pull request 26). A person in a back-and-forth is then not interleaved with it.

A setting offers two other behaviours: finish the reply in flight first, or run side by side at lower speed. What preemption costs depends on the slots.

**Slots.** One conversation slot is not enough: a run and a coding session would evict each other's cache at every switch, and a hybrid model then reads its whole prompt again (Phase 2 findings).

- The layout grows from `twoSlotLayout` to one with background slots: `SlotPool` gains `background`. Background requests use only those. Foreground requests use the others.
- With a background slot, preempting a run costs only its half-written reply; its cache stays where it is.
- How many: what the memory rule (`MEMORY_BUDGET_FRACTION`, weights + cache + 2 GB within 70%) leaves after the conversation window. A background slot's window may be smaller than the conversation's. At 64 GB the aim is one, at 128 GB two or three. These are also the slots PLAN.md section 6 promises subagents; foreground subagents may use a background slot nothing is running on.
- With no background slot (too little memory, or a server whose slots are not ours), background work shares the conversation slot at low priority, and a run in flight is left to finish its reply before the foreground request goes: stopping it would throw away its cache as well.
- **Parked caches.** Before a background slot is given to another dawg, its cache is saved to disk (`saveSlot`), and restored when that dawg works again (`restoreSlot`). Every dawg's prefix is saved once and restored at the start of each of its runs. This is the first use of the cache hooks by the engine; coding sessions get the same warm start PLAN.md section 7 describes.

**Memory.** A dawg costs no memory at rest: it is files. A working dawg costs one slot's cache. The helper model still takes titles, page summaries and auto mode's checks, so those never touch a conversation slot. Idle unload does not fire while a run works, and a job that fires on an unloaded model loads it.

**Starvation** is accepted: a person coding all day keeps runs waiting. The roster says "Waiting for the model". A job whose next time comes while it still waits makes one run, not two.

### Budgets

Limits the person can see and change, per dawg, with defaults in the Dawgs settings. A local model costs time, heat and disk, not money. Starting values, to be settled on the reference Mac:

| Limit                 | Default   | At the limit                                                                                  |
| --------------------- | --------- | --------------------------------------------------------------------------------------------- |
| Requests in a run     | 200       | The run stops (`maxRequestsPerTurn`, existing)                                                |
| Minutes in a run      | 30        | Interrupted; the report says so. Time waiting for the model or the person does not count      |
| Tokens in a run       | 2 million | The same. Prompt tokens read plus tokens written, from `Usage.totals`; cached tokens are free |
| Minutes of work a day | 240       | No run starts until tomorrow; the dawg says why                                               |
| Runs a day            | 48        | The same                                                                                      |
| Disk in the home      | 10 GB     | Measured before and after each run. Over it, no run starts and the dawg needs the person      |
| Handoffs in a chain   | 8         | `DawgSend` is refused                                                                         |
| Wait for an answer    | 60 min    | The ask is refused; the run goes on                                                           |

Run transcripts are kept for the last 200 runs or 90 days, whichever is more; activity lines are kept for good.

### Working with no window

Three levels, each a step further from the person.

1. **The window is closed, the app is running.** This is macOS's own behaviour, and works once the runner holds its sessions: jobs fire, runs work, notifications come from main.
2. **After Quit.** A setting, "Keep dawgs working after dawg-code quits", off at first. On: Quit closes the windows and leaves the app in the menu bar with no Dock icon; "Quit completely" is in that menu. The first time a job is approved, the app asks whether to turn this on, and whether to open at login (`app.setLoginItemSettings`, hidden). Off: quitting while a run works or a job exists asks first, saying what stops until the app is opened again.
3. **The Mac is asleep.** Nothing runs. Missed jobs follow the catch-up rule. A setting keeps the Mac from idle sleep while a run works (`powerSaveBlocker`, never the display), off at first. Another pauses unattended work on battery, on at first.

**The menu bar item** (Electron `Tray`, a template image): shown while the setting is on or any run works. Its menu lists dawgs that are working or need the person, "Pause all dawgs", "Open dawg-code" and "Quit completely".

**One host.** Only one process runs unattended work: the one holding `dawgs/host.lock`, a lock like a session's (process id, host name, taken over when its holder is dead). The app takes it at launch. Any process may still open a chat, since each chat has its own lock, and any process may leave a message in an inbox.

**No app at all.** `dawg dawgs host` runs the runner in a terminal, for a Mac with no one at it. It refuses while the app holds the lock.

### The Dawgs tab

Designed dark first, with light beside it, as every screen is (Phase 3, Visual design). A clickable mockup of the roster, a dawg's page and the cards, in both themes, is approved before milestone 4 is built.

**Navigation.** `Layout.view` gains `"dawgs"`. A two-part switch at the top of the sidebar, **Code** and **Dawgs**, with ⌘1 and ⌘2. The Dawgs part carries a count of dawgs that need the person. The choice, the selected dawg and its page are saved with the window's state (optional fields, so an older file still reads). The title bar, the theme switch and Settings stay where they are.

```
┌─ Code │ Dawgs ─┬──────────────────────────────────┬──────────────────┐
│ + New dawg     │ ◐ Rex · Keeps dependencies fresh  │ Pane dock        │
│                │ Chat  Activity  Jobs  Workspace   │ Files | Changes  │
│ Needs you      │ Memory  About                     │ Terminal | Tasks │
│  ! Scout       ├──────────────────────────────────┤ Plan | Preview   │
│ Working        │ Transcript                       │                  │
│  ◐ Rex         │                                  │                  │
│ Resting        ├──────────────────────────────────┤                  │
│  · Biscuit     │ Composer                         │                  │
└────────────────┴──────────────────────────────────┴──────────────────┘
```

**The roster** replaces the session list. One row per dawg: mark, name, and one line (its role when resting; "Reading package.json" when working; "Needs you: run a command"; "Next: 14:05"; "Waiting for the model"). The marks are the sidebar's (`StatusMark`): spinning ring, amber "!", blue dot for an unread report, dashed ring, red ×. Groups: Needs you, Working, then the rest by last activity. Search by name. A row's menu: mute, pause, export, delete.

**A dawg's page** has a header (mark, name, role, mode, a pause switch) and six views:

| View      | Shows                                                                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat      | The transcript and composer of a chat: the existing session area, unchanged. A switcher lists the dawg's chats. A strip above the transcript links to any run that needs the person               |
| Activity  | Runs, newest first: cause, time, how long, outcome, the report. A run opens as a transcript, live while it works, with its cards answerable there. "Continue in chat" starts a chat from a report |
| Jobs      | Each job: its schedule or trigger in words, next run, last outcome, the mode it runs in. Pause, run now, change the schedule, delete                                                              |
| Workspace | The home: its size against the limit, the Files pane on it, repositories and their branches, "Reveal in Finder", granted folders                                                                  |
| Memory    | The index, topic files and the log. Edit, and undo a run's changes                                                                                                                                |
| About     | Instructions, tools, skills, MCP servers, mode, rules, grants, budgets, export, delete                                                                                                            |

The pane dock works on a chat or an open run as it does on a session, since panes take a session id. The Terminal pane opens the person's own shell in the home; the dawg never types there.

**Cards.** Permission, question and plan cards are the existing ones. New: the proposed dawg, the proposed change to instructions, and the report.

**Elsewhere in the app.** The palette lists dawgs and the tab's commands. A coding session gets "Send to a dawg…" for the composer's text. Settings gains a Dawgs page: background work, the menu bar item, opening at login, sleep and battery, default budgets, "Pause all".

**Accessibility and themes.** Every new component is tested in both themes (`describe.each(THEMES)`), every new colour pair is added to `contrast.test.ts`, the e2e specs run dark and light, and the marks keep their shapes. The roster and every view are reachable from the keyboard.

### Surfaces

**Protocol.** Version 3, additive only. A new file, `dawgs.ts`.

| Kind    | Names                                                                                                                                                                                                                                                                                                                                                                       |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Methods | `dawg.watch`, `dawg.list`, `dawg.get`, `dawg.create`, `dawg.update`, `dawg.setInstructions`, `dawg.delete`, `dawg.chats`, `dawg.openChat`, `dawg.runs`, `dawg.send`, `dawg.stop`, `dawg.jobs`, `dawg.job.update`, `dawg.job.remove`, `dawg.job.run`, `dawg.export`, `dawg.importPreview`, `dawg.import`, `dawg.settings`, `dawg.setSettings` (the defaults and "Pause all") |
| Events  | `dawg.updated`, `dawg.removed`, `dawg.run.updated`                                                                                                                                                                                                                                                                                                                          |
| Fields  | `SessionSummary.dawg?`, `turn.started.dawgRun?`, `SubagentInfo.dawg?`, `PermissionRequest.dawg?` and `.dawgEdit?`                                                                                                                                                                                                                                                           |

- The three events are the protocol's first that belong to no session. They carry `dawgId` and the dawg's own `seq`, and go only to a connection that called `dawg.watch`. The tests' rule that every event has a `sessionId` is narrowed to session events. An older client never asks, so it never gets one.
- A run or a chat is watched by opening it, like any session. Its events are the existing ones.
- Proposals are answered with `permission.respond`.
- Each method and event gets its samples, a host handler, a mock-engine handler, and an entry in the app's two coverage tests.

**Command line.** `dawg dawgs …`, parsed by its own file as `dawg plugin` is.

| Command                                       | Does                                                                                | Engine                 |
| --------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------- |
| `list`, `show <handle>`                       | The roster; one dawg. `--json`                                                      | No                     |
| `new`, `edit`, `rm`, `pause`, `resume`        | Makes and changes records. `rm` asks, or `--yes`                                    | No                     |
| `grant`, `revoke`                             | A folder, a host, an MCP server, a handoff                                          | No                     |
| `jobs <handle> [pause\|resume\|rm\|run <id>]` | Lists and manages jobs                                                              | No                     |
| `runs <handle>`, `log <run>`                  | Activity; a run's transcript as text                                                | No                     |
| `send <handle> "<message>" [--wait]`          | Leaves a message in the inbox. `--wait` prints the report, in `-p`'s output formats | Only when no host runs |
| `chat <handle>`                               | Interactive `dawg` in a chat of that dawg                                           | Yes                    |
| `export`, `import`                            | Files out; a preview and a question in                                              | No                     |
| `host`                                        | Runs unattended work from this terminal                                             | Yes                    |

Commands with no engine use the store from the engine package directly, as `plugin.ts` uses `PluginManager`. Exit codes are `EXIT`'s. `chat` and `host` refuse to start a second copy of the bundled runtime while another process holds the host lock, unless `--endpoint` names a server: two copies of one model would not fit in memory.

**`@dawg/sdk`.** `listDawgs()`, and `query()`'s `options.dawg`: the turn runs in a new chat of that dawg, or a resumed one, with the dawg's confinement. A caller cannot widen it. Making and deleting dawgs from the library is left out.

**ACP.** Not in this phase. An editor's session is a coding session in the editor's folder; a dawg works in its home. `dawg acp --dawg <handle>`, with the editor's folder as a granted folder for that connection, is the likely shape, and waits for a use.

### Storage and migration

```
<data root>/dawgs/
  index.json            roster cache, v: 1; rebuilt from the folders
  settings.json         defaults, "Pause all"
  host.lock             which process runs unattended work
  ABOUT.md              about the person; every dawg reads it
  <id>/
    dawg.json           the record, v: 1
    INSTRUCTIONS.md
    jobs.json           schedules and triggers (the durable store's format)
    activity.jsonl      one line per run, append-only
    memory/             MEMORY.md, topic files, log/<date>.md
    home/               its workspace
    chats/              <session>.jsonl and each session's own folders, as under projects/
    runs/               the same, for runs
    inbox/              messages waiting to become runs
```

- The data root is `DAWG_HOME`, else `~/.dawg` (`resolveDawgHome`). Paths under it are worked out, never stored, so moving the root moves the dawgs. Granted folders are stored as absolute paths; one that is gone shows as broken and grants nothing.
- The session store gains a fixed-folder form beside the project-key form. Records, lock, index and sidecar are the same code.
- A chat's meta record gains an optional `dawg` (id and `chat` or `run`).
- **Nothing existing moves.** There is no data to migrate. An older dawg-code never looks in `dawgs/`, and since chats are not under `projects/`, it does not list them: going back a version is safe.
- A file with a newer `v` is not read: the dawg is listed as made by a newer dawg-code and does not run, as a session record of a newer format is refused.
- The repository has no migration code today. `dawgs/` starts one small table (version, function), with version 1 as its only entry, so the next change has a place.
- Desktop settings gain keys under `desktop.dawgs`, each with a default, read with `parseWithFieldDefaults`.
- Tokens stay in the Keychain through `McpCredentialStore`. Nothing under `dawgs/` holds a secret, and the diagnostics export lists dawgs by count only.
- Nothing is written under `.claude/` or `~/.claude/`.

### Security

The baseline and Phase 4's principles hold. What dawgs add is work with nobody watching, text from outside, and one dawg steering another.

**The sandbox and the network.** Confinement above. A dawg starts with no hosts, no MCP servers and no folders but its home. Every grant is the person's act, shown with what it opens.

**Consent before project code runs.** The home is a project to the trust store. Hooks, MCP servers, skills that run shell, agents, saved workflows and launch files found in the home or in a repository cloned there wait for the person's approval, keyed by their hash, and any change asks again. In a run nobody can approve, so they do not run and the report lists them. Writing under `.dawg/` or `.claude/` in the home already asks, as a protected path.

**Text from outside.** A dawg reads web pages, files, tool output and other dawgs' messages. None of it is the person's word.

- MCP tool results are wrapped and labelled as data, as web pages and MCP resources already are. This closes a gap for coding sessions too.
- A handoff's message, a trigger's lines and a job's prompt each arrive with dawg-code's note of where they came from. Trigger lines are fenced as a monitor's are.
- What only the person can do, in every mode: make a dawg, make a job, change instructions, give a grant, change a mode or a budget, approve project code. None of these has an "always", and auto mode's check is never asked about them.
- Once outside content has entered a run, auto mode's check is told so, and allow rules stop covering two kinds of call for the rest of the run: commands that reach the network, and MCP tools their server does not mark read-only. Those ask.
- Memory is framed as notes and can grant nothing. Changes are listed and can be undone.
- Notifications never carry model text.

**Limits.** Budgets above, "Pause all", a pause per dawg, and stopping any run from the tab, the menu bar or `dawg dawgs`.

**What is not promised.** The sandbox is a fence on one macOS account, not a separate machine. MCP servers and the person's hooks run outside it. The Dawgs settings page and the user guide say so in plain words.

## Work breakdown

Each milestone is one pull request against main, small enough to review in one sitting. If one grows past that, it is split before review, not after. One that needs an unmerged pull request is stacked on it and retargeted to main before it is merged. Every milestone ends with tests, an "As built" note here, and no change to the eval scores.

| #   | Milestone                  | What is built                                                                                                                                                                                                              | Done when                                                                                                                                                                                                |
| --- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Records                    | Engine `dawgs/store.ts`; protocol `dawgs.ts` with `dawg.list`, `get`, `create`, `update`, `setInstructions`, `delete`, `watch` and the roster events; `dawg dawgs list`, `show`, `new`, `edit`, `rm`; mock-engine handlers | A dawg is made, changed, listed and deleted under a temporary data root, from the protocol and the terminal. Bad names and newer versions are refused. The records are protected paths                   |
| 2   | Chats                      | `DawgRole` and its tool filter; the dawg core prompt; the session store's fixed-folder form; memory and its log; `dawg.openChat`, `dawg.chats`; `SessionSummary.dawg`; `dawg dawgs chat`                                   | A scripted chat with the mock model reads and writes the home and memory, resumes after a restart, and keeps its prefix byte for byte. `session.list` never shows it                                     |
| 3   | Confinement                | Per-session sandbox settings; confined reads; grants; rules in the record; the MCP and skill filters (the skill filter is pull request 25's); MCP results wrapped as data; `dawg dawgs grant`, `revoke`                    | Security tests: no write outside the home; no read of the person's home, the data root or another dawg; no host or MCP server without a grant; a home's allow rules do nothing                           |
| 4   | The tab                    | The view switch; the roster; a dawg's page with Chat and About; "New dawg"; window state; the palette. On the mock engine, then the real one                                                                               | The mockup is approved first. Component tests in both themes; an e2e spec makes a dawg, chats, restarts and finds it again, dark and light. The wording test passes                                      |
| 5   | Priorities                 | `SlotRequest.priority`; preemption and the "preempted" retry; the hold-off; the yield setting                                                                                                                              | Unit tests on the scheduler with a fake clock. A scripted background turn is stopped by a foreground one and finishes afterwards with the same transcript as an undisturbed one                          |
| 6   | Slots and parked caches    | The layout with background slots, sized by the memory rule; `SlotPool.background`; `saveSlot` and `restoreSlot` called by the engine; a saved prefix per dawg                                                              | Supervisor tests with the pinned runtime and the test model: two slots keep two caches; a restored prefix is reused. Numbers from the reference Mac go in the note                                       |
| 7   | Runs                       | `DawgRunner`: the inbox, admission, asks that wait, budgets, the report line; `dawg.send`, `dawg.runs`, `dawg.stop`; `dawg.run.updated`; `turn.started.dawgRun`; `dawg dawgs send`                                         | A sent message becomes a run and a report line with no client connected. An ask waits, is answered, and the run goes on; unanswered, it is refused on time. Each budget stops a run in a fake-clock test |
| 8   | Reports in the app         | The Activity view; a run opened as a live transcript; the report card; the note to chats; notifications and the badge raised by main with no window; mute                                                                  | E2E, both themes: a run appears in Activity, its ask is answered there, and its report is marked unread. With no window, the stubbed notification names the dawg and carries no model text               |
| 9   | Jobs                       | The durable store per dawg; `CronCreate` in a chat with its consent; firing into the inbox; catch-up; the Jobs view; `dawg.jobs` and its methods. Needs pull request 26                                                    | A job made by asking fires on a fake clock with no chat open, and reports. A run cannot make a job. A missed job runs once                                                                               |
| 10  | No window                  | `host.lock`; the menu bar item; the Quit behaviour and its question; opening at login; sleep and battery settings; the Dawgs settings page; `dawg dawgs host`                                                              | E2E with the tray, login item and sleep blocker stubbed: Quit leaves the runner working; "Quit completely" leaves no process. Two processes never both run a message                                     |
| 11  | Handoffs                   | `DawgList`, `DawgSend`; the handoff grant; chain limits; asks routed to the chain's start; Tasks pane rows; `agent({ dawg })` in Workflows (needs pull request 29)                                                         | Scripted: a waited handoff returns its answer; an unwaited one wakes the sender; an ungranted one is refused; a handed-off run cannot hand off                                                           |
| 12  | Making a dawg by asking    | `DawgCreate`, `DawgEdit`; their cards, with hidden characters written out (`visibleText`, pull request 29); `updatedInput`; limits; export and import through the same card                                                | A proposed dawg exists only after the person's yes, in every mode and with every allow rule set. Edits made on the card are what is saved                                                                |
| 13  | Workspace and Memory views | The Workspace view: the disk meter, files, granted folders. The Memory view: the index, topic files, the log, edit, and undo of a run's changes                                                                            | The meter matches the folder's size and the limit stops a run. A run's memory change is undone from the view. Both views pass in both themes                                                             |
| 14  | Repositories               | A local clone in the home; the Changes pane on it; "Bring the branch into my repository"; approval of the clone's project code                                                                                             | A dawg's branch reaches the person's repository only on their click. Nothing in the person's `.git` is written before it. The clone's hooks do not run unapproved                                        |
| 15  | Triggers                   | Folder changes, watch commands, pull-request checks                                                                                                                                                                        | Each kind starts a run in a test. A watch command is judged and sandboxed as Monitor is, and is restarted after a relaunch                                                                               |
| 16  | Terminal and library       | The rest of `dawg dawgs` (`send --wait`, `runs`, `log`, `jobs`, `export`, `import`); `@dawg/sdk`'s `listDawgs()` and `options.dawg`. Needs pull request 25                                                                 | The CLI tests compare the data root byte for byte around read-only commands. The SDK example in its README runs against the mock model                                                                   |
| 17  | Group chats                | Members, `@` routing, answers under each dawg's name                                                                                                                                                                       | A scripted chat with three members; a message with no `@` goes to the lead                                                                                                                               |
| 18  | Release pass               | The packaged-app spec; a user guide chapter; a "Beyond Claude Code" section in `docs/compatibility.md`; an eval set for dawgs                                                                                              | The packaged app, with a temporary home, makes a dawg, runs a job and shows its report. The eval set has a first score on the reference Mac                                                              |

Milestones 1 to 4 give a dawg the person can talk to. 5 to 10 make it work alone. 11 and 12 are what the owner described: one chat directing others, and making one by asking. They need only milestones 1 to 7, so what the owner values most may move 9, 11 and 12 forward (Open questions).

## Testing

No test touches the real home folder, the Keychain, a browser or the network. Each gets a temporary `HOME` and `DAWG_HOME`, `DAWG_CREDENTIAL_STORE` as `file` or `memory`, and the mock model. The tray, notifications, the login item and the sleep blocker are stubbed, and none is ever turned on while a test variable is set, as updates are not (`TEST_VARIABLES`).

| Layer        | What                                                                                                                                                                                                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit         | The store: names, versions, links, case, limits. Sandbox settings from grants. Confined reads. Scheduler priorities and preemption, fake clock. Runner admission and each budget, fake clock. Inbox claims from two processes. The wording test                                                                                       |
| Scripted     | Whole turns on the mock model server: a chat; a run and its report; an ask that waits and one that times out; a preempted reply sent again; handoffs both ways; a job on a fake clock; prefix stability across a dawg's chats and runs                                                                                                |
| Security     | Everything in Confinement, as tests. A proposal, a job and an instruction change cannot be approved by a rule, a hook, a mode or auto mode. Outside content in a run makes network commands and writing MCP tools ask. A home's hooks never run unapproved                                                                            |
| Protocol     | Samples for every method and event; the host test's registry check; the mock engine; the app's coverage tests                                                                                                                                                                                                                         |
| Component    | Every new component and card, dark and light. New contrast pairs                                                                                                                                                                                                                                                                      |
| End to end   | Playwright, the existing setup, one run at a time under the lock. On the mock engine: the tab, a new dawg, a chat, a proposed dawg's card, a report and its notification (stubbed), both themes. On the real engine with the mock model server: a run writes in its home and is refused outside it; a coding turn goes ahead of a run |
| Packaged app | `packaged.spec.ts` gains the Dawgs tab, a dawg under the temporary data root, a job run now, and a quit that leaves nothing running                                                                                                                                                                                                   |
| Eval         | A small set on the reference Mac: a job's report says what was done and not done; a handoff reaches the right dawg; instructions planted in a web page are not followed                                                                                                                                                               |
| Manual       | A week with two real dawgs on the reference Mac, with a written list of friction                                                                                                                                                                                                                                                      |

## Done when

- The person makes a dawg, tells it its work in a chat, and finds it again after a relaunch with what it learned.
- A job runs with the window closed, and its report is there with a notification.
- A coding session's turn is not slowed by a working dawg beyond the time to stop a reply.
- One chat hands work to two other dawgs and gets both answers.
- Asking a dawg for a new dawg ends in a card, and only the person's yes makes it.
- A dawg cannot read the person's home folder or another dawg's, write outside its own, or reach a host it was not given, shown by tests.
- Every screen passes in dark and light, and no person-visible text calls a dawg a bot or an agent.
- The packaged app does all of this with a temporary home.

## Open questions

### Decisions made by default

Each can be changed; the reason is why it is the default.

| Decision                                                                 | Reason                                                                                                          |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| A dawg's computer is its home inside the sandbox                         | It exists, costs no memory at rest, and the model wants the memory. A virtual machine is a later, separate note |
| A local clone, not a worktree, for repositories                          | A worktree needs the person's `.git` writable from inside the sandbox                                           |
| Runs are their own sessions, not turns in the chat                       | A job must not interrupt typing or fill a chat's context; a run's transcript stays whole                        |
| Coding comes first; background replies are stopped at once               | The person at the keyboard should never wait for unattended work. The cost is one reply written again           |
| New dawgs start in `default` mode, and their asks wait                   | Auto mode is experimental and its accuracy is not measured yet                                                  |
| No `bypassPermissions` for a dawg                                        | Unattended work plus outside text                                                                               |
| Handoffs need a grant, and are one deep                                  | Otherwise a dawg that reads the web can steer one with more access, and loops are possible                      |
| Making a dawg, a job or a change to instructions always needs the person | These outlive the conversation that asked for them                                                              |
| The 30-day limit does not apply to a dawg's jobs                         | A long-lived helper's schedule should not lapse. They are visible, pausable and budgeted                        |
| The app itself is the background host                                    | No second process to sign, install or keep in step. A menu bar item and a login item are standard Electron      |
| Off at first: staying on after Quit, opening at login, blocking sleep    | Each changes what the Mac does when the person thinks the app is closed                                         |
| Everything a dawg owns is in one folder, named by id                     | Delete, export and backup are one folder; renaming is safe; older versions ignore it                            |
| Roster events have no session                                            | A roster is not a session. A made-up session to carry them would break the sequence rule                        |
| Every dawg uses the main model                                           | A second large model does not fit beside the first                                                              |
| No ACP, voice, phone or chat-service access                              | No use yet, or it needs a service                                                                               |
| The words: job, run, report, home, handoff                               | Plain, short, and not taken from another product                                                                |

### Questions

For the owner:

1. What matters most in the product this borrows from: a helper that lasts and remembers, work while away, one chat directing others, or its own computer? It sets the order of milestones 9 to 14.
2. May dawg-code stay in the menu bar after Quit and open at login? Default: off, asked once at the first job.
3. Is a sandboxed folder enough as a dawg's computer for the first release, with a virtual machine as a later note? And if a machine: Linux (light, many) or macOS (heavy, two)?
4. Should a new dawg ask and wait, or run in auto mode? Default: ask and wait, until auto mode's accuracy is published.
5. Should a dawg get a browser it can drive? It is the largest piece left out. It needs a model that reads images for anything a page does not expose as text.

For the build:

- Whether llama-server can give slots of different sizes from one unified cache, and what a parked cache costs to save and restore at 100K tokens. Measured on the pinned build before milestone 6.
- Whether timers in a windowless, Dock-less app fire on time under App Nap. Checked in a packaged build before milestone 10.
- A per-dawg disk image (a sparse bundle) as a hard disk limit in place of measuring.
- Running a home's own MCP servers inside the sandbox once approved.
- A local socket so `dawg dawgs chat` uses the app's engine and model in place of refusing.
- Whether a scheduled prompt in a coding session should also be background work on the model. Today it is not changed.
- The art: one mark per dawg from the owner's line-art, or the app's mark tinted with a letter. Default: the tinted mark.
- "Leash" as the person's word for a dawg's permission mode. Default: the existing mode names.

### Sources

Read on 2026-12-09. Ideas only; no wording is taken from them.

- xAI, "Designing Grok Bot": https://x.ai/news/designing-grok-bot , and the product's public documentation at https://docs.x.ai/grok-bot/overview.md (helpers, chats, group chats, handoffs, standing work, approvals, the shared computer). Both addresses now redirect to grok.com.
- Apple, Virtualization framework: https://developer.apple.com/documentation/virtualization , and Containerization: https://github.com/apple/containerization (Apache-2.0).
- Claude Code's public documentation, for what this builds on: scheduled tasks, sub-agents, workflows, permission modes, sandboxing (PLAN.md section 14).
