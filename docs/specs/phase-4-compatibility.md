# Phase 4 — Compatibility

_Draft spec. Roadmap: [PLAN.md](../../PLAN.md) section 9. Shared conventions: [README](README.md)._

## Outcome

Point the app at a project and a home directory already set up for Claude Code, and it loads and runs what it finds: hooks, skills, custom commands, subagents and MCP servers. This phase also adds the remaining features a regular user expects: checkpoints and rewind, a sandbox for shell commands, web tools, and memory.

## Scope

**In**

- `packages/compat`: readers for each Claude Code convention.
- Hooks, skills, custom commands, subagents, MCP.
- Checkpoints and rewind.
- macOS sandbox for shell commands.
- Web fetch and web search.
- Auto memory.
- A trust prompt for project-supplied code, a compatibility report, and a compatibility test suite.
- The UI each feature needs.

**Out**

- Plugins and marketplaces, output styles, status line, keybindings, LSP, scheduled tasks, workflows (Phase 5).

## Depends on

- Phase 2: the tool registry, permission engine, settings loader, sessions.
- Phase 3: the UI for prompts and panes.

## Design

### Principles

1. **Read their formats, keep our state.** Files under `.claude/` and `~/.claude/` are parsed read-only. Equivalent `.dawg/` locations are read too and win on conflict.
2. **The public docs are the contract.** Each reader is built from the documented format, with fixtures written by us from those docs. Fields we do not support are reported, not silently dropped.
3. **Project-supplied code needs consent.** Hooks and MCP servers defined inside a project run arbitrary commands. The first time a project is opened, and whenever those definitions change, the app lists them and asks before enabling any. Approval is stored per project, keyed by a hash of the definitions.
4. **Model fields are mapped, not obeyed.** Agent and skill files may name Anthropic models (`sonnet`, `haiku`, `inherit`). Every name maps to the session's model unless the user sets an alias, for example pointing `haiku` at a small utility model.

### Hooks

**Source.** The `hooks` key of any settings file, in the documented shape: event name → list of `{ matcher, hooks: [handler] }`.

**Running a hook**

| Step        | Behaviour                                                                                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Match       | `*` or empty matches all; otherwise exact tool names, `A\|B` alternatives, or a regular expression, against the tool name                                                                     |
| Input       | JSON on stdin: the documented common fields (session id, transcript path, working directory, event name, permission mode) plus the event's own (tool name, tool input, tool response, prompt) |
| Environment | `CLAUDE_PROJECT_DIR` and `DAWG_PROJECT_DIR`, plus the settings `env`                                                                                                                          |
| Concurrency | All handlers matching one event run in parallel; identical commands run once                                                                                                                  |
| Exit 0      | Success. Standard output is parsed as JSON if it is JSON; for prompt-submit and session-start it is otherwise added to context                                                                |
| Exit 2      | Blocking. Standard error is given to the model, and the action is stopped where the event allows it                                                                                           |
| Other exit  | Non-blocking error, shown to the user, execution continues                                                                                                                                    |
| JSON output | The documented fields: permission decision (allow / deny / ask) with a reason, modified tool input, added context, stop / continue                                                            |
| Timeout     | The documented default per handler type, overridable per handler                                                                                                                              |

**Handler types,** in build order: `command` first; then `http`; then `prompt` and `agent`, which call the local model; then `mcp_tool`.

**Events,** in build order. Claude Code documents more than 30; the tiers reflect how often real configurations use them.

| Tier | Events                                                                                      |
| ---- | ------------------------------------------------------------------------------------------- |
| 1    | PreToolUse, PostToolUse, UserPromptSubmit, Stop, SessionStart, SessionEnd, Notification     |
| 2    | PermissionRequest, PostToolUseFailure, SubagentStart, SubagentStop, PreCompact, PostCompact |
| 3    | The rest, as each underlying feature exists                                                 |

A pre-tool-use decision feeds the permission engine: `deny` wins over everything, `allow` skips the prompt but not deny rules, `ask` forces a prompt.

**Known gap.** Hooks get a transcript path, and some scripts parse that file. Our transcript format is our own, so those scripts will not work unchanged. The compatibility report flags hooks that read the transcript.

