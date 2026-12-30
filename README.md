<p align="center">
  <img src="apps/desktop/src/renderer/assets/logo.png" alt="The Dawg Code logo: a bulldog drawn in green lines" width="112" height="112">
</p>

<h1 align="center">Dawg Code</h1>

<p align="center">
  <strong>A coding agent for your Mac that runs on local models.</strong><br>
  Download a model with one click, then work with an agent that reads code, edits files and runs commands, on your own machine.
</p>

<p align="center">
  <a href="https://github.com/Mac-Cooper1/dawg-code/releases/latest/download/dawg-code-arm64.dmg"><img src="docs/images/download-apple-silicon.svg" alt="Download Dawg Code for a Mac with Apple silicon" width="248" height="56"></a>
  &nbsp;
  <a href="https://github.com/Mac-Cooper1/dawg-code/releases/latest/download/dawg-code-x64.dmg"><img src="docs/images/download-intel.svg" alt="Download Dawg Code for an Intel Mac" width="248" height="56"></a>
</p>

<p align="center">
  <sub>macOS 14 or later · <a href="#install">Which one is for my Mac?</a> · Not signed yet: <a href="#opening-an-unsigned-build">how to open it</a></sub>
</p>

<p align="center">
  <a href="https://github.com/Mac-Cooper1/dawg-code/actions/workflows/ci.yml"><img src="https://github.com/Mac-Cooper1/dawg-code/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-Apache--2.0-blue" alt="Licence: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/macOS-14%2B-black?logo=apple" alt="macOS 14 or later">
  <img src="https://img.shields.io/badge/status-early%20development-orange" alt="Status: early development">
</p>

<p align="center">
  <a href="#why-dawg-code">Why</a> ·
  <a href="#what-it-does">What it does</a> ·
  <a href="#dawgs">Dawgs</a> ·
  <a href="#models">Models</a> ·
  <a href="#install">Install</a> ·
  <a href="#compatibility">Compatibility</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="#development">Development</a>
</p>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/code-light.png">
  <img src="docs/images/code-dark.png" alt="A coding session in Dawg Code. The sidebar lists sessions by project. The transcript shows a task list, an edited test file as a diff, and a test command with its output. The composer shows the permission mode, the model and how much of the context is used.">
</picture>

