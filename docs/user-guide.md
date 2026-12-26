# Dawg Code user guide

Dawg Code is a Mac app for working with a coding agent that runs on a model you choose: one it downloads and runs on your Mac, one already in Ollama or LM Studio, or one on another computer. The agent reads code, edits files and runs commands, and asks you first where it should. It also has [Dawgs](#dawgs): helpers that last, remember and work together, beside your coding sessions.

Dawg Code is in early development and parts of this guide will change. It is compatible with Claude Code configuration files. It is an independent project, not affiliated with Anthropic.

Contents:

- [Getting started](#getting-started)
- [Models](#models)
- [Sessions](#sessions)
- [Permissions](#permissions)
- [Dawgs](#dawgs)
- [An existing Claude Code setup](#an-existing-claude-code-setup)
- [The dawg command](#the-dawg-command)
- [Diagnostics](#diagnostics)
- [Where dawg keeps things](#where-dawg-keeps-things)

## Getting started

### Install

See [Install](../README.md#install) in the README: which file to download for your Mac, and how to open a build that is not signed yet.

What you need:

- macOS 14 or later.
- To run catalog models on the Mac: Apple silicon. An 8 GB Mac gets a small model with a 32K window and a 16 GB Mac a 9B model with 64K; more memory brings larger, more precise models and longer context.
- Free disk space for the model you choose. The welcome screen shows each model's download size.
- On an Intel Mac, or to use a model the catalog doesn't have, you can add a model file of your own or connect to a model on another computer.

### The welcome screen

The first time Dawg Code opens, it looks at your Mac and shows what it found: the chip, the memory, the free disk space where models are kept, and the macOS version.

Below that is the model it recommends for this Mac, with its download size, the memory it needs, its licence (with a link to read it) and its context window. **Download and start** downloads the model and starts it. On Macs with 48 GB or more it also gets a small helper model, about 1.2 GB, for session titles and web page summaries, so the main model stays on your conversation.

While a model downloads you see its progress, speed and time left, with Pause and Cancel. A dropped connection or a relaunch resumes the download where it stopped. Every file is checked against its SHA-256 before it is used.

Other choices:

- **Use the copy from Ollama** (or LM Studio) appears in place of the download when one of those apps already has the same model. dawg uses that file where it is.
- **More options** lists the other catalog models, with whether each fits this Mac, and models you already have.
- **Add a model file…** runs any GGUF file you choose. The memory check is skipped after a warning. This is the way to try a small model on a smaller Mac.
- **Connect to a server…** uses a model on another computer: llama-server, LM Studio, Ollama or any OpenAI-compatible server.

When no catalog model fits, the screen says so and offers a model file and a server instead. On an Intel Mac it says that catalog models need Apple silicon and offers Connect to a server first. The Intel build running on an Apple silicon Mac, through Rosetta, cannot run models there; the app says so and points to the Apple silicon download.

After the download, nothing needs an account, and nothing leaves your Mac unless you connect a server or the agent uses a web tool.

### Appearance

Dark and light themes are both complete. Settings → General → Appearance offers Match macOS (the default), Dark and Light. The moon or sun button in the title bar switches between Dark and Light.

### Updates

A copy installed from a signed release, in Applications, keeps itself up to date. It checks two minutes after launch and then daily, downloads in the background, and installs when you quit. **Restart to update** in the title bar installs a downloaded update now, and asks first while a session is working. Settings → General → Updates chooses the Stable or Beta channel and has **Check now**, as does Help → Check for updates…. A copy that is not signed, such as a build from source, never checks, and Settings says why.

A check fetches one small file from GitHub. It carries no identifiers; like any browser's request, it names the app and its version.

### Getting around

- ⌘K opens the command palette, which lists every action and session.
- ⌘1 shows your coding sessions and ⌘2 your [dawgs](#dawgs).
- ⌘, opens Settings. ⌘/ shows the keyboard shortcuts, as does Settings → Shortcuts.
- To change a shortcut, open Settings → Shortcuts and use the menu beside an action: change its keys, add another, remove them or reset them. Press the keys you want, or two in a row for a chord; dawg lists anything they would clash with before you save. Your changes go in `~/.dawg/keybindings.json`.
- Every action can be reached from the keyboard, and controls carry VoiceOver labels.

## Models

Settings → Models manages everything that runs your sessions.

| Section                | What it holds                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------- |
| Running now            | The model in use, the memory it takes, and idle unload                                            |
| On this Mac            | Models you have, with Start, make default and delete; **Add a model file (.gguf)…**               |
| Helper model           | The small helper model: download, turn off, remove                                                |
| Downloads              | Downloads in progress, with pause and cancel                                                      |
| Available for this Mac | Catalog models that fit, each with its size and licence                                           |
| Servers                | Ollama and LM Studio when they are running, and servers you added; **Look again** checks for them |

**The catalog.** A list of models chosen for coding with tools, each with a fixed file, size, SHA-256 and the memory it needs. dawg recommends the best one that fits your Mac's memory and chip.

**Where model files go.** Downloads go to the shared Hugging Face cache, `~/.cache/huggingface/hub`, so other tools can use them too. `HF_HOME` and `HF_HUB_CACHE` are honoured. Models that LM Studio or Ollama already downloaded are found and used in place; dawg never moves or changes their files.

**Model files.** Any GGUF file works. dawg warns when it may not fit in memory and lets you start it anyway. Its context window is sized like a catalog model's: dawg reads the file's header to see how much memory each token of context takes, then gives it as large a window as this Mac's memory allows, up to what the model was trained for. It never gets less than 32K, and gets exactly 32K when the header doesn't say.

**Ollama and LM Studio.** When either is running on this Mac, its models are offered under Servers. dawg never switches to one without you choosing it.

**Remote servers.** Any OpenAI-compatible server: give its address and, if it needs one, a key. The key is kept encrypted with the macOS Keychain, not in a settings file. dawg reads the server's real context window rather than assuming one.

**The helper model.** A tiny catalog model (MiniCPM5 1B) that runs beside the main one and answers side requests: session titles and WebFetch's page summaries. It starts with the main model, whatever kind that is. Turn it off in Settings → Models; the main model then answers those requests, as it does whenever the helper is not answering.

**Idle unload.** Off by default. Choose a time, and the model is unloaded after it sits idle that long, giving the memory back. It loads again with your next message.

**Switching models.** The model picker in the composer changes a session's model. Changing the bundled model or its context restarts the runtime.

### Small models start with fewer tools

Before it reads your first message, a model reads dawg's instructions and a description of every tool it may use. With a small model that takes a large part of the context window, and on a slower Mac it can take minutes. So sessions that open with one of the small catalog models (Qwen3.5 4B and 9B, Ornith 1.5 9B) start with about half as much. They answer sooner and have more room for your work.

**What stays.** Reading, searching and changing files, running commands, the task list, questions to you, and plans. Your instruction files (`CLAUDE.md`), MCP servers, hooks and output style work as before, and so do your own `/` commands and skills when you type their names.

**What is left out.** Reading and searching the web, subagents and workflows, memory, skills the model picks by itself, the tools for the preview pane, notebook editing, language servers, monitors, and scheduling by the model. `/loop` needs an interval, such as `/loop 10m check the deploy`.

**To have everything anyway,** add this to `~/.dawg/settings.json` and start a new session:

```json
{ "env": { "DAWG_PROMPT_SET": "full" } }
```

On the command line, `--prompt-set full` does it for one run. `lean` in place of `full` gives any other model the short start, for example a small model file you added yourself, and `auto` goes back to what suits the model. `/status` says when a session has the short start. A session keeps what it opened with, even if you switch its model; reopening it chooses again.

### Reading the start once for every project (experimental)

Your instruction files (`CLAUDE.md`) and the project's memory are part of what a model reads first, so on a slow Mac each new project means reading everything again. `--project-text note` on the command line, or `DAWG_PROJECT_TEXT` set to `note` in the same `env` settings, gives the model that text in the first message of the session instead. The part before it is then the same in every project that has no skills, agents, MCP servers or output style of its own, and is read once. The model still follows your files, and gets them again when they changed since a session was last open. `start` is the usual place and the default. We have not measured yet whether models follow the files as well from there.

## Sessions

### Starting a session

- **New session…** (⌘N) asks for a folder and opens a session there.
- **New session in a worktree…** is for git projects. dawg makes `.dawg/worktrees/<name>` on a new branch `dawg/<name>` from the base you choose, copies in the untracked files `.worktreeinclude` lists (such as local environment files), and runs the session there. Several worktree sessions can run at once without getting in each other's way.

The sidebar groups sessions by project, newest activity first. ⌥⌘F searches them by title. A mark beside each says where it stands:

| Mark          | Meaning                                       |
| ------------- | --------------------------------------------- |
| Spinning ring | Working                                       |
| Amber "!"     | Needs you: a permission, a question or a plan |
| Blue dot      | Finished since you last looked                |
| Dashed ring   | Queued, waiting for the model                 |
| Red ×         | The last turn failed                          |
| None          | Idle                                          |

Several sessions can run at once. With one local model they take turns on it, and the sidebar shows which are queued. When the window is not in front, a notification says when a session needs you or finishes, and the Dock badge counts sessions that need you. Both can be turned off in Settings → General.

### The composer

- Enter sends. Shift+Enter starts a new line.
- `/` opens the command menu: built-in commands, your custom commands and skills, and prompts from MCP servers.
- `@` opens a fuzzy search of the project's files and inserts a mention. MCP servers' resources appear there too.
- Images can be pasted or dropped when the model can see images.
- The **mode picker** sets the permission mode (see [Permissions](#permissions)). Shift+Tab cycles through Ask first, Accept edits and Plan; the other modes are in the menu.
- The **model picker** changes the session's model. The **effort picker** sets how long the model thinks, from the levels the model offers. Lower effort is the biggest speed lever on a slower Mac.
- The **context meter** shows how much of the context window is used. Its tooltip breaks that down and offers `/compact`.
- The Stop button, or Esc, stops the turn.

**Queued messages.** Messages you send while the agent is working wait in a queue and show as queued. Stopping a turn holds them above the composer, unsent, with Send now and Remove.

**Compaction.** When the conversation fills about 65% of the context window (the threshold depends on the model), dawg summarises it so work can go on. `/compact`, optionally followed by what to focus on, does it now. The transcript keeps everything; only what the model sees shrinks.

### Decision cards

When the agent needs you, a card appears in the transcript where it stopped:

- **Permission:** what will run or change, and why it asks. Allow once; Always allow, which shows the exact rule it will save; or Deny, with an optional note to the agent.
- **Question:** the agent's options, or an answer of your own.
- **Plan:** the proposed plan, with Approve, Approve and accept edits, or Keep planning with your feedback.

Text you send from the composer while a card is open answers that card: it denies the command with your note, answers the question, or keeps planning with your feedback.

### Resuming after a relaunch

You can quit even in the middle of a turn. When Dawg Code opens again, every session comes back with its transcript, cards still waiting, your unsent draft and your queued messages. Queued messages come back held, so nothing is sent until you choose Send now. Images in unsent messages are not kept; the message says so.

### The first reply with a model

Before its first reply a model reads dawg's instructions and a description of every tool it may use. On a fast Mac that takes seconds, and on a slow one minutes. Dawg Code saves the result the first time and puts it back after that: when you reopen the app, when a model is loaded again, and after an idle unload. While the first read runs, the session says "Reading its instructions for the first time."

When the model holds no conversation yet, a new session starts on this at once, while you type, so you can send at any time and the reply waits only for what is left. If another session needs the model meanwhile, that one goes first, and the new session reads its instructions with your first message.

- **A saved start belongs to one model and one set of instructions.** Your instruction files (`CLAUDE.md`) and memory are part of it. After you change them or add an MCP server, the next session reads once more.
- **It helps whenever the model turns to another chat.** The model holds one chat at a time. When another one is next, its saved instructions are put back first, and only that chat's own messages are read again.
- **The files** are in `~/.dawg/runtime/slots` and take at most about 8 GB together; the ones unused longest are removed first. They hold your instruction files' text in the model's own form. You can delete them while Dawg Code is closed.

### Session actions

From the sidebar or the command palette:

- **Rename** a session (titles are written by the model after the first turn).
- **Fork** it: a new session that starts with a copy of this one's conversation.
- **Archive** it. For a worktree session, archiving removes the worktree and its branch only when nothing would be lost: no uncommitted changes, and the branch merged into its base. Otherwise the worktree is kept and dawg says why.
- **Mark as unread**, or **Delete**.

### Split view

Two sessions can sit side by side in one window. Choose **Open beside** in a session's menu, ⌥-click it in the sidebar, or drag it onto either half of the window; ⌘\ opens the next session beside the current one. Each side has its own header, transcript, composer and cards. ⌥⌘\ moves to the other side, ⇧⌘\ closes the side you're in, and the divider between them moves with the mouse or the keyboard. The side panes, the command palette and the menus follow the side you're in. A side whose session needs you while you work in the other shows "Needs you".

### Pull requests and CI

When a session's branch has a pull request on GitHub, or a merge request on GitLab, its number, checks and review show in the session's header. Click it to see each check, open the pull request on GitHub, or refresh. On a failing GitHub Actions check of the pull request's own repository, **Send log to agent** puts the failed steps' log in your message, with the keys and tokens dawg recognises taken out. Click the log in the composer to read it before you send; nothing is sent until you send it.

dawg reads this with the GitHub command-line tool, `gh`, while the session is in front, less often while nothing changes. If gh is missing or signed out, the header says so, with the fix. To turn these lookups off, set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` to any value, in your environment or in settings' `env`.

On GitLab, install `glab` and run `glab auth login`: the header shows the merge request (`!12`), its pipeline's jobs and those of the pipelines it starts, whether reviewers asked for changes or approved, and **Send log to agent** on a failed job of the merge request's own project, or **Send log so far** on one still running. A self-managed GitLab works when glab is signed in to it. dawg uses glab's own sign-in only, not `GITLAB_TOKEN` or similar variables. dawg never pushes, merges, re-runs or comments.

### Rewind

Press Esc twice in an empty composer while nothing is running, type `/rewind`, or choose "Rewind to an earlier point…" in the command palette. dawg lists the points you can go back to, newest first, with each message, its time and the files its turn changed. Then choose:

1. Restore files and conversation.
2. Restore the conversation.
3. Restore files (only when there are files to put back).
4. Summarise from here.

Restoring the conversation opens a fork from before that message, with the message back in the composer. The original session stays in the sidebar. If a file was changed outside dawg since, it asks before overwriting it. While a background command, a monitor or a process a command left running is still at work, rewind says which and waits for you to stop it, in the Tasks pane or with `/tasks cancel <id>`, since it could change files as dawg puts them back. Processes a command leaves running show in Tasks as "Left running by: …".

Changes made by shell commands are not tracked by rewind. The Changes pane, which uses git, shows the full picture.

### Side panes

The pane dock sits to the right of the transcript. ⌥⌘B shows or hides it, and ⌥⌘1 to ⌥⌘6 open each pane.

| Pane     | What it does                                                                                                                                                                                                 |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Changes  | Everything changed in the session's working tree, per file, side by side or inline. Select lines to comment; comments go to the agent as one message with file and line references. Revert a file or a hunk. |
| Files    | The project tree and an editor. Files the agent touched are marked. The agent notices edits you save here.                                                                                                   |
| Terminal | Your own shell tabs in the session's folder. The agent never types here. Selected output can be sent to the composer.                                                                                        |
| Plan     | The current or last approved plan.                                                                                                                                                                           |
| Tasks    | The agent's task list, background commands, monitors and background subagents, with their output and Stop. The session's scheduled prompts and loops, with Cancel.                                           |
| Preview  | Your dev server's pages, inside the app (see [The preview pane](#the-preview-pane)).                                                                                                                         |

### The preview pane

Preview (⌥⌘6) shows your project's dev server inside Dawg Code. Only pages on this Mac open there: localhost, 127.0.0.1, [::1] and names ending in `.localhost`. A link or redirect anywhere else stops at "Not opened", and **Open in browser** opens it in your browser when you click it. The page has no access to dawg or your files, and every permission it asks for, such as the camera or notifications, is refused, as is any request for a client certificate. Pages can't show alert, confirm or prompt dialogs; the console notes each one.

- When a command you or the agent started begins serving on a local port, the pane offers its address. It never opens one by itself.
- Type an address, or just a port such as `5173`, in the address bar. Back, forward, reload and the page's developer tools are there too.
- A project's `.claude/launch.json` or `.dawg/launch.json` can name dev servers that the pane starts and stops for you. They are project code, so they wait for your approval of the project's setup, like its hooks. The approval shows each server's command and every variable it sets. A session in a worktree uses the worktree's own file.
- The console drawer keeps the page's last 500 messages. Select lines and choose **Send to agent** to put them in your message; nothing is sent until you send it.
- The agent can use the pane too: start an approved server, open its page, read it, take a screenshot, click, type and read the console. Reading doesn't ask. Opening a page, clicking and typing do, unless a rule or the mode allows them. Each session has its own page.
- After a turn that changed files, with a page open, the agent is asked once to check its change there. To turn that off, use **Auto-verify changes** in the pane's ⋯ menu, or `"autoVerify": false` in `launch.json`.
- The ⋯ menu also shows the page at a phone's or a tablet's size. Cookies are kept for each project when you quit, unless you turn off **Keep cookies after quitting**, and **Clear site data…** removes them.

A local page's scripts, images and requests can still reach other sites, as in a browser; only the page itself stays on this Mac.

### Plans, memory and subagents

- **Plan mode** (`/plan`, or the mode picker) lets the agent read and plan without changing anything, then shows the plan on a card for approval.
- **Instruction files.** `/init` asks the agent to study the project and write or improve its instruction file (`CLAUDE.md`, or `AGENTS.md` where the project uses those).
- **Memory.** Each project has a memory folder the agent keeps notes in, with a `MEMORY.md` index whose first lines are read at the start of each session. `/memory` opens it in the Files pane.
- **Subagents.** The agent can hand work to subagents: the built-in Explore, Plan and general-purpose agents, or ones you define. Each shows as a card in the transcript; "Open transcript" shows its own conversation. Background agents are listed in the Tasks pane. Settings → Subagents lists every agent a project's sessions can use, and "New subagent" writes a new one under `.dawg/agents`.
- **Workflows.** Ask dawg to run a workflow: a script that starts several agents and combines their work, run in an isolated interpreter that has no access to your files or the network itself. You see the plan and the whole script first (in `dawg`, press `v` to read it), and only the script you approved runs. Runs show in the Tasks pane with Stop (`/tasks cancel wf-…` in `dawg`). Run a saved workflow yourself with `/name what to work on`, or a plugin's with `/plugin:name`; you still see its plan first. `/workflows` lists runs, and `/workflows stop wf-…` stops one. To relaunch a stopped run, ask to resume it by its id: agents that finished return their recorded results. Saved workflows go in `.dawg/workflows/` or `~/.dawg/workflows/`; a project's run only once you approve the project's code. Pause a run from the Tasks pane or with `/workflows pause wf-…`: no new agent starts until you resume it, and agents already working carry on. `/workflows restart wf-… 2` starts its second agent over, and `/workflows save wf-… name` saves the run's script so you can run it as `/name` (add `--user` to keep it in your own folder). An agent whose model goes quiet for ten minutes in the middle of a reply starts over by itself. Turn on ultracode with `/effort ultracode` or `"ultracode": true` in settings to have dawg plan substantial tasks as workflows, or type `ultracode` in one prompt for just that task.
- **Web tools.** WebFetch reads a page and asks before each new domain. It refuses addresses on your Mac and your local network. WebSearch has no built-in service: choose Brave Search, Tavily or a SearXNG instance in Settings → Web, or leave it off.

### Notebooks and language servers

- **Notebooks.** The agent edits Jupyter notebooks cell by cell, and Read shows a notebook's cells with their outputs. When a language server for the notebook's language works with notebooks, new errors after an edit name their cell.
- **Language servers.** When a language server for your project is installed (for TypeScript, Python, Go, Rust, C and C++, Swift, Ruby, PHP or Lua), dawg asks once, with the rest of the project's setup, before starting it. A language server reads your project and may run its code, and some download its dependencies, so approve one only in projects you trust. A server program inside the project is approved as it is, and dawg asks again if it changes. After that, new errors from the agent's edits show under the diff, and the agent can use the LSP tool to find definitions and references. Its answers leave out files your permission rules keep the agent from reading, and say how many. Plugins can bring their own servers. If two servers handle the same kind of file, the first one does, and Settings → Project setup says which; a server that failed can be restarted there.

### Plugins

A plugin bundles skills, commands, agents, hooks, servers, workflows or output styles. Install one from a marketplace, a folder, a git address or an npm package in Settings → Plugins, with `/plugin` in a session, or with `dawg plugin` in a terminal. Plugins installed with Claude Code are listed too, and dawg never changes them.

- **You see what it holds first.** Parts that run code wait for your approval, and dawg asks again if any of the plugin's files change.
- **Values.** Some plugins ask for values, such as an address or a token. Set them when you turn the plugin on, or later with **Values…** or `dawg plugin configure`. Sensitive ones are kept in the Keychain and never shown. A plugin doesn't run until the values it requires are set.
- **Plugins it needs.** dawg offers to install each one, and never installs one by itself.
- **Commands.** A plugin's `bin/` commands are there for the agent's shell commands, after your own, so they never take the place of one you have.
- **Marketplaces a project asks for** are only offered: nothing is fetched or used until you add them.
- **Changes** reach sessions you open afterwards. `/reload-plugins` brings skills, commands, hooks and `bin/` commands into the session you're in.

### Loops, scheduled prompts and monitors

- `/loop 5m check the deploy` runs a prompt every five minutes. `/loop check the deploy` lets the agent choose when to run it next. With no prompt, it runs `loop.md` from the project's `.dawg/` or `.claude/` folder, or your home folder's, and otherwise a built-in maintenance prompt.
- The agent can schedule prompts itself ("at 3pm, check whether the release is out"), and watch a command's output with a monitor, such as a build log. A monitor stops after 5 minutes unless the agent asks for up to 30. Its lines reach the agent marked as the command's output, never as your words or dawg's.
- They run only while dawg is open and the session is between turns. Runs missed in the meantime make one run, never a backlog. Recurring prompts end after 30 days. `dawg -p` never schedules.
- The Tasks pane lists them with their next run, and Cancel. In `dawg`, `/tasks` lists them and `/tasks cancel <id>` cancels one; Ctrl+C or Esc at an empty prompt cancels a self-paced loop's next run, and so does Esc in the app's empty message field.
- A durable task ("every morning at 9, in later sessions too") outlives its session. dawg asks you first and shows the whole prompt. It keeps the task for the folder in its own data folder, and runs it in any open, idle session of that folder, in the mode you made it in or a stricter one. A run missed while no session was open runs once when you open one, if it was due in the last 7 days. Any session of the folder can cancel it.
- In `dawg` at a terminal, nothing starts by itself while you have text on the prompt line, and a reply typed before a question appears is not taken as its answer. With input from a pipe, a turn dawg started takes no answers from it: its permission requests are refused and its questions dismissed, each with a line saying why.

## Permissions

### Modes

| Mode in the app | Setting name        | File edits                                                      | Shell commands                     |
| --------------- | ------------------- | --------------------------------------------------------------- | ---------------------------------- |
| Ask first       | `default`           | Ask                                                             | Ask, except read-only commands     |
| Accept edits    | `acceptEdits`       | Allowed inside the working folders                              | Ask, except read-only commands     |
| Plan            | `plan`              | Blocked                                                         | Read-only commands run; others ask |
| Don't ask       | `dontAsk`           | Only what rules allow; the rest is refused                      | Same                               |
| Bypass          | `bypassPermissions` | Allowed                                                         | Allowed                            |
| Auto            | `auto`              | Allowed where you work; files that decide what runs are checked | A check runs them or asks you      |

- The command line also accepts `manual` for `default`.
- Reading and searching never ask. A read-only command is one on a short, conservative list of programs and flags that cannot change anything, such as listing, reading, searching and read-only git commands.
- Whatever the mode, except Bypass, dawg always asks before writing to `.git/`, to settings files under `.dawg/` or `.claude/`, to credentials (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.azure`, gh's and gcloud's settings, Docker's `config.json`, Keychains, `.netrc` and the like), to folders whose programs start by themselves (`LaunchAgents`, `LaunchDaemons`, `StartupItems`), or outside the working folders.
- **Auto mode (experimental):** a safety check on your model lets through calls it judges you asked for and asks you whenever it is unsure; it never refuses a call itself. It needs the sandbox on, and `--permission-mode auto` turns it on. Rules, protected paths and the sandbox still decide first, but what a project's own files allow (its rules, its skills' and agents' tools) is set aside, edits go unchecked only in the folder you opened and folders you added, and CI, package and build files and git hooks are always checked. The check sees your messages and the agent's recent calls, and your and the project's CLAUDE.md, which can only make it more careful. It never sees other files' contents or tool results. Shift+Tab cycles Ask first → Accept edits → Plan → Auto, in the app and in `dawg`. `autoMode` settings count only from your own settings files. Its accuracy on a real model has not been measured yet.
- **`dawg auto-mode`:** `defaults` prints the built-in rules, `config` prints them with your `autoMode` applied, `critique` has your model review your entries, and `reset` removes `autoMode` from `~/.dawg/settings.json` after asking. Claude Code's files are never changed.
- **Auto mode's rules in the app:** Settings → Permissions → Auto mode's rules shows the rules the safety check uses, dawg's defaults and your own entries from `~/.dawg/settings.json` and `~/.claude/settings.json`, each marked with where it comes from, with any problems in those files and the project's settings that were not used. **dawg's defaults** shows the built-in rules alone, **Open settings file** opens yours to edit, and **Review my rules** has your model look over your own entries, sent only when you click; Cancel stops it.
- In Bypass, deny rules still apply, ask rules still ask, and so do commands dawg cannot parse and removing the filesystem root, your home folder or a working folder. A project's own settings cannot turn Bypass on, and `permissions.disableBypassPermissionsMode` turns it off entirely.

### Rules

Rules use the `Tool(specifier)` form in `permissions.allow`, `permissions.ask` and `permissions.deny`:

| Rule                   | Matches                            |
| ---------------------- | ---------------------------------- |
| `Bash(npm run test *)` | Commands starting with that prefix |
| `Read(./secrets/**)`   | Paths, in gitignore-style patterns |
| `Edit(src/**)`         | Edits and writes under `src/`      |
| `Bash`                 | Every use of the tool              |

Deny rules win, then ask rules, then allow rules, then the mode. A shell command joined with `&&`, `;` or `|`, or holding a substitution, is split, and every part must be allowed. A command dawg cannot read with confidence always asks. A redirection that writes a file (`>`, `>>`) counts as a file edit.

Rules are not a sandbox. An allowed `python -c`, or a package script, can do anything. To protect secrets, use deny rules such as `Read(./.env)`, and the sandbox.

### Settings → Permissions

Set the default mode, and view and edit allow, ask and deny rules in each scope:

| Scope                     | File                        | Who it applies to                                                                   |
| ------------------------- | --------------------------- | ----------------------------------------------------------------------------------- |
| Personal for this project | `.dawg/settings.local.json` | You, in this project and its worktrees. Kept out of git. "Always allow" saves here. |
| Shared with the project   | `.dawg/settings.json`       | Everyone who works on the project, through git.                                     |
| Yours everywhere          | `~/.dawg/settings.json`     | You, in every project.                                                              |

Claude Code's files at each scope are shown beside dawg's, read-only. Open sessions pick up a change at their next turn.

### The sandbox for shell commands

Shell commands can run inside macOS's own sandbox. It is off until you turn it on in Settings → Permissions, with `"sandbox": { "enabled": true }` in a settings file, or with `dawg --sandbox`. With it on:

- Commands can write only inside the working folders and a temporary folder of their own.
- They reach the network only through a local proxy that allows the hosts you list (`sandbox.network.allowedDomains`). `WebFetch(domain:…)` rules count too.
- A command that fails in the sandbox can be retried outside it, after a normal permission prompt.
- Commands inside skills and custom commands run in it too. One that fails there is not retried outside.
- "Run sandboxed commands without asking" is off by default. Only your own settings can turn it on, not a project's shared file.

A project's shared settings cannot loosen the sandbox, and hosts a project's files open wait for your approval of the project's setup. The [README](../README.md#compatibility) has the details.

## Dawgs

A dawg is a helper that lasts. You give it a name, a role and a few instructions. It keeps its own notes about you and the work, has a folder of its own to work in, and picks up where you left off. One dawg can hand work to another, several can talk with you in one group chat, and a dawg can work while you do something else.

Dawgs have their own side of the window. The switch at the top of the sidebar goes between **Code** (⌘1), your coding sessions, and **Dawgs** (⌘2). In this chapter the app is "Dawg Code", and a dawg goes by its name.

Every dawg uses the model you run in Dawg Code, and your own work comes first on it: while you work in a session or a chat, dawgs working by themselves wait.

### Making a dawg

The first time you open the Dawgs side it asks "Who do you need first?". After that, use **New**, then **New dawg**, at the top of the sidebar.

1. Start from a role, or write your own. Picking one fills in the rest, and you can change every word.
2. Give it a name.
3. Say what it does, in a sentence. The other dawgs read that sentence to know when to ask it.
4. **Make Rex** makes it and opens its chat. Tell it what you need there.

| Starting role | For                                                               |
| ------------- | ----------------------------------------------------------------- |
| Lead          | Splitting work among the others and bringing the answers together |
| Researcher    | Finding and reading sources, and saying where each fact came from |
| Writer        | Drafting and editing in your voice                                |
| Reviewer      | Saying what is wrong with a piece of work, the most serious first |
| Planner       | Turning a goal into steps, and keeping the list up to date        |
| Builder       | Writing and running code in its own folder, and testing it        |

**More options** holds its picture, its handle (`@rex`, how you and the others address it), its instructions, its tools and skills, and **Start from a copy of** another dawg. A copy takes the role, the words and the lists. It never takes the memory, the chats or anything you let the other one reach.

You can have up to 24 dawgs. You can also ask a dawg to make one: it suggests the new dawg on a card, you change what you like, and nothing is made until you say yes. What the new dawg would like to reach is a list of boxes, all unticked. A dawg can suggest a change to its own name, role or instructions the same way.

### The roster

The sidebar lists your group chats, then your dawgs. Click one to open its chat. Under each name is its role, or what it is doing now. A mark on its picture says where it stands:

| Mark          | Meaning                                                               |
| ------------- | --------------------------------------------------------------------- |
| Spinning ring | Working                                                               |
| Amber "!"     | Needs you. The line under its name says what for                      |
| Two bars      | Paused: it starts nothing by itself and takes no work from the others |
| Dashed ring   | Waiting for the model                                                 |
| Blue dot      | A report to read                                                      |
| Red ×         | A run could not finish                                                |
| None          | Resting. If it has a job, the line says when it runs next             |

**All dawgs**, above the list, shows everybody on one page, with who needs you at the top. In the list, drag a row to move it. The menu on a row has Edit, Make a copy, Export…, Pause, Mute notifications, Move up, Move down and Delete….

A dawg's own page has six views: Chat, Activity, Jobs, Workspace, Memory and About. About is where you change who it is and what it may do.

### Chats and memory

Each dawg has a main chat that goes on for as long as you keep the dawg. A long chat is shortened as a session is. To talk about something else on its own, use the small arrow on the Chat tab, then **New chat**.

A dawg remembers by writing notes. When it notes something, the chat shows a line, such as "**Remembered** Releases go out on Thursdays", with **Undo**. Its other chats know it from then on. No dawg can read another's notes.

**Memory** shows everything it keeps:

- **Always in mind:** the page it reads before every chat. It opens the other notes when their subject comes up.
- **Day by day:** what its long chats and its work by itself were about.
- **About you:** one page that every dawg reads and only you change. Say who you are and how you like to work.
- **Recent changes:** what was noted, where and when, each with Undo. The last 200 changes are kept.

Correct a note with **Edit**. Notes are never permissions: nothing written there lets a dawg do more.

If a dawg forgets something you told it, look for it in Memory. If it isn't there, it was never noted. Write it in yourself, or say "remember that…".

### Handing work to teammates

Ask one dawg for something that takes several. It can hand parts of the work to its teammates and bring back their answers. Each teammate works in its own folder, with its own notes, and may do only what you let it do. It sees the message it was sent and nothing else of your chat.

The first time one dawg wants to hand work to another, you are asked: "Let Rex (@rex) hand work to Scout (@scout)?" **Allow once** is for this time, and **Always allow** for every time. **No…** takes a note for Rex. To change it later, use **May hand work to** in About.

- The chat shows a row for each teammate: what it was asked, what it is doing, and its answer. **Show work** opens all of it.
- If a teammate needs your yes, its card comes up in the same chat, under its name.
- Rex can also go on without waiting, and is told when the report comes. Ask for that: "have Scout look into it, and don't wait". The work then goes to Scout's inbox, and what Scout needs from you comes up in its Activity.
- A teammate does the work itself and can't hand it on. To allow more steps, up to four, use Settings → Dawgs → Handing work on.

### Group chats

A group chat is one conversation between you and two to six dawgs. Use **New**, then **New group chat**, name it and pick who is in it. The first you pick leads. You can make another one the lead.

- A message that names nobody goes to the lead. You can have everyone answer instead.
- Type `@` to choose who answers: one dawg, several, or Everyone.
- The dawgs can name each other too. When the others have answered, the lead brings it together.
- One with nothing to add passes, and you see only a small line.
- A dawg that writes `@you` hands the decision to you, and the talking stops there.

After three rounds, or eight turns, the group chat pauses and waits for you. **Continue** goes on from there, and so does a new message. You can set the rounds, from 1 to 12, when you make it and later in its menu. Only you can make a group chat, change who is in it or continue it.

**Show work** on a message opens what that dawg did before it answered. Deleting a group chat deletes the conversation for good. The dawgs stay, with what they noted.

### From a coding session

Write in the message field of a coding session, then use the small arrow beside Send and choose a dawg. It gets those words as a message from you, and nothing else of the session. It works on them alone, and its report comes to its Activity. "Send to a dawg…" in the command palette does the same.

A workflow can hand a step to a dawg too. Ask for it by handle: "run a workflow that has @scout check each link". Dawg Code asks you before the first step for each dawg. **Allow this step** is for that step, and **Allow for this session** for the rest of them until the session closes.

### What a dawg may do

A new dawg works freely in its own folder and asks before anything else that your rules don't already allow. Your own allow rules count for a dawg too, `WebFetch(domain:…)` among them. Its commands always run in the macOS sandbox: they can change only its own folder, and reach no site. Of your home folder they can read only where programming tools are kept, such as `~/go`, `~/.cargo`, `~/.local/bin` and `~/.nvm`. If you keep code of your own in `~/go/src`, a dawg's commands can read it. With its file tools it reads a file of yours only with your yes, and another dawg's never. Where the sandbox can't run, the dawg can't work with files or commands at all.

You give it more in About:

| In About                      | What it lets a dawg do                                                                                                                                |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tools, Skills                 | Use fewer of them. It can always read and write files, since its notes are files                                                                      |
| MCP servers                   | Use one of the servers in your own `~/.dawg/mcp.json`. A server runs as you, outside the sandbox, so this gives the dawg everything the server can do |
| May hand work to              | Hand work to these dawgs without asking                                                                                                               |
| Folders besides its own       | Read a folder, or with **Can change**, change it too                                                                                                  |
| Sites it opens without asking | Open a site, and let its commands reach it. `*.example.com` is every name under it                                                                    |
| Limits                        | Work longer, or less, by itself                                                                                                                       |

- Once a dawg can change a folder of yours, its commands ask you first, like a session's, unless its mode or your rules allow them.
- Dawg Code refuses some folders whatever you choose: a whole disk or home folder, `~/Library`, folders that keep keys such as `~/.ssh` and `~/.config`, and its own data folder.
- Taking something back stops what the dawg is running at once. A program that detached itself from its command may go on, with the folders it had and no network.
- Code in a dawg's folder that would run by itself, such as hooks, waits for your approval, as a project's does. Dawg Code asks when you open a chat with the dawg ("Approve the hooks in Rex’s folder?"), in the app or a terminal. Until you say yes it doesn't run, and a run's report lists it under "Held back for you".
- Once you approve them, hooks that run a command do so in the dawg's sandbox, and hooks that ask the model or a subagent work too. Hooks in its folder that post to an address or call an MCP server never run, nor do MCP servers, saved workflows and previews there. The question says which those are. Your own hooks are not affected.

**Its mode** is at the top of its page, and belongs to the dawg, not to one chat. The modes are those of a session, without Bypass:

| Mode         | For a dawg                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| Ask first    | Works in its own folder. Asks before anything else your rules don't allow                              |
| Accept edits | Also edits the folders you let it change                                                               |
| Plan         | Reads and plans, and changes nothing                                                                   |
| Auto         | A safety check lets safe calls run, and the rest ask. Experimental                                     |
| Don't ask    | Works in its own folder and does what your rules allow. The rest is refused, so it never waits for you |

**What the sandbox is not.** It is a fence on your own macOS account, not a separate computer. Your MCP servers run outside it, as you. Text from a web page or a teammate is never taken as your word, but a model can still be misled by what it reads. Give a dawg only what its work needs.

### Working on a copy of your repository

A dawg that writes code works on its own copy of a repository, on branches, and never in yours. In **Workspace**, choose **Make a copy of a repository…** and pick the folder. The dawg may read that folder from then on, to fetch newer work, and can't change it.

Each copy has a card with its branches and the changes on each. When you like one:

1. Read its changes. Kinds of file that Dawg Code knows can run code when you open or build the branch are marked. If none is marked, the branch can still hold code that runs.
2. Choose **Bring the branch into my repository**.
3. It arrives as `dawg/<handle>/<branch>`, for example `dawg/moose/fix-dates`, beside your branches. Nothing switches, and your files stay as they are. Merge it as you would any branch.

Good to know:

- Files that tools run or obey by themselves, such as `.mcp.json`, `.claude/settings.json` and `.vscode/`, are left out of the copy's folder. The card lists them, and they stay on every branch.
- Work the dawg hasn't committed stays in its copy. Ask it to commit.
- Don't run git in the copy's folder yourself, or open it in an editor or a terminal. Git there would run what the dawg wrote in its settings, as you. Dawg Code opens no coding session there.
- If you let a dawg change the repository itself, no copy of it can be made and no branch brought in. Take **Can change** back in About first.

### Runs and reports

A run is work a dawg does with nobody typing to it: a message you sent from elsewhere, a job, or work from a teammate. Each run has its own transcript, so it never lands in the middle of your chat.

**Activity** lists them, newest first. Each ends in a report: what the dawg says it did, the files it changed in its folder, what it remembered, what nobody answered, and what was held back for you. The run's whole transcript is below it. **Continue in chat** starts a chat with the report attached.

When the window isn't in front, a notification says that a dawg finished, failed or needs you. It gives the dawg's name and the job's, never what was written. **Mute notifications** in a row's menu turns them off for one dawg. Settings → General turns them off for every dawg and session. The Dock badge counts dawgs that need you along with your sessions.

**When it says "Needs you",** open the dawg. If it asked in the chat, its card is there. If a run of it waits, a line above the chat leads to the run, and you answer the card there. A run waits an hour. Then the answer is no: it goes on without that step, and the report lists it under "Nobody answered". For a site or a teammate, the report has a button that allows it from then on.

**Limits** keep a run from going on for ever. The defaults are in Settings → Dawgs, and each dawg can have its own in About:

| Limit                     | At first                                |
| ------------------------- | --------------------------------------- |
| Minutes of work in a run  | 30                                      |
| Tokens in a run           | 2,000,000, without those already cached |
| Minutes of work a day     | 240                                     |
| Runs a day                | 48                                      |
| Room in its home          | 10 GB                                   |
| How long a question waits | 60 minutes                              |

- **"Stopped at a limit":** what it had done is still there, and the report says which limit. Raise it in About, or ask for the rest in a chat.
- **At a day's limit** its messages wait until tomorrow.
- **No room in its folder:** its runs wait until there is, and you can still chat with it. Workspace shows how full it is. Delete files there, or raise the limit.

**Pause** stops one dawg from starting anything by itself. **Pause all** holds back every dawg. Messages that had not started wait. A run at work stops where it is and is over: its message is not run again, so send it again if you still want it. You can still chat. **Pause all** is in four places: on the **All dawgs** page, at the top of Settings → Dawgs, in the command palette as "Pause all dawgs", and in the menu bar item, which is there while a run works, and always with **Keep dawgs working after Dawg Code quits** on.

### Jobs

A job is something a dawg does again and again, or once at a set time, without being asked. To make one, ask in a chat:

> Every Monday at nine, check our dependencies and tell me what is out of date.

A card shows when it runs and the whole prompt it will be given. Name it and choose **Make the job**. Only a message you type yourself can lead to a job, and no rule or mode approves one for you. A dawg can't ask for a job in Plan or Don't ask, or in a group chat: change its mode, or ask in its own chat.

A job can also start by itself, when something happens:

- **In a folder:** a file is added, changed or removed. It can be the dawg's own folder or one you let it read.
- **From a command:** a command it keeps running prints a line, such as `tail -F build.log | grep --line-buffered FAIL`.
- **On a pull request:** its checks finish or change. The dawg needs a copy of the repository, and a remote on GitHub or GitLab. Dawg Code asks there every few minutes, signed in as you.

The card shows exactly what is watched, and the report shows what started it. If a watched command calls a script in the dawg's own folder, the dawg can change that script later. The card says so. Things that happen close together make one run.

**Jobs** lists them, with when each runs next and how the last one went. There you can run one now, pause it, delete it or change its schedule. To change what it does or what it watches, ask the dawg, and you get a new card. A dawg can have 50 jobs.

A job works in the mode its dawg had when you approved it, or in the dawg's mode now if that is stricter.

What can go wrong:

- **The Mac was asleep or on battery, or Dawg Code closed, when it was due.** It runs once when it can, if that is within 7 days, however many times it missed. What changes in a folder while Dawg Code is closed is not seen.
- **"gh is not signed in to github.com."** The checks of a pull request are read with the GitHub command-line tool. Run `gh auth login` in a terminal. For GitLab it is `glab auth login`.
- **"The command keeps ending."** A watched command is started again each time it ends, after a longer wait each time. Jobs shows what it last said. Ask the dawg to fix it.
- **Watching says "Not now".** The line below says why, for example a folder you took back.
- **Your change in a shared folder started nothing.** In a folder the dawg may change, what changes while one of its runs works is taken as the dawg's own.

### With no window open

Close the window and dawgs go on working: jobs run, and notifications come. If you quit, nothing runs until you open Dawg Code again, unless you say otherwise. Quitting asks first when a run is at work, a message waits or a job is set, and says what would stop.

Settings → Dawgs → **Working while you are away** has four switches:

| Switch                                   | At first | What it does                                                                                                 |
| ---------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------ |
| Keep dawgs working after Dawg Code quits | Off      | Quit closes the windows and leaves Dawg Code in the menu bar, with no Dock icon                              |
| Open Dawg Code when you log in           | Off      | It opens hidden, in the menu bar                                                                             |
| Keep the Mac awake while a run works     | Off      | Stops the Mac from falling asleep by itself. The screen still turns off, and closing the lid still sleeps it |
| Pause on battery                         | On       | Nothing starts by itself until you plug in. A run at work goes on                                            |

Dawg Code offers the first two when you approve your first job. The menu bar item lists who is working and who needs you, with **Pause all dawgs**, **Open Dawg Code** and **Quit completely**. Choose **Quit completely** to stop everything. A run at work then stops where it is, and is not started again: its report says so. Messages that had not started wait for next time.

Nothing runs while the Mac sleeps.

### From the terminal

`dawg dawgs` works on the same dawgs as the app ([The dawg command](#the-dawg-command) says how to run `dawg`):

```sh
dawg dawgs list                          # who there is, and how each stands
dawg dawgs new Scout --from researcher   # make one from a starting role
dawg dawgs chat scout                    # talk with it here
dawg dawgs send scout "…" --wait         # give it work, and print the report
dawg dawgs runs scout                    # what it did by itself; log <run> shows one whole
dawg dawgs jobs scout                    # its jobs: pause, resume, run or rm one
dawg dawgs groups                        # the group chats. You talk in one in the app
dawg dawgs grant scout --host example.com
dawg dawgs host                          # run the dawgs' work from here, with no app open
```

- `send` leaves a message, and Dawg Code works on it while it is open. With `--wait` the command prints the report when the run ends. If nothing is running the dawgs' work, the dawg works in your terminal, and anything that needs your yes is refused and listed. The exit code says how it ended: 0 finished, 1 failed or never ran, 3 at a limit, 4 finished with something left for you.
- `host` is for a Mac with no Dawg Code open. Only one process does the dawgs' work at a time, so it refuses while the app does it.
- What only you can approve, such as a new dawg or a job, is answered at a terminal or in the app, never from a pipe.

[packages/cli/README.md](../packages/cli/README.md) has every command and option.

### From your own programs

`@dawg/sdk` lists your dawgs and talks with them:

```ts
import { query } from "@dawg/sdk";

for await (const message of query({
  prompt: "Which of our dependencies have updates?",
  options: { dawg: { handle: "scout" } },
})) {
  if (message.type === "result" && message.subtype === "success") console.log(message.result);
}
```

This needs a model: set `DAWG_ENDPOINT` to the address of one that runs, or give `endpoint` or `modelFile` beside `handle`.

It is a new chat with that dawg, with its notes, its folder and its limits on what it may do. A program can make the chat stricter, never looser, and can't make a dawg, approve a job or change what a dawg may do. [packages/sdk/README.md](../packages/sdk/README.md) has the rest.

### Moving, deleting and where it is kept

- **Export…** in a row's menu writes a dawg's role, words and lists to a folder you can share. It never holds its memory, its chats, its files or what you let it reach.
- **Import a dawg…** (on the New dawg page, or in the command palette) reads such a folder and shows you every word before anything is made. Someone else wrote it, so read it. It starts in Ask first, with nothing granted.
- **Delete…** moves the dawg to the Trash: its chats, its memory, its jobs and its folder. `dawg dawgs rm` deletes it for good. What it said in a group chat stays there.

Everything a dawg has is in one folder, `~/.dawg/dawgs/<id>/`: its notes in `memory/`, its files in `home/`, its chats and its runs. Group chats are kept apart from their members, in `~/.dawg/dawgs/groups/`. Reports are kept for good. The transcripts of runs are kept for the last 200 runs or 90 days, whichever is more. Nothing of it leaves your Mac but what a dawg sends to a site it opens, a web search, or a server or model you connected, and a pull request job's questions to GitHub or GitLab.

## An existing Claude Code setup

Dawg Code reads Claude Code's configuration files, so a project and a home folder already set up for Claude Code work without conversion. What it reads:

- **Instructions:** `CLAUDE.md`, `CLAUDE.local.md` and `.claude/rules/` from your home folder down to the project, with `@` imports. `AGENTS.md` is read when there is no `CLAUDE.md`.
- **Settings:** permissions, environment variables, extra directories, the sandbox, hooks and the MCP settings, from Claude Code's settings files at each scope.
- **Hooks**, with every handler type and most events.
- **Skills** (`skills/<name>/SKILL.md`) and **custom commands** (`commands/**/*.md`).
- **Subagents** (`agents/*.md`).
- **MCP servers** from a project's `.mcp.json`. Servers in Claude Code's own user configuration are listed and can be imported (Settings → MCP servers, or `/mcp import`), which shows what will be copied first.
- **Memory.** Claude Code's auto memory for a project can be imported once into dawg's memory: "Import…" in Settings → Project setup, or `/memory import`. dawg shows what it will copy first and never overwrites its own files.

How dawg treats them:

- **Claude Code's files are only read.** dawg writes its own files under `.dawg/` and `~/.dawg/`, never under `.claude/`.
- **`.dawg` wins on conflict.** Settings, skills and agents in `.dawg/` folders sit beside the `.claude/` ones and take their place when both define the same thing.
- **Project code waits for your consent.** Hooks, MCP servers, skills and commands that run shell commands or allow tools, sandbox hosts and the preview's dev servers that come from a project's files, run only after you approve them. So do language servers for the project's languages. The trust dialog opens the first time you open such a project, and again whenever those definitions change. It lists each item and what it does, and when it opens again it marks what was added or changed since you last approved. Hooks in Claude Code's own `~/.claude/settings.json` wait for your approval too, since dawg did not write them; hooks in your own `~/.dawg/settings.json` do not.
- **Model names are mapped.** Agent and skill files may name Anthropic models. dawg runs them on the session's model instead.
- **Unsupported fields are reported, not dropped silently.**

**Settings → Project setup** shows the compatibility report for the project of the session in front and your home folder: every item found, grouped as Loaded, Needs approval, Partly supported, Not supported and Invalid, each with where it came from and what dawg ignores and why. "Review…" opens the trust dialog. The first time you open a project with a Claude Code setup, a notice links there. `dawg compat` prints the same report.

Settings → Hooks, Settings → Skills and commands, Settings → Subagents and Settings → MCP servers list each kind of item with its source. MCP servers can be signed in to, restarted and turned off there.

[compatibility.md](compatibility.md) lists every Claude Code feature and where dawg stands on it.

## The dawg command

`dawg` is the same engine on the command line. For now it runs from a checkout of this repository (`pnpm dawg …`); the app does not install it. The full reference is [packages/cli/README.md](../packages/cli/README.md).

```sh
dawg [options] [prompt]          interactive session
dawg -p [options] [prompt]       one unattended turn; prints the result and exits
dawg serve [options]             the engine protocol on standard input and output
dawg acp [options]               the Agent Client Protocol, for editors such as Zed
dawg compat [path] [--json]      the compatibility report for a folder
dawg dawgs <command>             your dawgs: see "From the terminal" under Dawgs
```

It needs a model: `--endpoint <url>` for any OpenAI-compatible server, or `--model-file <path.gguf>` to run a file with the bundled runtime. An API key comes only from the `DAWG_API_KEY` environment variable.

`-p` runs one turn with nobody to ask: a permission request is refused unless a rule or the mode allows it. `--output-format` chooses `text`, `json` (one object with the result, usage and session id) or `stream-json` (every engine event, one per line, then a result line in the Agent SDK's shape). Other common options: `--permission-mode`, `--allowedTools`, `--disallowedTools`, `--max-turns`, `--continue`, `--resume <id>`, `--effort`, `--sandbox`. A `-p` run never runs project code you have not approved. `--approve-project-code` approves what the project defines now; use it only in projects you trust.

`--json-schema '<schema>'` makes the answer a JSON object that follows the schema: printed as JSON, or in `structured_output` with `--output-format json`. dawg checks each answer and sends the model back what doesn't match; after five misses (`MAX_STRUCTURED_OUTPUT_RETRIES`) the run ends with an error. `--json-schema @schema.json` reads the schema from a file. A schema's `$schema` may name draft-07 (the default), draft-06, 2019-09 or 2020-12. With `--output-format json`, `subtype` says how the run ended: `success`, `error_max_turns`, `error_max_structured_output_retries` or `error_during_execution`.

```sh
pnpm dawg -p "fix the failing test" --endpoint http://127.0.0.1:8080/v1 \
  --permission-mode acceptEdits --allowedTools "Bash(npm test *)" --output-format json
```

**In an editor.** `dawg acp` lets an editor that speaks the Agent Client Protocol, such as Zed, use dawg as its agent: the editor shows the reply, tool calls with their diffs, the plan and the mode, and asks you the permission requests. In Zed, add an entry under `agent_servers` in `settings.json` whose command is `node` with the arguments `/path/to/dawg-code/packages/cli/src/main.ts acp --endpoint <url>` ([packages/cli/README.md](../packages/cli/README.md) has the whole entry). Sessions are dawg's own, so one started in the app can be opened in the editor. Project hooks, skills and MCP servers run only once you have approved them in `dawg` or the app, or when you start `dawg acp` with `--approve-project-code`, which approves for that process only. Closing a session in the editor stops its turn and what it started. Deleting removes it for good, and is refused while another dawg has it open. The editor can switch model, effort and mode. It shows the model's questions and MCP servers' forms if it supports ACP forms; otherwise they get "nobody can answer", as with `dawg -p`. When the editor offers its own files, dawg reads and edits through it: the model sees changes you have not saved yet, and its edits appear in the editor for you to save. When it offers terminals, commands run in the editor's terminal, while background commands, hooks and subagents stay in dawg. The editor can also fork, rename and archive sessions.

**As a library.** `@dawg/sdk` runs dawg from TypeScript, following the Claude Agent SDK's `query()` API: messages arrive as they come, your own tools and hook callbacks run in your process, and a permission callback answers what the agent asks. Subagents' tool calls, streamed tool input and hook runs can arrive as messages too, `tools` and `skills` narrow what a query may use, and with file checkpointing on, `rewindFiles()` puts files back as they were before a prompt, refusing if any of them changed since. Set `dawg.endpoint` (or `DAWG_ENDPOINT`), and pass `dawg.approveProjectCode` only for projects you control. It is not published yet; [packages/sdk/README.md](../packages/sdk/README.md) covers it, and how it differs from the Agent SDK.

## Diagnostics

**Logs.** Main's and the engine host's output goes to `<data root>/logs/main.log`, rotated at 5 MB with three older files kept. The bundled runtime keeps `runtime.log` and `llama-server.log` in the same folder, and `helper-runtime.log` and `helper-llama-server.log` for the helper model. The data root is `~/.dawg`, or `$DAWG_HOME` when that is set. Nothing goes to `~/Library/Logs`. Before each line of `main.log` is written, dawg takes out the keys and tokens it knows how to find (Authorization headers, values under names such as `apiKey` or `GITHUB_TOKEN`, OAuth values, private key blocks, keys of the shapes services hand out, and the keys you stored in dawg), and prompt and file text become their length. Every log is put through the same redaction again when it goes into an export. Redaction only knows those names and shapes, so look through a log before you share it. What prints in the terminal, when you run the app from source, is unchanged.

**Crash reports.** Electron's crash reporter saves them locally, under `<data root>/crashes`. Nothing is uploaded. An export includes them only if you ask (below).

**Export diagnostics.** Choose Help → Export diagnostics…, Settings → General → Diagnostics, or Export diagnostics in the command palette (⌘K). A dialog lists everything that will go in before anything is saved:

- the logs;
- the hardware profile;
- the app, Electron and runtime versions;
- the model and runtime settings;
- a summary of the compatibility report for your own setup and the project of the session shown.

In every text file your home folder is written `~`, and the app's settings give the projects dawg has told you about only as a count.

Two more parts go in only if you tick their boxes, both off by default:

- **"Include this session's transcript"**: the conversation of the session shown (its last 10 MB), with the keys and tokens dawg knows taken out.
- **"Include crash reports"**: the newest ten crash reports, with how many there are and the date of the newest. A crash report holds pieces of what was in memory when the app crashed, such as prompt text, file contents or keys, and nothing can be taken out of it. When there are none, the dialog says so and offers no box.

Save… writes a zip where you choose. dawg uploads nothing; attach the zip to an issue yourself if you want to. Look through it before you attach it to a public issue.

## Where dawg keeps things

| What                                     | Where                                                               |
| ---------------------------------------- | ------------------------------------------------------------------- |
| Your settings                            | `~/.dawg/settings.json`                                             |
| Sessions, checkpoints and project memory | `~/.dawg/projects/<project>/`                                       |
| Logs and crash reports                   | `~/.dawg/logs/`, `~/.dawg/crashes/`                                 |
| Approvals of project code                | `~/.dawg/trust.json`                                                |
| Model files                              | `~/.cache/huggingface/hub`                                          |
| Saved starts of conversations            | `~/.dawg/runtime/slots/`                                            |
| Keys for servers and web search          | `~/.dawg/`, encrypted with the macOS Keychain                       |
| MCP sign-ins                             | The macOS Keychain                                                  |
| Dawgs, with their notes, files and chats | `~/.dawg/dawgs/`                                                    |
| A project's settings                     | `.dawg/settings.json` (shared), `.dawg/settings.local.json` (yours) |
| Worktrees                                | `.dawg/worktrees/` in the project                                   |

Setting `DAWG_HOME` moves what Dawg Code keeps for itself: sessions, dawgs, logs, approvals, keys and the app's own settings. The files you write yourself (permission rules and other settings, keyboard shortcuts, MCP servers, skills and agents) are read from `~/.dawg` in your home folder all the same.