As built (2026-11-27, round 3): tiers 1 and 2 run with all five handler types, each on the events the reference lists for it (an agent hook on PermissionRequest, or a prompt hook on PreCompact, is reported and skipped). Tier 3 runs PostToolBatch, UserPromptExpansion (skills, custom commands and MCP prompts, checked before they expand, so a block also stops a skill's inline shell; `command_source` is `userSettings`, `projectSettings` or `mcp`), StopFailure, and Elicitation and ElicitationResult. Where the docs leave room, dawg settles it so:

- **PermissionRequest** runs only where a prompt would be shown, or where nobody can answer one (headless, a client without prompts); its allow then runs the call instead of refusing it. Deny wins over allow. A new input is checked against the tool's schema and the rules again: a deny rule refuses it, and an ask rule asks the person with the new input. `updatedPermissions`: `addRules` for the session, or saved to the project's personal dawg file for `localSettings`; `projectSettings` and `userSettings` hold for the session only, since dawg never writes Claude Code's files; `setMode` only to a mode the settings allow; `addDirectories`. `replaceRules` and `removeRules` are not applied. A prompt hook's `ok: true` grants the request; `ok: false` leaves the prompt to the person.
- **PostToolUseFailure** runs after a call that ran and failed (it threw, or its result is an error), not after one the person stopped or one that was refused. A shell command's `error` starts with `Exit code N`.
- **PreCompact and PostCompact** run around `/compact`, "summarise from here" and automatic compaction, not around trimming one oversized result. A blocked manual compaction ends as failed, with the reason; a blocked automatic one is skipped, and a context overflow then fails the request.
- **http**: redirects are not followed, so `allowedHttpHookUrls` holds for the address the event reaches; an empty list allows nothing. **prompt** asks the helper model, else the session's, with any `model` mapped. On PreToolUse, `ok: true` lets the call go on to the usual permission check; it is not an allow. **agent** runs as a read-only subagent (Read, Grep, Glob, 50 requests at most), listed with the session's agents as type "hook"; it fires no subagent hooks of its own, and a subagent's own agent hooks fail, since subagents start no agents. **mcp_tool** calls go through the session's servers with no permission check, wait for a server still connecting on events that can block, and are skipped on SessionStart at launch.
- **Elicitation** hooks run before the form is shown, also where nobody could answer it (headless): an accepted form must pass the same check as the person's answer, or it is refused and the person is asked; a decline wins over a cancel, and a cancel over an accept. When a hook answers, ElicitationResult hooks do not run. **ElicitationResult** runs on every answer the person gives; an accept without `content` keeps theirs, and the result is checked against the form too. Notification hooks get `elicitation_dialog` (or `elicitation_url_dialog`) when a request has waited as long as a permission prompt would, and `elicitation_response` once it is answered. A subagent's request runs the parent session's hooks, since it is shown there.
- `once` is ignored in settings files and `async` is honoured on command hooks only, as documented; a project's hooks of every type wait for consent, and the trust dialog says where an http hook sends events and which variables go with them.
- Left for later in tier 3: built or ruled out in round 4 (below).

As built (2026-12-04, round 4): tier 3 also runs InstructionsLoaded, CwdChanged, DirectoryAdded, ConfigChange, PreSkillShellCommand, WorktreeCreate, and PreModelSwitch and PostModelSwitch. They fire in the engine, so the app, the command line and headless runs behave alike; the compatibility report and Settings → Hooks list them as running.

- **`replaceRules` and `removeRules`** now apply. Each entry changes only the rules of the level its `destination` names, in the list its `behavior` names; `replaceRules` with no rules empties that level's list.
  - `session`: the rules the session holds in memory.
  - `localSettings`: dawg's `.dawg/settings.local.json` is edited (the file "always allow" writes) and read again at the next turn. Rules from Claude Code's `.claude/settings.local.json` change in memory, for this session only. If the write fails, the whole change holds in memory for the session and the session says so.
  - `projectSettings` and `userSettings`: in memory, for this session only; no file is written.
  - So a removal never weakens a rule from Claude Code's files beyond the session. dawg has no managed settings, and command-line rules belong to no destination, so nothing reaches them. In-memory changes are laid over the rules again each time the settings files are read again; this also keeps round 3's `projectSettings` and `userSettings` additions past a reload. In a subagent only `addRules` to the allow list applies, as before. `removeDirectories` is not applied.
- **InstructionsLoaded** runs in the background for:
  - each instruction file at session start (`session_start`) and after a compaction (`compact`);
  - each file one imports (`include`, with `parent_file_path`; a nested import names the top file);
  - each file a tool's read or write made relevant (`nested_traversal`, or `path_glob_match` with `globs`), with `trigger_file_path`.

  An AGENTS.md read directly fires nothing, as documented, and `memory_type` is never `Managed`.
- **CwdChanged** runs in the background after a batch of tool calls in the main conversation that left the shell in another folder. `watchPaths` is ignored and `CLAUDE_ENV_FILE` is not given.
- **DirectoryAdded** runs in the background after `/add-dir` (`slash_command`). It does not run for `--add-dir`, a hook's `addDirectories`, or a folder already inside a working directory. Its `systemMessage` and failure count reach the model with the next prompt; dawg does not reply on its own.
- **ConfigChange** runs at the start of a turn, before changed settings files are read again, with the hooks in force before the change: once per changed file, sources `user_settings`, `project_settings` or `local_settings`. There is no `policy_settings`, and skills are not watched. A block keeps the settings in force; the transcript shows the block without its reason. The change is asked about again only once the files change again, and then for every file that still differs. The session's own writes ("always allow", a hook's rule change) apply without asking.
- **PreSkillShellCommand** runs after every injected `!` command of a skill or custom command has passed the permission check, and before the first one runs. It also runs in a subagent's session.
  - Matcher `Bash`; `if` rules are matched as for Bash.
  - A blocked command's output is replaced by `[not run: blocked by hook: <reason>]`; `continue: false` fails the invocation with `Operation stopped by hook: <reason>`; a prompt or agent hook blocks every command it matches.
  - `invoked_by` is `user` for a typed command, `claude` for the Skill tool, and `other` for a subagent's preloaded skill. `command_source` is set as for UserPromptExpansion.
- **PreModelSwitch and PostModelSwitch** run around `/model <name>` (`source: "command"`) and the protocol's `session.setModel` (`"picker"`: the app's model picker, and the command line's `--model` on resume). There is no `auto` or `resume` source.
  - A block, deny, ask (dawg has no confirmation step) or timeout keeps the model, and the switch fails with the reason.
  - PostModelSwitch runs in the background. What it adds goes with the next request, which waits up to 5 s for it, and only the last switch's output is kept.
  - Input values: `requested_model` is the name as asked, `cache_ttl` is `"5m"`, `estimated_cache_write_usd` is 0 and `pricing` is `"default"`. `prompt_cache_warm` is true when the conversation had a response in the last 5 minutes.
- **WorktreeCreate**: for a subagent with `isolation: worktree`, the parent session's hooks replace git.
  - The path is a command's last non-empty line of stdout (ANSI codes stripped), an http hook's `worktreePath`, or an mcp_tool hook's last line. A relative path resolves against the session folder.
  - A failed hook fails the agent's start, as does an absolute path with `.` or `..` segments, a path through a symbolic link inside the repository, or a path that is not a directory.
  - The agent works in that folder, which is always kept when the agent ends. The app's worktree sessions are still made by the app with git, without hooks.
- Not supported, with the reason the report shows:
  - Setup: dawg has no `--init`, `--init-only` or `--maintenance`.
  - PermissionDenied: dawg has no auto mode.
  - TeammateIdle: dawg has no agent teams.
  - TaskCreated and TaskCompleted: dawg has TodoWrite, not the Task tools, and Claude Code does not fire them in a session without the Task tools either.
  - FileChanged: dawg has no file watcher in the session.
  - MessageDisplay: dawg streams the model's text and keeps no display text that a hook's replacement could take the place of.
  - WorktreeRemove: the app removes its worktrees without hooks, and Claude Code does not run it for a subagent's worktree.
- Left for later in tier 3: built in round 5 (below), except Setup and MessageDisplay.

As built (2026-12-05, round 5): tier 3 also runs FileChanged and WorktreeRemove, and WorktreeCreate reaches the app's worktree sessions. The report and Settings → Hooks list them as running.