> [!NOTE]
> **Early development.** Releases are not signed yet, so macOS needs one extra step before it opens the app: see [Opening an unsigned build](#opening-an-unsigned-build). Expect rough edges and changes.

Dawg Code is an independent project. It is not affiliated with, endorsed by, or sponsored by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic, PBC.

## Why Dawg Code

Most coding agents are built for hosted models, and a local model is an extra. Dawg Code is built the other way round. The model on your Mac is the point, and the app finds one that fits, runs it, and is designed around how local models behave.

- **One click to a model.** Dawg Code looks at your Mac's chip, memory and disk and recommends a model that fits. Then it downloads the model, checks it and starts it. There is no terminal step and no other app to install.
- **A whole coding agent.** Sessions have permission modes, plan mode, subagents, hooks, skills, MCP servers, worktrees and rewind. The app adds a diff view, a terminal and a preview of your dev server.
- **Your Claude Code setup carries over.** `CLAUDE.md`, skills, subagents, commands, hooks and `.mcp.json` load as they are. Dawg Code reads them and never changes them.
- **Dawgs.** Helpers that last. Each has a name, a role, a memory and a folder of its own. They hand work to each other, talk in group chats, and run jobs while you do something else.
- **It stays on your Mac.** There is no account and no telemetry. After the model download, your code and your conversations leave your Mac only if you connect a server or the agent uses a web tool.

## What it does

| Area              | What you get                                                                                                                                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Sessions**      | Several at once, each in its own git worktree if you like. With one local model they take turns, and the sidebar shows who is working, queued or waiting for you. Fork, rename, archive and search them.              |
| **The composer**  | `/` for commands and skills, `@` to mention files, images for models that can see. Pickers for the permission mode, the model and the effort. A meter shows how full the context window is.                           |
| **Decisions**     | When the agent needs you, a card appears where it stopped: a permission to give, a question to answer, or a plan to approve.                                                                                          |
| **Side panes**    | Changes (a diff you can comment on, line by line, for the agent), Files (the project tree and an editor), Terminal (your own shell), Plan, Tasks and Preview.                                                         |
| **Preview**       | Your dev server's pages inside the app. The agent can open a page, read it, click, type and take a screenshot to check its own change.                                                                                |
| **Rewind**        | Go back to any earlier message and restore the files, the conversation or both.                                                                                                                                       |
| **Split view**    | Two sessions side by side in one window.                                                                                                                                                                              |
| **Pull requests** | A branch's pull request, checks and review show in the session's header, on GitHub through `gh` and GitLab through `glab`. **Send log to agent** puts a failed check's log in your message.                           |
| **Permissions**   | Six modes, from Ask first to Auto. Allow, ask and deny rules in the `Tool(specifier)` form. The macOS sandbox for shell commands. A project's own hooks, servers and commands run only after you approve them.        |
| **Extending**     | Subagents, workflows (scripts that run several agents), skills, custom commands, hooks, MCP servers, plugins and marketplaces.                                                                                        |
| **More tools**    | Web fetch and web search (Brave Search, Tavily or SearXNG), Jupyter notebooks, language servers, loops, scheduled prompts, monitors and a memory for each project.                                                    |
| **Everyday use**  | Quit in the middle of a turn and every session comes back as it was. Dark and light themes are both complete. Every action can be reached from the keyboard (⌘K lists them all), and controls carry VoiceOver labels. |

The [user guide](docs/user-guide.md) covers each of these.

## Built for local models

A local model is slower than a hosted one, has a smaller window, and makes more mistakes when it calls tools. These are the answers in the design:

- **The long first read happens once.** Before its first reply, a model reads Dawg Code's instructions and a description of every tool. Dawg Code saves the result the first time and puts it back afterwards: when you reopen the app, when a model loads again, and when the model turns to another session.
- **The context window is real.** Dawg Code sets the window from your Mac's memory and shows it, so nothing is cut off without a word. A long conversation is summarised at about 65% full, and the transcript keeps everything.
- **Tool calls are repaired.** Malformed arguments are fixed where that is safe, calls written as plain text are recovered, and every call is checked against the tool's schema. A call that cannot be used comes back to the model with an error it can act on.
- **Edits match loosely, and change exactly.** When the text a model wants to replace differs from the file only in indentation, line endings or spacing, the edit still finds its place. Lines the model did not change keep their exact bytes.
- **Small models start lean.** The 4B and 9B catalog models open a session with fewer tools and about half as much to read, so they answer sooner and keep more of their window for your work.
- **A helper model for side requests.** On Macs with 48 GB or more, a small second model (about 1.2 GB) writes session titles and summarises web pages, so the main model stays on your conversation.

Prompts, tools and catalog models are judged on a suite of coding tasks in [evals](evals/README.md). [docs/measurements](docs/measurements) holds what was measured on real Macs, slow ones included.

## Dawgs

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/dawgs-light.png">
  <img src="docs/images/dawgs-dark.png" alt="The Dawgs side of Dawg Code. Five dawgs, each on a card with its picture, name and role: Rex the Lead, Scout the Researcher, Biscuit the Writer, Moose the Builder and Juniper the Reviewer. Scout needs an answer, Rex and Biscuit are working, and Juniper is paused.">
</picture>

A dawg is a helper that lasts. You give it a name, a role and a few instructions. It keeps its own notes about you and the work, has a folder of its own to work in, and picks up where you left off. Dawgs have their own side of the window (⌘2), beside your coding sessions. They use the model you already run, and your own work comes first on it.

- **Roles.** Start from Lead, Researcher, Writer, Reviewer, Planner or Builder, or write your own.
- **Memory.** A dawg remembers by writing notes. The chat shows each one as it is written, with Undo. A note never lets a dawg do more.
- **Teamwork.** One dawg hands parts of a task to its teammates and brings their answers together. Two to six dawgs can talk with you in one group chat.
- **Jobs.** "Every Monday at nine, check our dependencies and tell me what is out of date." A job runs at a set time, or when a file changes, a command prints a line, or a pull request's checks finish.
- **Work with no window open.** Close the window and dawgs go on working. Each run ends in a report: what the dawg did, the files it changed, and what it held back for you.
- **A fence around each one.** A dawg's commands always run in the macOS sandbox. They can change only the dawg's own folder, and reach no site until you allow one. A dawg that writes code works on its own copy of your repository, and you bring a branch in when you like it.
- **Limits.** Each run has a limit on minutes and tokens, each day a limit on minutes and runs, and **Pause all** holds back every dawg at once.

Dawgs also work from a terminal (`dawg dawgs`) and from your own programs (`@dawg/sdk`). The [Dawgs chapter](docs/user-guide.md#dawgs) of the user guide has the rest.

## Models

Dawg Code recommends the best catalog model that fits your Mac's memory and chip. Every Apple silicon Mac has one:

| Model                   | Needs                   | Download | Context | Reads images | Licence     |
| ----------------------- | ----------------------- | -------- | ------- | ------------ | ----------- |
| Qwen3.5 4B (4-bit)      | 8 GB                    | 2.5 GB   | 32K     | No           | Apache-2.0  |
| Qwen3.5 9B (4-bit)      | 16 GB                   | 6.6 GB   | 64K     | Yes          | Apache-2.0  |
| Ornith 1.5 9B (5-bit)   | 16 GB                   | 6.6 GB   | 64K     | No           | MIT         |
| gpt-oss 20B (4-bit)     | 24 GB                   | 11.6 GB  | 64K     | No           | Apache-2.0  |
| Qwen3.8 27B (4-bit)     | 32 GB                   | 17.5 GB  | 64K     | Yes          | Apache-2.0  |
| Qwen3.6 35B-A3B (4-bit) | 32 GB, base or Pro chip | 18.9 GB  | 128K    | Yes          | Apache-2.0  |
| Laguna XS 2.1 (4-bit)   | 36 GB, base or Pro chip | 20.3 GB  | 64K     | No           | OpenMDW-1.1 |
| Qwen3.8 27B (6-bit)     | 48 GB                   | 22.9 GB  | 128K    | Yes          | Apache-2.0  |
| Qwen3.8 27B (8-bit)     | 64 GB                   | 30.0 GB  | 200K    | Yes          | Apache-2.0  |

Context is what the model starts with on the smallest Mac it fits. The list is [catalog/catalog.json](catalog/catalog.json), version 3 here, and that file is the source of truth. Each entry pins the exact file by its commit and SHA-256, and every download is checked against it. The app shows a model's licence before you download it.

You are not limited to the catalog:

- **A copy you already have.** A model that Ollama or LM Studio downloaded is used where it is. Dawg Code never moves or changes their files.
- **A model file of your own.** Any GGUF file runs. Dawg Code reads its header and sizes the context window to your Mac's memory.
- **A server.** Ollama, LM Studio, llama-server or any OpenAI-compatible server, on this Mac or another computer. A key is kept encrypted with the macOS Keychain.

Downloads go to the shared Hugging Face cache (`~/.cache/huggingface/hub`), so other tools can use them too.

## Install

Download the newest release for your Mac. Apple menu → About This Mac shows "Chip" on Apple silicon and "Processor" on Intel.

| Your Mac      | Download                                                                                                       | What it does                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Apple silicon | [`dawg-code-arm64.dmg`](https://github.com/Mac-Cooper1/dawg-code/releases/latest/download/dawg-code-arm64.dmg) | Downloads models and runs them on the Mac.                                                  |
| Intel         | [`dawg-code-x64.dmg`](https://github.com/Mac-Cooper1/dawg-code/releases/latest/download/dawg-code-x64.dmg)     | Best-effort. It connects to a model on another computer. Catalog models need Apple silicon. |

Each link always fetches the newest release, betas aside. The [releases page](https://github.com/Mac-Cooper1/dawg-code/releases) has every release's notes, the earlier versions and the betas.

Both need macOS 14 or later. Every Apple silicon Mac gets a catalog model: an 8 GB Mac runs a small one, and more memory brings larger, more capable models. You can also add a model file of your own or connect to a server.

Open the `.dmg` and drag Dawg Code to Applications.

### Opening an unsigned build

Until builds are signed and notarized, Gatekeeper refuses a downloaded copy, saying it "cannot be opened" or "is damaged". A release's notes say whether its build is signed. For an unsigned one, after copying the app to Applications, do one of these:

- Clear the quarantine flag:

  ```sh
  xattr -dr com.apple.quarantine "/Applications/Dawg Code.app"
  ```

- Or try to open the app once, then choose Open Anyway in System Settings → Privacy & Security.

Do this only for a copy you downloaded from this repository. Each release lists its files' SHA-256 sums in `SHA256SUMS.txt` (the newest release's is [here](https://github.com/Mac-Cooper1/dawg-code/releases/latest/download/SHA256SUMS.txt)); compare yours first (`shasum -a 256 <file>`).

An unsigned copy does not update itself. A signed one in Applications does, on the Stable or Beta channel you pick in Settings → General → Updates.

### The Intel build on an Apple silicon Mac

The Intel build also opens on an Apple silicon Mac, through Rosetta, but it cannot run models there. The app says so and points you to the Apple silicon download.

## Compatibility

Dawg Code is compatible with Claude Code configuration files, so an existing setup carries over without conversion. It reads:

| What                       | Where                                                                                   |
| -------------------------- | --------------------------------------------------------------------------------------- |
| Instructions               | `CLAUDE.md`, `CLAUDE.local.md` and `.claude/rules/`, with `@` imports. `AGENTS.md` too. |
| Settings                   | Permissions, environment variables, extra directories, the sandbox, hooks and MCP.      |
| Hooks                      | Every handler type and most events.                                                     |
| Skills and custom commands | `.claude/skills` and `.claude/commands`.                                                |
| Subagents                  | `.claude/agents`.                                                                       |
| MCP servers                | A project's `.mcp.json`. Servers in your own Claude Code configuration can be imported. |
| Plugins                    | Plugins installed with Claude Code are listed, and never changed.                       |
| Dev servers                | `.claude/launch.json`, for the preview pane.                                            |

It only reads them. Dawg Code writes its own files under `.dawg/` and `~/.dawg/`, never under `.claude/`, and `.dawg/` wins where both define the same thing. Agent and skill files that name Anthropic models run on the session's model. [docs/compatibility.md](docs/compatibility.md) lists every feature and where it stands.

Where a project's own files could widen what Dawg Code may do, it is stricter than Claude Code on purpose. The sandbox for shell commands (`sandbox` in settings) is one such place:

- A project's shared settings (`.claude/settings.json`, `.dawg/settings.json`) cannot let sandboxed commands run without asking, cannot loosen the sandbox's isolation (local ports, sockets, system services, weaker network or nested isolation), and can open writes only inside the project. Your own settings, and the project's personal file, can.
- Hosts a project's files let sandboxed commands reach (`sandbox.network.allowedDomains`, and `WebFetch(domain:…)` allow rules), in the shared or the personal file, wait for your approval of the project's setup, like its hooks and MCP servers. Your own settings' hosts do not.

`dawg compat` names each setting Dawg Code ignores, and why. Settings → Project setup shows the same report in the app.

## Command line, editors and your own programs

The engine also runs without the app. For now `dawg` runs from a checkout of this repository, as `pnpm dawg …`; the app does not install it.

```
dawg [options] [prompt]          interactive session
dawg -p [options] [prompt]       one unattended turn; prints the result and exits
dawg serve [options]             the engine protocol on standard input and output
dawg acp [options]               the Agent Client Protocol, for editors such as Zed
dawg compat [path] [--json]      the compatibility report for a folder
dawg plugin <command>            install and manage plugins and marketplaces
dawg dawgs <command>             your dawgs: make, chat, send work, read reports
```

It needs a model: `--endpoint <url>` for any OpenAI-compatible server, or `--model-file <path.gguf>` to run a file with the bundled runtime.

```sh
pnpm dawg -p "fix the failing test" --endpoint http://127.0.0.1:8080/v1 \
  --permission-mode acceptEdits --allowedTools "Bash(npm test *)" --output-format json
```

- **In an editor.** `dawg acp` lets an editor that speaks the Agent Client Protocol, such as Zed, use Dawg Code as its agent. The editor shows the reply, the tool calls with their diffs and the plan, and asks you the permission requests.
- **As a library.** `@dawg/sdk` runs the engine from TypeScript, following the Claude Agent SDK's `query()` API. It is not published to npm yet.

  ```ts
  import { query } from "@dawg/sdk";

  for await (const message of query({
    prompt: "List the TODO comments under src/",
    options: { cwd: "/Users/me/code/app", dawg: { endpoint: "http://127.0.0.1:8080/v1" } },
  })) {
    if (message.type === "result" && message.subtype === "success") console.log(message.result);
  }
  ```

[packages/cli/README.md](packages/cli/README.md) has every command and option, and [packages/sdk/README.md](packages/sdk/README.md) covers the library.

## How it fits together

```mermaid
flowchart LR
  subgraph APP["Dawg Code.app"]
    UI["Window: sidebar, chat, panes"]
    MAIN["Main process: windows, terminals, updater"]
    ENGINE["Engine: loop, tools, permissions, hooks, MCP, sessions, dawgs"]
    MODELS["Model manager: catalog, downloader, runtime supervisor"]
  end
  LLAMA["llama-server on 127.0.0.1"]
  HF["Hugging Face Hub"]
  EXT["Optional: Ollama, LM Studio, a remote server"]
  UI <-->|engine protocol| ENGINE
  UI <--> MAIN
  ENGINE -->|chat and tool calls| LLAMA
  ENGINE -.-> EXT
  MODELS -->|start, watch, restart| LLAMA
  MODELS -->|resumable download| HF
```

- The engine runs in a process of its own, so a crash or a long tool call never freezes the window.
- The window, the `dawg` command and the tests all talk to the engine through one protocol, defined as schemas in [packages/protocol](packages/protocol/README.md).
- The bundled runtime is `llama-server` from llama.cpp, pinned to one build and checked against a recorded SHA-256. It listens only on this Mac, with a new key at every launch.
- The engine, its prompts and its tool descriptions are written from scratch, from public documentation and our own testing. [PLAN.md](PLAN.md) says why.

## Where it stands

Dawg Code is built in phases ([PLAN.md](PLAN.md), section 9). The model layer, the engine, the desktop app, the compatibility layer and Dawgs are built, and most of the long tail is. Each [spec](docs/specs/README.md) says what exists and what is left.

Not there yet:

- **Signed builds.** Releases are unsigned until Developer ID signing is set up. Until then macOS needs an extra step to open the app, and the app does not update itself.
- **`dawg` outside a checkout.** The app does not install the command, and `@dawg/sdk` is not on npm.
- **Auto mode's numbers.** Auto mode is experimental. Its accuracy on a real model has not been measured yet.

Not planned for now: Windows and Linux, and the Claude Code features that need Anthropic's cloud, such as cloud sessions and remote control from a phone.

## Documentation

- [User guide](docs/user-guide.md): installing, models, sessions, permissions, Dawgs, an existing Claude Code setup, diagnostics.
- [Compatibility](docs/compatibility.md): Claude Code's features, and what Dawg Code does with each.
- [PLAN.md](PLAN.md): what is being built and why.
- [docs/specs](docs/specs/README.md): a technical spec for each phase.
- [docs/measurements](docs/measurements): speed and memory measured on real Macs.
- [evals](evals/README.md): the eval harness and its tasks.
- [catalog](catalog/README.md): the model catalog's format and rules.
- [CONTRIBUTING.md](CONTRIBUTING.md): toolchain, tests and the rules for working in this repository.
- [SECURITY.md](SECURITY.md): how to report a vulnerability privately.

## Development

Requires Node 24 or later. pnpm comes through Corepack, which ships with Node. Enable it once:

```bash
corepack enable
```

Install the dependencies:

```bash
pnpm install
```

Fetch the pinned binaries the tests and the app use (the `llama-server` runtime and ripgrep). Each is checked against a recorded SHA-256 before it is unpacked:

```bash
pnpm fetch-runtime
```

```bash
pnpm fetch-ripgrep
```

Build every package and the app:

```bash
pnpm build
```

Open the app with hot reload. It works on your real data in `~/.dawg`:

```bash
pnpm --filter @dawg/desktop dev
```

Run the checks:

```bash
pnpm test
```

```bash
pnpm typecheck
```

```bash
pnpm lint
```

The end-to-end tests build the app and drive it with Playwright. They need ripgrep fetched but no model:

```bash
pnpm --filter @dawg/desktop e2e
```

Without `corepack enable`, prefix commands with `corepack` and call the recursive form directly, for example `corepack pnpm -r build`. [CONTRIBUTING.md](CONTRIBUTING.md) has the rest, and [apps/desktop/README.md](apps/desktop/README.md) describes the app's own commands and the mock engine, which shows the app on recorded sessions with no model.

### Layout

| Path                  | Contents                                                         |
| --------------------- | ---------------------------------------------------------------- |
| `apps/desktop`        | The Electron app                                                 |
| `packages/protocol`   | Schemas for messages between the engine and its clients          |
| `packages/engine`     | The agent loop, tools, permissions, sessions, dawgs              |
| `packages/compat`     | Readers for Claude Code configuration conventions                |
| `packages/models`     | Hardware probe, model catalog, downloader, runtime supervisor    |
| `packages/cli`        | The `dawg` command, with `dawg serve` and `dawg acp` for editors |
| `packages/sdk`        | `@dawg/sdk`, the engine as a TypeScript library                  |
| `packages/mock-model` | A scripted model server for deterministic tests                  |
| `evals/runner`        | Eval task runner and scoreboard                                  |
| `evals/proxy`         | Recording proxy used by evals                                    |
| `evals/tasks`         | Eval tasks for coding sessions                                   |
| `evals/dawgs`         | Eval tasks for dawgs                                             |
| `evals/auto-mode`     | The labelled set for auto mode's safety check                    |
| `catalog`             | Model catalog data                                               |
| `docs`                | The user guide, the compatibility page, specs and measurements   |
| `scripts`             | Fetching the pinned binaries, and generating licence notices     |

### Conventions

- TypeScript, ES modules. Relative imports use the `.ts` extension.
- Only erasable TypeScript syntax (no enums, namespaces or parameter properties), so Node can run source files directly.
- Tests live next to the code as `*.test.ts` and run with Vitest.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first, and the [spec](docs/specs/README.md) for the area you want to change. For anything large, open an issue so the design can be agreed. To report a vulnerability, follow [SECURITY.md](SECURITY.md) and do not open a public issue.

## Thanks

Dawg Code builds on [llama.cpp](https://github.com/ggml-org/llama.cpp) for inference, [ripgrep](https://github.com/BurntSushi/ripgrep) for search, the [Model Context Protocol](https://modelcontextprotocol.io) and [Agent Client Protocol](https://agentclientprotocol.com) SDKs, [xterm.js](https://xtermjs.org), [Monaco](https://microsoft.github.io/monaco-editor/) and [Electron](https://www.electronjs.org).

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
