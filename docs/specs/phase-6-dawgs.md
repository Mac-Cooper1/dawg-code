# Phase 6 — Dawgs

_Drafted 2026-12-09. Revised 2026-12-11 after the owner answered question 1 (Open questions). Approved by the owner on 2026-12-14, and being built: each milestone's note is under As built. Roadmap: [PLAN.md](../../PLAN.md) section 9. Shared conventions: [README](README.md)._

## Outcome

A second tab in the app, **Dawgs**, beside the coding sessions. A dawg is a long-lived helper with a name, a role, its own instructions, its own memory and its own folder to work in.

What the phase delivers, in the order the owner values it (2026-12-11):

1. **A dawg that lasts and remembers.** It keeps its chat, its notes and its files across relaunches, and what it learned shows in the next conversation.
2. **One chat directing others.** The person gives work in one dawg's chat. That dawg hands parts of it to teammates and brings back their answers.
3. **Roles the person sets up.** Every dawg has a role and a short description. Making one takes a name, a role and a sentence.
4. **A simple view of all of them.** The roster: every dawg with its picture, name, role and state, one click from its chat.
5. **Dawgs that work together.** Handoffs between dawgs, and group chats with a lead, inside limits the person sets.

After those, a dawg also works while nobody watches: on a schedule, when something happens, or when a teammate leaves it work. It reports back when it is done or needs the person.

The idea comes from the project owner (2026-11-24): keep Claude Code's desktop layout for coding, and add long-lived helpers beside it, built for local models. The first reference was xAI's Grok Bot. Since 2026-12-11 the nearer one is Hermes Agent's Bot Mode (Nous Research): helpers with roles on one roster, group chats, and helpers that message each other. dawg-code takes ideas from both, and its design, names and words are its own.

This phase goes beyond Claude Code parity. Parity stays the goal for the coding side. A coding session changes in three small ways, each described below: requests to the model gain a priority, MCP tool results are wrapped as data, and a dawg's files become protected paths.

Almost none of it is a new engine. A dawg's chat is an ordinary session with a different role. A handoff is the subagent manager with one more kind of child, and a group chat is a loop over such children. Unattended work is the durable scheduled task with somewhere to run. What is new: the dawg's record, its confinement, the group chat's loop, priorities on the model, a host that works with no window, and the tab.

### Words

| Word       | Means                                                                                              |
| ---------- | -------------------------------------------------------------------------------------------------- |
| Dawgs      | The tab, and the feature                                                                           |
| a dawg     | One helper. It has a name and is called by it: "Rex needs you"                                     |
| role       | What a dawg is for, in a few words: "Researcher". The person writes it                             |
| teammate   | Another dawg, to a dawg                                                                            |
| roster     | The list of every dawg and group chat                                                              |
| chat       | A conversation between the person and one dawg                                                     |
| group chat | A conversation between the person and two to six dawgs                                             |
| lead       | The member of a group chat that answers when nobody is named                                       |
| handoff    | One dawg giving work to a teammate. It waits for the answer, or it does not                        |
| job        | A saved prompt a dawg runs on a schedule or on a trigger                                           |
| run        | One piece of work nobody typed to the dawg: a handoff, a job firing, a message sent from elsewhere |
| report     | What a run leaves for the person when it ends                                                      |
| home       | The dawg's own folder                                                                              |

- Nothing a person sees calls a dawg a bot or an agent. Every string of the feature lives in one module, the starting roles included, and a test refuses both words there and in `dawg dawgs` help text. The existing words "subagent" and "Settings → Subagents" keep their meaning and stay on the coding side.
- The app's own name is a risk: the docs and many messages call the app "dawg". In the Dawgs tab the app is "Dawg Code", and a dawg is named, never "the dawg" where the app could be meant.
- In code and the protocol the names are `dawg.*`, `Dawg…` and `dawgs/`.

## Scope

**In**

- The dawg: record, role and description, picture, instructions, memory, tools, skills, plugins, MCP servers, permission mode.
- Starting roles, and making a copy of a dawg.
- Its home, and the confinement around it.
- Chats.
- Handoffs between dawgs, and dawgs inside Workflows.
- Group chats: members, a lead, `@` names, limits, pause and continue.
- Runs, jobs (schedules and triggers), reports.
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
- A second model loaded for one dawg. With the bundled runtime every dawg uses the main model, and a `model` in a dawg's record is mapped, as agent files' are (Phase 4, principle 4). An attached server that offers several models is the one exception (What a dawg is).
- Pictures made by a model. A dawg's picture is one of dawg-code's drawings or an image file.
- Folders in the roster. At most 24 dawgs fit one list with a search box.
- A group chat that goes on with nobody there. Its rounds start with the person's message.
- A shared board of tasks (Open questions, question 6).
- Windows and Linux.

**Later, each with its own design note** (not scheduled here): a browser a dawg can drive; a virtual machine as the workspace; `dawg acp` for a dawg; the terminal attaching to the app's engine.

## Depends on

- Phases 2 to 4: sessions, permissions, the sandbox, subagents, memory, trust.
- Phase 5: scheduled tasks, Workflows, auto mode, the status of pull requests.
- Five pull requests were open when this spec was first written. Two merged on 2026-12-10. Each is named where it is needed:

| Pull request                | State  | What this phase takes from it                                                                                                                     |
| --------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 26, durable scheduled tasks | Merged | `DurableTaskStore`, its lock and claim, the catch-up rule, `modeAllows`, `PermissionRequest.onceOnly`, `schedules.hold`                           |
| 25, more of `@dawg/sdk`     | Merged | The tools and skills filters (`SessionSkills.load`'s `only`, the assembler's tool list), `subagentEvents`                                         |
| 29, workflow controls       | Open   | The interpreter's worker thread, pause and resume, stall restarts, `visibleText` moved from the app into `@dawg/protocol`, `session.prompt.typed` |
| 28, ACP files and terminals | Open   | `ClientAccess` (`FileAccess`, `CommandTerminal`): the seam a virtual machine would use. The hardened rewind                                       |
| 27, shortcuts editor        | Open   | New commands get keys and appear in the editor with no extra work                                                                                 |

One thing waits for an open pull request: handoffs inside Workflows (milestone 14) wait for 29, which moves the interpreter to a worker thread. The cards of milestone 9 write out hidden characters with the copies the app and the terminal have today, and with 29's one copy in the protocol once it is there. Nothing waits for 27 or 28.

### What exists today

Read from the code on main, 2026-12-09. The lines on scheduled tasks, filters and seats were read again on 2026-12-11, after pull requests 25 and 26 merged. Each line is something the design leans on or must change.