- **FileChanged** runs in the background, in a main session. It watches the literal names its matchers give (`.envrc|.env`) in the shell's folder, following it after a CwdChanged, and the absolute paths the last SessionStart, CwdChanged or FileChanged hook returned as `watchPaths`. Each return replaces that list, and an empty one clears it. Each file is followed through its folder with Node's own watcher (not recursive), so a create, an editor's replace and a delete are all seen. Changes within 200 ms make one event: `add`, `change` or `unlink`. A file whose folder does not exist yet is watched from the nearest folder above it that does (at most eight folders up, still not recursive). The watch moves down as each folder appears, and a file already there when its folder is reached counts as added.
- **`CLAUDE_ENV_FILE`** goes to SessionStart, CwdChanged and FileChanged hooks. It is a file beside the session's transcript: `hook-env/session.sh` for SessionStart, and `hook-env/cwd.sh` for the other two, emptied at each CwdChanged. Bash sources both, in that order, before each command, so their `export` lines reach later commands. Opening the session again (resume, `/clear`, a fork) empties them; a compaction keeps them. A subagent's commands do not source them.
- **WorktreeCreate and WorktreeRemove for the app's worktree sessions** (`worktreeHooks.create` and `worktreeHooks.remove`):
  - Before it makes a worktree, the app asks the engine. The project's WorktreeCreate hooks, read with its settings and its approvals, replace git when the person approved them. The path they give is checked as for a subagent's worktree.
  - Hooks still waiting for approval do not run: git makes the worktree, and the app says why.
  - dawg records the worktrees hooks made, in the data root. When such a session cannot start, its WorktreeRemove hooks remove the worktree in place of git. A folder they leave is kept, and its branch is never touched.
  - Review fix: archiving or deleting the session never removes a worktree a hook made, because the hook chose where it is and what is in it. The folder is kept, and the notice says where it is and that a project hook made it. `worktreeHooks.remove` runs the hooks only when the removal is `confirmed`. The app confirms one on its own only for a worktree its session never used. It has no place yet for removing a worktree on purpose (left).
  - Review fix: the path a WorktreeCreate hook returns, for an app worktree or a subagent's, is refused when it is `/`, the home folder or one of its parents, the project folder or one of its parents, the data root, or anything inside a `.git` folder. `<project>/.worktrees/x` is fine.
  - `session_id` is empty at create, since no session exists yet; `transcript_path` is always empty.
- An agent run as the main session adds its file's hooks on every event, with `agent_type` set to its name (Subagents, below).
- Still not supported: Setup, since dawg has no `--init`, `--init-only` or `--maintenance`; MessageDisplay, since the app and `dawg` show the streamed text itself and keep no display-only copy for a hook to replace. PermissionDenied, TeammateIdle, TaskCreated and TaskCompleted are as in round 4.
- Left for later in tier 3: Setup if dawg gains an init or maintenance mode, and MessageDisplay if it gains a display-only copy of the model's text.

### Skills

**Source.** `<root>/skills/<name>/SKILL.md` with front matter, where root is `~/.claude`, `~/.dawg`, a project's `.claude` or `.dawg`, or a nested directory's.

| Aspect           | Behaviour                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Listing          | Each skill's name and description go into the static prompt, sorted, at session start. This is the only part always in context. |
| Invocation       | The `Skill` tool loads the body. Supporting files are read on demand with `Read`.                                               |
| User invocation  | `/<name> [arguments]`, unless the skill opts out                                                                                |
| Substitutions    | `$ARGUMENTS`, the skill-directory variable, and inline shell output, which goes through the permission engine                   |
| Front matter     | Name, description, allowed tools, model (mapped), "run in a forked context" (runs as a subagent), and the invocation switches   |
| After compaction | Loaded skill bodies are re-attached, within a size cap                                                                          |

Skills added while a session is running appear in the next session, so the cached prefix is not invalidated mid-conversation.

### Custom commands

`<root>/commands/**/*.md`, the older form of user-defined slash commands. Each file becomes `/<name>`, with subdirectories as a namespace. Front matter (description, argument hint, allowed tools, model) and `$ARGUMENTS` / positional arguments are supported. Internally a command is registered as a user-invocable skill.

### Subagents

**Source.** Markdown files with front matter in `<root>/agents/`. Name and description are required; tools, disallowed tools, model (mapped), permission mode, turn limit, skills, background and isolation are honoured.

**Built in:** `Explore` (read-only search), `Plan` (read-only design), `general-purpose`. Their prompts are written for this project.

**The `Agent` tool** takes a description, a prompt, an agent type, and optional background and isolation flags.

| Aspect      | Behaviour                                                                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Context     | A fresh history with the agent's own prompt and tool subset. A _fork_ starts from a copy of the parent's history instead.                 |
| Transcript  | Its own file under the session's `subagents/` folder                                                                                      |
| Permissions | Inherits the parent's rules and mode unless the agent file sets a mode. Prompts are shown in the parent session, labelled with the agent. |
| Result      | The agent's final message is returned to the parent as the tool result                                                                    |
| Background  | The tool returns at once; the parent is told when the agent finishes                                                                      |
| Isolation   | Optionally runs in its own git worktree                                                                                                   |
| Follow-up   | A finished or idle agent can be sent another message by id                                                                                |

**Scheduling on one model.** Each running agent needs a cache slot. The main agent holds slot 0; subagents take free slots and run in parallel when there are enough, and queue when there are not. The UI shows queued agents as queued. A fork is cheap to start because it shares the parent's cached prefix.

As built (2026-11-27, round 3):

- `memory` and `mcpServers` are honoured too. Settings → Subagents (named so because "Agents" is kept for a later feature) lists every definition a project's new sessions get, built-ins included, as loaded, partly supported, needs approval, invalid or overridden (`project.subagents`), with "Open file". Its "New subagent" form writes `<name>.md` (lowercase words joined by hyphens, as the docs describe names) to `~/.dawg/agents` or the project's `.dawg/agents`, never under `.claude` and never over an existing file (`subagent.create`). `/agents` opens that page in the app and prints the listing, with the session's own agents, in `dawg`; Claude Code's own `/agents` now only says where the files go.
- MCP for typed agents: with no `tools` list an agent gets the session's MCP tools; a list narrows them by exact name, by a prefix ending in `*`, or by a server alone (`mcp__github`, as permission rules name a server); `disallowedTools` takes them away the same way, by prefix as documented. dawg settles what the docs leave open: a server named in `mcpServers` (by reference or inline) is granted whole beside a `tools` list, and inline servers add to the session's rather than replace them. ToolSearch, CallMcpTool and the resource tools reach only the agent's servers and tools. Read-only built-ins get no MCP tools.
- An inline server in a project's agent file is project code: it is in the trust hash and starts only once the project's code is approved, and never gets the variables a project's server is denied. One in Claude Code's agent files in the home folder (`~/.claude/agents`) runs code dawg did not write, so, like Claude Code's user hooks, it waits for approval given once for every project (decided 2026-11-27); that file's tool grants and mode need none. One in the person's own `~/.dawg/agents` needs no approval.
- As documented, the model cannot send more work to an agent the person stopped.
- Left at round 3: built in round 4 (below), except what its own "Left" names.