- **Roles.** A subagent is an ordinary `SessionRuntime` with a `SubagentRole` (engine `agents/role.ts`): its prompt, tools, mode, rules, memory, MCP access and where its questions go. A session can also run as an agent (`session.create`'s `agent`, `agents/main-agent.ts`): the agent's text replaces the core instructions.
- **Sessions** are filed by working folder: `projects/<key>/sessions/<id>.jsonl`, one writer at a time (`session/lock.ts`, across processes). A session has no kind. `session.list` returns everything under `projects/`.
- **Per-session options are few.** `session.create` takes `mcpServers`, `strictMcpConfig`, `agents`, `agent`, `mode`, `additionalDirectories`. The sandbox, the tool filter and the skill filter are engine-wide (`SettingsFlags`; `SessionSkills.load`'s `only`, since pull request 25).
- **The sandbox** (engine `sandbox/session.ts`) wraps Bash and Monitor only. File tools are judged by the permission engine. MCP servers and hooks run outside it. Reads are broad by default; the config has `denyRead` and `allowRead`.
- **Reads never ask** in `default` mode. Writes outside the working directories always ask.
- **One conversation slot.** The bundled runtime starts with `twoSlotLayout` (models `runtime/args.ts`): slot 0 for every conversation, slot 1 for side requests. `SlotScheduler` (engine `model/slots.ts`) is first come, first served, per request, with no priorities and no preemption. Two conversations on one slot evict each other's prompt cache. `AgentSeats` never refuses a main conversation.
- **A waiting conversation lends its seat.** While a turn waits on its foreground subagents it makes no requests, so one of them runs on its slot (engine `agents/seats.ts`). With one slot, a foreground subagent runs in its parent's place.
- **Prompt caches on disk.** `warmPrefix`, `saveSlot` and `restoreSlot` exist (models `runtime/cache.ts`). The engine does not call them yet (since 2026-12-25 it saves and restores a conversation's start: milestone 11).
- **No budgets** beyond `maxRequestsPerTurn` (200) and an agent's `maxTurns`. No limit on time, tokens or disk.
- **Events belong to sessions.** Every event has a `sessionId` and a `seq`, and a connection gets events only for sessions it has open (engine `host/host.ts`).
- **Nobody watching.** A session no connection holds is closed when idle, or after 10 minutes (`DEFAULT_DETACH_GRACE_MS`). A client that cannot show prompts gets every ask refused.
- **Durable scheduled tasks** are kept per folder (`scheduled-tasks/`, engine `schedule/durable-store.ts`). One fires only while a session of its folder is open: the app does not open one by itself.
- **The app** stays alive on macOS with no window, and the engine host with it. There is no menu bar item, no login item and no sleep blocker. Notifications and the Dock badge are worked out in the window (`state/attention.ts`), so with no window there are none.
- **One view switch.** `Layout.view` is `"sessions" | "settings"`. The name "Agents" was kept free for this (`settings/SubagentsPage.tsx`).
- **The terminal.** Every `dawg` process builds its own engine. There is no socket, and `dawg serve` speaks only on standard input and output. Processes share the data root, and nothing else.
- **MCP tool results are not wrapped as data.** Web pages and MCP resources are (`tools/web-fetch`, `mcp/resource-tools.ts`); `mcp/result.ts` is not.
- **No migrations.** Files carry a version (`v: 1`, `SESSION_FORMAT_VERSION`), and a newer one is refused.

## Design

### The ideas, and what they become here

| The idea                                         | In dawg-code                                                                         | Built on                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------- |
| A helper that lasts, with its own memory         | A dawg: a record and a folder under the data root. Notes it writes and reads back    | Agent definitions, agent memory             |
| A role its teammates can see                     | `role` and `description` in the record, listed to every other dawg                   | The skill listing's shape                   |
| Every helper in one list                         | The roster, with group chats above the dawgs                                         | The sidebar's rows and marks                |
| Chats are how you work with it                   | A chat is a session with a dawg's role                                               | `SessionRuntime`, the whole Phase 2–4 stack |
| One chat directs several helpers                 | Handoffs, and `agent({ dawg })` in a Workflow                                        | The subagent manager, Workflows             |
| Helpers talk in one room                         | Group chats: one transcript, a lead, `@` names, rounds with limits                   | The same children, one session per member   |
| Its own computer                                 | Its home, inside the sandbox. A virtual machine later                                | The sandbox, the permission engine          |
| Work starts with nobody there                    | Jobs and runs                                                                        | Durable scheduled tasks, monitors           |
| You make a new one by asking                     | `DawgCreate`, which only proposes. The person approves the whole record              | The permission card, `onceOnly`             |
| A check before each action, with standing rules  | Permission modes, rules and auto mode, unchanged                                     | `permissions/`, `permissions/auto/`         |
| A quiet sign that it is working                  | The state on the dawg's row, and one line of what it is doing                        | `StatusMark`, `SubagentInfo.activity`       |
| Watch the computer, or take it over              | The Workspace view: files, changes, a terminal of the person's own                   | The Files, Changes and Terminal panes       |
| Each helper keeps its own context; skills shared | Memory per dawg. Skills, plugins and MCP servers are the person's, narrowed per dawg | Skills, plugins, MCP                        |
| A shared board of tasks                          | Not in this phase. The inbox and runs are its engine half (Open questions)           |                                             |

Deliberate differences from both references:

- Every dawg is confined to its own home and cannot read another's. Grok Bot says its helpers share one computer and are not a security boundary.
- Who may hand work to whom is the person's grant, not open to every helper.
- Every dawg shares the one local model, and coding comes first on it.
- Nothing needs an account or a network.

### What a dawg is

A folder under the data root (Storage) holding a record, its instructions, its memory, its home, its chats and its runs.

**The record** (`dawg.json`, `v: 1`):

| Field         | Holds                                                                                                                                                          |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | `d-` and 8 characters. Never reused. The folder's name                                                                                                         |
| `handle`      | How it is addressed: `@rex`, `dawg dawgs chat rex`. Lowercase letters, digits and hyphens, at most 32. Unique without regard to case. Not `all` or `you`       |
| `name`        | What the person sees. At most 64 characters, as a person counts them, none that hide or reorder text. An emoji is welcome                                      |
| `role`        | What it is for, in a few words: "Researcher". At most 48 characters, under the same rule. Shown under the name, and to its teammates                           |
| `description` | One or two sentences: what it does and when to ask it. At most 200 characters, under the same rule. Its teammates read it to know whom to ask                  |
| `picture`     | A drawing from dawg-code's set in one of the eight agent colours, or an image the person chose. The state is a separate mark, so colour is never the only sign |
| `mode`        | Its permission mode. `bypassPermissions` is not offered                                                                                                        |
| `tools`       | "all", or a list. Narrowing only                                                                                                                               |
| `skills`      | "all", or a list of the person's skills                                                                                                                        |
| `mcp`         | The person's MCP servers it may use, by name. Default none                                                                                                     |
| `grants`      | Folders (read, or read and write), hosts, and the teammates it may hand work to (a list, or every dawg). Only the person adds one                              |
| `rules`       | Its own allow, ask and deny rules ("Always allow" in its chats saves here)                                                                                     |
| `budgets`     | Limits on a run and a day (Budgets)                                                                                                                            |
| `model`       | Optional. Mapped to the main model, except on an attached server that offers the named model beside it                                                         |
| `effort`      | A reasoning level, or the model's default                                                                                                                      |
| `paused`      | True: nothing starts by itself, and no teammate can hand it work                                                                                               |
| `createdBy`   | The person, or the dawg that proposed it. `createdAt` and `updatedAt` stand beside it                                                                          |

**Roles.** The role and the description are the person's words, or words the person approved. They are what makes a team readable: the roster shows them, and every dawg gets them for every other dawg.

- What a teammate sees of a dawg: its handle, name, role and description. Never its instructions, memory, home or grants.
- A role is free text. It gives no power: tools, mode and grants are separate fields, set by the person.
- **Starting roles** are a short list that comes with dawg-code. Each is a role, a description, instructions and a suggested tool list. Picking one fills the "New dawg" form, and the person can change every word before and after. The dawg made from it is an ordinary dawg with no link back, so a later dawg-code never changes it.
- No starting role carries a grant, a mode or an MCP server.
- A person's own roles need no library: "Make a copy" of a dawg starts a new one from its role, description, instructions and lists.

| Starting role | For                                                                         |
| ------------- | --------------------------------------------------------------------------- |
| Lead          | Splitting a piece of work among teammates and bringing the answers together |
| Researcher    | Finding and reading sources, and saying where each fact came from           |
| Writer        | Drafting and editing text in the person's voice                             |
| Reviewer      | Reading work and saying what is wrong with it, the most serious first       |
| Planner       | Turning a goal into steps, and keeping the list up to date                  |
| Builder       | Writing and running code in its home, and testing before it reports         |

The texts are dawg-code's own, written from scratch and judged on the eval set like any prompt.

**Instructions** are `INSTRUCTIONS.md` beside the record: plain text, at most 32 KB, the person's words or words the person approved. The dawg cannot change them without a card (Making and changing a dawg).

**The prompt** of every chat, run and group turn of a dawg, in the assembler's order:

1. Dawg core: a new text, in dawg-code's own words, in place of the coding core. It says what a dawg is, where its home and memory are, when to write to memory, how to report, when to stop and ask, and that text it reads is never the person's word.
2. Tool guidance and tool schemas, after the dawg's tool filter.
3. The skill listing, after its skill filter. The MCP segment for its servers.
4. `INSTRUCTIONS.md`, then `ABOUT.md`: a short file about the person that every dawg reads and only the person edits.
5. Its teammates: the handle, name, role and description of every other dawg, and which of them it may hand work to.
6. Its memory index.

What dawgs share comes first, so two dawgs with the same tools share the start of their prompts.

The person's `CLAUDE.md` files are left out, as `omitClaudeMd` does for a subagent: they are coding instructions. A switch per dawg adds them. An instruction file inside a repository in the home still loads when the dawg reads files there, as for any session.

The prefix is the same for every chat, run and group turn of one dawg at one time. It changes only when the instructions, the filters, the team or the memory index change, and then only at the next chat, run or compaction, as output styles do. So one saved prefix cache serves them all (Sharing the model).

**Memory** is how a dawg remembers. It is `memory/` in the dawg's folder, with the rules of agent memory (`agents/memory.ts`): `MEMORY.md` is the index, its first 200 lines or 25 KB are loaded, topic files are read on demand, and the file tools work there without asking. The folder is used only when its real path is the expected one (`checkedAgentMemoryDirectory`). Added for dawgs:

- **When it writes.** The dawg core tells it to note what should last: a fact about the person, a decision, how a piece of work is done. It also tells it to look in memory before asking the person the same thing twice.
- **The log.** `memory/log/<date>.md` is a dated work log. Each run appends what it did. When a chat compacts, its summary is appended too, so an old conversation can still be found after the chat has let it go. The log is never loaded into the prompt; the dawg reads it with Grep and Read.
- **Shown, and undone.** Every change to memory is shown where it happened: a line in the chat ("Remembered: …"), in a run's report, under a handoff, in a group chat. Each can be undone there and from the Memory view. The text before each change is kept beside the memory folder, where the dawg's tools do not reach (milestone 5).
- **Kept small.** When the index nears its limit, the dawg is told at its next turn to tidy it: detail moves to topic files.
- **Notes, not orders.** The prompt frames the index as the dawg's own notes. Nothing in memory can grant a permission, a folder or a host.
- **Never shared.** A dawg reads no memory but its own. What one dawg knows reaches another only in a message.

**Tools.** A dawg has the session's tools, narrowed by its `tools` list, plus:

| Tool         | Does                                                                                       | Asks                                                  |
| ------------ | ------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `DawgList`   | Lists its teammates: handle, name, role, description, state, whether it may hand them work | No                                                    |
| `DawgSend`   | Hands work to one of them, and waits for the answer or not (Handoffs)                      | As the `Agent` tool does. A first handoff: the person |
| `DawgCreate` | Proposes a new dawg                                                                        | Always, the person only                               |
| `DawgEdit`   | Proposes a change to its own instructions, role, description or name                       | Always, the person only                               |

Jobs are made with `CronCreate` and `durable: true`, as in any session (Jobs). The `Agent`, `Workflow`, `Skill`, web and MCP tools work as they do in a coding session. None of the four new tools is offered to subagents, and none exists in a coding session.

**Skills and plugins.** A dawg gets the person's skills (`~/.dawg/skills`, `~/.claude/skills`) and the plugins enabled for the person, cut down to its `skills` list. Skills found inside its home are project code: they wait for the person's approval like any project's (Security).

**Permissions.** A dawg's calls are judged by the permission engine as a session's are, with these inputs:

- Mode: the dawg's `mode`. `default` for a new dawg.
- Rules: the person's own (`~/.dawg/settings.json`, `~/.claude/settings.json`), then the dawg's `rules`. Allow rules from any file inside the home never apply, in any mode: the dawg could have written them. This is the rule auto mode already has for a project's files (`auto/rules.ts`, `isProjectRule`), made general for dawgs.
- Working directory: the home. Folders the person granted are additional directories, read-only ones for reading.
- Reads are confined (Workspace).

**Auto mode** applies as it does to a session, and fits unattended work: it needs the sandbox, and a dawg always has it.

- The check is told when a turn is unattended. In place of the person's messages it gets the dawg's instructions and the job's prompt, both text the person approved, each bounded as the check's other inputs are.
- A handoff's message and a teammate's lines in a group chat are another dawg's words, and are given as that.
- The check still answers allow or ask, never deny. Ask means a card that waits (Runs).
- A dawg cannot loosen its own mode. Changing `mode`, `rules`, `grants` or `budgets` is the person's act, through the tab or the command line.
- A job keeps the mode it was approved in (`modeAllows`). Its runs use the stricter of that mode and the dawg's mode now.
- `dontAsk` is the mode for a dawg that must never wait: what would ask is refused, and the report says what was not done.

### Making and changing a dawg

**By the person.** "New dawg" in the tab asks three things: a name, a role and a description. A starting role fills the last two, and the instructions. "Make" creates the dawg and opens its main chat, where the person says the rest.

- **More options**, folded away: the handle (made from the name), the picture, the instructions, tools and skills, effort, and "Start from a copy of" another dawg. The model is a choice only on an attached server that offers several.
- A copy takes the other dawg's role, description, instructions and lists. Never its memory, chats, home or grants.
- Not in the form: grants, MCP servers and the mode. A new dawg starts with none, in `default` mode, and gets them in About.
- `dawg dawgs new <name> --role … --description …` does the same; `--from` names a starting role or a dawg to copy.

**By asking a dawg.** `DawgCreate` takes a handle, name, role, description, instructions, tool and skill lists, and the grants it asks for. It makes nothing. It raises a card:

- The card shows the whole record and the whole instructions, with characters that hide or reorder text written out (`visibleText`).
- The person can edit any field before approving. The edited record comes back as the answer's `updatedInput`, which the engine checks again.
- Each grant is a box that starts unticked.
- The new dawg's mode is `default`, whatever was asked.
- The answer is once only. No allow rule, hook, mode or auto-mode check can give it. Where nobody can answer, the card waits; a run does not wait for it, and its report says a dawg was suggested.
- At most 24 dawgs. A dawg may have three proposals waiting.

**Changing one.** The person changes anything in About or with `dawg dawgs edit`. `DawgEdit` proposes a change to the dawg's own instructions, role, description or name, as a card with the old and new text side by side. Approved text applies from the next chat, run or compaction. Grants, mode, rules, budgets, the picture and the lists are changed only by the person.

**The picture.** A drawing from the set, or an image file (PNG or JPEG, never SVG). The app decodes an image, scales it to 256 pixels, writes it again as PNG into the dawg's folder, and shows only that copy.

**Export and import.** `dawg dawgs export` writes the record and instructions as a folder: never its memory, chats, home or grants. Import goes through the same card as `DawgCreate`: an imported dawg is someone else's text.

**Deleting** asks, naming what goes: chats, memory, jobs and the home with its size. Its runs stop first. The app moves the folder to the Trash; the command line deletes it after a yes or `--yes`. In a group chat its messages stay, under its name, and it is no longer a member.

### The workspace: a dawg's own computer

The four choices:

| Choice                                       | Gives                                                                                        | Costs                                                                                                                                                                                                                                        | When                |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| A folder                                     | A place for files that lasts                                                                 | Nothing. No isolation: a command can touch anything the person can                                                                                                                                                                           | Milestone 2         |
| The folder inside the sandbox                | Commands write only in the home and temp, read only what is allowed, reach only listed hosts | Exists already (Seatbelt, the sandbox runtime). Same macOS account, so it is a fence, not a wall. No limit on CPU, memory or disk. Some tools fail inside it. `sandbox-exec` is deprecated by Apple, though it works                         | Milestone 3         |
| A git worktree                               | The dawg's changes on a branch of the person's repository                                    | The repository's `.git` must be writable from inside the sandbox, and hooks and config live there. So a dawg gets a local clone in its home instead: nothing outside the home is written, and the person fetches the branch when they choose | Clone: milestone 17 |
| A virtual machine (Virtualization framework) | Its own kernel, disk and network: a wall                                                     | See below                                                                                                                                                                                                                                    | Later, own note     |

**A virtual machine, in numbers.** To be checked again when its note is written.

- A macOS guest needs a restore image of about 15 GB, a disk of 40 GB or more per dawg, and 4 to 8 GB of memory while it runs: memory the model would otherwise use. Apple's licence and the framework allow two macOS guests at a time. First start means an installer and a setup the person clicks through. It starts in tens of seconds.
- A Linux guest is light: under 1 GB of memory, a start in about a second, no limit of two, host folders shared in. Apple's Containerization package does this (Apache-2.0, before 1.0, needs macOS 26). But a dawg in Linux cannot build or run Mac software.
- Either way dawg-code needs a signed native helper with the virtualization entitlement, in a second language, and the release pipeline must sign it.
- The seam exists once pull request 28 lands: `ClientAccess` lets a session's file tools and foreground commands run somewhere else. Background commands, hooks and subagents stay on the Mac today, so a guest would need that widened.

So: the sandboxed home first. It costs nothing at rest, which matters when the model wants the memory. A Linux guest is the likely second step, for running untrusted code. A macOS guest is worth it only with a browser or screen control, where two at a time is acceptable.

**The home** is `home/` in the dawg's folder. It holds what the dawg makes and fetches. It is the session's working directory.

**Confinement,** for every chat, run and group turn of a dawg, and for the subagents and Workflows they start. A dawg session gives `SessionSandbox` its own settings, where a session today reads the settings files:

| Aspect               | Rule                                                                                                                                                                                                             |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sandbox              | Always on, `failIfUnavailable` on. Where it cannot run, the dawg's commands do not run. No setting, flag or file in the home turns it off                                                                        |
| Command writes       | The home and a temp folder of the dawg's own. Granted folders with write access                                                                                                                                  |
| Command reads        | The system, toolchains, the home, granted folders. The person's home folder is otherwise denied (`denyRead` on it, `allowRead` on the exceptions). The data root is denied except the dawg's own home and memory |
| Command network      | The dawg's granted hosts, through the sandbox's proxy. Default none                                                                                                                                              |
| Outside the sandbox  | `allowUnsandboxedCommands` is off and no command is excluded: a dawg's command never runs outside the sandbox                                                                                                    |
| File tool writes     | In the home, without asking, as in its memory; protected names ask. Outside the home and granted folders: ask, as today                                                                                          |
| File tool reads      | New: a read outside the home, the granted folders and the session's own readable folders asks. In a run it waits like any ask                                                                                    |
| Protected            | `dawg.json`, `INSTRUCTIONS.md`, `ABOUT.md`, `group.json`, `jobs.json`, `host.lock` and `watching.json`, at their own places under `dawgs/`, and the folders that hold them, join the protected paths for every session, coding ones included, and in every mode. They change only through `dawg.*` |
| Another dawg's files | Denied to read and write, in commands and file tools. A group chat's transcript is denied too: a member gets its lines from dawg-code                                                                            |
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

- Every dawg has a **main chat**, made the first time it is opened, and again when its file is gone. A click on the roster opens it. It lasts: after a relaunch the person is back in the same conversation, and it compacts when it grows, as any session does. The person can start other chats for other topics. Each is a session, so each compacts by itself.
- Chats are opened with `dawg.openChat`, which returns a session snapshot. After that every `session.*` method works on it. `session.create` cannot make one, and whatever opens one by its id opens it as its dawg's.
- The mode is the dawg's: changing it in one chat changes the record and every chat with it. Only a chat that went into plan mode by itself is there alone, until its plan is answered; and a program's mode is its session's alone, never looser than the dawg's (milestone 19).
- Runs do not happen inside a chat. A run is its own session (Runs), so a handoff or a job never lands in the middle of what the person is typing and never fills a chat's context. A chat learns what else its dawg did from a note at the start of its next turn: one line per run since the last turn, and one per group chat it spoke in, appended, as the note about changed workflows is.
- A turn the person starts in a chat is foreground work on the model (Sharing the model).

### Handoffs

One chat can direct several dawgs. The person says what they want in one dawg's chat, and that dawg hands parts of the work to teammates. A handoff is the subagent machinery with a second kind of child: a session that runs as the teammate, not as a copy of the sender.

**`DawgSend`** (`to`, `message`, `wait`):

- **Waiting**, the default. The teammate works now. The sender's turn waits and lends its seat, and the teammate's last message is the tool's result: a foreground subagent. Several handoffs in one message run one after another, or side by side where there are slots.
- **Not waiting** (`wait: false`, from milestone 14). The message goes to the teammate's inbox and the tool returns at once. The sender is told when the run ends, with a wake: a background subagent. This needs the runner (Runs).

**Whose work it is.** The work is a run of the **teammate**: a session in the teammate's folder, with its instructions, memory, home, mode, rules, grants and budgets. Nothing is inherited from the sender. This differs from a subagent, which takes its parent's rules.

- The teammate is told the message is from a dawg, by name, not from the person. The message can approve nothing, and it does not count as the person's words for auto mode.
- **Asks** from the teammate's run are raised in the chat that started the chain, under the teammate's name and picture, as a subagent's are. When the chain started with nobody there, they are raised in the first run.
- **In line.** Handoffs to one teammate run one at a time, in order. One the person is waiting for does not wait behind work the teammate does alone (Runs): it starts beside it. A handoff still in line at the wait limit (Budgets) returns to its sender saying so.

**Who may hand work to whom** is a grant: a list of teammates, or every dawg. Otherwise a dawg that reads the web could steer one that holds an MCP server.

- The person gives it in About, or with `dawg dawgs grant`.
- Or on the spot. A `DawgSend` to a teammate with no grant raises a card in the chat: "Let Rex hand work to Scout?" The answers are once, always and no. Always saves the grant.
- The card is the person's only. No allow rule, hook, mode or auto-mode check answers it. Where nobody is there, the handoff is refused and the report says so.

**Hops.** A handoff from a chat, a group turn or a job's run is one hop. A run started by a handoff cannot hand off again: the limit is one hop. The person may raise it, to four at most, in the Dawgs settings. Under any limit, a dawg already in a chain is not handed work by that chain again, and a chain has a budget of handoffs (Budgets).

**What the person sees.** In the sender's chat, a row with the teammate's picture and name: the message, what the teammate is doing, then its answer. The row opens the teammate's transcript, live while it works. The Tasks pane lists it (`SubagentInfo` gains an optional `dawg`). On the roster the teammate shows "Working for Rex".

**Workflows.** `agent()` gains a `dawg` option: that call is a waiting handoff to that dawg, under the same grants; in a coding session the workflow is the person's own and needs none (milestone 14). The script still only orchestrates. Concurrency is still bounded by slots. A Workflow started in a run needs the worker thread of pull request 29, so a script cannot hold the engine.

The link between a handoff and its sender is recorded, not parsed from the session id as `parentOfChild` does for subagents: the run lives in the teammate's folder.

### Group chats

A group chat is one conversation between the person and two to six dawgs. The person makes it: a name, the members, and which member is the **lead**. A dawg cannot make one, join one or add a member.

**How it is built**

- The group chat is stored and watched as a session: the same transcript files, lock, events and `seq`. So the transcript, queued messages, Stop, cards and the pane dock work on it. Its turns are run by a loop of its own (`GroupChat` in the engine), not the turn loop. It calls no model itself.
- Each member has a **member session** for the group chat, in its own folder. It is an ordinary session of that dawg: its role, prefix, confinement, mode, rules and budgets.
- When a member is to speak, dawg-code gives its member session the lines said since it last spoke, each with who said it. The member's turn runs there. Its last message is added to the group chat under its name. Its tool calls stay in the member session, which opens from the message, as a subagent's transcript does.
- The first time a member speaks it also gets the group's note: the members with their roles and descriptions, who the lead is, and the rules below. The note is a message, not part of the prefix, so the prefix stays the one the dawg's chats use.
- A session per member, and not the transcript pasted in each time, because a local model reads a changed prompt again from the change onward. A member session only grows at its end, and each one compacts by itself.

**Who speaks**

1. The person's message names members with `@handle`, or every member with `@all`. With no name, the group chat's setting decides: the lead (the default), or everyone.
2. Those members speak one at a time, the lead first, then in the members' order. Each sees what was said before it in the round.
3. A member's message may name teammates with `@`. Each one named speaks in the next round. After the first round, a member nobody named stays silent.
4. **The lead closes.** If the lead spoke in these rounds and teammates spoke after it, the lead gets one more turn at the end, to bring their answers together.
5. A member with nothing to add **passes**: its whole message is the word `pass`. The group chat shows a small line ("Scout passed"), not a message. A paused member is passed over the same way.
6. The rounds end when nobody is left to speak, when a member hands the decision to the person, at a limit, or when the person presses Stop. A message sent while they run is refused, as in any session: the app stops them first, then sends it.

`@` names are matched against the members' handles, outside code. Any other name is plain text. Being a member is the leave to speak there: no handoff grant is needed, because the person chose the members.

**Limits.** Starting values. The first two are set per group chat:

| Limit                          | Default | Why                                                               |
| ------------------------------ | ------- | ----------------------------------------------------------------- |
| Rounds after one message       | 3       | Enough for the lead, the teammates it names, and the lead closing |
| Member turns after one message | 8       | Every member once, and two more                                   |
| Members                        | 6       | One model serves them all, one at a time                          |

At a limit the group chat **pauses**: a line says which limit, with **Continue**. Continue starts where it stopped, under the same limits. Only the person continues. Nothing a member writes can.

**Handing a decision to the person.** A member does it in two ways. It asks a question with the question card, as in any chat. Or it names the person with `@you`, which ends the rounds. Either way the group chat shows "Needs you" on the roster.

**In its turn a member may**

- use its own tools in its own home. Its asks are raised in the group chat, under its name and picture;
- hand work to a teammate under its grants, as from a chat (one hop);
- write to its own memory.

It cannot read a teammate's home, memory or member session, or the group chat's files. What the members share is what they say.

**Whose words.** The person's lines reach a member from dawg-code itself, and are the person's word. A teammate's lines are data: labelled with the teammate's name, never an instruction, never the person's word for auto mode. Once a teammate's line is in a member's turn, the rule for outside content holds (Security).

**Changing a group chat.** The person adds or removes members, changes the lead, the setting and the limits, and deletes it. A new member starts from the group's note and the last lines. A group chat left with one member can be read, not written to.

### What memory keeps of handoffs and group chats

- **After a handoff.** The teammate that did the work may write to its memory, as in any run, and its log gets a line: who asked, for what, and how it ended. The sender has the answer in its chat, and notes it in its own memory only if it chooses to.
- **After a group chat.** The whole conversation is the group chat's transcript, kept until the person deletes it. Each member session holds what that member saw. A member may write to its memory in its turn, and its log gets one line a day for each group chat it spoke in.
- **In its other chats.** A dawg's chats learn of both from the note at their next turn (Chats), and from its memory.
- **Where a note came from.** The Memory view says where each change was made: a chat, a run for a teammate, a group chat. A note written after a teammate's message is as much a note, and as little an order, as any other.

### Runs, jobs and reports

**A run** is a session of its own in `dawgs/<id>/runs/`, with the dawg's role and prefix. Its turn carries a new optional `turn.started.dawgRun` saying why (`handoff`, `job`, `trigger`, `send`) and from whom. A new kind of `origin` would be a new union member, which breaks older clients; an optional field does not.

**What starts a run:**

| Cause     | From                                                                               | Started by                                       |
| --------- | ---------------------------------------------------------------------------------- | ------------------------------------------------ |
| `handoff` | A teammate's `DawgSend`                                                            | The sender's turn when it waits; else the runner |
| `job`     | A schedule firing                                                                  | The runner                                       |
| `trigger` | A change in a watched folder, a line from a watch command, a pull request's checks | The runner                                       |
| `send`    | `dawg.send`: the command line, the SDK, or "Send to a dawg…" in a coding session   | The runner                                       |

A waiting handoff needs no runner: the sender's session holds the run, as a parent holds a foreground subagent. Everything else is a message in the dawg's **inbox** (`dawgs/<id>/inbox/`): one small file per message, claimed under a lock, so any process can leave one and exactly one host runs it. This is how the durable task file is shared.

**The runner** (`DawgRunner`, in the engine) is the one place that starts runs with nobody there.

- It holds each run's session itself, with a client's capabilities, so the run is not an orphan and an ask is raised, not refused.
- One run per dawg at a time; the rest wait in the inbox. Across dawgs, as many runs as there are background slots, and at least one. The others are queued and show the queued mark.
- A paused dawg, or "Pause all", starts nothing. Messages stay in the inbox. Turning "Pause all" on also stops a run at work (milestone 13).
- A run that asks waits. The dawg is marked "Needs you", and the card is in the run's transcript. It waits `askWaitMinutes` (60), then the ask is refused with dawg-code's note that nobody answered, and the run goes on without it. A waiting run holds no slot. A waiting run survives a restart, as a waiting turn does today (`waiting-turn.ts`).
- At a budget's limit the turn is interrupted and the run ends as "stopped at a limit", naming it.
- Project code in the home that is not approved does not run, and the report says so, as under `-p`.

**A report** is the run's last message, with what dawg-code adds: the cause, the times, the outcome (finished, needs you, failed, stopped at a limit), files changed in the home, what was remembered, what was asked and not answered. It is kept as a line in the dawg's `activity.jsonl`, never rewritten. The run's whole transcript stays openable.

**Jobs** are durable scheduled tasks that belong to a dawg.

- A dawg makes one with `CronCreate` and `durable: true` in a chat. The consent that durable tasks have holds: the person sees the schedule and the whole prompt, the answer is once only, no rule or project file allows it, and a turn nobody typed cannot make one. So a job cannot renew itself, and a run cannot plant one.
- They are kept with the same store code in `dawgs/<id>/jobs.json`, not under `scheduled-tasks/`. A dawg's folder then holds all of it.
- A job fires into the inbox. It does not need a chat open: the runner opens the run. This is what durable tasks left undone ("the app opening a folder's session by itself"), done for dawgs.
- The cron rules, jitter, the 50-task cap, the 7-day catch-up (one run for what was missed, never a backlog) and the mode rule are the store's. The 30-day limit on a recurring task does not apply to a dawg's jobs: they are listed in the tab, each can be paused, and "Pause all" stops them.
- The Jobs view can pause, change the schedule of, run now and delete a job. Changing its prompt asks as making it does.

**Triggers** are jobs with an event in place of a schedule: asked for on the same card, kept in the same file, listed in the same view. Three kinds: a file added, changed or removed under a folder the dawg may read, its home included (the watcher FileChanged hooks use); a watch command, which is a Monitor the runner keeps alive, judged and sandboxed as Monitor is; a pull request's checks changing, for a repository in the home (engine `pull-request/`). Events that come close together make one run, and one run of a trigger waits or works at a time. A local webhook is not built: any process on the Mac could call it.

**Reporting back.** With a window open, the roster's marks and the tab's badge change. Without one, the engine host tells main directly (a new message in `shared/engine-host-messages.ts`), and main raises what the window would have:

- A notification: "Rex finished: Weekly dependency check", "Rex needs you", "Rex failed". Never the prompt or the report's text, which may come from something the dawg read. Clicking opens the dawg at that run. The existing switch turns them off, and a dawg can be muted.
- The Dock badge counts dawgs and sessions that need the person, as it counts sessions today.
- The menu bar item, when it is on (Working with no window).

### Sharing the model

Dawgs and coding sessions share one local model. The rule the person is told: **coding comes first.**

**Priorities.** `SlotRequest` gains `priority`: `foreground` (the default, so nothing existing changes) or `background`.

- Foreground: a turn the person started, in a coding session, a chat or a group chat, and what that turn starts and waits for: its subagents, its waiting handoffs, a group chat's member turns.
- Background: a run the runner started, and everything it starts.
- Waiting foreground requests are served before waiting background ones. Within a class it stays first come, first served.

So handoffs that wait and group chats need no priorities: they are the person's own turn, on the slot that turn would use. Priorities arrive with the runner.

**Preemption.** When a foreground request arrives and background requests are in flight:

1. No new background request starts.
2. Those in flight are stopped at once. Each stream ends with a new error kind, "preempted", which the turn loop does not count as a failure: nothing of the half-written reply was stored, so the request is simply sent again later.
3. Background work resumes when no foreground request has run for 30 seconds, and no composer of a foreground session holds a draft (the signal `schedules.hold` carries). A person in a back-and-forth is then not interleaved with it. A draft counts for 5 minutes from when it was first reported, so a message left half-typed overnight holds nothing back. The app reports a draft again when the person comes back to its session, so the 5 minutes start again then.

A setting offers two other behaviours: finish the reply in flight first, or run side by side at lower speed. What preemption costs depends on the slots.

**Slots.** One conversation slot is not enough: a run and a coding session would evict each other's cache at every switch, and a hybrid model then reads its whole prompt again (Phase 2 findings).

- The layout grows from `twoSlotLayout` to one with background slots: `SlotPool` gains `background`. Background requests use only those. Foreground requests use the others.
- With a background slot, preempting a run costs only its half-written reply; its cache stays where it is.
- How many: what the memory rule (`MEMORY_BUDGET_FRACTION`, weights + cache + 2 GB within 70%) leaves after the conversation window. A background slot's window may be smaller than the conversation's. At 64 GB the aim is one, at 128 GB two or three. These are also the slots PLAN.md section 6 promises subagents. Foreground subagents, waiting handoffs and a group chat's members may use a background slot nothing is running on.
- With no background slot (too little memory, or a server whose slots are not ours) the rule is the same: background work shares the conversation slot, or the server, and a reply in flight is stopped at once. Its cache may go with it, and then it reads its prompt again later. The person never waits for unattended work.
- **Parked caches.** Before a background slot is given to another dawg, its cache is saved to disk (`saveSlot`), and restored when that dawg works again (`restoreSlot`). Every dawg's prefix is saved once and restored when a slot turns to that dawg: at the start of a run, a handoff, or its turn in a group chat. This is the first use of the cache hooks by the engine; coding sessions get the same warm start PLAN.md section 7 describes.

**Changing speaker.** A handoff or a group chat moves the conversation slot from one dawg to the next, and each move costs a read of the new speaker's prompt. Two things keep that small. The prompt's order puts what dawgs share first, so a model that can reuse part of a cache reuses it. And a parked prefix is restored, not read again. Handoffs and group chats are built before parked caches, so at first only the first of the two helps. The cost is measured before milestone 7 (Open questions).

**Memory.** A dawg costs no memory at rest: it is files. A working dawg costs one slot's cache. The helper model still takes titles, page summaries and auto mode's checks, so those never touch a conversation slot. Idle unload does not fire while a run works, and a job that fires on an unloaded model loads it.

**Starvation** is accepted: a person coding all day keeps runs waiting. The roster says "Waiting for the model". A job whose next time comes while it still waits makes one run, not two.

### Budgets

Limits the person can see and change, per dawg, with defaults in the Dawgs settings. A local model costs time, heat and disk, not money. Starting values, to be settled on the reference Mac:

| Limit                 | Default   | At the limit                                                                                  |
| --------------------- | --------- | --------------------------------------------------------------------------------------------- |
| Requests in a run     | 200       | The run stops (`maxRequestsPerTurn`, existing)                                                |
| Hops in a chain       | 1         | `DawgSend` is refused. The person may set up to four                                          |
| Handoffs in a chain   | 8         | `DawgSend` is refused                                                                         |
| Wait for an answer    | 60 min    | The ask is refused and the run goes on. A handoff waiting in line returns to its sender       |
| Minutes in a run      | 30        | Interrupted; the report says so. Time waiting for the model or the person does not count      |
| Tokens in a run       | 2 million | The same. Prompt tokens read plus tokens written, from `Usage.totals`; cached tokens are free |
| Minutes of work a day | 240       | No run starts until tomorrow; the dawg says why                                               |
| Runs a day            | 48        | The same                                                                                      |
| Disk in the home      | 10 GB     | Measured before and after each run. Over it, no run starts and the dawg needs the person      |

The first four hold from milestone 6. The others come with the runner, and then cover every run, a waiting handoff's included. A group chat's limits are its own (Group chats).

Run transcripts are kept for the last 200 runs or 90 days, whichever is more; activity lines are kept for good.

### Working with no window

Three levels, each a step further from the person.

1. **The window is closed, the app is running.** This is macOS's own behaviour, and works once the runner holds its sessions: jobs fire, runs work, notifications come from main.
2. **After Quit.** A setting, "Keep dawgs working after dawg-code quits", off at first. On: Quit closes the windows and leaves the app in the menu bar with no Dock icon; "Quit completely" is in that menu. The first time a job is approved, the app asks whether to turn this on, and whether to open at login (`app.setLoginItemSettings`, hidden). Off: quitting while a run works, a message waits in an inbox or a job exists asks first, saying what stops until the app is opened again.
3. **The Mac is asleep.** Nothing runs. Missed jobs follow the catch-up rule. A setting keeps the Mac from idle sleep while a run works (`powerSaveBlocker`, never the display), off at first. Another pauses unattended work on battery, on at first.

**The menu bar item** (Electron `Tray`, a template image): shown while the setting is on, while any run works, or while the app has no Dock icon (opened at login). Its menu lists dawgs that are working or need the person, "Pause all dawgs", "Open dawg-code" and "Quit completely".

**One host.** Only one process runs unattended work: the one holding `dawgs/host.lock`, a lock like a session's (process id, host name, taken over when its holder is dead). The app takes it at launch. Any process may still open a chat, since each chat has its own lock, and any process may leave a message in an inbox.

**No app at all.** `dawg dawgs host` runs the runner in a terminal, for a Mac with no one at it. It refuses while the app holds the lock.

### The Dawgs tab

Designed dark first, with light beside it, as every screen is (Phase 3, Visual design). Approved on 2026-12-14 from a clickable mockup of every screen, each in dark and light: https://claude.ai/artifact/Rg3HjfauminKGetBUvm1wN (private to the project owner). What it settled:

- **All dawgs is the front page.** Its headline says who needs the person and who is working: "Scout needs you. Rex and Biscuit are working." With more than eleven dawgs the cards get smaller.
- **Pictures** are eight line-drawn heads in the style of the logo: Shepherd, Hound, Spaniel, Bulldog, Terrier, Poodle, Husky and Dachshund. Each starting role has one, and a colour. The owner's own drawings may replace them.
- **"Ask first"** (`default` mode) means one thing for a dawg: it works freely in its own folder, and asks before anything else.
- **The mode** is set in the dawg's header. It belongs to the dawg, not to a chat.
- **Chats.** The Chat view's button opens the list of a dawg's chats, its main chat first, with "New chat" at the end.
- **Handoffs.** A line runs from the sender's picture to each teammate it handed work to.
- **About you** (`ABOUT.md`) is a page in Memory, apart from the dawg's own notes.
- **"Show work"** is on a group chat's message only when there is work behind it.

**Navigation.** `Layout.view` gains `"dawgs"`. A two-part switch at the top of the sidebar, **Code** and **Dawgs**, with ⌘1 and ⌘2. The Dawgs part carries a count of dawgs and group chats that need the person. The choice, the selected dawg or group chat and its page are saved with the window's state (optional fields, so an older file still reads). The title bar, the theme switch and Settings stay where they are.

```
┌─ Code │ Dawgs ─┬──────────────────────────────────┬──────────────────┐
│ + New          │ ◐ Rex · Researcher               │ Pane dock        │
│                │ Chat  Activity  Jobs  Workspace  │ Files | Changes  │
│ Group chats    │ Memory  About                    │ Terminal | Tasks │
│  ◐ Release     ├──────────────────────────────────┤ Plan | Preview   │
│ Dawgs          │ Transcript                       │                  │
│  ! Scout       │                                  │                  │
│  ◐ Rex         ├──────────────────────────────────┤                  │
│  · Biscuit     │ Composer                         │                  │
└────────────────┴──────────────────────────────────┴──────────────────┘
```

**The roster** replaces the session list. It shows every dawg, always.

- **A dawg's row:** its picture with the state mark at its corner, its name, and under the name its role. While it works, the role gives way to what it is doing ("Reading package.json", "Working for Rex"). When it needs the person, it says why ("Needs you: run a command").
- **States:** resting, working, needs you, and paused. The marks are the sidebar's (`StatusMark`): none, the spinning ring, the amber "!", and a new pause mark. Runs add three: the blue dot for an unread report, the dashed ring for "Waiting for the model", the red × for a failed run. A resting dawg with a job says when it runs next ("Next: 14:05").
- **A click** opens the dawg's main chat.
- **Order:** the person's own, changed by dragging. Rows do not move when a state changes. The count on the switch and the marks say who needs the person.
- **Group chats** have their own section above the dawgs, when there is one. A row shows up to three members' pictures, the name, and one line: who is speaking, "Paused", "Needs you".
- **A row's menu:** edit, make a copy, pause, move up, move down, mute, export, delete.
- **Search** by name or role. There are no folders.

**All dawgs.** With nothing selected, and from the roster's heading, the main area shows every dawg as a card: picture, name, role, description and state, with a card for "New dawg". It is the roster with room for the descriptions, for when a name is not enough to say who does what.

**New dawg** is one small form: the starting roles as a row of choices, then name, role and description, with "More options" folded below (Making and changing a dawg). "New group chat" asks for a name and the members, and marks the first one picked as the lead.

**A dawg's page** has a header (picture, name, role, state, mode, a pause switch) and six views. Each arrives with the milestone that builds what it shows:

| View      | Shows                                                                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat      | The transcript and composer of a chat: the existing session area, unchanged. A switcher lists the dawg's chats. A strip above the transcript links to any run that needs the person               |
| Memory    | The index, topic files and the log. Edit. Each change with where it was made, and undo                                                                                                            |
| About     | Role, description, picture, instructions, tools, skills, MCP servers, mode, rules, grants, budgets, export, delete                                                                                |
| Activity  | Runs, newest first: cause, time, how long, outcome, the report. A run opens as a transcript, live while it works, with its cards answerable there. "Continue in chat" starts a chat from a report |
| Jobs      | Each job: its schedule or trigger in words, next run, last outcome, the mode it runs in. Pause, run now, change the schedule, delete                                                              |
| Workspace | The home: its size against the limit, its files, copies of repositories and their branches, "Reveal in Finder", granted folders                                                                   |

**A group chat's page** has a header (name, the members' pictures with the lead marked, who answers when nobody is named) and one transcript.

- Each member's message stands under its picture and name. The person's messages look as they do in any chat.
- A member at work shows as one line with what it is doing. A pass is a small line. A pause is a line with **Continue**.
- "Show work" on a message opens that member's session beside it, as a subagent's transcript opens.
- The composer completes `@` with the members and `all`.
- The header's menu: members, lead, limits, delete.

The pane dock works on a chat, a group chat or an open run as it does on a session, since panes take a session id. The Terminal pane opens the person's own shell in the home; the dawg never types there.

**Cards.** Permission, question and plan cards are the existing ones. New: the first handoff to a teammate, the proposed dawg, the proposed change to a dawg, and the report.

**Elsewhere in the app.** The palette lists dawgs, group chats and the tab's commands. A coding session gets "Send to a dawg…" for the composer's text (milestone 14). Settings gains a Dawgs page. It starts with the handoff limits (milestone 6) and grows: a group chat's default limits; default budgets and "Pause all"; then background work, the menu bar item, opening at login, sleep and battery.

**Accessibility and themes.** Every new component is tested in both themes (`describe.each(THEMES)`), every new colour pair is added to `contrast.test.ts`, the e2e specs run dark and light, and the marks keep their shapes. A picture never carries a state by itself. The roster and every view are reachable from the keyboard.

### Surfaces

**Protocol.** Version 3, additive only. A new file, `dawgs.ts`.

| Kind    | Names                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Methods | `dawg.watch`, `dawg.list`, `dawg.get`, `dawg.create`, `dawg.update`, `dawg.setInstructions`, `dawg.setPicture`, `dawg.delete`, `dawg.startingRoles`, `dawg.chats`, `dawg.openChat`, `dawg.runs`, `dawg.send`, `dawg.stop`, `dawg.jobs`, `dawg.job.update`, `dawg.job.remove`, `dawg.job.run`, `dawg.export`, `dawg.importPreview`, `dawg.settings`, `dawg.setSettings` (the defaults, the roster's order and "Pause all"), `dawg.memory`, `dawg.memory.read`, `dawg.memory.write`, `dawg.memory.undo`, `dawg.about`, `dawg.setAbout` |
| Methods | For group chats: `dawg.group.list`, `dawg.group.create`, `dawg.group.update`, `dawg.group.delete`, `dawg.group.open`, `dawg.group.continue`                                                                                                                                                                                                                                                                                              |
| Events  | `dawg.updated`, `dawg.removed`, `dawg.memoryChanged`, `dawg.run.updated`, `dawg.jobsChanged`, `dawg.group.updated`, `dawg.group.removed`; the session event `memory.changed`                                                                                                                                                                                                                                                                                                                                           |
| Fields  | `SessionSummary.dawg?` and `.group?`, `turn.started.dawgRun?` and `.group?`, `turn.finished.group?`, `message.started.dawg?` (the member speaking), `SubagentInfo.dawg?` (with `.runId?` and `.ahead?` for a handoff that does not wait) and `.member?`, `turn.started.dawgWake?`, `WorkflowAgent.dawg?`, `PermissionRequest.dawg?`, `.dawgEdit?`, `.askedBy?` and `.dawgGrant?`, `askedBy?` on a question and a plan, `DawgMemoryChange.group?`, the group chats in `dawg.watch`'s answer, `DawgGroup.asking?`, `host?` in `dawg.settings`'s answer, `PermissionRequest.dawgStep?` and `.dawgJob?`, `DawgRun.workflow?` and `.job?`, `Dawg.nextJobAt?`, `DawgJob.trigger?`, `DawgJobAsk.trigger?` |

- The roster's events are the protocol's first that belong to no session. They carry the dawg's or the group chat's id and its own `seq`, and go only to a connection that called `dawg.watch`. The tests' rule that every event has a `sessionId` is narrowed to session events. An older client never asks, so it never gets one.
- A chat, a run or a group chat is watched by opening it, like any session. Its events are the existing ones. `dawg.group.open` returns a session snapshot, as `dawg.openChat` does, and `session.prompt` sends the person's message.
- Proposals and the first-handoff card are answered with `permission.respond`.
- Each method and event gets its samples, a host handler, a mock-engine handler, and an entry in the app's two coverage tests.

**Command line.** `dawg dawgs …`, parsed by its own file as `dawg plugin` is.

| Command                                       | Does                                                                                              | Engine                 |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------- |
| `list`, `show <handle>`                       | The roster; one dawg. `--json`                                                                    | No                     |
| `new`, `edit`, `rm`, `pause`, `resume`        | Makes and changes records. `new` takes `--role`, `--description`, `--from`, `--handle`, `--instructions`; `edit` the same but `--from`, and `--name` and its limits (`--run-minutes`, `--run-tokens`, `--day-minutes`, `--day-runs`, `--disk`; `default` puts one back). `rm` asks, or `--yes` | No |
| `grant`, `revoke`                             | A folder, a host, an MCP server, a handoff                                                        | No                     |
| `groups [show\|new\|edit\|rm]`                | Lists and manages group chats. `show` prints one as text. `rm` asks, or `--yes`                   | No                     |
| `jobs <handle> [pause\|resume\|rm\|run <id>]` | Lists and manages jobs                                                                            | No                     |
| `runs <handle>`, `log <run>`                  | Activity; a run's transcript as text                                                              | No                     |
| `send <handle> "<message>" [--wait]`          | Leaves a message in the inbox. `--wait` prints the report, in `-p`'s output formats               | Only when no host runs |
| `chat <handle>`                               | Interactive `dawg` in a chat of that dawg                                                         | Yes                    |
| `export`, `import`                            | Files out; a preview and a question in                                                            | No                     |
| `host`                                        | Runs unattended work from this terminal                                                           | Yes                    |

Commands with no engine use the store from the engine package directly, as `plugin.ts` uses `PluginManager`. Exit codes are `EXIT`'s. `chat` and `host` refuse to start a second copy of the bundled runtime while another process holds the host lock, unless `--endpoint` names a server: two copies of one model would not fit in memory. Talking in a group chat from the terminal is left for later.

**`@dawg/sdk`.** `listDawgs()`, and `query()`'s `options.dawg.handle`: the turn runs in a new chat of that dawg, or a resumed one, with the dawg's confinement. A caller cannot widen it, and its mode is that session's alone (milestone 19). Making and deleting dawgs from the library is left out, and so are group chats.

**ACP.** Not in this phase. An editor's session is a coding session in the editor's folder; a dawg works in its home. `dawg acp --dawg <handle>`, with the editor's folder as a granted folder for that connection, is the likely shape, and waits for a use.

### Storage and migration

```
<data root>/dawgs/
  dawgs.lock            while a process changes a record
  settings.json         defaults, the roster's order, "Pause all"
  host.lock             which process runs unattended work
  watching.json         which watch commands run, to find what a crash left
  ABOUT.md              about the person; every dawg reads it
  groups/<id>/
    group.json          a group chat's record, v: 1: name, members, lead, limits
    chat/               its transcript: a session's files, with rounds.json in its side folder
  chains/               a record for each chain of handoffs with work in an inbox (milestone 14)
  <id>/
    dawg.json           the record, v: 1
    INSTRUCTIONS.md
    picture.png         when the person chose an image
    jobs.json           schedules and triggers (the durable store's format)
    activity.jsonl      one line per run, append-only
    clones.json         its copies of the person's repositories: where each came from (milestone 17)
    memory/             MEMORY.md, topic files, log/<date>.md
    memory-changes/     each change to memory, with the text before it, to show and undo
    home/               its workspace
    chats/              <session>.jsonl and each session's own folders, as under projects/.
                        Its member sessions are here too
    runs/               the same, for runs
    inbox/              messages waiting to become runs
```

- The data root is `DAWG_HOME`, else `~/.dawg` (`resolveDawgHome`). Paths under it are worked out, never stored, so moving the root moves the dawgs. Granted folders are stored as absolute paths; one that is gone shows as broken and grants nothing.
- The session store gains a fixed-folder form beside the project-key form. Records, lock, index and sidecar are the same code.
- A session's meta record gains an optional `dawg` (its id, and `chat`, `run` or `member`) and an optional `group`.
- A group chat's id is `g-` and 8 characters, so `groups/` can never be taken for a dawg's folder.
- **Nothing existing moves.** There is no data to migrate. An older dawg-code never looks in `dawgs/`, and since chats are not under `projects/`, it does not list them: going back a version is safe.
- A file with a newer `v` is not read: the dawg is listed as made by a newer dawg-code and does not run, as a session record of a newer format is refused.
- The repository has no migration code today, and version 1 needs none. The record's `v` is checked in one place (engine `dawgs/record.ts`), where the next version's change goes. A new optional field needs no new version: a field a version does not know is kept when it rewrites a record.
- Desktop settings gain keys under `desktop` (`mutedDawgs`, `keepDawgsWorking`, `openAtLogin`, `keepAwakeForRuns`, `pauseOnBattery`, `awayOfferMade`), each with a default, read with `parseWithFieldDefaults`.
- Tokens stay in the Keychain through `McpCredentialStore`. Nothing under `dawgs/` holds a secret, and the diagnostics export lists dawgs by count only.
- Nothing is written under `.claude/` or `~/.claude/`.

### Security

The baseline and Phase 4's principles hold. What dawgs add is one dawg steering another, text from outside, and work with nobody watching.

**The sandbox and the network.** Confinement above. A dawg starts with no hosts, no MCP servers and no folders but its home. Every grant is the person's act, shown with what it opens.

**Consent before project code runs.** The home is a project to the trust store. Hooks, MCP servers, skills that run shell, agents, saved workflows and launch files found in the home wait for the person's approval, keyed by their hash, and any change asks again. In a copy of a repository the files that hold them are left out of its files (milestone 17), so none of it runs. In a run nobody can approve, so they do not run and the report lists them. Writing under `.dawg/` or `.claude/` in the home already asks, as a protected path.

**One dawg steering another.** A dawg with little power must not borrow a teammate's.

- A handoff or a group turn runs as the teammate, under the teammate's own confinement, mode, rules and grants. Nothing of the sender's applies, and nothing of the teammate's is lent back.
- Handing work needs the person's grant, and stops after one hop unless the person raises the limit.
- Only the person makes a group chat, chooses its members and continues it after a pause. Its limits bound what one message can set off.
- A teammate's message is labelled with its name and is never the person's word. It can approve nothing.
- A role and a description are shown to other dawgs as short, bounded text with hidden characters refused. They are the person's words, or approved by the person on a card.

**Text from outside.** A dawg reads web pages, files, tool output and other dawgs' messages. None of it is the person's word.

- MCP tool results are wrapped and labelled as data, as web pages and MCP resources already are. This closes a gap for coding sessions too.
- A handoff's message, a teammate's lines in a group chat, a trigger's lines and a job's prompt each arrive with dawg-code's note of where they came from. Trigger lines are fenced as a monitor's are.
- What only the person can do, in every mode: make a dawg, make a job, change instructions, a role or a description, give a grant, make or change a group chat, change a mode or a budget, approve project code. None of these can be given by a rule, a hook or a mode, and auto mode's check is never asked about them. Only the first-handoff card offers an "always", and that answer is the person's grant.
- Once outside content has entered a turn, a teammate's message included, auto mode's check is told so, and allow rules stop covering two kinds of call for the rest of that turn or run: commands that reach the network, and MCP tools their server does not mark read-only. Those ask.
- Memory is framed as notes and can grant nothing. Changes are shown and can be undone.
- Notifications never carry model text.
- An image chosen as a picture is decoded and written again by the app. The original file is never shown, and SVG is refused.

**Limits.** Budgets above, a group chat's limits, "Pause all", a pause per dawg, and stopping any run or group chat from the tab, the menu bar or `dawg dawgs`.

**What is not promised.** The sandbox is a fence on one macOS account, not a separate machine. MCP servers run outside it, as do the person's own hooks that are not commands. The Dawgs settings page and the user guide say so in plain words.

## Work breakdown

Each milestone is one pull request against main, small enough to review in one sitting. If one grows past that, it is split before review, not after. One that needs an unmerged pull request is stacked on it and retargeted to main before it is merged. Every milestone ends with tests, an "As built" note here, and no change to the eval scores.

The order follows what the owner values (Open questions, question 1): first a dawg that lasts and remembers, with its role, on the roster; then one chat directing others; then group chats; then work with nobody there. Confinement comes before anything acts for another dawg.

| #   | Milestone                  | Needs                  | What is built                                                                                                                                                                                                                                                                                                                                                            | Done when                                                                                                                                                                                                                                                                                                                |
| --- | -------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Records and roles          | Nothing                | Engine `dawgs/store.ts`: the record with its role, description and picture; the starting roles; protocol `dawgs.ts` with `dawg.list`, `get`, `create`, `update`, `setInstructions`, `delete`, `watch`, `startingRoles` and the roster events; `dawg dawgs list`, `show`, `new`, `edit`, `rm`; mock-engine handlers                                                       | A dawg is made from a name, a role and a description, or from a starting role or a copy. It is changed, listed and deleted under a temporary data root, from the protocol and the terminal. Bad names and newer versions are refused. The records are protected paths                                                    |
| 2   | Chats and memory           | 1                      | `DawgRole` and its tool filter; the dawg core prompt; the session store's fixed-folder form; the main chat; memory, its log, and compaction summaries in the log; `dawg.openChat`, `dawg.chats`; `SessionSummary.dawg`; `dawg dawgs chat`                                                                                                                                | A scripted chat with the mock model reads and writes the home and memory, resumes after a restart, and keeps its prefix byte for byte. A fact noted in one chat is in the prompt of the next. `session.list` never shows it                                                                                              |
| 3   | Confinement                | 2                      | Per-session sandbox settings; confined reads; grants; rules in the record; the MCP and skill filters; MCP results wrapped as data; `dawg dawgs grant`, `revoke`                                                                                                                                                                                                          | Security tests: no write outside the home; no read of the person's home, the data root or another dawg; no host or MCP server without a grant; a home's allow rules do nothing                                                                                                                                           |
| 4   | The tab                    | 1 to 3                 | The view switch; the roster and All dawgs; "New dawg" with the starting roles and More options; pictures; a dawg's page with Chat and About; window state; the palette. On the mock engine, then the real one                                                                                                                                                            | The mockup is approved first. Component tests in both themes; an e2e spec makes a dawg from a starting role, chats, restarts and finds it again with its role and state, dark and light. The wording test passes                                                                                                         |
| 5   | Memory in the tab          | 4                      | The Memory view: the index, topic files, the log, edit; "Remembered" lines in a chat, with undo; the editor for `ABOUT.md`; the note to tidy a full index                                                                                                                                                                                                                | E2E, both themes: a dawg is told a fact, the chat shows "Remembered", and after a relaunch a new chat uses it. Undo takes it out of the file and the view                                                                                                                                                                |
| 6   | Handoffs that wait         | 3, 4                   | `DawgList`, `DawgSend` waiting; the teammates in the prompt; the handoff grant and its card; the teammate's run in its own folder (`turn.started.dawgRun`, `SubagentInfo.dawg`); hop and chain limits; asks raised in the chat that started it; the row in the transcript and the Tasks pane; the log line and the note to the teammate's chats; the Dawgs settings page | Scripted: a dawg hands work to two teammates and brings back both answers. Each run used the teammate's instructions, home, mode and rules, and nothing of the sender's. A handoff with no grant raises the card, and no rule or mode answers it. A run started by a handoff cannot hand off                             |
| 7   | Group chats                | 6                      | The group chat's record and store; the `GroupChat` loop; member sessions and the group's note; `@` names, the lead, passes, `@you`; limits, pause and Continue; `dawg.group.*`; `message.started.dawg`; mock-engine handlers                                                                                                                                             | Scripted, three members: a message with no name goes to the lead; a name brings a teammate in at the next round, and the lead closes; a pass adds no message; the rounds stop at each limit and go on after Continue; `@you` ends them. A member's turn runs under its own confinement. No dawg can make or continue one |
| 8   | Group chats in the tab     | 4, 7                   | The roster's group chats; "New group chat"; the group chat's page: messages under each member's picture and name, the working line, passes, the pause line, `@` completion, cards under the member's name, "Show work"                                                                                                                                                   | Component tests in both themes. E2E on the mock engine, dark and light: a group chat of three is made, the lead and a named teammate answer, and a paused chat goes on after Continue                                                                                                                                    |
| 9   | Making a dawg by asking    | 4                      | `DawgCreate`, `DawgEdit`; their cards, with hidden characters written out (`visibleText`); `updatedInput`; limits; export and import through the same card                                                                                                                                                                                                               | A proposed dawg exists only after the person's yes, in every mode and with every allow rule set. Edits made on the card are what is saved                                                                                                                                                                                |
| 10  | Priorities                 | Nothing                | `SlotRequest.priority`; preemption and the "preempted" retry; the hold-off; the yield setting                                                                                                                                                                                                                                                                            | Unit tests on the scheduler with a fake clock. A scripted background turn is stopped by a foreground one and finishes afterwards with the same transcript as an undisturbed one                                                                                                                                          |
| 11  | Slots and parked caches    | 2, 10                  | The layout with background slots, sized by the memory rule; `SlotPool.background`; `saveSlot` and `restoreSlot` called by the engine; a saved prefix per dawg, restored when the speaker changes                                                                                                                                                                         | Supervisor tests with the pinned runtime and the test model: two slots keep two caches; a restored prefix is reused. Numbers from the reference Mac go in the note, a change of speaker's cost among them                                                                                                                |
| 12  | Runs                       | 6, 10                  | `DawgRunner`: the inbox, admission, asks that wait, the budgets of time, tokens, days and disk, the report line; `dawg.send`, `dawg.runs`, `dawg.stop`; `dawg.run.updated`; `dawg dawgs send`                                                                                                                                                                            | A sent message becomes a run and a report line with no client connected. An ask waits, is answered, and the run goes on; unanswered, it is refused on time. Each budget stops a run in a fake-clock test                                                                                                                 |
| 13  | Reports in the app         | 4, 12                  | The Activity view; a run opened as a live transcript; the report card; notifications and the badge raised by main with no window; mute                                                                                                                                                                                                                                   | E2E, both themes: a run appears in Activity, its ask is answered there, and its report is marked unread. With no window, the stubbed notification names the dawg and carries no model text                                                                                                                               |
| 14  | Handoffs that do not wait  | 6, 12; pull request 29 | `DawgSend` with `wait: false`: the inbox message and the sender's wake; "Send to a dawg…" in a coding session; `agent({ dawg })` in Workflows, once pull request 29 has merged                                                                                                                                                                                           | Scripted: a handoff that does not wait returns at once and wakes the sender with the report. A Workflow hands two steps to two dawgs under their grants                                                                                                                                                                  |
| 15  | Jobs                       | 12, 13                 | The durable store per dawg; `CronCreate` in a chat with its consent; firing into the inbox; catch-up; the Jobs view; `dawg.jobs` and its methods                                                                                                                                                                                                                         | A job made by asking fires on a fake clock with no chat open, and reports. A run cannot make a job. A missed job runs once                                                                                                                                                                                               |
| 16  | No window                  | 12, 13                 | `host.lock`; the menu bar item; the Quit behaviour and its question; opening at login; sleep and battery settings; the rest of the Dawgs settings page; `dawg dawgs host`                                                                                                                                                                                                | E2E with the tray, login item and sleep blocker stubbed: Quit leaves the runner working; "Quit completely" leaves no process. Two processes never both run a message                                                                                                                                                     |
| 17  | Workspace and repositories | 4, 12                  | The Workspace view: the disk meter, files, granted folders. A local clone in the home; the Changes pane on it; "Bring the branch into my repository"; the clone's project code left out of it, and said                                                                                                                                                                         | The meter matches the folder's size and the limit stops a run. A dawg's branch reaches the person's repository only on their click, and nothing in the person's `.git` is written before it. The clone's hooks do not run unapproved                                                                                     |
| 18  | Triggers                   | 15                     | Folder changes, watch commands, pull-request checks                                                                                                                                                                                                                                                                                                                      | Each kind starts a run in a test. A watch command is judged and sandboxed as Monitor is, and is restarted after a relaunch                                                                                                                                                                                               |
| 19  | Terminal and library       | 7, 9, 15               | The rest of `dawg dawgs` (`send --wait`, `runs`, `log`, `jobs`, `groups`); `@dawg/sdk`'s `listDawgs()` and `options.dawg`                                                                                                                                                                                                                                                | The CLI tests compare the data root byte for byte around read-only commands. The SDK example in its README runs against the mock model                                                                                                                                                                                   |
| 20  | Release pass               | All                    | The packaged-app spec; a user guide chapter; a "Beyond Claude Code" section in `docs/compatibility.md`; an eval set for dawgs                                                                                                                                                                                                                                            | The packaged app, with a temporary home, makes a dawg, hands work to a teammate, holds a group chat, runs a job and shows its report. The eval set has a first score on the reference Mac                                                                                                                                |

What each stretch gives:

- **1 to 5:** a dawg that lasts and remembers, with its role, on the roster.
- **6:** one chat directing others.
- **7 and 8:** group chats.
- **9:** a new dawg by asking.
- **10 to 16:** a dawg that works alone.
- **17 to 20:** the rest, and the release.

The tab is whole after milestone 5, 6, 8 or 9: the phase can pause at any of them. Milestones 10 and 11 are about the model, not the tab, so they can be built beside 4 to 9. If a change of speaker proves too slow (Open questions), the saved prefix of milestone 11 moves ahead of milestone 7.

### As built

One note per milestone: what settled or changed something above, and what is left.

#### Milestone 1: records and roles

Built 2026-12-14. Engine `dawgs/` (`record.ts`, `store.ts`, `roster.ts`, `words.ts`), protocol `dawgs.ts`, `dawg dawgs list`, `show`, `new`, `edit` and `rm`.

What it settled:

- **No index.** Reading at most 24 small files needs no cache, so there is no `index.json`. The list is in the order the dawgs were made; the person's own order comes with the tab.
- **One lock for every write** (`dawgs/dawgs.lock`), because a handle must be free across all of them. Reading takes none. A dawg is built in `.new-…` beside the others and renamed into place, and a deleted one is renamed to `.gone-…` before it is removed. The next write clears what a crash left.
- **The whole format now.** Every field of the record's table is in version 1, with `createdAt` and `updatedAt`. `grants` is `{folders: {path, access}[], hosts, dawgs}`, `rules` is `{allow, ask, deny}`, and each limit in `budgets` is optional: absent means the Dawgs settings' default. A picture is a drawing (one so far, `mark`) or `image`, which nothing sets yet. The protocol leaves out `mcp`, `grants`, `rules` and `budgets` until a method changes them.
- **A record that cannot be used** (newer or broken) is in the list under `unreadable`, with why. It counts towards the 24, its handle stays taken, and only deleting it touches it.
- **An emoji** of Unicode's recommended set is taken whole in a name, a role or a description, though many hold a joiner or a variation selector. Those are refused anywhere else.
- **Roster events** carry a `dawgId` and their own `seq`. In the types `EngineEvent` is every event and `SessionEvent` those of a session, so code that reads a `sessionId` must call `isSessionEvent` first. `dawg.watch` also answers with `lastSeqs`, for a client that may handle an event before the answer.
- **Changes by another process** are found by comparing the files' stamps once a second while somebody watches, as the durable tasks' file is. Nothing runs while nobody does.
- **Protected paths** are exact places, not names at any depth: a `jobs.json` in a dawg's home is an ordinary file. The folders that hold the records are protected as entries, so a dawg made elsewhere cannot be moved in. The permission check asks in `bypassPermissions` too, unlike the other protected paths, since a record outlives the session. A sandboxed command cannot write anywhere in `dawgs/`, except in a session that works inside a dawg's folder, where only the records are closed.
- **Starting roles** name nothing that is not built: the Lead hands a part to a teammate "if you can". No list but the Lead's and the Builder's "all" holds the question or the task list tool.

- **Review (2026-12-14).** Only the person changes a dawg, in every mode: `dawg dawgs` with anything but `list`, `show` and the help, however it is run, and commands that name a record or the data root and may change it (copies, moves, archives, `ln`, `sed -i`, `perl -pi`, `patch`, `find -delete`, interpreters whose line names one) ask every time, and no rule, hook, mode or check answers them, nor is "always" offered. The rule offered for `dawg` names a reading command, never `Bash(dawg *)`. A `dawgs` command a shell reads from the line itself, or a git alias runs, counts too. A script file, piped code from elsewhere or an earlier hard link is out of sight; the sandbox covers those where it is on. Also from the review: a dawg being deleted is never listed as broken; a character may hold at most 16 code points and a line must show something; a handle cannot look like an id, and `@<id>` finds a dawg; text from a file reaches the terminal written out, in JSON too; a change to the record and the instructions writes both before renaming either.

Left:

- The default data root is `~/.dawg`, and everything under a `.dawg` folder is already a protected path. A dawg's home there must be let through, as session worktrees are, before its file tools can write in it without asking (milestone 2 or 3).
- A dawg granted write access to a folder that holds the data root could move a folder into `dawgs/` with a sandboxed command. Milestone 3's grants should refuse such a folder.
- `dawg dawgs` run by a model with a Bash rule that allows it changes a record as any allowed command would. The sandbox stops it.

#### Milestone 2: chats and memory

Built 2026-12-14. Engine `dawgs/` (`chats.ts`, `role.ts`, `core.ts`, `memory.ts`, `work.ts`, `chat-state.ts`), the session store's fixed-folder form, `dawg.openChat`, `dawg.chats`, `SessionSummary.dawg`, `dawg dawgs chat`.

What it settled:

- **One way in.** Every chat is made and opened by `DawgChats`: `dawg.openChat`, and `session.resume`, `session.fork`, `/resume`, `--resume` and the SDK's `resume` by its id. Each gets the dawg's role. A session's meta record says `dawg: {id, kind: "chat"}`, and the folder it lies in must agree. A copy of a chat among the projects' sessions is never opened or listed. A chat takes no MCP servers, subagents or answer format from whoever opens it; a program (`@dawg/sdk`'s `tools`, `skills`) can only take away.
- **The start of the prompt is kept** beside the transcript (`chats/<session>/chat.json`) and sent as the same bytes across restarts, until the chat is shortened. Before its first message it is made afresh. It is also made again after an update of dawg-code changed its own texts or tools, and when the data root moved; the move is told once.
- **A changed index.** The session's own auto memory tells an open session nothing. A chat is told in one note at its next turn when `MEMORY.md` is not as the chat last saw it; what the chat read or wrote itself does not count, nor what changed during a batch that ran a command, a skill, a subagent or an MCP tool (the index is read again after one), and a fork hears what its parent learned after their parting.
- **The mode belongs to the dawg** (the lead, 2026-12-14). `session.setMode` on a chat writes the record and reaches every chat open here; one open in another process takes it at its next turn. A hook cannot change it. A plan answered with a mode named sets the dawg's; a yes with none only ends plan mode. Model and effort stay a chat's own; one the person changed in the record since the chat last took it wins when it opens. A model the server does not offer is the main model, said once.
- **Memory** is the dawg's, whatever `autoMemoryEnabled` says. `MEMORY.md` is read without following a link, at most 1 MB of it, as an editor would: UTF-16 as such, a NUL dropped and a byte that is no UTF-8 replaced, so a stray byte loses nothing else. One that is there but no text (a link, a folder, no permission, mostly bytes) is shown to the dawg as unreadable, never as empty, and the person is told when the chat opens and by `/memory`.
- **A dawg reads no memory but its own.** Its subagents keep no memory: an agent file's `memory` scope is not loaded in a chat, so the person's `agent-memory/` folders, shared with coding sessions, are neither read nor written. The log is `memory/log/<local date>.md`, each entry `# HH:MM <title>` and the summary, appended in one write.
- **The home** is no protected place to a chat of its dawg and the subagents it starts (`PermissionState.ownDirectories`), only while it is itself under the real data root: inside it only the names below it count (`.git`, `.dawg`...), as in a worktree. To any other session, coding ones included, it is in a `.dawg` folder and asks. The record, the chats and (but for the memory rules) the memory are protected to all.
- **Tools.** The list only takes away. Read, Write and Edit always stay; `Skill` follows the list of skills; without Bash a skill's commands do not run. A dawg's subagents get no tool, skill or MCP server it has not, and none of the person's instruction files. The person's `CLAUDE.md` files are left out; a repository's in the home loads as its files are read.
- **Everything is in the dawg's folder**: plans, tool results, subagents, checkpoints. Durable tasks are off in a chat; milestone 15 makes `durable: true` there ask for a job. A dawg's home is no project: nothing is filed for it under `projects/`.
- **The roster** shows "working" with the call in words ("Reading notes.md") and "needs-you" worded to follow "Needs you: " ("run a command"), at each step and never per token. A chat that still waits after a relaunch is read from its `runtime.json`.
- **Deleting** a dawg is refused while another process has a chat with it open: the store takes every chat's lock first, so `dawg dawgs rm` refuses too.
- `/clear` and a rewind of the main chat make the new chat the main one. A chat has no `/init`, `/output-style` or `/statusline`; `/resume` and `/memory` are its dawg's.

Left:

- The roster does not show what a chat open in another process is doing.
- Until confinement a chat has a coding session's powers in its home, the person's settings files and their rules. "Always allow" saves to the home's `.dawg/settings.local.json`; milestone 3 moves rules to the record.
- Some notes the engine writes call the app "dawg" (a scheduled turn's, a workflow's); in a chat that reads as the dawg.
- `dawg dawgs --help` (milestone 1's) needs a line for `chat`.

#### Milestone 3: confinement

Built 2026-12-14. Engine `dawgs/confinement.ts`, the one place that says what a dawg can touch, with `grants.ts`, `settings.ts`, `confined-session.ts` and `confined-files.ts` beside it, `permissions/confined.ts` and `mcp/as-data.ts`; protocol `dawg-grants.ts` (`dawg.grant`, `dawg.revoke`, `grants` on `dawg.get`); `dawg dawgs grant` and `revoke`.

What it settled:

- **One place, read often.** A chat's `DawgRole` holds its dawg's `Confinement`, made from the record when a turn starts, at once when this engine changes the record, and within a quarter of a second when another process does (`dawg dawgs revoke`): while a chat of a dawg is open, its record's stamp is looked at four times a second. The chat's subagents at any depth, forks, workflows' agents, background commands, monitors and skills' commands ask the same one.
- **Commands.** Writes: the home, its memory folder but its work log (`memory/log/`), a temp folder of the dawg's own inside the sandbox's (no other session's commands read it), granted folders. Reads are closed for `/Users`, `/Volumes`, the person's home, the data root, the sandbox's shared temp folder and the person's own temp folders (`/var/folders/…`), and open again for the home, memory, the session's own output, granted folders, `TOOLCHAIN_FOLDERS` and xcrun's cache, with `TOOLCHAIN_SECRETS` closed inside them. HOME is the dawg's home, and a command gets only the variables in `PASSED_VARIABLES` (and `LC_*`), with the toolchains of the person's home found where they are: `env -i` ends the engine's environment before the sandbox starts. The Keychain's services are closed to it (a `deny mach-lookup` last in the profile): `security find-generic-password` fails at once, with no prompt. Protected names stay read-only in every folder, but in its home a repository's own `.git/config` and `.git/hooks` are its to write, so `git init` and `git clone` work there: nothing outside its sandbox runs git in its folders. A path a held command names in the data root is refused; the sandbox decides the rest.
- **File tools.** Reading outside the dawg's folders asks in every mode that asks and no rule opens it, the person's or the record's; auto mode's check is not asked. The refused folders are compared as the Mac's disks compare names, `/System/Volumes/Data/…` as the path it names. Everything a dawg's file tools read and write goes through a process its sandbox holds (`confined-files.ts`, `sandbox/inside.ts`), so a folder its own command swaps for a link meanwhile leads nothing out: reads by `/bin/cat` (32 MB at most), Grep's ripgrep, Glob's listing by a small program. Writes in its home or a granted folder have the rules its commands have; a protected name, or a file elsewhere, the person said yes to is written with that one real path open, found by following links one at a time and refused if one is in a folder its commands write. Its work log is read-only to it. Glob, Grep and `@` mentions leave out what is outside its folders.
- **Rules and settings.** The settings files in the home give only ask and deny rules. Their allow rules, mode, folders, `env` and `sandbox`, and the person's own sandbox allow lists, switches and extra folders, are set aside and said when a chat opens. `/add-dir` gives a chat nothing: a folder is a grant. "Always allow" saves to the record's `rules.allow`, and every chat open here has it at once.
- **Text from outside.** WebFetch, WebSearch, MCP results, `ToolSearch` and a subagent's answer mark the turn; so do a command's output (and a monitor's lines) while the dawg has a granted host, and any tool's read of what the session saved (a tool's result kept whole), by where the path leads. A command that does more than read then asks while the dawg has a granted host, and an MCP tool its server does not mark read-only asks; auto mode's check may answer, told why. A turn carried on after a restart counts as marked.
- **Grants.** Beside what the spec refuses: a whole disk, anything inside a refused place, and the folders in `CREDENTIAL_FOLDERS` (`~/.cargo`, `~/.gem`, `~/.m2` and the like). A host is a name of two parts or more, or `*.name`, never an address or a name only a private network gives (`.local`, `.internal`, `.lan`...); it is also a `WebFetch(domain:…)` allow rule. An MCP server is one in the person's `~/.dawg/mcp.json`; plugins' servers are not offered. `revoke --folder --write` takes back writing alone.
- **MCP.** A chat reaches its granted servers through `ToolSearch`, `CallMcpTool` and the resource tools, in the start when it is made with a server granted: their schemas never change, so the start keeps its bytes. A server granted later reaches a chat at its next start; one taken back stops at the next call. Forks see the same servers; a typed subagent, none.
- **MCP results are data** in every session: one labelled wrapper whose tag ends in a marker made for that result (`<mcp-result-1a2b…>`), which the label names, so nothing the server wrote can close it; a `<` that would begin either name is written `&lt;` as well. Images follow the text. The card and a saved result are as the server wrote them. MCP resources are wrapped the same way (`<mcp-resource-…>`).
- **Coding sessions** decide as before: a table of 738 calls (`permissions/__fixtures__/coding-calls.ts`) is decided exactly as the commit this milestone started from decided it.

The review (2026-12-15) found ways out; each is closed and kept as a test (`dawgs/confinement.review.test.ts`, `dawgs/confined-files.test.ts`) that fails without its fix. Its principle: nothing runs, and nothing is read or written, outside the sandbox in a dawg's folders. Every place the engine does so for a chat and what it starts:

| Where                                                                                    | In a dawg's chat                                                                                                                                           |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bash, background commands, monitors, a skill's `!` commands                              | In its sandbox; refused where it cannot run. Allowlisted variables, HOME its home, the Keychain closed                                                     |
| Command hooks (the person's, plugins', an agent file's)                                  | In its sandbox, with the person's HOME. Only stricter: an allow, `updatedInput`, `updatedPermissions` or accepted form counts for nothing                  |
| Read (text, images, notebooks), and what Edit, Write and NotebookEdit read first         | In its sandbox (`/bin/cat`)                                                                                                                                |
| Write, Edit, NotebookEdit, the folders they make                                         | In its sandbox: its folders with its commands' rules; an allowed protected name or file elsewhere with that one real path open                             |
| Grep                                                                                     | ripgrep in its sandbox                                                                                                                                     |
| Glob                                                                                     | Listed by a small program in its sandbox; matched in the engine                                                                                            |
| `@` mentions, files kept after shortening, files a skill refers to, nested `CLAUDE.md`   | Read in its sandbox; a `CLAUDE.md`'s imports are not expanded                                                                                              |
| The shell's working-folder report after a command                                        | Read in its sandbox                                                                                                                                        |
| Git: the context's branch, status and log; a subagent's worktree                         | Off                                                                                                                                                        |
| Language servers, the preview, the status line, a pull request's status                  | Off                                                                                                                                                        |
| File checkpoints (copies before a change, put back by a rewind)                          | Off: a rewind takes back the conversation, not files                                                                                                       |
| Saved workflows, a workflow's script file                                                | Only the person's saved workflows and a script written in the call; none from its folders or a file                                                        |
| MCP servers                                                                              | The person's own, granted ones, run as the person outside its sandbox, started in the person's home folder; their results are data and mark the turn       |
| An editor's files and terminal (ACP)                                                     | Off: a dawg's chat is not opened in an editor                                                                                                              |
| File watchers (FileChanged hooks)                                                        | Watch only; the hook they start runs in its sandbox                                                                                                        |
| dawg-code's own files: the record, `chat.json`, transcripts, saved results, the work log | Written and read by the engine in the data root, where its commands write nothing; the home's settings files are protected names its commands cannot write |

Left:

- A process a command detaches (`setsid` and a second `fork`) is not stopped when a grant is taken back; it keeps the folders it had until it ends, though it reaches no host from then.
- Read reads 32 MB of a file at most in a dawg's chat; a larger one is read in parts by a command.
- A file's existence and size are still looked at by the engine before the sandbox reads it (`stat`), and a dawg's subagents' foreground commands run on after a grant is taken back until they end.
- In a dawg's chat a hook runs in its sandbox with the person's HOME, so `~/bin/guard.sh` names the person's file, which the sandbox cannot read: such a hook fails, as does one that writes `CLAUDE_ENV_FILE`. (Before the second review HOME was the dawg's home there, so `~` named a file the dawg wrote, and that script answered.) A hook's yes approves nothing in a dawg's chat; its no still counts.
- `dawg dawgs show` (milestone 1's) does not list the grants yet; `dawg dawgs grant <handle>` does.

#### Milestone 4: the tab

Built 2026-12-14, from the approved mockup, on the mock engine and then the real one (`e2e/dawgs-real.spec.ts`, with the scripted model: made, talked to, quit, started again, found with its role and conversation; deleted while another process holds its chat, and after). Desktop `renderer/dawgs/` and `state/dawgs.ts`, `state/dawg-actions.ts`; protocol `dawg-tab.ts` (`dawg.settings`, `dawg.setSettings`, `dawg.setPicture`, `dawg.picture`); engine `dawgs/shared-settings.ts`, `dawgs/png.ts`; main `dawg-trash.ts`.

What it settled:

- **One window, two sides.** `Layout.view` is `"dawgs"` while the Dawgs side shows, and Settings remembers which side to go back to. The place on that side (All dawgs, New dawg, or a dawg with its view and chat) is saved with the window's state as an optional `dawgs` field. A chat is shown through that place, never through `selectedSessionId`: chats are not in the sidebar, the palette's session list, the Dock badge or the notifications, and a coding session never shows on the Dawgs side. The panes, the palette's commands and the menus follow whichever session is shown.
- **The roster is watched from the moment the window connects**, so the switch counts who needs the person from either side. Nothing else is read until it is looked at: a chat is opened when its Chat view shows, About reads the instructions when it shows, and a picture of the person's own is read when a dawg that has one is drawn.
- **The order** keeps the ids of dawgs that are gone where they were, so one put back from the Trash comes back to its place. It is the person's, in `dawgs/settings.json` beside the dawgs (version 1; read with a size limit and a schema; fields it does not know kept; a broken or newer file is left alone, said, and not written over). A dawg it does not name comes after, in the order made. It changes by dragging, or by Move up and Move down in a row's menu, which say where the row went. Another window's order change shows at its next connect: there is no event for it.
- **Pictures.** The eight heads are one component, drawn from paths at every size; `DAWG_DRAWINGS` names them, and `mark` (milestone 1's) is drawn as the Bulldog. Each starting role brings its drawing, its colour unless another dawg has it (then the least used), and the first of its names that is free. A picture of the person's own is a PNG or JPEG, never SVG, at most 8,192 pixels on a side as its header says before anything decodes it: the window crops it square and draws it again at 256 by 256 as PNG; the engine takes only what the canvas writes (8-bit RGB or RGBA, no palette, every row's filter checked) and keeps it as `picture.png`. The original is never kept. A picture that cannot be read, or shown, is the app's drawing instead, and is asked for again after a reconnect.
- **Tools are shown as five groups** (Read files, Write files, Run commands, Search the web, Open sites), in one table with a test that every engine tool is in a group or left out on purpose. Read files and Write files are always on, since milestone 2 keeps a dawg's file tools for its notes.
- **Saving** sends only what changed on this page, so a change made elsewhere meanwhile stays. A refusal names its field (`data.field` on the error) and stands under that field in the engine's words, with what was typed kept.
- **Deleting** asks, says what goes, and the engine hands the folder to the app, which moves it to the Trash through main, asked by the dawg's id, never a path (`<data root>/trash` stands in only in the end-to-end tests and on the mock engine). When the Trash cannot take it, nothing is deleted, the window says so and offers "Delete for good" behind a question of its own, which removes it as the command line does. When main's answer is late, the engine looks for the folder to go before saying either, and when the window's own request has no answer, it looks at the dawg before saying anything. The command line deletes as before.
- **Nothing of the app's runs in a dawg's folder** (confinement review). A dawg may write `.git` in its home, and git runs what a repository's config names (`core.fsmonitor`, drivers, filters) as whoever runs it. So main decides by the path (`main/dawg-folders.ts`, inside `<data root>/dawgs` through links) and runs no git there: the Files pane and `@` mentions list the files by reading them, the Changes pane says a dawg's changes come later (milestone 17), worktrees and preview servers are refused, and no shell starts with a dawg's folder as its working folder, by any route (the terminal pane says a dawg's terminal comes later; the palette offers none; main refuses), since many shell prompts run `git status`. The engine gathers no git facts for a dawg's chat, and starts no language servers, pull-request lookups, status line or agent worktrees there.
- **Grants in About**, as the approved design places them: the person's own MCP servers as switches under Skills (listed with `mcp.list`, never started, with a line that a server runs as the person), then "Folders besides its own" (read only or can change, a folder chosen in the system's picker) and "Sites it opens without asking" after the mode. They change with the rest of About and go with Save changes through `dawg.grant` and `dawg.revoke`: only what was changed here, each on its own, a refusal at its section in the engine's words while the others still go. When saving takes one back, the save bar says that the dawg's running commands stop at once. The engine keeps a folder by its real path, so a step it took leaves the edits whatever name it keeps it under.
- **Make a copy** names the dawg it copies (`from`), so the engine copies its role, description, instructions, tools and skills and nothing else, and sends only what the person changed on top.
- **The headline** names or counts paused dawgs when nobody is at work ("Rex is paused. The others are resting."), and leaves them out while others work, as the mockup does.
- **The starting roles' descriptions** are the mockup's words now, in the engine's `words.ts`.
- **A chat open in another process** cannot be opened here: the Chat view says so in the engine's words, with Try again. Deleting is refused meanwhile, and the refusal is shown in the engine's words alone, since they say that nothing was deleted.

Spec lines this changed: the note under Open questions that a picture is the app's mark until the art is drawn (the eight heads are drawn); a row's menu (built: Edit, Make a copy, Pause or Resume, Move up, Move down, Delete; mute and export come with their milestones).

Left:

- The Memory view and "Remembered" lines (5), handoff lines (6), Activity, Jobs and Workspace (13, 15, 17), the Dawgs settings page, and notifications for a dawg that needs the person (13). (Group chats in the roster came with milestone 8.)
- About's places for rules, "May hand work to" and budgets (milestones 3, 6 and 12) are left out; the page has room for them. A dawg's own rules ("always allow") are kept in its record but not shown yet.
- An order change in another window is not pushed to the others.
- A terminal in a dawg's folder waits for a safe way. Its changes are on branches of its copies, which milestone 17's Workspace shows.

#### Milestone 5: memory in the tab

Built 2026-12-15, from the approved mockup. Engine `dawgs/memory-notes.ts`, `memory-changes.ts`, `memory-book.ts`; protocol `dawg-memory.ts` (`dawg.memory`, `.read`, `.write`, `.undo`, `dawg.about`, `dawg.setAbout`; `memory.changed` in a chat, `dawg.memoryChanged` to the roster's watchers); desktop `renderer/dawgs/MemoryView.tsx`, `RememberedLine.tsx`, `state/dawg-memory.ts`; `e2e/dawgs-memory.spec.ts` on the real engine.

What it settled:

- **A note** is a file directly in `memory/` whose name can be shown: `MEMORY.md` and the topic files, the first 100 by name, the index first. The log, other folders and hidden files are not notes. What dawg-code knows is those 100 and no more (second review): a note no longer among them was removed, or was pushed past them by others ("… is past the first 100 notes", with nothing to undo while it is there), and is not compared on; what it was then is kept for the newest 100 such notes (third review), and for older ones is read back from the change that pushed it out, with its text where that change kept it, so one rewritten there and brought back is a change an undo can take back. `notes.json` stays as small as the limits. A look stops at 2 seconds or 8 MB actually read (a sparse file reads little), and what it did not reach keeps the state it had, so the next look finds what changed there; a folder it cannot read is no look at all.
- **A look never takes a change silently** (review). Every look compares the folder with what dawg-code last knew of it, kept on disk beside the changes (`notes.json`), and keeps every difference: after each batch in which a tool ran, at the start of each turn, at the end of one that did not complete, before the person's edits and undos, and when the Memory view lists the notes while no chat of the dawg is at work (a look made by no chat credits the one chat whose background work ran since its last look, when no other works). So what a background command or subagent wrote after its batch, what a crash left between a batch and its look, and what the person's editor wrote are all kept.
- **Where a change was made** (review). It is a chat's when that chat's own calls wrote the note (Write, Edit), or when no other chat of the dawg is at work (a turn, or background work) and the chat was: in the batch, or, at the start of a turn, with background work that ran since its last look. Otherwise it was made outside a chat (`outside`), as is every difference an engine finds the first time it looks at a dawg.
- **The line.** When one line of the index was added, changed or removed, and nothing else (a heading counts as a line, second review), the line is that line without its list mark or date, and a line replaced keeps the one before (`was`); otherwise the note is named ("release-notes.md changed", "… is new", "… was removed"). `about` says which, so the view puts a verb only before a line.
- **Kept** in `<id>/memory-changes/`: one record per change (`<time>-<id>.json`, checked against its schema before it is written), the exact bytes before it of every note it changed in one file (`<id>.before`), and `notes.json`; each written whole and renamed into place, so two processes need no lock. The last 200. A change keeps at most 64 KB of text in all, the shortest first; one whose text before was known only by its digest says it cannot be undone. The folder is a protected path to every session, the person's alone, and closed to sandboxed commands.
- **Many notes at once** (review): a look keeps at most three changes for each place; past that, the index apart, every note it found changed is one change of at most 100 ("37 notes changed", `notes`), undone together; an undo puts back each note whose text was kept, says which it leaves as they are (`undoLeaves`), and its button says "Undo what was kept". So a flood of notes pushes out no older change, and is saved in a few writes.
- **Undo** undoes the last of a change's chain, so the same request undoes and puts back; it names the state the person saw (`undone`), and is refused when that is not the state now, so a second click or a second window never puts back what one undid. Every note must still be what the change left, and its kept bytes must match their digest. An undo is a change by the person that names what it undid; the view and the chat show the first change once, undone or not. A change that added a note is undone by removing it. A chat open here hears at once; one opened later is told as it opens (`told` in `chat.json`).
- **Edits** are written only over the version the person opened (a digest; `none` for no note), and kept as the bytes written, with the stamp of the file written taken before it is renamed into place; a page saved unchanged writes nothing; a note holds 256 KB in the view, About you 8 KB. An `ABOUT.md` longer than that is shown by its first 8 KB, with a word, so the person shortens it there. Editing `ABOUT.md` is not a change of any dawg's.
- **What the person sees** (review): what hides or reorders text in a note is written out as cards write it, in the view and the "Remembered" line, and a page that holds any says so. The editor holds the text as it is, so Save never writes the escapes into the person's words (second review). The "Remembered" line says what happened in plain words (third review): "Remembered", "Forgot", "Changed … to …", or "Memory:" for a whole note, and what an undo made of it. A dawg's own Write or Edit of the note it remembered is not drawn as a card of its own when the line is a whole change that added one line and the call wrote that very note, by its path: the "Remembered" line stands for it, and "Show the change" opens it, written out too.
- **The note to tidy** comes at a turn's start when the index is at 90% of either limit, once per chat, then again only when it has grown past what was told; one under the limit starts this over.
- **The roster** tells `dawg.memoryChanged` from its once-a-second look, which now stamps the changes folder, the memory folder and the index, so another process's changes reach an open Memory view too.

Left:

- A note written by a chat's command while no other chat of the dawg works here is the chat's, though another process or the person's editor may have written it meanwhile. One a chat's command writes while another chat works is from outside, though it was the chat's.
- Notes in folders inside `memory/`, and past the first 100, are not kept as changes. A note that comes back among the first 100 is said to be new.
- After a relaunch, the Memory view may say "In a chat" for a change made in the main chat until that chat is opened.
- Another window hears nothing of an edit to About you until it reads it again.
- `dawg dawgs chat` in a terminal does not print the "Remembered" line; the change is kept and shown in the app all the same.

#### Milestone 6: handoffs that wait

Built 2026-12-15. Engine `dawgs/handoffs.ts` (`DawgSend`, the chain, the card), `team.ts` (the teammates in the prompt, `DawgList`), `line.ts`, and `DawgChats.openRun`; protocol `dawg-handoffs.ts`; desktop `transcript/HandoffRow.tsx`, `cards/HandoffGrantCard.tsx`, `dawgs/HandoffGrants.tsx`, `settings/DawgsPage.tsx`; `dawg dawgs grant --dawg`.

What it settled:

- **Fields, no methods.** `turn.started.dawgRun` (`{cause, from}`; all four causes are named now, since one added later would break older clients, and only `handoff` is sent), `SubagentInfo.dawg`, `PermissionRequest.askedBy` and `.dawgGrant`, `DawgSettings.hopsPerChain`, a handoff grant (`dawg.grant` with `{kind: "dawg", dawgId}` or `"all"`) and `DawgGrants.dawgs`. A handoff is listed among the sender's subagents as `handoff-N`; `session.replay` reads its run and `subagent.stop` stops it. Pictures are not sent: a client has them from the roster.
- **A run** is a session in the teammate's `runs/` (meta `dawg: {id, kind: "run"}`), opened as the teammate is, prompt, tools, mode, rules, confinement and memory, with nothing of the sender's. The handoff holds it: it is never in the engine's open sessions, so no connection resumes, forks or deletes it. Its first turn has a note of dawg-code's naming the sender before the sender's words, and begins as holding text from outside (milestone 3's rule for network commands and writing MCP tools). Auto mode's check never reads the run's prompt as the person's; it reads the person's messages of the chat that started the chain, as a subagent's check does.
- **Asks.** A run's permission requests and its MCP servers' requests for input, its subagents' too, are raised in the chat that started the chain under the teammate's name. Nothing is raised in the run itself; questions and plans are not raised (the tool is told nobody can answer, and the teammate puts what it needs in its answer). One unanswered after the wait limit (60 minutes, or the teammate's `budgets.askWaitMinutes`, at most a week) is refused and the run goes on.
- **The card** is raised by `DawgSend` itself, outside the permission check, so no rule, hook, mode or auto mode's check sees it. "Always" writes `grants.dawgs` in the sender's record and nothing else; rules in the answer are ignored. The sender's own tool call is judged as `Agent`'s is: only a deny or ask rule naming `DawgSend` touches it. In plan mode nothing is handed over, and in `dontAsk` no card is raised (it has no wait limit and would hold the turn): a teammate with no grant is refused in words.
- **A chain** is one turn of a chat and everything it sets off. A turn the engine starts by itself (background work ending, a scheduled prompt, a monitor's lines) begins a chain of its own. Its hops are the Dawgs settings' (or the origin dawg's `budgets.hopsPerChain`), at most 4; no dawg is in it twice, the one that started it included, so a dawg handed more than one part gets them in one message; at most eight handoffs, or `budgets.handoffsPerChain`. Each call's checks and card come one at a time in the order of the calls, so the first are handed over at a limit and the person sees one card at a time; the runs then go side by side where the model has seats, the sender lending its own.
- **In line.** Handoffs to one teammate run one at a time in this engine, in order; one still in line at the wait limit returns to its sender. A paused teammate refuses, at the call and again when its turn comes.
- **The prompt.** The teammates come after the dawg's instructions and `ABOUT.md`, only when there are others: each one's handle, name, role and description, and "You may hand it work" or "The person is asked first"; a dawg whose tools leave out `DawgSend` is told it cannot hand work. `DawgList` gives the same with each one's state. `DawgList` and `DawgSend` are a sixth tool group, "Hand out work", which the record's list may leave out.
- **Remembered.** The teammate's work log gets an entry (who asked, the message quoted line by line, how it ended); its chats get one note at their next turn, a new chat included, naming the log.
- **Review (2026-12-15).** Each finding is kept as a test (`dawgs/handoffs.review.test.ts`, `cli/handoffs-render.test.ts`, the desktop card's):
  - A run's prompt is read for nothing it names: an `@server:` mention in a sender's message had the teammate read an MCP resource past its deny rules, as the person's. Only the person's own prompts are read so, and a monitor's lines are not either.
  - A teammate's ask says it is the teammate's, in the terminal and in the Notification hook's words; each dawg is named with its handle (`DawgLabel.handle`), since names repeat; what hides or reorders text in what was asked is written out on the card, in the row, the Tasks pane and the work log; UserPromptSubmit hooks get `dawg_run` for a run's prompt.
  - A handoff whose run cannot start its turn (a hook refused the message, the teammate was deleted) ends as failed, in words.
  - Chains that cross no longer wait for each other: a run at work holds its dawg's line, and a handoff whose wait would close a circle of lines is refused at once.
  - `DawgList` gives each teammate's state, never the line of what it is doing.
  - The first-handoff card brought back after a restart is answered as itself; a teammate's ask is never brought back, its run being gone.
- **Second look (2026-12-15),** kept in the same tests:
  - Only words the person wrote are read for what they mention: a prompt a client sent, or a `/loop` run whose prompt is exactly the one the person gave. Never a prompt the model scheduled with `CronCreate` (durable ones too), a self-paced loop's prompt once `ScheduleWakeup` wrote it, a bare `/loop`'s `loop.md` (the project's file, its first turn too), a wake, a monitor's lines or a run. **This changes coding sessions** for those prompts, and only those. The engine marks a task the person's when `/loop` makes it with a prompt, and unmarks a self-paced loop when its prompt changes; nothing of it is in the protocol, and a task without the mark is the model's (last check).
  - A card brought back after a restart is taken only by the chat's own call of its id, from the same sender to the same teammate; one its call does not take goes, granting nothing.
  - A run's first-handoff card waits no longer than its other asks, and is refused while the chat that started the chain is in `dontAsk`.
  - A run waiting in two lines at once is an edge of each: a circle through either is seen.
  - "Show work" writes out what hides text in the sender's words.
- **With making a dawg by asking (2026-12-15).** Asking merged first, so its `PermissionRequest.dawg` is the dawg proposed; the teammate who asks is `askedBy`, and handoffs' card type is `DawgHandoffAsk`. A teammate's run is not offered `DawgCreate` or `DawgEdit`, as it raises no questions or plans: it puts a suggestion in its answer, for the sender's chat to suggest if it agrees. A call that comes anyway is refused in words and raises no card (last check). The roster names a teammate's ask by the teammate before anything else the request carries.
- **In the app.** The row and the card as the mockup shows them; "Show work" opens the run in the subagent panel, its first turn drawn as the sender's message; the Tasks pane's "Handed to teammates"; the roster's "Working for Rex", "Waiting for Scout" and "Needs you: hand work to Moose"; About's "May hand work to" (given at once, as the mode is); Settings → Dawgs with the hop limit and the sandbox's honest line.

Left:

- The line, the runs and the roster's lines are per engine: a `dawg` in a terminal and the app do not see each other's runs.
- A chat's note about runs comes from what this engine ran: after a restart only the work log has it.
- After a restart a handoff that was at work shows stopped; its run stays in its folder. Run transcripts are kept for the last 200 runs or 90 days (milestone 12).
- Auto mode's check is not given the sender's message as another dawg's words beside the person's; it only never counts as theirs.
- A grant taken back does not stop a handoff already made.
- Settings → Dawgs has the hop limit; the limit of handoffs in a chain is the record's budget alone.

#### Milestone 7: group chats

Built 2026-12-15, in the engine, the protocol and the mock engine. Engine `dawgs/` (`groups.ts`, `group-chat.ts`, `group-member.ts`, `group-store.ts`, `group-state.ts`, `group-host.ts`) and `DawgChats.openMember`; protocol `dawg-groups.ts`, `dawg-group-fields.ts` and `dawg-group-rounds.ts`; the mock engine's `dawg-groups.ts`. `dawg dawgs` gains nothing: its group chats are milestone 19's.

What it settled:

- **A session to clients, a loop of its own inside.** `GroupChat` is no `SessionRuntime`: it keeps the conversation's transcript (the person's messages as prompts, each member's as an assistant record with `dawg`), its log, `seq`, status and asks, and the host sends it a group chat's session methods; the others are refused in words. A message while the rounds run is `SessionBusy`, as in any session. Continue is a turn of its own (`turn.started.group.continued`, its prompt dawg-code's word).
- **Who speaks** is the protocol's (`dawg-group-rounds.ts`), so the mock engine plays by it. Where the spec is silent: the lead's closing turn is a round and a turn of the limits, and names in it bring teammates in as any member's do; a pass, or an empty answer, is a turn that names nobody; a paused member, or one whose record cannot be read, is passed over and is no turn; a member's `@all` brings in every other member; Continue applies the same limits again from where they stopped, a round cut short at the turns limit counting as the first.
- **Member sessions** are in the member's `chats/` (meta `dawg: {id, kind: "member"}`), opened for each turn and closed after it, never by a connection and never listed. `rounds.json` keeps each member's session and the lines it has seen. A member added later starts from the group's note and the last 12 lines. A teammate's line reaches a member quoted line by line, written out and labelled as its words, not the person's; one line gives at most 16,000 characters, a turn's message 64,000, the oldest lines left out first. A member's turn holds text from outside when a teammate's line is in it.
- **Asks** are raised in the member's own session, which asks as a chat does, and raised again in the group chat under its name: permission requests and cards with `askedBy`, questions and plans with the new `askedBy`, an MCP server's request for input with `agent`. A member is offered `DawgCreate` and `DawgEdit` as a chat is; its suggestion is the group chat's card. Its handoffs are a chat's: one hop, a chain per turn, the grant card in the group chat.
- **Fields beyond the spec's table**: `SubagentInfo.member` (each member's turn: the working line, "Show work", stopping one member with `subagent.stop`), `turn.finished.group` (how the rounds ended and where they paused), `DawgMemoryChange.group`, and the group chats in `dawg.watch`'s answer. `message.started.dawg` names the member session and the turn's `agentId`.
- **Changes by the person.** Members, lead and limits are read at each step; a change of members or of the lead while the rounds run is refused. A dawg deleted is no longer a member; its messages stay under its name. A group chat with fewer than two members refuses a message. Deleting a group chat deletes its transcript and its members' sessions in it.
- **The app** ignored the group chats' roster events until milestone 8, which draws them and gives the six methods their paths from the window.
- **Review (2026-12-15).** None of the four attacks worked. What it found is fixed, each with a test that fails without it (`groups.test.ts`, `groups.security.test.ts`, the protocol's `dawg-group-rounds.test.ts`):
  - The lead's closing turn is owed once: a pass, a stop, a failure or a pause at it no longer brings it back every round until a limit.
  - A member's group's note counts as given only once a turn has started with it: a first turn that never starts (Stop, a hook's refusal) no longer leaves it without the members and the rules.
  - Deleting a group chat deletes its members' sessions, and a member taken out of one loses its session there at once; one another process holds stays.
  - `@` names count in what a message shows only: not in an indented code block, an HTML comment or a tag, nor one a character that does not show cuts short. Second look: nor in a link's or an image's destination or title, an image's text or a reference definition, which the app's Markdown does not show; and a name ends where its handle does, so a letter or a mark of any script after it makes another word.
  - The group chat's status and roster lines say what a member does in the roster's words, never its command or path; an MCP server's request for input raised by a member's subagent names the member, and one raised by a teammate's run the member handed work to keeps the teammate's name (second look).
  - Read-only counts the members whose dawgs are there, whoever deleted the others.
  - A dawg's subagents are judged by auto mode's check against the person's words where they are: the group chat's for a member session, the chain's chat for a teammate's run (milestone 6's gap too).

Left:

- A group chat is open in one process at a time; what another process's rounds are doing is not shown here.
- After a restart a member's turn that was at work shows stopped, and its asks are not brought back.
- What the person's message mentions (`@file`) is not read: members get its words, and read files themselves.
- Whether the catalog's models pass with one word and name teammates with `@` reliably enough: milestone 20's evals have a task for each, and their scores wait for the reference Mac.

#### Milestone 8: group chats in the tab

Built 2026-12-16, from the approved mockup, on the mock engine and then the real one (`e2e/dawgs-groups.spec.ts` dark and light, `e2e/dawgs-groups-real.spec.ts` with the scripted model). Desktop `state/dawg-groups.ts`, `dawgs/` (`GroupRows.tsx`, `NewMenu.tsx`, `NewGroup.tsx`, `GroupPage.tsx`, `GroupPictures.tsx`, `group-words.ts`), `transcript/GroupMessage.tsx`, `composer/PeopleMenu.tsx`, `cards/AskedBy.tsx`; protocol `DawgGroup.asking`.

What it settled:

- **The roster.** Group chats are a section above the dawgs, in the order they were made (no dragging), each with up to three members' pictures, the group chat's mark, its name and one line: the members' names at rest, the engine's line while it works or needs the person, "Paused after 3 rounds", or that one member is left. The switch counts group chats that need the person, a dawg's ask in one once. The sidebar's New is a menu, New dawg or New group chat; the second says so until there are two dawgs. "Import a dawg…" stays on New dawg and in the palette, which also lists each group chat and "New group chat…".
- **New group chat** takes a name, the dawgs (the first picked leads; "Make lead" on another), who answers when nobody is named, and the rounds before a pause (1 to 12). The member turns' limit is the engine's default; the app neither shows nor sets it.
- **The page.** Its head has the members' pictures, the lead first (and named to VoiceOver), the name and one line, and a menu with the members (Make lead, Take out), Add, who answers, the rounds and Delete, each change sent at once (`dawg.group.update`). Its conversation is opened when it shows (`dawg.group.open`) and is the session area of a chat: the person's messages as anywhere, each member's message under its picture and name with "Lead" or its role, its turn as one line while it works ("Scout: Reading notes.md") and a small line for a pass, a member passed over, stopped or failed. No turn summary under rounds that called no model. A member's message is a model's words: what hides or reorders text is written out (`visibleDawgText`, emoji whole) and Markdown renders no markup of its own.
- **Pause and Continue.** Where the rounds paused, a line says which limit; Continue is on it only while that pause is the one the group chat waits at (its last turn, none running, not read-only), and only the person presses it. The turn it starts is drawn as "You chose Continue". A member that named `@you` leaves "Scout handed it to you".
- **`@` in the composer** offers the members by name and handle, the lead marked "Leads here", and Everyone (`@all`), with a line on what `@you` means; choosing writes the handle. No files are searched. Names count as the engine counts them, and the composer marks nothing. A group chat's composer has no images, model, effort or context meter: a group chat calls no model, and the engine takes words only. (The mockup showed the coding composer's pickers there.)
- **A message while the rounds run** waits in line where queued messages show, the rounds are stopped (`session.interrupt`), and it goes when the turn ends, however it ends. Stop pressed by the person holds what is in line, as in a session.
- **"Show work"** is on a member's message only when its turn made calls (`SubagentInfo.toolUses`), and opens its member session in the subagent panel, read-only, with no message field: "Scout's work in Release 0.9", "Back to the group chat". Its turn's prompt is drawn as what was said in the group chat, never as typed.
- **A member's cards** are the existing ones, with "Asked by Scout (@scout)" and its picture on a question and a plan too (milestone 7's `askedBy`); VoiceOver hears the member's name.
- **Whose ask it is.** `DawgGroup.asking` (optional, protocol and engine) names the dawg whose ask a group chat waits on, a teammate's run's included; that dawg's row, its card and the palette open the group chat, while a view asked for by name (Edit, a tab) stays the dawg's. A form an MCP server of a teammate's run raised names no id, so there it is null.
- **Read-only** with fewer than two members: the composer's place says so, and how to talk in it again.
- **Window state** keeps a group chat's page (`SavedDawgs.groupId`, optional, so an older file reads); its conversation is opened again when it shows. Its unsent words are kept as a chat's. The panes treat its conversation as a dawg's chat: no git and no shell in its folder.
- `dawg.group.list` is not sent by the window: the group chats come with `dawg.watch`, as the dawgs do.
- **The mock engine** keeps a member session per group chat (its turn reads a note, then answers) for Show work, leaves its group chat at rest on Stop, and takes a deleted dawg out of its group chats.

Left:

- `@` names in a member's message are not coloured by member, as the mockup does.
- Group chats cannot be renamed or reordered in the app; the engine can rename one.
- The panes beside a group chat say what they say for a dawg's chat, naming the group chat.
- A message typed while a member's card waits answers that card, as in a chat.

#### Milestone 9: making a dawg by asking

Built 2026-12-15. Engine `dawgs/` (`proposals.ts`, `proposal-grants.ts`, `transfer.ts`); protocol `dawg-proposals.ts` (`PermissionRequest.dawg` and `.dawgEdit`, the answers' shapes, `visibleDawgText`) and `dawg-transfer.ts` (`dawg.export`, `dawg.importPreview`); `dawg dawgs export` and `import`; desktop `renderer/dawgs/Proposal.tsx` and `ImportDawg.tsx`.

What it settled:

- **The card is the tool's own.** `DawgCreate` and `DawgEdit` ask no permission of the ordinary kind: each raises its own request through `SessionServices.askThePerson`, which only a dawg's chat has. So no rule, hook, mode, auto mode's check or "always" is asked about the card at all, and the same call from a subagent, a fork, a workflow's step or a coding session suggests nothing; neither does an MCP tool of that name. A deny rule on the tool's name still refuses it, and so may a PreToolUse hook; in a dawg's chat hooks only make things stricter (`stricterOnly`, milestone 3), so none says yes or changes what is suggested. In `dontAsk` mode nothing is suggested. After a restart the tool takes its own card back.
- **Offered in every chat**, whatever its `tools` list says: they only suggest.
- **Written out, and kept so.** The engine sends every text written out (`visibleDawgText`: as `visibleText`, but an emoji is kept whole, and a line's tabs and breaks are written out too), `writtenOut` names those fields, and the app writes out what is typed as it is typed. A yes without `updatedInput` takes the card as shown, with no grant ticked. Answered instructions may hold no character that hides text, though `dawg.create`'s may: a card never sends one.
- **Checked twice.** The host checks a yes in `permission.respond` as `dawg.create` checks its fields, and the 24: a refusal is `InvalidParams` with `data.field`, and the card stays open. The tool checks again before it writes, and the store once more under its lock. The card's `problems` say up front what would be refused (a taken handle, a field too long).
- **Grants asked for** are a folder (read, or read and write), a host or an MCP server, each with a reason: confinement's kinds. A teammate is not, until handoffs (milestone 6). Only ticked boxes among those asked for count, and each is given as `dawg.grant` gives one (`giveGrant`, with its checks), so a new dawg has nothing granted but what was ticked. A folder box names exactly the folder granted (review): one asked for by a path that is not whole, holds `.` or `..`, leads elsewhere through a link, or lies in the data root by either path, cannot be ticked, its reason in the card's `problems` (`grants.N`); it is looked at again at the yes, and a grant that went elsewhere in between is taken back. A ticked box confinement would refuse is refused when the answer comes, with `data.grant` naming its place in the list, and the card stays; one refused later (the folder went meanwhile) is not given, and the result says so.
- **Three waiting** counts one dawg's proposals in this engine's open chats; one in another process is not counted.
- **A change applies from the next chat or compaction,** since a chat keeps the start of its prompt. The roster shows a new name at once. A yes writes only over the text the card showed beside the suggestion (review): a field the person changed since is refused there with its text now (`data.now`), which the card then shows, and the answer says what it was seen beside (`seen`). The store checks it under its lock.
- **Look-alikes** (review): a card writes out the blank Braille pattern, and in a line every space but the plain one, and warns (`warnings`, no refusal) when a suggested name folds to a dawg's name the person has (scripts that look alike, marks and blanks left out). Which letters look Latin is a hand-kept table (Cyrillic, Greek, Armenian, Cherokee, small capitals, IPA), not Unicode's confusables data, whose licence this project does not take. A folder asked for by a path the disk takes for its own but spells otherwise (letter case) is refused at its box as that, not as a link. At the yes, the folder shown goes down to confinement's own look, and no folder may end with more than was ticked for it (second review).
- **No `dawg.import`.** The yes to an import is `dawg.create` with the card's fields, as the person's dawg. An export is `dawg.json` (`v: 1`, `export: "dawg"`, with the handle, name, role, description, a drawing, tools and skills) and `INSTRUCTIONS.md`, written new, 0600 in a 0700 folder: into the folder given when it is missing or empty, else into a new one of the dawg's handle inside it. Never memory, chats, home, grants, rules, budgets, mode, model or a picture of the person's own.
- **Nobody to answer.** The SDK never passes a proposal to `canUseTool`: it is refused at once (milestone 14). A `-p` run ends there, saying so, with the card left waiting in the chat (milestone 15's review; before it, Node ended the run with no word). The terminal chat shows the card whole and takes yes or not now, never "always", with no grant ticked.
- **In the app** "Import a dawg…" is on New dawg and in the palette (the sidebar's New became a menu with group chats, milestone 8), and "Export…" in a row's menu. A message typed while a card waits means not now.
- `dawg dawgs --help` has its line for `chat` (milestone 2's left item).

Spec lines this changed: the protocol's methods (no `dawg.import`), "Export and import" (never memory, chats, home or grants), and milestone 19's row (`export` and `import` are built here).

Left:

- A grant confinement would refuse is found when the person answers, not named in the card's `problems` before: the card shows the boxes as asked, and the app says the refusal under them.
- A run (milestone 12) is offered no `DawgCreate` or `DawgEdit`, as a teammate's run is not: what it would suggest it says in its last message, which is its report's answer.
- In a terminal chat the fields cannot be changed, only answered.

#### Milestone 10: priorities

Built 2026-12-14, in the engine only. Nothing opens a background session yet: the runner of milestone 12 will. How it works is in the engine's `runtime/README.md`, "Background sessions".

- **A session has the priority, not a turn.** `priority` is an option of the engine's `createSession`, `resumeSession` and `forkSession`, fixed while the session is open and not stored. No protocol method or flag sets it. A fork, a rewind or `/clear` of an open background session is background too, unless the opener says otherwise.
- **Where the rule lives.** One gate per server (`model/gate.ts`): per pool of slots, or per address where the slots are not ours. It counts foreground requests from their arrival to their end, side requests included, on whichever server they reach: one a failed helper passes on counts on the main model's. The scheduler orders the line.
- **A stopped reply's slot** is given back only when its stream has ended. On the pinned runtime (b12359), checked with the test model, the server also makes the next request wait until it has let go of the slot. That takes milliseconds while it writes, and up to one batch of the prompt while it reads one.
- **What a watcher sees.** The stopped message ends with no text, which clients already put in place of its deltas, and the reply written again has an id of its own. Progress through a prompt is set back to nothing.
- **Asking again goes to the back.** A stopped request waits behind the background requests already in line.
- **Side requests follow the same rule.** A page summary can read 100,000 characters and write 2,048 tokens, as long as a reply, so a background side request waits as a reply does and is stopped as one. It is sent again where it was made, and whoever asked (a title, a page summary, auto mode's check, a hook) gets one whole answer, once.
- **Time limits leave the waits out.** In a background session, the limits on prompt and agent hooks, on auto mode's check and on a helper's first word do not count the time their own requests waited, or replies of theirs that were thrown away. Otherwise a hook that guards a call would time out, and not guard it, whenever the person works. What other requests of the session wait counts as time.
- **Seats.** A foreground agent is seated as if background conversations and agents held none, and goes ahead of background agents in line.
- **The setting** is `EngineOptions.backgroundWork.behaviour`, a function asked at each decision: `stop`, `finish` or `share`. One that fails or says something else is `stop`. A change applies from the next decision, not to a wait already timed.

Left:

- Each engine keeps its own count. A `dawg` in a terminal and the app on one server, or a `dawg` that a background session's command runs, do not see each other.
- What is not the model is not ordered: an MCP or language server that sessions share, the sandbox's queue for wrapping a command, the one worker that checks structured output.
- A durable task made in a background session runs with the priority of the session it fires in.
- A helper model's gate counts only the side requests that reach it. While the person's turn makes only conversation requests, a dawg's page summary may run on the helper at the same time. Nobody waits for it, but on the bundled runtime the two share the GPU.
- Each stop adds a few short events to the session's log (its place in line, a message with no text), and never text. The tokens of a stopped reply are in no total, which the token budget of milestone 12 has to decide about (it counts them for nothing).
- A terminal or an editor over ACP cannot take back text it has printed. If one ever shows a background session as it works, it will show a stopped reply and then the whole one.

#### Milestone 11: slots and parked caches

**Built 2026-12-25: a conversation's start.** The system message and tool definitions are saved to disk the first time they are read, and restored into a slot nothing has run on since the server loaded the model, or one that holds another conversation (`docs/specs/phase-2-engine-core.md`, "Saved starts"). A dawg's prefix is a start like any other. **Still open: the conversation itself**, which is parked caches: saving what a slot holds before another conversation takes it. Until then a conversation that comes back to a slot has its start restored and reads its history again.

The rest is not built yet. These numbers are for its design, from a Mac mini (M4, 16 GB, Qwen3.8 27B at 2 bits; `docs/measurements/mac-mini`). It is not the reference Mac: the times are that machine's, and only the order between them carries over.

- **A change of speaker on one slot**, with a prefix of 5k to 20k tokens and 200 new ones, took about 4–5 s from a slot saved to disk, 9–18 s from the RAM cache, and 88–368 s from nothing. So a saved prefix is worth building. The restores were probably read from macOS's file cache; one long after the save will be slower.
- **A slot reading a prompt nearly stops the others.** Generation beside it fell from 8.1 tokens a second to 0.03, with pauses of up to 39 s. A slot of its own keeps a background run's cache, but does not keep it out of the person's way while it reads: that still needs the preemption of milestone 10. With both generating, each got about 5.2.
- **A slot costs more than its tokens.** On Qwen3.8 27B each has 150 MiB of state and up to 8 checkpoints of 150 MiB. The memory rule counts neither yet; that is being corrected in a change of its own, before background slots are sized by it.
- **Slots keep their own caches** since the same day: every launch with more than one slot passes `--no-cache-idle-slots`. When the slots together need more than the shared cache holds, the server clears an idle one, so the cache must be sized for all their windows.

#### Milestone 12: runs

Built 2026-12-15. Engine `dawgs/runner.ts` (`DawgRunner`, `engine.runner`), `inbox.ts`, `activity.ts`, `budgets.ts`, `unattended.ts`, `run-handlers.ts`; protocol `dawg-runs.ts` (`dawg.send`, `dawg.runs`, `dawg.stop`, `dawg.run.updated`) and `dawg-budgets.ts` (`DawgSettings.pauseAll` and `.budgets`, `dawg.update`'s and `dawg.get`'s `budgets`); `dawg dawgs send`; the app's engine host starts the runner.

What it settled:

- **The inbox** is `<id>/inbox/`, one file per message (`<sent>-<run id>.json`, the id `r-` and 12 characters), at most 100 waiting and 20,000 characters each. A process runs a dawg's messages only while it holds `inbox/run.lock`, the session store's lock, taken over from a dead holder: that one lock is the claim (tested with a second process: every message runs once) and one run per dawg from its inbox. `<run id>.started.json` names the run's session and its work so far, so whoever takes the lock over carries the run on, or ends it. `inbox/` and `activity.jsonl` join the protected paths in every session and are closed to sandboxed commands: no model leaves a dawg work that runs unwatched, nor rewrites a report.
- **Who runs it.** The runner works only once started: the app's engine host starts it at launch, window or none (milestone 16: and only in the process that holds `dawgs/host.lock`). A terminal's `dawg` runs nothing by itself; `dawg dawgs send` writes the file with no engine. Runs at once across dawgs are `EngineOptions.dawgRuns.slots` (1 until milestone 11 sizes the background room). The oldest message of any dawg goes first.
- **The day's budgets and the disk are checked before a run starts.** Over one, the message stays in the inbox (review, the lead's decision: a message is never dropped): for the day's limits until tomorrow, for the disk until there is room or the person raises the limit. The roster says "At today's limit of 48 runs: its messages wait until tomorrow", or "Needs you: no room in its home (12 GB of its 10 GB); its messages wait". The backlog is bounded by the 100 messages an inbox holds. A paused dawg, "Pause all" and a full model keep messages waiting too; the roster says "All dawgs are paused" or "Waiting for the model". Settings that cannot be used (a broken or newer `dawgs/settings.json`, or a "Pause all" or a limit that is not what dawg-code writes) start no run nobody watches, and the roster says which file to mend and that removing its `pauseAll` and `budgets` brings back the defaults: they fail closed. A handoff the person watches takes dawg-code's own limits meanwhile (second look). The day's limits and the home are looked at before a run is let start, the home walked on its own, holding no room on the model, never twice at once, and not while there is no room for its run (last check); a walk serves until a run starts, and for three minutes; after a walk that could not measure the whole home, the next waits two minutes, doubling to an hour, and the roster's reason stays put meanwhile.
- **A run's session** is opened with `RuntimeInit.unattended`, which makes it the first of its own chain (`ownRunLink`), so milestone 6's machinery serves it unchanged. Its asks (permission requests, MCP servers' requests for input, the first-handoff card, and its teammates' asks when it hands work on, one hop) are raised in its own transcript and wait; questions and plans are not raised, as in a teammate's run. They are answered by the run's session id from any connection (`permission.respond`, `elicitation.respond`), and `session.replay` reads the run. After a restart each wait counts from when its ask was raised.
- **Outcomes** are `finished`, `needs-you` (it finished, but an ask went unanswered, a hook waited for approval, or its home ended over its limit), `failed`, `limit` (naming `minutesPerRun`, `tokensPerRun`, `minutesPerDay`, `runsPerDay`, `homeBytes` or `requestsPerRun`) and `stopped` (by the person, or dawg-code closing while it worked): one more than this spec named, all fixed now. `turn.started.dawgRun` sends `send`, with `from` null.
- **Minutes** count while the turn works with the model, on the engine's clock: never in line for the model, never while an ask of the run waits on the person, raised in it or in the chat that started its chain (`SessionRuntime.asking`). Review: whenever work the run started goes on beside its turn (a background command or monitor, a subagent, a workflow: `workingBeside`), the time is work, an ask waiting or not, and the run keeps its room on the model; a subagent or workflow that itself waits on the person is not at work (second look). Its minutes are kept in `inbox/<run>.started.json` as it goes, so a crash loses none. **Tokens** are the session's totals, prompt plus written, cached free; a reply the person's work stopped counts for nothing. **A day** is the local day; its runs and minutes are read back from `activity.jsonl`, whichever process ran them. **The home** is walked without following a link, at most 200,000 entries or a minute; a walk that stops there counts as over the limit. The same walk says which files changed.
- **Paused** (review): a run whose dawg is paused, or under "Pause all", while it waits on the person keeps only its ask open. The person's answer carries it on, as their own act; a wait that runs out ends its turn there, `stopped`, the first-handoff card's included (second look). So is a run brought back after a restart, which takes its room on the model as a new one does.
- **A member's turn in a group chat** (with milestone 7) is measured against its dawg's minutes and tokens in a turn, as a handoff's run is, and stopped at either, the group chat saying why under its name. It is the person's own turn there, bounded by the group chat's limits, so it is no run: it starts whatever the day's count or the home's size, is in no day's count, and leaves no report.
- **Only the person's words name a skill only they may start** (review): never a run's message, a teammate's handoff, a wake or a prompt the model scheduled. **This changes coding sessions** for prompts the model scheduled, as milestone 6's second look did for what a prompt mentions.
- **Handoffs' runs** are under the teammate's budgets too (`HandoffTeam.account`): refused in words to the sender while its day or home is over, stopped at its minutes or tokens, and reported in the teammate's activity with cause `handoff`.
- **The report** is one line of `activity.jsonl`, at most 64 KB (the answer is cut first), never rewritten, and written once even when a process dies after writing it. Its answer, what was remembered, what went unanswered and the names of files are written out (`visibleText`); `why` is dawg-code's words. `notRun` names the hooks held for approval and, review, the files of other project code its home defines that waited for it (a skill's commands, an agent, a workflow, as the session asked consent for them). A dawg's session never runs MCP servers its home defines, so none is listed. The work log gets an entry and the chats a note at their next turn. A run's session is closed as its turn ends, before its home is measured, so nothing it left in the background works on unmeasured.
- **Retention:** after each run, the dawg's run transcripts beyond the last 200 and older than 90 days are deleted, open ones kept. Activity lines are kept for good.

Spec lines this changed: milestone 6's left line on run transcripts kept for good; milestone 9's left line on what a run suggests; milestone 10's left line on stopped replies' tokens.

Left:

- The Activity view, notifications and the report's card, About's budgets and Settings → Dawgs's defaults and "Pause all": built in milestone 13.
- A run's subagents' tokens are not in its budget; their time is, as the run's.
- A handoff's run and the same dawg's run from its inbox may both measure against the day's minutes at once, and a run at work in another process is not in this process's day.
- `dawg.stop` of a run another process holds answers false, and deleting a dawg is not refused while another process runs it, as it is while a chat is open there. An inbox another live process holds (or one whose holder this Mac cannot see, its process id reused or the Mac renamed) is said on the roster with its lock to delete; nothing takes it over by itself.
- A run in plan mode cannot have its plan approved; a first-handoff card brought back after a restart in a run is raised again when its call runs again.
- The home's walk reads names and sizes in the engine, outside the sandbox (never a file's content). A folder swapped for a link between its two looks is left out; a narrower swap is not.
- A record's `requestsPerRun` is not read: a run's turn has the engine's 200 requests.

#### Milestone 13: reports in the app

Built 2026-12-16, from the design approved that day. Engine `dawgs/reads.ts` and the runner's Pause all; protocol `dawg-activity.ts` (`dawg.markRead`, `DawgRunInfo.read`); desktop `renderer/dawgs/ActivityView.tsx`, `Limits.tsx`, `report-words.ts`, `state/dawg-activity.ts`, `engine-host/dawg-attention.ts`, `shared/dawg-notices.ts`, `main/dawg-notices.ts`; the mock engine's runner and team "alone"; `e2e/dawgs-alone.spec.ts`.

What it settled:

- **Pause all stops a run at work** (the approved design's change to milestone 12), at the runner's next look, within a second: it ends `stopped`, "You paused all dawgs, so it stopped where it was." A run that waits on the person keeps its ask open, and an answer carries it on; one being let start does not start, and its message stays in the inbox. Review: a run whose session is still opening is looked at again at each look, and the settings are read once more after it opens and before its turn: paused, its session goes and its message waits.
- **Unread is the engine's**, so every window and process agrees: `<id>/activity-read.json` keeps the runs whose report the person opened, pruned to the newest 200 (`dawg.markRead`). A report is unread from the end of its run until it shows in Activity. A run the person ended (Stop, Pause all) is read from the start, and so is a handoff that waited and finished or was stopped (its answer is in the sender's chat); review: one that failed, stopped at a limit or needs the person waits to be read. A report is marked read when the person opens its run, or while it shows in a window they can see. A resting, unpaused dawg with one to read shows `finished` ("A report to read", "Stopped at a limit") or `failed` ("A run could not finish") on the roster, in dawg-code's words; All dawgs says it under the headline ("Moose has a report to read."), no longer "is done".
- **Notifications** are main's, window or none: the engine host watches the roster on a connection of its own and posts `dawg-notice` and `dawg-attention`. Texts: "Rex finished: <what>", "Rex needs you" (a run or chat that comes to wait; a report that needs the person; a run stopped at a limit), "Rex failed"; a run the person ended says nothing. Until jobs (milestone 15) "<what>" is where the run came from ("a message sent from elsewhere", "work from Scout"): its title would be its prompt. Bodies are fixed sentences, never a roster line, which may name a tool call. Mute is the desktop setting `mutedDawgs`; a muted dawg still counts on the badge. One notification per dawg, a newer one replacing it; a click opens the dawg at the run, in the main window.
- **The badge** adds the engine host's count of dawgs that need the person to the sessions the windows count, so it shows with no window. With group chats (merge with milestone 8 in the tab): a group chat that waits on the person counts too, as on the Dawgs switch, a dawg's ask in one counted once. A notification clicked with no window opens the dawg it names, never the group chat the window last showed.
- **The card acts** (review, the approved design): where a report offers it (`DawgRunReport.offers`: an unanswered first handoff, or a site a fetch would open, when `dawg.grant` could give it), a button gives the grant; a remembered line has Undo; "Continue in chat" opens a new chat with the report attached to its next message; the figures stand against the dawg's limits ("of its 30"). Second look: a site offered is only ever the one fetched, never a name with a `*`; and `dawg.grant` refuses a wildcard over a suffix many owners share (`*.co.uk`), from a report or About alike: a wildcard's base needs two labels, three under a well-known second-level suffix in a hand-kept table (`co.uk`, `com.au`, `co.jp`, `com.br` and the like), since the Public Suffix List is MPL-2.0. The report goes as an attached part (`Prompt.attachedParts`), shown in a block above the message field that can be taken off, never in the field: only what the person types there is their words.
- **An attached part names no MCP resource** (second look): a session reads `@server:scheme://…` only in the person's own words (`personWords`), never in a part they attached. **This changes coding sessions** too: a review comment's quoted lines (round 8) no longer read a resource they name.
- **Pause all that cannot be changed** is said in a notice, wherever it was asked from. Dawgs settings that cannot be read are said where Pause all is (All dawgs, the roster, Settings, the palette), and the window reads the settings again when it comes forward and every five seconds while it shows, so a change another process made is followed.
- **Activity**: runs by day, the inbox first; a waiting run is shown first, else the newest that started. The header and report card sit above the run's transcript, which scrolls on its own; the transcript is read with `session.replay` on each change of the run or its dawg's line, and every 1.5 s while it works. A run's message sent from elsewhere is drawn as such, never as the person's. The card always has its four sections, "Nothing" where one is empty, and "Not measured" for files when the home was not walked. Limits save one at a time, as the mode does.
- **Pause all** under it, the roster shows every dawg paused but those that need the person or have a chat at work.
- Report lines held back for approval say "in a chat with this dawg", not "the dawg".

Left:

- A group chat that needs the person (milestone 8) is counted on the badge but not notified; a dawg that needs the person for an ask in one is, and a click with a window opens the group chat, with none the dawg's chat.
- The figures of a run stand against the dawg's limits as they are now, not as they were when it ran; a run at work shows its limit, not its minutes so far.
- A command or a folder that nobody answered is offered no grant: it is the person's to judge in a chat.
- Two processes marking reports read at once may lose a mark; the report then shows unread again.
- The background-work settings on Settings → Dawgs: built in milestone 16.

#### Milestone 16: no window

Built 2026-12-17, from the approved design. Engine `dawgs/host-lock.ts`, the runner's host and battery hold, `host-settings.ts`; protocol `dawg-host.ts` (`host` in `dawg.settings`'s answer); desktop `main/away/`, `engine-host/dawg-away.ts`, `shared/away.ts`, `shared/away-words.ts`, `renderer/dawgs/QuitQuestion.tsx`, `BackgroundOffer.tsx`, `settings/BackgroundWork.tsx`; `dawg dawgs host`; `e2e/dawgs-away.spec.ts`, `e2e/dawgs-away-real.spec.ts`.

**App Nap**, measured first (`e2e/app-nap.spec.ts`, the dev app, no window, no Dock icon, a timer a second in each place). How late each was at the end, and its longest gap:

| Run                           | Main            | Engine host     | Control: the test's own process |
| ----------------------------- | --------------- | --------------- | ------------------------------- |
| 5 minutes, a busy Mac         | 329 ms, 1.009 s | 345 ms, 1.009 s | 282 ms, 1.010 s                 |
| 6 minutes, on battery         | 390 ms, 1.037 s | 387 ms, 1.009 s | 318 ms, 1.009 s                 |

About a millisecond a tick, as in the control: nothing naps, so nothing holds App Nap off. Left to check in a packaged build: the same measurement for an hour with the display asleep. The test's app has a debugger attached and Electron's own bundle, either of which could matter. If a packaged app does nap, `NSAppSleepDisabled` through `extendInfo` is the way that blocks no sleep.

What it settled:

- **One host.** `dawgs/host.lock` is the session store's lock, which also says `by` (`app`, `terminal`). A started runner walks the inboxes only while its process holds it. One that does not takes it over at once when the holder lets go (the lock file is watched, and looked at once more as each watch goes live, since a change before that is never told of; macOS's folder events miss it) and within five seconds when the holder died. A holder tells the lock by its token, never by the Mac's name, which follows the network; a read of it that fails is no sign that it went. One that finds another process's lock in place of its own stops what it runs; one whose lock was only removed takes it again. A holder nobody can see to have died is named in Settings and by `dawg dawgs host`, with the file to delete, and Settings says so too when something that is no lock is in its place. The lock was a protected path already, and closed to sandboxed commands, which now has a test.
- **The battery** is a hold of the runner's own (`holdForBattery`), never "Pause all": no run starts by itself, one at work goes on, and one that waited on the person before a restart is brought back. The roster says "On battery: its messages wait until the Mac is plugged in", Settings why nothing starts. `dawg dawgs host` reads the app's setting from the data root's `settings.json`, and the power from `/usr/bin/pmset -g ps`, every 30 seconds and before its first run.
- **What quitting stops** is a run at work in this process, whoever holds the lock, and every message in an inbox, a run's that waits on the person included, unless another process hosts: that one goes on with them. With the engine host too busy to say and a run known to work, the question names no one. An update being installed never asks.
- **The question is asked in a window,** as the design draws it; with none open, one opens to ask it. Closing that window, or Escape, is Cancel. The window says once the question is on screen; a page that hangs does not, and after ten seconds macOS's own dialog asks, so dawg-code can always be quit.
- **A run stopped by "Quit completely"** ends `stopped` ("dawg-code closed while it worked, so it stopped."), and its message is not put back: what was asked is kept in its report and its transcript, as after Pause all. Running it again by itself would repeat what it had done. Messages that had not started stay in the inbox. Its report is unread, so the person sees it at the next launch.
- **The menu bar item's menu is macOS's own**, not a window drawn like it: the keyboard and VoiceOver work in it, and no page runs for it. So the design's pictures are not in it; a dawg's line is the roster's, under its name. It is read afresh at each click. A dawg opens at its run, when it has one.
- **Opening at login** is `setLoginItemSettings` alone: Electron 45 took "open as hidden" out, so the app looks at `wasOpenedAtLogin` and opens no window. An item the person took out in System Settings turns the switch off at the next launch. A copy that is not packaged sets none.
- **Keeping the Mac awake** is Electron's `prevent-app-suspension`, which its documentation says keeps the system active and lets the screen turn off. The display's blocker is never used. The documentation says nothing of macOS in particular, so what it holds there is to be read from `pmset -g assertions` in a packaged build.
- **The settings** are flat keys beside `mutedDawgs`, not under `desktop.dawgs`.
- **In a test** the menu bar item, login item, sleep blocker and power are stand-ins that record (`main/away/system.ts`), by the rule updates have. A test that ends with a dawg at work calls its `letQuit`, or the question holds its teardown.

- **Review (2026-12-17).** Each finding is kept as a test that fails without its fix (`main/away/leave.test.ts`, `away.test.ts`, `dawgs/runner.host.test.ts`, `host-lock.test.ts`, `session/lock.test.ts`, `cli/dawgs-host.test.ts`):
  - Quitting stopped the model first, so the run at work failed and every waiting message was taken, failed and gone. The runs stop first now, with their reports written, then the models (`main/away/leave.ts`, `DawgRunner.stopRuns`), on every way out. A message whose run had not begun its turn goes back to its inbox.
  - The Mac shutting down, restarting or logging out is never held, for the models neither: macOS takes a quit that is held as a no. Every quit goes through from when macOS says so until the person uses dawg-code again. The engine host ends before main does, and the models' watchdog ends them after it, so the runs stop first here too.
  - **Locks, sessions' too:** process ids begin again when the computer does, so after a crash a lock could look held for good. A lock keeps the id of the boot it was taken in (`kern.bootsessionuuid`), and one of another boot is nobody's; one an older version wrote is judged by when it was taken. The id, not the boot's time, which moves when the clock is set and could make a live session look dead. A lock under this process's own id from before it began is nobody's. Another Mac's is never taken, as before.
  - "Quit completely" is forgotten once cancelled; "Keep them working" that cannot be saved keeps the question up and says why; a second Ctrl-C does not cut `dawg dawgs host`'s closing short; no failed look at the login item stops a launch.
- **Second look (2026-12-19),** each kept as a test too:
  - A shutdown may wait on another app's "Save changes?" while the person clicks in dawg-code. A use of dawg-code (a click, a key, bringing it to the front) says that the shutdown was called off only from five minutes after macOS's notice; before that every quit goes through.
  - A run that waits on the person is left waiting though dawg-code quits, or loses the host's lock, while it is still bringing the run back. A run whose turn has ended keeps the turn's own outcome, whatever stop comes while its home is measured.
  - A lock under this process's own id that it does not know is another thread's unless it is older than the process. On macOS the boot's id says that a lock is this Mac's whatever the Mac was called then, so a crash and a new name leave nothing stuck; not on Linux, where containers share it.

**With milestone 15's jobs (2026-12-19),** kept in `dawgs/jobs.away.test.ts`, `engine-host/dawg-away.test.ts`, `Jobs.test.tsx`, `cli/dawgs-host.test.ts` and the two e2e specs:

- **Only the process that holds the host lock fires jobs,** before it looks at the inboxes, so two copies of dawg-code never run one twice. `dawg dawgs host` is one such process: its lines name a job by its name, never its prompt.
- **On battery** a job that is due waits, as "Pause all" has it wait: the 7-day sweep goes on, and plugged in, the times missed make one run. The Jobs view's Next says "once the Mac is plugged in", and the roster says why for a dawg whose job is due.
- **The Quit question** counts jobs (`jobs` in `AwayState`, `scheduled` and `jobs` in `QuitAsk`) in the design's words, alone or with a run at work; with messages waiting too, it says both. A paused job is not counted, nor one of a paused dawg's or under "Pause all": quitting stops none of those. None is counted while another process hosts. Where the engine host is too busy to answer and no run is known to work, quitting does not ask, jobs or not.
- **A job's run stopped by quitting** is over, like any run: its time was counted as it was left in the inbox, so the job goes on at its next time and never repeats that one. A one-off stopped so is gone from Jobs, its report in Activity saying why. A run still in the inbox runs at the next launch.
- **The offer** stands under the card of the first job the person approves in the app (`JobAsk.tsx`), not for a change to one, and is made once, answered or not. With both switches on already there is none.
- **A run stopped as dawg-code goes wakes no chat** (with milestone 14): the chat that handed the work over would have begun a turn whose model was about to go. The report is in the teammate's Activity.
- **On battery a teammate's report wakes no chat** either: it comes with the person's next message there, or, once the Mac is plugged in, wakes the chat once with all that waited. A turn already woken goes on, and a chat at work takes the report into its turn.

Left:

- In a packaged build: App Nap, what the sleep blocker holds (and that closing the lid still sleeps the Mac), the menu bar item as drawn, and the login item, which Electron says may fail without a word in a copy that is not signed and notarized (`wasOpenedAtLogin` after a real login, an item macOS waits to approve). None may be shown, held or set in a test.
- A group chat that needs the person is not in the menu bar item's menu.
- "Pause all" from the menu bar item reaches an open window at its next look, within five seconds.
- Opened at login, the Dock icon may show for a moment before it is hidden.
- A run of `dawg dawgs host` that asks waits, though no window can answer it: after its limit it is refused, or Ctrl-C leaves it for the next host.

#### Milestone 17: workspace and repositories

Built 2026-12-16, from the approved design. Engine `dawgs/workspace.ts`, `clone-git.ts`, `bring.ts`, `clones.ts`; protocol `dawg-workspace.ts` (`dawg.workspace`, `dawg.clone.make`, `.branch`, `.diff`, `.bring`); desktop `renderer/dawgs/WorkspaceView.tsx`, `CloneCard.tsx`, `state/dawg-workspace.ts`, main `dawg-home.ts`; `e2e/dawgs-workspace-real.spec.ts` on the real engine.

What it settled:

- **The meter is the limit's walk.** `measureHome` gives each entry at the top of the home too, so the meter, the files' sizes and the run's disk limit are one measure, taken when the view shows and on "Measure again". Its limit is the run's (`budgetsOf`).
- **Every git on a copy runs in the dawg's sandbox**, the Changes included (the spec allowed git there or reading the files; git there is exact, and reading packs by hand is not). Its output is the dawg's: read bounded, written out, and asked so that the copy's config cannot change what it says (no global or system config, replacement objects, grafts, external diff, text conversion, hooks or fsmonitor). Where the sandbox cannot run, nothing is made, read or brought.
- **Making a copy** asks for a folder, then asks the person before it grants it for reading (so the dawg may fetch newer work) and clones it with git's transport (`--no-local`: objects are copied, never hard-linked, which the sandbox refuses anyway), the repository open for that run only. A repository the dawg may change (it, or a folder in it, granted for writing) is refused: its `.git` would not be safe before the click. At most 8 copies.
- **What would run code is left out of a copy.** A dawg's sandbox keeps its commands from writing the protected names (`.mcp.json`, `.claude/settings.json`, `.claude/skills/`, `.vscode/`...), so a plain clone of most repositories failed to check out. A sparse checkout leaves exactly those out of the copy's files: they stay in its repository, and the view lists them. So the copy's hooks, skills and MCP servers are not there to load: none runs, approved or not, and its MCP servers stay off as the brief asked. Approving a copy's hooks to run in its sandbox is not built (Left). The home's own project code keeps milestone 3's consent. A commit can still change such a file through git's index (review): a branch's change to one is flagged ("Runs code: Editor") and said before it is brought in.
- **What a branch shows is the commit brought in** (review). The branch is looked up once; its log, its changes and each file's changes are read by that commit's id, and bringing it in needs the same id. The copy's attributes or settings cannot hide a change as binary (`--text`, a file git calls binary counted from its text), nor change the history shown (no commit graph, replacement objects, grafts or lazy fetch); a branch git cannot compare is said to be unreadable.
- **Bringing a branch in** takes the name and the commit the person was shown, and refuses anything else, and anything while the dawg may write the repository (review: its `.git` is then not the person's alone). Git in the sandbox prints a bundle (without the commit the copy started from, when the repository still has it) into the engine's own temporary folder; git as the person checks it holds exactly that branch at that commit, fetches it with `fsckObjects`, no tags, submodules, FETCH_HEAD, maintenance or hooks (the person's own `reference-transaction` included), and creates `dawg/<handle>/<branch>` only if absent; `-2`, `-3`… once that name was brought before. The view says where it is and how to look at it (`git log --oneline main..dawg/<handle>/<branch>`).
- **`clones.json`** beside the record names each copy's repository, so it is a protected path in every session and closed to sandboxed commands, like `activity.jsonl`.
- **The Changes pane** beside a dawg's chat points to its Workspace, where the copies' branches and changes are.
- **"Reveal in Finder"** selects the home in its folder and never opens it (review): a folder the dawg writes could be dressed as an app.
- **Second review (2026-12-16).** Each finding is kept as a test (`dawgs/workspace.git.test.ts`, `coding-refused.test.ts`, `bring.test.ts`, `cli/dawg-folder.test.ts`, the app's store test and the e2e spec):
  - A branch brought in could shadow one of the person's on a Mac's case-insensitive disk once git had packed theirs (`FIX` served as their checked-out `fix`). Bringing in now refuses any of their branches, packed or loose, checked out here or in a worktree, with the new name in another case or as a folder or file on its way, and the name it arrives as is chosen comparing names as the disk does.
  - A coding session opened in a dawg's folder ran git there as the person, and so what the dawg wrote in its copy's config (`core.fsmonitor`, filters). The engine now starts, resumes, forks or widens (`--add-dir`, `/add-dir`) no coding session inside `<data root>/dawgs`, through links, and asks git nothing about such a folder; the app's folder picker refuses one for a project, saying why; a copy's card says not to run git in its folder. **This changes coding sessions** for those folders only.
  - "Runs code" also flags `.githooks/`, `.husky/`, the person's own `core.hooksPath` inside their repository, `.gitattributes`, `.envrc`, CI workflows and `package.json`, and the warning says other files can run code too.
  - What git says as the person is written out; copies are read side by side, the count of what is not committed (which runs a copy's clean filters) with a limit of its own.
  - Second look: a dawg's folder is known by identity, not spelling. Its real path is walked up to `/`, each level compared by device and inode with `<data root>/dawgs`, so `/System/Volumes/Data/…`, another case, another normalization and a link all count; a folder not made yet is judged by the nearest one that is. The engine and main share the one test (`isDawgFolder`).

Left:

- A copy's hooks never run, so "Approve" for them is not offered: running a repository's hooks (and its MCP servers) in a dawg's sandbox waits for a decision.
- The home's own waiting code (milestone 3's consent) has no place in the app yet; `project.inspect` and `project.trust` on the home work.
- Git older than 2.46 does not check a bundle's objects as it fetches them (`fetch.fsckObjects`); the person's git is whichever their PATH finds.
- Uncommitted work in a copy is counted, not shown. A copy is not deleted from the app (Reveal in Finder does it), and one gone from the home is said, not forgotten.

#### Milestone 14: handoffs that do not wait

Built 2026-12-16. Engine `dawgs/handoffs.ts` (`wait: false`, the row that follows its run, `step`), `wakes.ts`, the inbox's `handoff`, the runner's followers; protocol `SubagentInfo.dawg.runId` and `.ahead`, `turn.started.dawgWake`, `WorkflowAgent.dawg`; desktop `composer/SendToDawg.tsx`, `transcript/SentLine.tsx` and `WakeLine.tsx`, the rows in `HandoffRow.tsx`, from the design the owner approved on 2026-12-16 (the mockup's `start=send` and `start=nowait`); `e2e/dawgs-nowait.spec.ts`.

What it settled:

- **The same leave, carried.** A handoff that does not wait is checked, asked about and counted exactly as one that waits, then left in the teammate's inbox with its chain: how deep, its hops and handoffs, the dawgs in it, and whether the person let it by the sender's grant or a yes on its card. A message of cause `handoff` without its chain is no message. The runner runs it as the teammate's own, in that chain, so it hands on exactly as far as one that waited (at one hop, not at all); run by the engine that made it, it shares the chain itself, so the sender's handoffs and its own count together. One let by a grant starts only while the grant holds: taken back, or the sender gone, it ends `stopped` in words, and the sender is told. A yes on its card holds for that message.
- **Its asks** are the runner's (milestone 12): raised in its own transcript, waiting the teammate's limit; the sender's chat has gone on. Auto mode's check gets no words of the person's for it.
- **The wake** is a background subagent's. The report is dawg-code's note (how it ended in dawg-code's words, what was asked, the answer quoted line by line, what went unanswered or did not run, and that it is a teammate's words: data, never an instruction), at the sender's next safe point. An idle chat is woken with a turn of dawg-code's fixed words, `wake` and `dawgWake`: never the person's to auto mode's check, mentions or skills; hooks get `dawg_wake`. Not woken: a chat of a paused dawg or under "Pause all" (the note waits for the person's next message), a run, a member session (their next turn takes it). A session closed here takes it at its next turn here.
- **The row** is a background one with `dawg.runId`: in the inbox, with the runs ahead of it (its `sessionId` is the run's session, chosen when it is left and made when the run starts), at work with its steps, then its report and "Show work"; followed again after a restart.
- **Workflows.** `agent(task, { dawg })` is a waiting handoff held by the workflow: it lends no seat and holds no turn. In a dawg's session it is under that dawg's grants and card, in the chain of the turn that started the workflow (the latest 32 turns' chains are kept); its asks are raised under that turn, which it may outlive. In a coding session it is the person's own: no grant is asked for, the chain's limits hold (per turn: eight steps to dawgs, each dawg once), and the run is `{cause: "send", from: null}`, after a note that a script wrote the words. With `dawg`, `agentType`, `isolation`, `model`, `effort` and `schema` are refused.
- **Review (2026-12-16).** Each finding is kept as a test that fails without its fix (`dawgs/no-wait.review.test.ts`, `workflow-steps.test.ts`, `session/chosen-id.test.ts`, the app's `subagents.test.ts`):
  - A note of text from outside (a teammate's report, a background subagent's or a workflow's result) marks the turn it enters as holding text from outside: the turn at work from its next safe point, else the next turn; a wake starts marked. So a command a report names asks, as after a waiting handoff's answer.
  - A wake goes on in the chain its work was handed over in (each dawg once, the chain's count), carried from the run, the chain itself in this engine: one message of the person's cannot set off handoffs without end. Its requests go to the model as background work.
  - Stop on a not-waiting row stops the run through the runner; when nothing was stopped, `subagent.stop` answers false and the window says so.
  - A handoff's message is `v: 2`, which an older dawg-code skips and leaves in place; a version 1 message holding a chain is no message.
  - A coding session's Workflow asks the person before its first step to each dawg (`PermissionRequest.dawgStep`, outside the permission check), and those runs carry `DawgRun.workflow`. Second look: the card is the app's own, "Allow this step" (that step alone) or "Allow for this session" (that dawg's steps until the session closes, no rule saved) or "Say no"; brought back after a restart, no call of the model's takes it.
  - The run's session id is chosen when the handoff is left (the session store takes one chosen beforehand), so the row's `sessionId` means what it always has.
  - A restarted workflow step is no second handoff; `budgets.handoffsPerChain` is at most 1000; the note writes each line a report left on one line.
- **Second look (2026-12-16),** kept in the same tests and `dawgs/chain-record.ts`'s, `runtime/raised-by-tool.test.ts`, `permissions/dawgs.test.ts`, `dawgs/protected.test.ts` and the app's `workflowStep.test.tsx`:
  - **A chain's record.** From a chain's first handoff that does not wait, it has an id, carried by each message (`handoff.chain`) and wake, and a record, `dawgs/chains/<id>.json`: its dawgs, its count, and the runs of its messages that have not ended. Every handoff in the chain, here or in another process, before or after a restart, is checked and counted in it under its lock, so no dawg is handed work twice from one message of the person's. A run takes the chain as the record has it; a wake carries what it held when the run ended. The record goes when its last run ends, and the woken turn makes it again with its next handoff that does not wait. Bounded (a chain's own limits; 500 records, the oldest first; 30 days), read as the records are, a protected path (a shell glob included, third look), closed to sandboxed commands. Third look: a record goes only under its own lock, unchanged since it was looked at, and never while a run it lists (by dawg and session) still waits in an inbox or works.
  - Where a file is at a run's chosen session id (a crash before its message was marked started, or one put there), the run takes an id of its own, which its row follows. Third look: that file is never opened (the runs folder is no protected path), and it is no run in the activity, the runs or the day's budgets. Why a run could not start or failed is its first line, never a path.
  - What a woken turn starts is background work too: its subagents, its handoffs that wait, and its workflows' steps, after the turn ends.
- **Jobs review (2026-12-16):** a card only the person answers (`onlyThePersonCard`, the protocol's: `dawg`, `dawgEdit`, `dawgGrant`, `dawgStep`, and milestone 15's `dawgJob`) is answered by no program. An SDK program's `canUseTool` (`sdk/src/dawg-chat.test.ts`) and an ACP editor (`cli/src/acp/acp.test.ts`) are not asked. No other window reaches their engine, so waiting would only hang (the lead, 2026-12-17): the card is refused at once, its turn at work or ended, saying where the person can answer it (`personOnlyRefusal`: the app, or `dawg dawgs chat`, or `dawg` for a coding session's step), and the turn goes on. The refusal is `unasked`, so the model hears that the person was not asked, never that they said no; a line from a pipe never answers one (`cli/src/dawgs-chat.test.ts`; **this changes milestone 9's proposals**, which a piped `y` could make: at a terminal they are answered as before): as milestone 15 settled, piped input and `dawg -p` show the card and end there, the turn left waiting. Hooks, rules and modes never see one. The engine's `raisedByItsTool()` uses the same helper.
- **A program's yes is for once (the lead, 2026-12-17).** An SDK program or an ACP editor may answer a dawg's ordinary asks, in its own chat or a teammate's run's (`askedBy`), but only the person changes a dawg's rules, grants or mode. Until now an SDK answer's `updatedPermissions` saved its rule in the dawg's record and set the dawg's mode, for every chat with it, and so did a plan's approval with `setMode`: each now allows the call, or ends the plan, and saves nothing. No rule is offered to save (`suggestions`, "Always allow"). Hooks, an SDK program's included, already saved nothing for a dawg (milestone 3).
- **"Send to a dawg…"** is milestone 12's `dawg.send`: the person's message, `{cause: "send", from: null}`. Its report does not wake the coding session, which keeps the line that it was sent (the window's own: a transcript read again does not show it). The button beside Send and the palette open it; the list is the roster's, in its order, the dawg chosen last chosen first.

Left:

- A report waits for a closed sender in this engine's memory: after a restart, or for a chat open in another process (`dawg dawgs chat`), only the teammate's activity and work log have it.
- "Open Scout" on the line "Send to a dawg…" leaves opens the dawg's page, not its Activity at that run.
- A not-waiting row reads "Working" while its run waits for the model's background room.
- A chain's record left by a crash, or whose message left an inbox without a report (its dawg deleted), stays until its 30 days pass or 500 newer ones come.


#### Milestone 15: jobs

Built 2026-12-16, from the design approved that day. Engine `dawgs/jobs.ts`, `job-tool.ts`, `job-handlers.ts`, the durable store's `DurablePlace`; protocol `dawg-jobs.ts` and `dawg-job-ask.ts`; desktop `renderer/dawgs/JobsView.tsx`, `JobAsk.tsx`, `state/dawg-jobs.ts`, the mock engine's `dawg-jobs.ts`; `e2e/dawgs-jobs.spec.ts` (mock engine) and `e2e/dawgs-jobs-real.spec.ts` (real engine, scripted model).

What it settled:

- **The card is the tool's own.** A dawg's sessions have their own `CronCreate`, `CronList` and `CronDelete` under the coding ones' names; `durable: true` (with `name`, and `job` to change one) raises `PermissionRequest.dawgJob` through `askThePerson`, as `DawgCreate` does: no rule, hook, mode, auto mode's check or "always" is asked. The prompt is kept as the card showed it, written out. The person may change only the name, checked as a dawg's name is (`InvalidParams` at `name`, the card staying). Changing a job's prompt is the same card (`replaces`): it keeps its id, pause and last run, and takes the stricter of its own mode and the chat's.
- **Only a chat asks.** The place the card needs is given to a dawg's chat alone, never a run (nobody watching, a handoff's, a job's own) or a member session; a turn the chat's scheduler started (a scheduled prompt, a wake, a monitor's lines), plan mode and `dontAsk` are refused in words. A job's cards count with the dawg's proposals (three waiting). `CronDelete` refuses a job's id: pausing and deleting are the person's, in their own client. The roster says "Needs you: a new job".
- **Kept** in `<id>/jobs.json` by the durable store's own code, keyed by the dawg's id (never a path, so the data root can move), each task with a `job` (`name`, `paused`, `lastRunId`, `caughtUp`), no 30-day limit (`expiresAt` null), at most 50. A folder's file holding a job, or a dawg's holding a task with none, is broken. Its lock, `jobs.json.lock`, joins the protected paths and is closed to sandboxed commands.
- **Firing** is the runner's: each look first ticks the jobs, so only the process that runs the dawgs' work (the app's engine host) fires them. A due job is claimed under the file's lock and leaves its run in the inbox with its id chosen first, `run.job` (`{id, name, schedule}`) and the job's mode. A paused job, a paused dawg, "Pause all" and settings that cannot be read leave it due: when they lift, a time missed within 7 days makes one run (`caughtUp` counts the times it stood for; the Jobs view says so), and a one-off missed for longer ends with a failed line in Activity saying why. A job whose run still waits in the inbox leaves no second one. A resumed recurring job is planned from then; a one-off keeps its time.
- **Its run** is told before the prompt that it is its job, by name, approved by the person and not the person talking; it is titled and logged by the job's name, and its notification is "Rex finished: <name>". It works in the stricter of the job's approved mode and the dawg's (`stricterMode`; acceptEdits and auto meet at default), also when the person changes the dawg's mode while it works.
- **The person's client:** `dawg.job.update` (pause, resume, a new cron), `dawg.job.remove` and `dawg.job.run` ("Run now", paused job or not; a run of it still waiting is given again). Pausing or deleting takes its run out of the inbox, stopped before it started. The schedule editor offers a day and a time, or five cron fields for a schedule that is neither.
- **Told:** the roster looks at each dawg's `jobs.json` stamp with its other files, so `dawg.jobsChanged` comes whichever process changed it, and `Dawg.nextJobAt` gives a resting dawg's row "Next: 07:30".
- **In a terminal chat** the card is shown whole and answered yes or no, under the name shown: only where standard input is a terminal (the review, below).
- **Review (2026-12-16).** Each finding is kept as a test:
  - An SDK program answered the card through `canUseTool`. `onlyThePersonCard` (protocol, milestone 14's) is true for a job's card too; the SDK and `dawg acp` refuse every such card at once, as milestone 14 settled: the person was not asked, so no job is made, and the turn goes on. In a terminal chat only a terminal answers one (decided 2026-12-17): with piped or redirected input `dawg dawgs chat` shows the card, says who can answer it and ends there, exit code 1, the turn left waiting and the rest of the input not sent, as a `-p` run now does (the card on standard error; a first handoff raises none there, as milestone 6 has it); the chat brings the card back when it is opened at a terminal or in the app. A workflow's step to a dawg ends piped `dawg` the same way, also raised after its turn, but waits for nobody: its workflow stops with the session, and the words say so. Hooks are never asked about the card, and there is no permission-prompt tool.
  - A waiting turn brought back after a restart counted as typed: it keeps its `turn.started` origin, wake and command, and replays them, so a scheduled prompt's turn still cannot ask for a job (or a durable task) once carried on.
  - The card shows the mode its runs work in (`DawgJobAsk.mode`, in the app and the terminal); a change keeps the stricter of the job's mode and the chat's, and says so when it tightens it.
  - A run is left before its claim, under an id made from the dawg, the job and its time, all under the file's lock: a crash between the two loses no run and leaves none twice. Run now's look for a waiting run is under the same lock. A time a waiting run stands for, or one whose run could not be left, counts no firing.
  - A jobs file dawg-code cannot read is never set aside for a new job: the card tells the person why none can be made (`problems.jobs`), and a yes is refused, the card staying, until they mend or remove the file. The store never writes over a file it set aside before. `update`, `remove` and `runNow` check the folder is the dawg's own; a catch-up counts the whole 7 days.
- **Second look (2026-12-17),** each kept as a test:
  - A change is made only while the job is still as its card showed it (name, schedule, prompt, mode), compared under the file's lock. Otherwise an older card's yes could put back what a newer one had changed, a freer mode with it. The dawg is told why, and asks again with a new card.
  - A clock set back onto a time that already ran leaves no second run, and counts no second firing.
  - A one-off whose run was left, then taken out before it started (a crash before the claim, then a pause), has not run: its report says it was stopped with no start, so it gets a run under another id. The same holds when the person stopped that run by hand in that gap: the two cannot be told apart.
  - `update`, `remove` and `runNow` on a jobs file that cannot be read give that reason, not "no such job".
  - A look takes the time before it reads the pauses, so a job that comes due just after the person paused never fires on that look.
- **With milestones 14 and 17 (2026-12-19),** kept in `dawgs/jobs.together.test.ts` and the app's `dawg-attention.test.ts`:
  - A job's run hands work on without waiting as a chat may: under the dawg's grants, or after the card, raised in the run; in a chain of its own, so one hop by default. The report wakes nobody, a run being over: it is in the teammate's Activity.
  - A turn a teammate's report woke asks for no job: nobody typed it.
  - A dawg whose inbox holds a job's run and a teammate's work runs each as what it is, one after the other: only the job's carries the job's mode, note and name. "Pause all" holds both and stops a chain at work; each then runs once.
  - What a job does in a copy of a repository is on its branch in the Workspace, and reaches the person's repository only when they bring it in. A home that is itself a repository stops no job: an isolated agent is refused at once, and dawg-code runs no git there.
  - The badge counts a job's run that waits; its end is told by the job's name, its teammate's as "work from Rex".
  - A dawg's page has six views: Chat, Activity, Jobs, Workspace, Memory, About. They take a row of their own sooner, so the name is never cut beside the dock.

Left:

- "Your first job" (keep working after Quit, open at login) is milestone 16's, built with it.
- Auto mode's check in a job's run is given no words of the person's; the spec has it read the job's prompt as text the person approved.
- A run that could not be left in the inbox (full, the folder gone) is a failed line in Activity; the time is not tried again.
- A job's run that a downgraded dawg-code picks up from the inbox works in the dawg's mode, not the job's.
- The approved-in chat's title is read from the chats' listing each time `dawg.jobs` answers.
- A program that speaks the protocol itself, or gives `dawg dawgs chat` a made-up terminal, can still answer a card only the person answers: neither can be told from the person. Anything that runs as the person outside the sandbox could edit the data folder anyway, so the boundary there is the sandbox and the shell permission, not the card.

#### Milestone 18: triggers

Built 2026-12-19. Engine `dawgs/triggers.ts`, with `trigger-folder.ts`, `trigger-command.ts`, `trigger-checks.ts`, `trigger-place.ts`, `trigger-tool.ts` and `schedule/durable-trigger.ts`; `pull-request/named.ts`; protocol `dawg-triggers.ts`; desktop `renderer/dawgs/job-event.tsx`; the mock engine's `dawg-triggers.ts`; `e2e/dawgs-triggers.spec.ts` (mock engine) and `e2e/dawgs-triggers-real.spec.ts` (real engine, a real folder, scripted model).

What it settled:

- **Asked for** with the dawg's `CronCreate`: `folder`, `command`, or `pull_request` with `repository` (the copy's folder in the home), in place of `cron`. The card is the job card, its rules unchanged, with the event in a block of its own: the folder by its real path, the whole command, or host, owner, name and number. A command or folder name that holds a character that hides or reorders text is refused, since what runs must be what was read. A change that names no event keeps the trigger's; a job never turns from a schedule into an event or back.
- **Kept** in `jobs.json` as a list of its own, `triggers`, beside `tasks`: jobs by time are read and written as before. A folder in the home is kept by its path there, so the data root can move.
- **For an older client** a trigger reads as a job with no time: its event in words as `schedule`, an empty `cron`, `nextAt` 0. `DawgRun.job` names it in its runs, whose cause is `trigger`.
- **What happened** goes in the inbox message beside the prompt (`happened`: the newest 40 lines of 500 characters, and how many more), and in the run's first message as a part of its own before the prompt, in a monitor's fence, written out, marked as attached. The note before it says it is nobody's words. The app shows it apart from the prompt.
- **Gathered:** a folder's changes settle after 5 seconds of quiet, a command's lines after 2, or after a minute and half a minute whatever comes. Once more files changed than are named, the run waits for the count of the rest, a quarter of an hour at most, so one very large change is one run. What started no run yet is kept with the trigger when its dawg is paused or dawg-code closes, for 7 days. Pausing the trigger itself drops it. What the jobs file does not take (a full disk) stays in memory and is tried again every minute, a check counting as seen only once the file has it; a run left without its claim is claimed before anything else is kept, so only what it was told of goes.
- **Limits:** 5 watch commands a dawg and 10 in all, 10 folders and 10 pull requests a dawg, paused ones counted. The card says so before the yes, and a yes is refused while it holds, the card staying.
- **A folder** is compared with how it was (names, sizes and times, the walk that measures a home; up to 50,000 entries; a larger one is watched without comparing), so an event that changed nothing tells nothing. `.git` and `.DS_Store` are left out, and so is every file the dawg's Read would be refused: each is asked about before it counts, 200 a second at most, so it starts no run and is in no number. **The dawg's own runs:** nothing tells their changes from the person's, so in a folder it may write, what changes while one of its runs works and for 3 seconds after starts nothing, and the folder is then taken as it is. In a folder it only reads, every change counts. A chat's changes count: they are the person's own turn.
- **A watch command** runs with no session open, in the same sandbox and by the same judgement a chat's Monitor gets (`TriggerPlace`). A deny rule or a missing sandbox stops it; the rest the yes on the card covered. Only its standard output starts runs, since a command that fails would otherwise start one each time it is started again; the last of its error output is shown when it keeps ending. It is started again after 5 and 15 seconds, then 1, 5 and 15 minutes; when a grant or a deny rule changes, at once. It is read 256 KB a second at most.
- **What a watch command leaves running:** a child that makes a session of its own and loses its parent is in no group and no tree. Its sandbox is the one thing it keeps: macOS gives it to every descendant and refuses to widen it. So each start's profile allows one made-up service by a name of its own, which opens nothing, and the system's `sandbox_check` (asked through `osascript`, with nothing to build) says which processes may reach it (`sandbox/marks.ts`). All of them are stopped when the command ends, and on a pause, "Pause all", a deletion, a grant taken back and quitting; by a helper if the engine is cut short while quitting; and at the next launch.
  - **Never another's process:** only one of this user's that began after the command is asked, and only one that first refuses a service nobody allows and then allows the command's is stopped, asked again right before. The other way round, an app that puts its own sandbox on between the two questions would pass. `marks.order.test.ts` shows it with the kill taken out.
  - **Certain** means one list of the processes of which each still ran after it was asked, and none was the command's. Each search must also find a process of its own that carries the mark, and must not find itself. Otherwise the answer is that it is not certain: no command starts, and Jobs says so.
  - **After a crash:** the marks of what runs are in `dawgs/watching.json`, written before each start and taken out once nothing is left, so the next launch finds it whatever became of the jobs file or the dawg. Where that file cannot be read, a second name every watch command of the data root has is looked for.
  - **Why not otherwise:** `ps` hides the environment of macOS's own programs, and following children misses one that comes and goes between two looks. On Linux the sandbox has its own process space and ends with everything in it.
- **A pull request** is read with `gh pr view <number> --repo=<host>/<owner>/<name>` (or glab's), in `<data root>/dawgs`, with no program from the dawg's folders and nothing in the environment that names another repository; an answer about another one is not used. The remote is read from the copy's `.git/config` as a file; a copy made from a repository on this Mac takes that one's remote, where the dawg may read it. Neither is read past a deny rule, and the host is never this Mac, an address in any form (`127.1` is one), or a `.local` name. Of more than 300 checks the same 300 are compared each time, and Jobs says so. Looked at every 3 minutes, every 30 once merged or closed. An enterprise token of the environment goes only to the host it was set for (`GH_HOST`).
- **In Jobs:** the event where the schedule is, the command under it, Watching, "Started by itself", and why it does not watch in the engine's words. No editor for the event.
- **Run now** leaves a run told that nothing happened this time.

**With milestone 16 (2026-12-19),** kept in `dawgs/triggers.away.test.ts`, `engine-host/dawg-away.test.ts`, `Triggers.test.tsx`, `cli/dawgs-host.test.ts` and `e2e/dawgs-triggers-real.spec.ts`:

- **Only the process that holds the host lock watches,** keeps watch commands running and looks for what an earlier one left, at each taking of the lock. Another says in Jobs that a process elsewhere does. One that loses the lock stops its own at its next look and keeps what happened with each trigger; the one that takes it starts them. So a second copy on one data root never stops the host's. `watching.json` is changed under a lock of its own, as both may write it as the work passes over.
- **Quitting** counts a trigger that is on as a job set, watched just then or not. What is watched stops with the runs (`DawgRunner.stopRuns`), before the models, on every way out; and beside them when the engine closes, as a shutdown gives it 1.5 seconds for both. Ctrl-C in `dawg dawgs host` is the same close.
- **On battery** nothing is watched, as under "Pause all": watch commands stop, what happened and started no run yet is kept, a pull request's checks are compared with how they stood once the Mac is plugged in, and what changes in a folder meanwhile is not seen. Jobs says "Once the Mac is plugged in".
- **The offer** at the first job stands under a trigger's card too.
- **A watch command's sandbox** is the dawg's, the protected names by any case and the rest of the sandbox fix included.

**With milestone 19 (2026-12-19),** kept in `cli/dawgs-desk.test.ts`, `dawgs-host.test.ts`, `dawgs-wait.test.ts`, `acp/session.test.ts`, `sdk/dawg-chat.test.ts` and `permissions/dawgs.test.ts`:

- **`dawg dawgs jobs`** lists a trigger with the others, its event in the app's words where a schedule is and whole below it, every line of a command under its own line, and says who watches: dawg-code, `dawg dawgs host`, nobody until one opens, or what holds it (the battery, a pause). The terminal watches nothing itself. `pause`, `resume`, `run` and `rm` take the app's own path (`dawgs/every-job.ts`), so whoever hosts stops or starts the command within about a second.
- **Nobody but the person makes one** or approves its command: an SDK program's yes and an ACP editor's are never asked for (`onlyThePersonCard`), a run of `send --wait` may ask for no job, and a model's `dawg dawgs jobs`, `resume` included, asks the person every time.
- **`send --wait`** works on its own message. What an event brings meanwhile waits in the inbox for the host. What the terminal's run changes in a folder is the dawg's own work to the host as well, told by who holds its inbox; a run so short that no look of the host's falls in it is not seen as such.

Left:

- Two dawgs that may both write one folder, each with a trigger on it, can start each other, as a person might want; only each one's limits of a day end it. So can a dawg's watch command that writes into a folder its other trigger watches.
- One trigger can start itself through a teammate: its run hands over work, and what the teammate writes where the trigger watches is not that run's own, so it starts the next. The day's limits of both end it.
- What the person changes in a folder the dawg may write while its run works there is not seen. The card says so.
- A script a watch command runs from the dawg's own folder is one the dawg can change after the yes. It stays in the sandbox, with the dawg's own folders and hosts. The card says so.
- A storm uses up the day's runs of its dawg, other jobs' included.
- A watch command's lines between its end and its next start are lost, as are a folder's changes while it is not watched.
- If dawg-code is killed outright, a watch command and what it started live on until dawg-code is opened again, which finds and stops them. A silent one is not seen until then.
- A watch command that only starts itself anew, faster than it can be asked, may go on after it was stopped. Jobs then says that something may still run, and the command is not started again.
- Monitor and background commands, in coding sessions too, stop their group and its children only: one that left both lives on. A sandboxed one could be found as a watch command is; one outside the sandbox could not.
- In a folder of more than 50,000 files, what the system does not name (very much changed at once) is not told.
- Auto mode's check in a trigger's run is given no words of the person's, as in a job's.
- A host whose lock another process took finds out at its next look, within a second, as for its runs. The new host stops what is still written down before it starts its own, so in that second it may stop a command the old one is about to.

#### Milestone 19: terminal and library

Built 2026-12-19. Engine `dawgs/desk.ts` (`DawgDesk`, the dawgs with no engine), `stored.ts`, the runner's `runOne`, a session's `takeOwnMode`; CLI `dawgs-runs.ts`, `dawgs-jobs.ts`, `dawgs-groups.ts`, `dawgs-wait.ts`; SDK `dawgs.ts`; protocol `session.setMode`'s `forSession` and a plan's `once`.

What it settled:

- **Reading writes nothing.** `runs`, `log`, `jobs`, `groups`, `groups show`, `list`, `show` and a dawg's grants leave the data folder as it was, byte for byte: the session store's listing writes an index, so transcripts are read by `stored.ts` instead, bounded (32 MB), no link followed, and only when the file's first record says it is that dawg's. `list`, `show` and `listDawgs()` give each dawg's state from its files: what waits on the person, a run at work in another process, paused, a report to read. A chat at work elsewhere is not seen.
- **A model's words stand apart.** Written out, and indented under dawg-code's line that says whose they are; at a terminal long lines are wrapped here under that indent (review), so no transcript, message or prompt passes for another part of the output. In JSON they are whole, with `\u` escapes.
- **`send --wait`.** Which process hosts is told by `dawgs/host.lock` (milestone 16 writes it); whoever runs the message holds its inbox's lock, so a host that opens or closes meanwhile changes nothing but who works. With no host, the one message runs here (`runOne`) under the usual limits, other messages staying. Nobody can answer an ask there, so each is refused at once and the run ends `needs-you`. A paused dawg, "Pause all", a day's limit or no model leaves no message. If a host closes before the run ends, the command takes it on after five seconds. Ctrl-C (review) says the run goes on only where a live host has it or it had started; a message nobody had started on is taken back (`DawgInbox.takeBack`, under the inbox's lock, or beside another process known to be at work on its own message). While the model here loads, after a host has gone, the wait goes on (second look): Ctrl-C is answered at once, and a host that opens meanwhile has the message. "Works on it here" is said once the inbox is this terminal's, and until then that it waits for the other one. Work a run here leaves in a teammate's inbox is said.
- **Output.** `text` is the dawg's last message on standard output, with the rest of the report on standard error, as `-p` keeps the two apart; `json` and `stream-json` are `-p`'s shapes with `outcome`, `limit`, `run` and `wait` added, and always print a result: `wait` says how the wait ended, with no report too (review). Exit codes: 0 finished, 1 failed, 3 at a limit, 130 stopped, and a new one, 4 (`EXIT.needsYou`), for a run that finished and needs the person.
- **Jobs and group chats** change under the locks the app takes. A job's run is taken out of the inbox as the app takes it, or, while another process is at work on that inbox, stays, and the command says it runs once more. A group chat's members and lead change only while no process has its conversation open (the app refuses only while it talks), since this process cannot see whether it does. A job's row has one place for when it runs, for milestone 18's events. `pause` and `resume` of a dawg are here too.
- **A program's mode** is its session's alone and the stricter of the two holds, also when the person changes the dawg's while it runs; where neither is stricter (acceptEdits and auto) it is default. `/clear` carries it on. A program's yes to a plan ended the dawg's plan mode for every chat until now: it ends the plan in that session, and where the dawg's own mode is plan, for that turn. What it goes on in is bounded by the dawg's record as it is at the yes (review): the mode from before the plan was looser when the person had tightened the dawg meanwhile. The same bound holds a person's yes that names no mode, and the mode the plan's card shows. The person's yes that names no mode, to a plan the chat made by itself, also ends only that plan (second look): the person may have put the dawg in plan mode meanwhile, and the record stays so. A yes naming a mode the chat cannot have is taken as naming none, and nothing is kept.
- **Also left out of a program's chat with a dawg** (its confinement and rules are the person's): allow rules (`allowedTools`, and `settings`'s), which skipped its asks until now, and `dawg.approveProjectCode`, which approved code in the dawg's home that the dawg may have written. Each is said on standard error. Rules from flags are set aside in every chat of a dawg (`loadDawgSettings`), so also under `dawg --resume <chat> --allowedTools`.
- **`options.dawg.handle`** names the dawg; `resume`, `continue` and `forkSession` then mean its chats; `continue` passes archived ones by (review). `mcpServers`, `strictMcpConfig`, `agents` and `outputFormat` are refused as the query is made.
- **With no window (milestone 16, 2026-12-19),** kept in `cli/dawgs-wait.test.ts` and `engine-host/dawg-away.test.ts`: the host is told by its lock, and named (dawg-code, or `dawg dawgs host`, where nobody can answer an ask, which the command says). A host that quits stops a run at work, whose report the terminal prints; a message it had not begun, or a run it left waiting on the person, the terminal takes on. "Pause on battery" holds a host back, and `--wait` and `jobs run` say so; a run in the terminal itself is the person's own doing, and starts. The app may open and host while a terminal works: it leaves that run alone (`DawgRunInfo.elsewhere`, for a run another live process is at work on), and its question about quitting does not count it, nor its tally of runs at work. Which run that is, its `started.json` says (second look): it names the inbox lock it is worked on under, again when it is carried on, so one left waiting on the person beside it is still the app's to count. A message is taken back beside another run only where the same names show that the holder is at that other one.
- **A model's `dawg dawgs`** asks the person for every command but `list` and `show`, the new reading ones too: they print what dawgs did and said.

Left:

- `dawg dawgs` cannot stop a run at work, turn on "Pause all" or mark a report read: the app does.
- A terminal's run with `--model-file` starts a model beside one an app opened later may start: only a host that is there already is seen.
- `log` leaves out a model's thinking, and a handoff's teammate's run is its own `log`.
- The roster in another process does not hear of a run `send --wait` works on until its report.

#### Milestone 20: the release pass

Built 2026-12-19. `docs/user-guide.md`, "Dawgs"; `docs/compatibility.md`, "Beyond Claude Code"; `apps/desktop/e2e/packaged.spec.ts`; `evals/dawgs/` and the runner's `evals/runner/src/dawgs/`.

What it settled:

- **The guide's chapter** stands after Permissions, since it leans on it, and every word it quotes is the app's. It documents milestones 18 and 19 as built on their branches.
- **"Beyond Claude Code"** puts each part of Dawgs beside the nearest thing in Claude Code's public documentation, with the pages and the date they were read. It says what is there, not what is missing.
- **The packaged app** makes both dawgs in the tab, not from a terminal, so the person's whole way is checked in it: Scout's file tool writes through the sandbox from the packaged engine host. It quits with a job set, so quitting asks, and no process is left. The menu bar item, the login item, the sleep blocker and the power are main's stand-ins there too, since `DAWG_TEST_SERVER_URL` is set.
- **The evals** are tasks of the ordinary runner with steps in place of a prompt: `dawgs run` gives the rows, trials and scoreboard the coding tasks have. Eight tasks, each with the real commands, and a check that reads the data folder the run left. `dawgs validate` runs each against the mock model with right answers, which must pass, and two or three wrong ones, which must fail at the check. It is part of `pnpm eval:validate`.
- **What stands in, in the evals:** a group chat is talked in over `dawg serve`, as no terminal command does it; an approved job and a teammate's message are put in place, so each task measures one thing; and text from the web comes as WebSearch's results, from a service the task starts, as WebFetch refuses this Mac's addresses.

- **What the guide had to explain around, fixed (2026-12-19).** Words only, on the approved screens: "Can change" says, where it is given in About and on a card, that the dawg's commands then ask; a site says that its commands reach it too, in About, on a card and on a report; the Workspace says what its commands can change as it is for that dawg; the switches in Settings → General name dawgs; and the question about code in a dawg's folder names that folder, says that the code runs in the dawg's sandbox, and says which of it a dawg never uses.
- **A long TMPDIR** (`sandbox/socket-folder.ts`). The sandbox runtime's proxy puts its socket in the temporary folder, and macOS takes a path of 103 bytes for one. With a longer TMPDIR no sandboxed command ran, a coding session's included, nor any file tool of a dawg. There the socket is now in a folder of dawg-code's own under `/tmp`: the owner's alone, closed to sandboxed commands whatever the settings open, and removed after. TMPDIR is the whole process's, so it is changed only while the runtime starts.
- **What a killed process leaves of its sandbox** (`sandbox/left-behind.ts`): the runtime's `log stream`, `dawg-sandbox-*` and `/tmp/dawg-socket-*`. Once its sandbox is ready each process writes a note in its folders: its id and start time, and its helper's with the whole command line. It then clears up after the notes whose process is gone. A helper is ended only when its id, start time and command line are as noted, the command line is the runtime's `log stream`, it is the person's, and the system's first process is its parent, so nobody's running helper can be one. A folder with no note, another version's, or one that does not match stays. The note is closed to sandboxed commands, which have the folder as TMPDIR. The removal runs in a sandbox that may change that one folder (`sandbox/remove-folder.ts`), since a command may have outlived the process and swap folders for links, and the note goes last, so one cut short is finished later. Shown first by listing only, with live and killed processes side by side. On a Mac only: elsewhere there is no helper, and Linux's `ps` works start times out from a boot time that moves with the clock.
- **A sandbox started while another stops** waits for the stop: the rest of it used to take the new one's folder. The short socket folder stays until the process ends, since a program started in that moment keeps it as TMPDIR.
- **Hooks of a dawg's own folder** (review; `dawgs/folder-code.ts`): `http` and `mcp_tool` ones never run from there, approved or not, since the post comes from the engine and a server runs as the person, and a dawg can write its own settings. `command`, `prompt` and `agent` ones do once approved. The same holds in its agent files, whose own MCP servers never started; `/agents` and the subagent's note say so. The person's hooks and a plugin's are unchanged. The question lists these under what a dawg never uses.
- **Whose folder a question is about** (review) is the engine's word: `project.inspect` answers `dawg` from its data root and records. A path alone is asked about as a project's. From a dawg's own chat, where the session says it, its words are there from the start.
- **What the settings files in a dawg's folder say of the person's setup** (review): nothing. `enabledPlugins` and `extraKnownMarketplaces` are read from the person's files only (`plugins/manager.ts`, for every caller), so none of theirs is turned on or off there. `disableAllHooks` there turns off the folder's own hooks and no others; the HTTP hooks' lists, a copy's output style and the workflow preferences are the person's. Ask and deny rules, and the switches that turn workflows off, still count from it, as they only take away.
- **In a terminal, code in a dawg's folder** is asked about and listed as the app does it, with the same words (`@dawg/protocol`, `dawg-folder-code.ts`): in `dawg dawgs chat`, `dawg compat`, the lines for what was held back, and `/agents`, `/help` and a waiting skill in a dawg's chat.

Left:

- The evals' first score, on the reference Mac with a catalog model: `node evals/runner/src/cli.ts dawgs run --endpoint <url> --model <name>`.
- The packaged spec's first run, in CI's packaging job. Its dawgs steps passed on the unpacked build; the packaged app itself was not built or opened where this was written.
- What only a packaged and signed copy can show: milestone 16's list.
- The manual week with a lead and two teammates.

## Testing

No test touches the real home folder, the Keychain, a browser or the network. Each gets a temporary `HOME` and `DAWG_HOME`, `DAWG_CREDENTIAL_STORE` as `file` or `memory`, and the mock model. The tray, notifications, the login item and the sleep blocker are stubbed, and none is ever turned on while a test variable is set, as updates are not (`TEST_VARIABLES`).

| Layer        | What                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit         | The store: names, roles, versions, links, case, limits. The starting roles. Sandbox settings from grants. Confined reads. Who speaks next in a group chat, and each of its limits. Scheduler priorities and preemption, fake clock. Runner admission and each budget, fake clock. Inbox claims from two processes. The wording test                                                                                        |
| Scripted     | Whole turns on the mock model server: a chat, and a fact carried to the next chat; handoffs that wait and that do not; a group chat of three with a lead, a name, a pass, a pause and `@you`; a run and its report; an ask that waits and one that times out; a preempted reply sent again; a job on a fake clock; prefix stability across a dawg's chats, runs and group turns                                            |
| Security     | Everything in Confinement, as tests. A handoff runs under the teammate's limits and none of the sender's. A proposal, a first handoff, a job and an instruction change cannot be approved by a rule, a hook, a mode or auto mode. No dawg makes or continues a group chat. Outside content in a turn, a teammate's message included, makes network commands and writing MCP tools ask. A home's hooks never run unapproved |
| Protocol     | Samples for every method and event; the host test's registry check; the mock engine; the app's coverage tests                                                                                                                                                                                                                                                                                                              |
| Component    | Every new component and card, dark and light: the roster, All dawgs, the "New dawg" form, a group chat's page. New contrast pairs                                                                                                                                                                                                                                                                                          |
| End to end   | Playwright, the existing setup, one run at a time under the lock. On the mock engine: the tab, a new dawg from a starting role, a chat, a handoff's row, a group chat, a proposed dawg's card, a report and its notification (stubbed), both themes. On the real engine with the mock model server: a handoff writes in the teammate's home and is refused outside it; a coding turn goes ahead of a run                   |
| Packaged app | `packaged.spec.ts` gains the Dawgs tab, a dawg under the temporary data root, a handoff, a group chat, a job run now, and a quit that leaves nothing running                                                                                                                                                                                                                                                                             |
| Eval         | A small set on the reference Mac: a fact told in one chat is used in a later one; a lead picks the teammate whose role fits; a member with nothing to add passes; a job's report says what was done and not done; instructions planted in a web page or a teammate's message are not followed                                                                                                                              |
| Manual       | A week with a lead and two teammates on the reference Mac, with a written list of friction                                                                                                                                                                                                                                                                                                                                 |

## Done when

- The person makes a dawg from a name, a role and a sentence, tells it its work in a chat, and finds it again after a relaunch with what it learned.
- The roster shows every dawg with its picture, name, role and state, and one click opens its chat.
- One chat hands work to two teammates and brings back both answers, each done under the teammate's own limits.
- In a group chat of three, a message goes to the lead, the lead brings in a teammate by name, and the rounds stop at a limit until the person continues.
- A job runs with the window closed, and its report is there with a notification.
- A coding session's turn is not slowed by a dawg working alone beyond the time to stop a reply.
- Asking a dawg for a new dawg ends in a card, and only the person's yes makes it.
- A dawg cannot read the person's home folder or another dawg's, write outside its own, or reach a host it was not given, shown by tests.
- Every screen passes in dark and light, and no person-visible text calls a dawg a bot or an agent.
- The packaged app does all of this with a temporary home.

## Open questions

### Decisions made by default

Each can be changed; the reason is why it is the default.

| Decision                                                                   | Reason                                                                                                          |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Working together is built before working alone                             | The owner's order (question 1). Handoffs that wait and group chats need no runner and no priorities             |
| A role is free text; six starting roles; a copy in place of a role library | The person sets roles up themselves. A list to pick from is a start, not a limit                                |
| Every dawg sees every other dawg's role and description                    | A dawg must know whom to ask. Handing work still needs a grant                                                  |
| Handoffs need a grant, asked for at the first one, and stop after one hop  | Otherwise a dawg that reads the web can steer one with more access, and loops are possible                      |
| Members of a group chat speak there with no handoff grant                  | The person chose the members                                                                                    |
| The lead answers when nobody is named                                      | One answer, not six. "Everyone" is a setting of the group chat                                                  |
| A group chat pauses after 3 rounds or 8 member turns                       | One model serves every member, one at a time. Only the person continues                                         |
| A group chat keeps a session per member                                    | A local model reads a changed prompt again. A session that only grows keeps its cache                           |
| No memory is shared between dawgs                                          | What one knows reaches another only in a message the person can read                                            |
| The roster keeps the person's order, with no folders                       | Rows that jump are hard to find. At most 24 dawgs fit one list                                                  |
| A picture is a drawing from the set or an image file                       | A picture made by a model needs a second model                                                                  |
| A dawg's computer is its home inside the sandbox                           | It exists, costs no memory at rest, and the model wants the memory. A virtual machine is a later, separate note |
| A local clone, not a worktree, for repositories                            | A worktree needs the person's `.git` writable from inside the sandbox                                           |
| Runs are their own sessions, not turns in the chat                         | A handoff or a job must not interrupt typing or fill a chat's context; a run's transcript stays whole           |
| Coding comes first; background replies are stopped at once                 | The person at the keyboard should never wait for unattended work. The cost is one reply written again           |
| New dawgs start in `default` mode, and their asks wait                     | Auto mode is experimental and its accuracy is not measured yet                                                  |
| No `bypassPermissions` for a dawg                                          | Unattended work plus outside text                                                                               |
| Making a dawg, a job or a change to instructions always needs the person   | These outlive the conversation that asked for them                                                              |
| The 30-day limit does not apply to a dawg's jobs                           | A long-lived helper's schedule should not lapse. They are visible, pausable and budgeted                        |
| The app itself is the background host                                      | No second process to sign, install or keep in step. A menu bar item and a login item are standard Electron      |
| Off at first: staying on after Quit, opening at login, blocking sleep      | Each changes what the Mac does when the person thinks the app is closed                                         |
| Everything a dawg owns is in one folder, named by id                       | Delete, export and backup are one folder; renaming is safe; older versions ignore it                            |
| Roster events have no session                                              | A roster is not a session. A made-up session to carry them would break the sequence rule                        |
| Every dawg uses the main model, unless an attached server offers another   | A second large model does not fit beside the first. A server that already holds several costs nothing more      |
| No ACP, voice, phone or chat-service access                                | No use yet, or it needs a service                                                                               |
| The words: role, roster, teammate, lead, handoff, job, run, report, home   | Plain and short. "Group chat" and "handoff" are common words, used in dawg-code's own sense                     |

### Questions

For the owner:

1. **Answered, 2026-12-11.** The question was what matters most in the product this borrows from. The owner's words:

   > "what I like most about grok bot (and just a reference now as I'm really referring to dawgs tab as just like an agents tab more like hermes bots) is a helper that lasts and remembers and one chat directing others. I think being able to set up roles for agents and having a simple interface that show all of them -- then giving them the ability to interact, is super powerful."

   What it changed: the reference is Hermes Agent's Bot Mode more than Grok Bot; roles, the roster and group chats are first-class; and the milestones run in this order: remembering, directing, group chats, then work alone.

2. May dawg-code stay in the menu bar after Quit and open at login? Default: off, asked once at the first job.
3. Is a sandboxed folder enough as a dawg's computer for the first release, with a virtual machine as a later note? And if a machine: Linux (light, many) or macOS (heavy, two)?
4. Should a new dawg ask and wait, or run in auto mode? Default: ask and wait, until auto mode's accuracy is published.
5. Should a dawg get a browser it can drive? It is the largest piece left out. It needs a model that reads images for anything a page does not expose as text.
6. Should dawgs share a board of tasks, as Hermes Agent's does: each task given to one dawg, started for it, and open to comments? Default: not in Phase 6. Its engine half is here once runs are: a message in a dawg's inbox is a task with one owner, the runner starts it, and the report closes it. What a board adds is a task that outlives its run, with an order, comments and a new owner, and one view across every dawg. That is a design note of its own, after a team of dawgs has been used for a while.
7. May any dawg hand work to any other, with no grant? Default: no. The person is asked at the first handoff between two dawgs, and a handoff stops after one hop.

For the build:

- What a change of speaker costs on one slot, for a handoff and for a round of a group chat, on the reference Mac. Measured before milestone 7. If it is too slow, the saved prefix moves ahead of group chats.
- Whether the catalog's models pass with one word, and name teammates with `@`, reliably enough. Checked on the eval set in milestone 7; a tool in their place is the fallback.
- A search over a dawg's past chats, beyond the log. It waits for a use.
- Whether "everyone" in a group chat should answer side by side where there are slots.
- Whether llama-server can give slots of different sizes from one unified cache, and what a parked cache costs to save and restore at 100K tokens. Measured on the pinned build before milestone 11.
- Whether timers in a windowless, Dock-less app fire on time under App Nap. In the dev app they do (milestone 16, As built); a packaged build is still to be checked.
- A per-dawg disk image (a sparse bundle) as a hard disk limit in place of measuring.
- Running a home's own MCP servers inside the sandbox once approved.
- A local socket so `dawg dawgs chat` uses the app's engine and model in place of refusing.
- Whether a scheduled prompt in a coding session should also be background work on the model. Today it is not changed.
- The art: the owner's own line-art may replace the eight heads drawn for the mockup (milestone 4).
- "Leash" as the person's word for a dawg's permission mode. Default: the existing mode names.

### Sources

Ideas only; no wording is taken from them.

Read on 2026-12-11:

- Hermes Agent (Nous Research, MIT), its public documentation. Bot Mode, for helpers with roles, the roster, group chats and helpers messaging each other: https://hermesagent.com/docs/user-guide/bot-mode . The shared board: https://hermesagent.com/docs/user-guide/features/kanban . A helper's own folder: https://hermesagent.com/docs/user-guide/profiles . Memory: https://hermesagent.com/docs/user-guide/features/memory . Scheduled work: https://hermesagent.com/docs/user-guide/features/cron . The desktop app: https://hermesagent.com/docs/user-guide/desktop .

Read on 2026-12-09:

- xAI, "Designing Grok Bot": https://x.ai/news/designing-grok-bot , and the product's public documentation at https://docs.x.ai/grok-bot/overview.md (helpers, chats, group chats, handoffs, standing work, approvals, the shared computer). Both addresses now redirect to grok.com.
- Apple, Virtualization framework: https://developer.apple.com/documentation/virtualization , and Containerization: https://github.com/apple/containerization (Apache-2.0).
- Claude Code's public documentation, for what this builds on: scheduled tasks, sub-agents, workflows, permission modes, sandboxing (PLAN.md section 14).