As built (2026-12-04, round 4):

- **The `Agent` tool's `name`, `model` and `effort`.** `model` takes the documented aliases (`sonnet`, `opus`, `haiku`, `fable`) and is mapped like a file's, winning over it. `effort` (`low` to `max`) wins over the file's, which wins over the session's; it goes to the model's nearest listed level (the highest below, else the lowest above), and the result says so when it moved or when the model has no levels. Unknown values are accepted with a note, not refused. A `name` reaches the agent by `SendMessage` (`to` takes an id or a name). Names are unique among working agents: a call that takes the name of one still working is refused, naming it. A finished agent's name may go to a newer one; a message by name then reaches the newer agent only if the model already reached it, and is otherwise refused, naming both ids. Names shaped like `agent-N` are refused. The Agent card, the Tasks pane, `dawg`'s lines and `/agents` show the name.
- **`--agents`** takes the documented JSON (inline; a file path only with `-p`, as documented), carried on `session.create` and `session.resume` as `agents`. These agents win over every file of the same name and need no approval; `color` and `experimental` are accepted and ignored. As with `--mcp-config`, on a resume they apply for this opening only, and a session already open refuses them.
- **Agent-file fields.** `hooks` run only while the agent works, inside it: PreToolUse, PostToolUse, PostToolUseFailure and PermissionRequest on its calls, and `Stop` as SubagentStop when it ends. A project file's hooks are in the trust hash; Claude Code's in `~/.claude/agents` wait for one approval for every project; the person's `~/.dawg/agents` need none. `effort` as above. `omitClaudeMd` leaves out all the instruction files (CLAUDE.md, CLAUDE.local.md, AGENTS.md and rules). `autoCompactWindow` (at least 100,000) caps the window its compaction counts against. `color` (the documented eight) marks the agent on its card, in the Tasks pane, in Settings → Subagents and in `dawg`'s lines where colour is on; it is never the only sign of which agent it is. `initialPrompt` is read and reported: it applies only to an agent run as the main session.
- **Background.** A custom agent whose file does not set `background` starts in the background unless the call passes `run_in_background: false`; `background: false` keeps it in the foreground unless the call asks; `background: true` always runs there. Built-ins and forks stay in the foreground unless asked.
- **Stopped by you** is kept on the agent (`stoppedByPerson`) and survives a resume, so `SendMessage` to it, by id or name, is still refused.
- **Settings → Subagents** shows colour (by name, with its mark), effort, instructions, compaction, initial prompt, and each hook with whether it waits for approval, is approved or runs without asking. "New subagent" gains effort and colour, and still writes only under `.dawg`.
- Left at round 4: built in round 5 (below), except agent-team names.

As built (2026-12-05, round 5):

- **An agent as the main session.** It is started three ways:
  - `--agent <name>`, interactive and with `-p`;
  - the `agent` setting, from the highest-precedence settings file that sets it (`--agent` wins);
  - an Agent choice in the app's New session dialog, which offers the person's, the project's and the plugins' agents. It starts on the agent the `agent` setting names, and its hint says which file names it. "None" runs the session as no agent at all (`session.create`'s `agent: null`), whatever the setting says.

  The agent travels as `session.create`'s `agent` and is kept in the session's record, so a resume runs as the same agent; `--agent` is refused with `--continue` and `--resume`. An unknown `--agent` is refused (exit code 2 in `dawg`); an unknown `agent` setting is skipped with a notice. `--agent` and the setting find plugin agents too (`plugin:name`), on the plugin's own approval.
- **What the session takes from the agent.**
  - Its prompt replaces dawg's core instructions. An empty prompt keeps them, and a built-in adds its role. CLAUDE.md files still load, and `omitClaudeMd` and `autoCompactWindow` are ignored, as documented.
  - Its `tools` and `disallowedTools` narrow the session's tools. `Agent(a, b)` limits the agents it may start.
  - Its `permissionMode` and `effort` apply unless the person chose others. Its `model` is mapped, and a notice names it.
  - Its MCP servers, memory folder and hooks join the session's, with the same approvals as for a subagent.
  - Review fixes:
    - An agent that a project's settings file names (`.claude/settings.json`, `.claude/settings.local.json`, `.dawg/settings.json`, `.dawg/settings.local.json`) never gets bypassPermissions, approved or not. The session starts in its usual mode, with a notice. `--agent`, the dialog's choice and the person's own settings keep the rules above.
    - The session records that its mode came from the agent. Each opening (resume, `/clear`) works the mode out again from the agent as it is then: its approval, the rule above and the settings. A mode the person or the model chose later is the session's own and is kept.
- **`initialPrompt`** is the first turn of a new session: the engine submits it once `session.create` has answered. When a prompt follows at once (`promptFollows`: `dawg -p`, or a prompt on the command line), it goes before that prompt instead, with a blank line between. It is not sent again on a resume or after `/clear`.
  - Review fixes:
    - A custom command or skill in it runs as the command, with its own consent. One of dawg's own commands (`/mode`, `/add-dir`, `/permissions` and the rest) never runs: the prompt is not submitted, and a notice names the command. This is a deliberate difference from Claude Code, because a prompt nobody typed must not change the session's own settings.
    - An agent file that needs approval (a project's, Claude Code's `~/.claude/agents`, or a plugin's) needs it for its `initialPrompt` too. The prompt is in the trust hash, and the approval list shows it word for word. Until it is approved, the session opens without it, with a notice. The person's `~/.dawg/agents` need none.
- **The agent's name** shows in the app's title bar ("agent · name"), in `dawg`'s opening line, and in `-p`'s JSON (`agent`). Session info carries it as `agent`.
- **Typing into an agent's transcript** (`subagent.send`).
  - In the app, a finished, failed or stopped agent's transcript takes a message, and the agent goes on with it in the background. When it ends, the session hears that it was the one "the user sent a message to". A running agent takes none.
  - The person's message lifts "stopped by you", so the model may send it more again. Until then the model's `SendMessage` to it stays refused.
  - `dawg` has no view of an agent's transcript, so there is no natural place for this there; it is not offered.
- **Environment variables.**
  - `CLAUDE_CODE_SUBAGENT_MODEL` (with `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`), `CLAUDE_CODE_EFFORT_LEVEL` and `CLAUDE_CODE_SUBAGENT_EFFORT` are read from the engine's environment, with the settings files' `env` laid over it.
  - A subagent's model comes from its call, then its definition, then the variable, then the session, unless forced. `CLAUDE_CODE_EFFORT_LEVEL` sets every request's effort, over everything; `auto` sends none.
  - Models are mapped and named in a note, and effort levels go to the model's nearest level.
- **Agent-file hooks** now also run inside a subagent on PostToolBatch, PreCompact, PostCompact, StopFailure, PreSkillShellCommand and InstructionsLoaded. Hooks on other events are reported, with the reason, and run when the agent is the main session.
- **Agent memory folders (review fix, for subagents and the main session alike).** A memory folder is used only when its real path is the real project folder (or, for `user` scope, the data root) followed by `.dawg/agent-memory/<name>` (`agent-memory-local` for `local`). When a link anywhere on that path leads elsewhere, the agent's memory is off, with a notice. The permission to write there without asking follows where each file really leads, and is checked again at every call.
- Left:
  - names for agent teams (reported; dawg has no agent teams);
  - an agent choice for a folder that is not a git repository, which the app starts without the dialog;
  - built-in agents in the dialog;
  - an `initialPrompt` that is a command answering without a turn is dropped when no prompt follows;
  - a deliberate "Remove worktree" in the app, with a confirmation naming the folder, for a worktree a hook made.

### MCP

Built on the official TypeScript SDK.

**Configuration sources,** highest precedence first: a session's own additions, the project's `.mcp.json`, the user's `~/.dawg/mcp.json`, and servers imported from Claude Code's user configuration. Importing from another tool's configuration is an explicit, one-time action that shows what will be copied, because that file can contain credentials.

| Aspect              | Behaviour                                                                                      |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| Transports          | stdio and streamable HTTP; legacy SSE for older servers                                        |
| Variables           | `${VAR}` and `${VAR:-default}` expansion in commands, arguments, URLs and headers              |
| Trust               | Project-defined servers need approval (principle 3)                                            |
| Auth                | OAuth with PKCE through the SDK; tokens in the Keychain                                        |
| Tool names          | `mcp__<server>__<tool>`, as permission rules and hooks expect                                  |
| Resources           | Listed and attachable with `@` mentions                                                        |
| Prompts             | Exposed as slash commands                                                                      |
| Elicitation         | A server's request for input is shown as a form                                                |
| Server instructions | Added to the prompt at session start                                                           |
| Large results       | Capped, with the remainder saved to a file                                                     |
| Lifecycle           | Servers start with the session, are restarted on failure with backoff, and are stopped with it |

**Keeping the prompt stable.** The tool list sent to the model must not change mid-session, or the whole cache is lost.

- If the connected servers' schemas are small relative to the context window, they are all included at session start.
- Otherwise only a sorted list of tool names with one-line descriptions is included, plus two fixed tools: `ToolSearch`, which returns full schemas as a result, and a dispatcher that calls an MCP tool by name with arguments the engine validates against that schema.
- Either way, permissions and hooks see the real `mcp__server__tool` name.
- Servers that connect after the session started are reachable through the search path.

The threshold between the two modes, and whether the dispatcher costs accuracy, are settled on the eval suite (tasks 11 and 12 switch on in this phase).

As built (2026-11-27), signing in and a session's own servers:

- Sign-in runs on the SDK's `auth()`: discovery (RFC 9728, then RFC 8414), dynamic registration when offered, PKCE S256, `state` checked. The browser comes back to `http://localhost:PORT/callback` (the form Claude Code documents), served on 127.0.0.1 and, as a best effort, on ::1 at the same port: one flow, the first matching return wins, both close together, five minutes. Only "Sign in" (Settings → MCP servers, `/mcp login`, `mcp.signIn`) starts one; a plain connect never registers dawg. A `-p` run never signs in and names the servers it went without.
- A definition's `oauth` object takes the documented `clientId`, `callbackPort`, `authServerMetadataUrl` and `scopes`. Claude Code keeps a client secret in its Keychain from `claude mcp add`; dawg has no `add`, so it reads `MCP_CLIENT_SECRET` (the variable Claude Code documents for skipping its prompt) at sign-in and keeps it with the sign-in. The app has no field for a secret yet (round 4 adds one, and a prompt in `dawg`: below).
- Tokens and registrations go through `McpCredentialStore`, keyed by scope, name and URL origin. The Keychain (one generic-password item per server, service `dawg-code.mcp.<hash of the data root>`, secrets on `security -i`'s standard input) is the default on macOS for the app and the CLI; `DAWG_CREDENTIAL_STORE=file` (0600) or `memory` choose otherwise. `security -i` cuts lines at 4,095 characters, so an unusually large sign-in spans a few numbered items.
- A refused token is first checked against the store (the other process may have renewed it), then renewed with the refresh token, one renewal at a time; a refused renewal makes the server "needs sign-in" with that reason.
- `--mcp-config` (repeatable, a later one wins) and `--strict-mcp-config`, and `session.create`'s `mcpServers` and `strictMcpConfig`, apply to new sessions only (round 4: to a resumed one too, below); `mcp.list` and the sign-in methods take an optional `sessionId` to reach them.

As built (2026-11-27), elicitation and the resource tools:

- dawg declares both modes (`elicitation: {form: {}, url: {}}`), as Claude Code does. A request is shown in the session whose call to that server is in flight; the SDK does not say which call a server's request relates to, so when calls of two sessions sharing the server are in flight, or none is, dawg declines rather than guess, and the calls' results say so. One session's form is never shown in another.
- Nobody to ask (a `-p` run, a client without the `elicitation` capability): declined at once, with a note in the tool result. An interrupt answers "cancel". A subagent's request is shown in the parent session, labelled with the agent (app and CLI, a background agent's at the CLI prompt too), and the parent's hooks run on it; it outlives the parent's turn unless that turn is interrupted. A turn waiting on a request is not kept across quitting, since the server's request goes with the process.
- The form is checked against the requested schema in the engine, the app and the CLI alike (`elicitationIssues`). URL mode shows the site and the full address and opens it only when the person asks; only http and https addresses up to 8,192 characters are offered.
- Time spent waiting for the person does not count against a call's timeout: the clock stops while the request waits and goes on with what was left.
- `ListMcpResourcesTool` (one server's or all, templates included, MCP Apps pages left out) and `ReadMcpResourceTool` (by server and URI) ask no permission, as documented. They are in a session's tool list whenever it has MCP servers when the list is decided; results are wrapped as data and capped like other MCP results, and binary contents are saved to a file.
- Not yet at round 3: the `URLElicitationRequiredError` (-32042) answer to a call, and `notifications/elicitation/complete`. Built in round 4 (below). The `Elicitation` and `ElicitationResult` hooks are under Hooks.

As built (2026-12-04, round 4):

- **A client secret from the app and `dawg`.** For a server whose definition has `oauth.clientId`, "Sign in" on Settings → MCP servers first shows a hidden "Client secret" field ("Change secret…" shows it again once signed in), and `/mcp login` asks at a prompt that does not echo. The secret goes to the engine once, in `mcp.signIn`'s `clientSecret`, and is kept with the sign-in in `McpCredentialStore` (the Keychain by default): never in a settings file, an event, a log or the transcript. `mcp.list` shows only `clientId` and `clientSecretSaved`. The secret used is the one typed, else the one kept with the last sign-in, else `MCP_CLIENT_SECRET` (an old shell profile may still set it, so it no longer wins over one the person gave). A new one replaces the kept one; signing out forgets it. A secret for a server without `oauth.clientId` is refused (InvalidParams).
- **`--mcp-config` and `--strict-mcp-config` with `--resume` or `--continue`** (`session.resume`'s `mcpServers` and `strictMcpConfig`) apply to the resumed session, for that opening only. A resumed session does not keep the servers it was created with or opened with before: without the flags it gets the project's and the person's servers, as a new session does. `--strict-mcp-config` combines as at creation: only the flags' servers, and with no `--mcp-config` none at all. A session that is open already refuses them (InvalidState: its servers are connected), so close it first. `--agents` follows the same rule (Subagents, round 4).
- **URL-mode completion.** A call refused with -32042 shows each page it names as a URL card in the call's session (`elicitation.requested` with `completion: true`). The page opens only on a click; the card then stays, with Done and Cancel, and `dawg` waits for Enter. `notifications/elicitation/complete` with the page's id closes its card (the engine answers "accept"), in-band URL requests included; ids dawg is not waiting on are ignored, and a completion that comes before its card is shown skips the card. When every page is done the call is made again, once; a second -32042 goes to the model with a note. Decline or cancel gives the call up with a note, as does nobody to ask (`-p`, a client without elicitation). Routing is as for any request for input: only the session whose call was refused, a subagent's in its parent, labelled. The call's clock stops while it waits.

### Checkpoints and rewind

- Before each user prompt is processed, a checkpoint is opened. The first time a file tool changes a file within that checkpoint, the file's prior content is saved under `file-history/<session>/`.
- **Rewind** (`/rewind`, or Esc twice) lists checkpoints and offers: restore files, restore the conversation, both, or summarise from that point.
- Restoring the conversation forks the transcript at that point; nothing is deleted.
- Changes made by shell commands are not tracked, as in Claude Code. The UI says so, and the Changes pane with git remains the full picture.
- A retention limit keeps the most recent checkpoints per session.

### Sandbox

Shell commands can run inside macOS's Seatbelt sandbox, using the open-source sandbox runtime (Apache-2.0).

| Aspect     | Default when on                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| Writes     | The working directories and temp only                                                                        |
| Reads      | Broad, minus configured deny paths                                                                           |
| Network    | Through a local proxy that allows listed domains only                                                        |
| Escapes    | A command that fails in the sandbox can be retried outside it, which goes through a normal permission prompt |
| Exclusions | Named commands that cannot work sandboxed run outside, with a prompt                                         |

- The `sandbox` settings keys are read in their documented form.
- With the sandbox on, sandboxed commands can be auto-allowed, which removes most prompts safely.
- The package's interface is confirmed at implementation time; it is young and still changing.

As built (2026-11-27, `@anthropic-ai/sandbox-runtime` 0.0.83):

- Off until a settings file, Settings → Permissions or `dawg --sandbox` turns it on (`sandbox.enabled` defaults to false, as documented). `autoAllowBashIfSandboxed` defaults to false and `allowUnsandboxedCommands` to true, as the settings reference now says.
- Booleans follow settings precedence; lists merge. dawg's own rule on top of the documented scopes, a deliberate difference from Claude Code (decided 2026-11-27): a project's shared file cannot turn on auto-allow or loosen isolation (local binding, sockets, Mach lookups, weaker isolation), and opens writes only inside the project. The compatibility report names each key that is ignored, and why.
- Hosts a project's files (shared or personal, `.claude` or `.dawg`) open to sandboxed commands are project-supplied power (principle 3): each is an approval item ("Network access to example.com (sandbox)") counted in the trust store's hash, and stays off the list until the person approves the project's setup. The person's own settings' hosts need no approval.
- `WebFetch(domain:…)` rules add to the allowed and denied hosts; `Read`/`Edit` deny rules become read and write denies, so they hold for commands no analysis can see into.
- One proxy and one system-log reader per process, started by the first sandboxed command and stopped when the last engine closes. Commands get a temp folder of their own (`$TMPDIR/dawg-sandbox-*`), removed with it; nothing else is written to disk on macOS.
- Elsewhere: Linux works when bubblewrap, socat and ripgrep are installed (not tested here); Windows is not supported. Where the sandbox cannot run, commands run without it and say so, unless `failIfUnavailable` is set.
- **Protected names**, read-only in every working directory and at any depth below it (`sandbox/session.ts`): `.bashrc`, `.bash_profile`, `.bash_login`, `.zshrc`, `.zprofile`, `.zshenv`, `.profile`, `.gitconfig`, `.gitmodules`, `.ripgreprc`, `.mcp.json`, `settings.json` and `settings.local.json` in `.claude` and `.dawg`, `.dawg/mcp.json`, and `config`, `commondir` and `config.worktree` in `.git`; and the folders `.vscode`, `.idea`, `.husky`, `.git/hooks`, and `commands`, `agents`, `skills` and `hooks` in `.claude` and `.dawg`. A dawg's home keeps its repositories' git files open (Phase 6).
- **Review (2026-12-16 and 17): other spellings, and other ways to have git run something.** Git runs what a repository's settings and hooks say as whoever runs git, so a sandboxed command that can write those runs code outside the sandbox.
  - *Spellings.* Seatbelt compares names as the Mac's default disk (APFS) does, so every spelling the disk takes for a protected name is refused: case, the two ways of writing an accent, and the letters APFS takes for others (`ſ` for `s`, `ß` and `ẞ` for `ss`, the ligatures `ﬀ` `ﬁ` `ﬂ` `ﬃ` `ﬄ` `ﬅ` `ﬆ`, the Kelvin sign for `k`), found by trying every code point on macOS 15.7. So are another path to the same file (`/System/Volumes/Data/...`, a link) and a hard link. A Mac OS Extended (HFS+) volume also ignores some invisible characters, which Seatbelt does not: names that hold one are refused where protected names are.
  - *`.git` itself* is not made, or written over where it is a file, anywhere a command may write, `$TMPDIR` and `allowWrite` folders included. A rename is judged by the folder's own name, so a folder prepared elsewhere could otherwise bring a `.git` in, and `git status` at the top of a project runs what is said in any folder its index calls a submodule. No file named `HEAD` is made at the top of a working directory, which with `objects` and `refs` would make it a git folder itself.
  - *Where git keeps them* is found for each command (`sandbox/git-places.ts`): the folder a `.git` file leads to and the one it shares (a worktree, a submodule's checkout, where the settings open it), submodules' folders in `.git/modules` whatever their names, worktrees' in `.git/worktrees`, the folder `core.hooksPath` names, settings files included from others, and scripts in the project that hooks are links to.
  - *dawg-code's own git* asks before anyone is asked, so it runs in a sandbox of its own (`sandbox/own-git.ts`), whether or not commands do: a session's facts, the Changes pane, file lists and the rest may read, start programs, and write only a temp folder of that one read's and git-lfs's store. A status git could not give is said to be unknown, never clean. What the person asks for with a click (a session's worktree, a file put back) keeps their hooks and filters. All are told to use no file watcher (`core.fsmonitor`) and no plain folder as a repository (`safe.bareRepository`), which is what is left where that sandbox cannot run.
  - *An agent's worktree*, while its session's commands are sandboxed, is made and removed with only the repository's folder and the worktree open. Where a filter or hook needs more (git-lfs with a file to download), nothing of it is kept and the usual card asks to make it outside the sandbox; where no one can be asked, or `allowUnsandboxedCommands` is off, the agent does not start, and the same words say why. Neither its folder nor the repository's `info/exclude` is followed when it is a link.
  - *Tidying up after a command* (2026-12-19) is held as the command was (`sandbox/remove-folder.ts`). What a command leaves running may still write in the folder dawg-code then removes, and a removal goes where a link says when one takes a folder's place between its look and its step. No sandbox held dawg-code's: in 70 of 100 tries a sandboxed command had files outside its sandbox removed, by way of its own scratch folder; in 24 of 40 so did a filter in a repository dawg-code only looked at. `/bin/rm` and `find -delete` do no better. So on a Mac the removal runs in a sandbox that may change that one folder; nothing was lost in 230 tries. `git worktree remove` in the app is held to the worktree too. A test lists every other recursive removal in the engine, with why it may be plain.
  - *What it costs.* These fail in the sandbox and can be retried outside it, which asks: `git init`, `git clone` and `git worktree add` (in `$TMPDIR` too, so do tests that make repositories there, and installs that clone into it); `git submodule update`, which writes the submodule's settings every time; and a checkout, merge or pull that changes a protected file, hooks in `.husky` or the `core.hooksPath` folder among them. Commits, branches of any name, fetches, stashes, rebases, `git gc` and commits in a submodule work. A bare repository opened as a project no longer works as one: dawg-code's own git takes it for a plain folder. A partial clone's older contents are not downloaded unasked: the Changes pane says which command does it.
  - *Left open.* Each needs the person to run something themselves:
    - git inside a folder a command made that is itself a git folder (`HEAD`, `objects`, `refs` and settings, with no `.git`); `git config --global safe.bareRepository explicit` stops that;
    - `git rebase --continue` where a command made up a rebase (`.git/rebase-merge` with an `exec` line; a real one is written the same way);
    - a commit in a repository below the working directory whose own `core.hooksPath` is a folder of it, other than `.husky`: only the settings of the working directory's repository are read;
    - programs the person's settings or hooks name by path in the project (a filter's script, what a hook calls), which are ordinary files;
    - what a folder moved in from `$TMPDIR` brings, since a move is judged by the folder's own name: `.mcp.json`, `.vscode/tasks.json`, `.husky`, `.zshrc` and the rest can arrive in a new folder below the working directory, never at its top. What dawg-code would run from there waits for consent; another program has its own rules (VS Code asks whether a folder is trusted).
  - *Off a Mac* only the top of each working directory is kept: `.git/config`, `.git/hooks` and the other names there, and the places found above that exist. The runtime drops patterns on Linux, and the rules for `.git`, `HEAD` and submodules' folders are Seatbelt's (`sandbox/profile-rules.ts`).
- Settings files in `.claude` and `.dawg` below the working directory are refused by name, but a folder moved in from `$TMPDIR` can hold one. Hooks, MCP servers, skills that run commands and the rest wait for consent wherever they are; a project's allow rules, `defaultMode`, extra folders and `env` do not (Phase 2, "Workspace trust"), so they apply if a session is later opened in that folder.

### Web tools

**WebFetch** (`url`, `prompt`)

- Fetches the page, converts HTML to markdown, caps the size, and caches for a few minutes.
- The page text and the caller's prompt go to the model in a side request, and that answer is the tool result. This keeps large pages out of the main context.
- Each new domain asks permission; `WebFetch(domain:example.com)` rules are honoured.
- Requests to localhost and private network addresses are refused, and redirects are re-checked.

**WebSearch** (`query`, allowed and blocked domains)

- A provider interface with one method. There is no built-in search service, so the tool is absent until a provider is configured.
- Providers: any MCP server that offers search, or a search API the user supplies a key for.
- The suggested service is Brave Search (an independent index with a free plan), chosen by the project owner on 2026-11-27. Settings → Web marks it, and on the command line a key with no service named is taken as a Brave key. Tavily and a self-hosted SearXNG are the alternatives.

Fetched pages and search results are untrusted. They are wrapped and labelled as data in the model's context, and the prompt tells the model not to follow instructions found in them.

### Memory

- A per-project memory folder at `~/.dawg/projects/<project-key>/memory/`, with a `MEMORY.md` index whose first lines are loaded at session start, and topic files read on demand.
- The model maintains it with the ordinary file tools, under instructions for when to save and when not to.
- `/memory` opens the instruction files and the memory folder for editing.
- Subagent memory scopes (user, project, local) from the agent front matter map to folders under `~/.dawg` and the project.

As built (2026-12-04, round 4), Claude Code's auto memory (the open question, settled: offered, as one explicit import):

- Found at `~/.claude/projects/<key>/memory/`, the key being the project's main working tree with every character but a letter or digit as "-" (as documented; "/" as "-" is tried too), for the path and its real path. It is only read, and never used by a session as it is.
- `memory.importPreview` shows both folders, each file with its size and what happens to it (copied, both kept, merged, or left out with the reason), and the lines for dawg's `MEMORY.md` with the heading they go under ("## Imported from Claude Code's memory (date)"). `memory.import` takes the preview's hash and copies exactly that; when either folder changed since, it copies nothing (InvalidState).
- No file of dawg's is overwritten: when one of the same name differs, it stays and the copy is named `<name>.claude-code.md` (then `-2`, and so on), and the index line links to the copy. `MEMORY.md` is merged: its lines dawg's index does not have are appended under the heading, titles and blank lines left out. Symbolic links and files over 1 MB are left out. What was imported is recorded beside dawg's memory folder (`claude-memory-import.json`), so a later import offers only what Claude Code added since.
- Where: Settings → Project setup, "Import…" on the report's line for Claude Code's memory, which is under Not supported, "available to import", until it is imported, then under Loaded, "imported on" the date. `/memory import` in the app opens that page on the preview. In `dawg`, `/memory import` shows the preview and asks yes or no; in a `-p` run it prints the preview with a code, and `/memory import <code>` copies exactly that. `/memory` says when there is something to import.
- Nothing is ever written under `.claude`.

As built (2026-11-27, round 3), subagent memory: the scopes map to `<data root>/agent-memory/<agent>/` (`user`, `~/.dawg/agent-memory/` by default), `<project root>/.dawg/agent-memory/<agent>/` (`project`, meant to be committed) and `<project root>/.dawg/agent-memory-local/<agent>/` (`local`), where the project root is the main working tree, as for the project's memory. As documented, the agent's prompt holds instructions and the first 200 lines (25 KB) of its MEMORY.md, Read, Write and Edit join its tools, and its file tools work in the folder without asking; it does nothing with auto memory off. The index is read at the agent's first task and kept for its later ones in the session. Claude Code's `.claude/agent-memory*` folders are not read, as its project memory is not.

### Compatibility report

`dawg compat [path]`, also shown in the app the first time a project is opened:

| Section          | Lists                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------ |
| Loaded           | Every instruction file, skill, command, agent, hook and MCP server found, and where it came from |
| Needs approval   | Project-supplied hooks and servers awaiting consent                                              |
| Partly supported | Items using fields or events not implemented yet, naming each one                                |
| Not supported    | Items that depend on Anthropic's cloud                                                           |

### UI additions

- A project trust dialog (principle 3) and a settings page for hooks, listing each with its source and an on / off switch.
- Settings pages for MCP servers (status, tools, sign-in, restart) and for skills and agents (listing, source, open file).
- Hook activity and subagents as transcript items; subagents expandable to their own transcript.
- A checkpoint timeline for rewind.
- A sandbox indicator on shell-command cards.

## Work breakdown

1. Compatibility test fixtures and the report command, so every later step has something to pass.
2. Project trust store and dialog.
3. Custom commands and skills.
4. Hooks: tier 1 events with command handlers; then tier 2; then other handler types.
5. MCP: stdio and HTTP, tools, permissions; then OAuth, resources, prompts, elicitation; then the deferred-schema path.
6. Subagents: built-ins, the `Agent` tool, slot scheduling; then agent files, background, forks, worktree isolation.
7. Checkpoints and rewind.
8. Sandbox.
9. Web fetch, then web search providers.
10. Memory.
11. UI additions alongside each feature.

## Testing

| Layer       | What                                                                                                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fixtures    | A library of small `.claude/` setups written from the public docs, one per feature and per edge case, each with expected behaviour                                                                      |
| Unit        | Each parser against valid, invalid and partly supported files; hook matcher and exit-code tables; variable expansion                                                                                    |
| Integration | Hooks that block, modify input and add context, against the scripted engine; a test MCP server over each transport, including an OAuth flow and a crash; subagent scheduling with one and several slots |
| Security    | A project whose hooks and servers are not approved runs none of them; web fetch refuses private addresses; sandboxed commands cannot write outside the project                                          |
| Eval        | Tasks 11 and 12, plus the full suite re-run to confirm no regression from the larger prompt                                                                                                             |
| Real setups | The app pointed at several real, varied Claude Code configurations, with the report reviewed by hand                                                                                                    |

## Done when

- Opening a project with an existing `.claude/` directory, and a home with `~/.claude/`, loads every supported item, and the compatibility report accounts for everything it found.
- Tier 1 and 2 hooks behave as documented, including blocking and input modification.
- MCP servers over stdio and HTTP work, including one that needs OAuth.
- A subagent can be started in the foreground and background, and its transcript opened.
- Rewind restores files and conversation to any recent checkpoint.
- With the sandbox on, a command cannot write outside the project or reach an unlisted domain.
- The compatibility suite passes in CI, and the eval pass rate has not dropped from Phase 2.

## Open questions

- Whether to offer an export of our transcript in a shape transcript-reading hooks expect.
- The schema-size threshold for deferring MCP tools, and whether the dispatcher approach holds up in evals.
- Whether memory written by Claude Code for the same project should be offered for import. Settled in round 4: yes, as one explicit import that shows what it copies first (Memory).
