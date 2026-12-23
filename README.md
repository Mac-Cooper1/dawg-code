# Dawg Code

A Mac desktop coding agent that runs local models. Download a model with one click and work with an agent that reads code, edits files and runs commands, entirely on your own machine. It is compatible with Claude Code configuration files, so an existing setup carries over.

**Status:** early development. The app builds and runs from source, and CI builds unsigned test copies, but the first release is not published yet. Expect rough edges and changes.

This project is independent. It is not affiliated with, endorsed by, or sponsored by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic, PBC.

## Documents

- [User guide](docs/user-guide.md) — installing, models, sessions, permissions, an existing Claude Code setup, diagnostics.
- [Compatibility](docs/compatibility.md) — Claude Code's features, and what Dawg Code does with each.
- [CONTRIBUTING.md](CONTRIBUTING.md) — toolchain, tests and the rules for working in this repository.
- [SECURITY.md](SECURITY.md) — how to report a vulnerability privately.
- [PLAN.md](PLAN.md) — what is being built and why.
- [docs/specs](docs/specs/README.md) — a technical spec for each phase.

## Install

No release is published yet. When the first one is, it will be on the [releases page](https://github.com/Mac-Cooper1/dawg-code/releases). Until then the app can be built from source (see Development).

Pick the file for your Mac. Apple menu → About This Mac shows "Chip" on Apple silicon and "Processor" on Intel.

| Your Mac      | File                            | What it does                                                                                |
| ------------- | ------------------------------- | ------------------------------------------------------------------------------------------- |
| Apple silicon | `dawg-code-<version>-arm64.dmg` | Downloads models and runs them on the Mac.                                                  |
| Intel         | `dawg-code-<version>-x64.dmg`   | Best-effort. It connects to a model on another computer. Catalog models need Apple silicon. |

Both need macOS 14 or later. Every Apple silicon Mac gets a catalog model: an 8 GB Mac runs a small one, and more memory brings larger, more capable models. You can also add a model file of your own or connect to a server.

Open the `.dmg` and drag Dawg Code to Applications.

### Opening an unsigned build

Until builds are signed and notarized, Gatekeeper refuses a downloaded copy, saying it "cannot be opened" or "is damaged". A release's notes say whether its build is signed. For an unsigned one, after copying the app to Applications, do one of these:

- Clear the quarantine flag:

  ```sh
  xattr -dr com.apple.quarantine "/Applications/Dawg Code.app"
  ```

- Or try to open the app once, then choose Open Anyway in System Settings → Privacy & Security.

Do this only for a copy you downloaded from this repository. Each release lists its files' SHA-256 sums in `SHA256SUMS.txt`; compare yours first (`shasum -a 256 <file>`).

An unsigned copy does not update itself. A signed one in Applications does, on the Stable or Beta channel you pick in Settings → General → Updates.

### The Intel build on an Apple silicon Mac

The Intel build also opens on an Apple silicon Mac, through Rosetta, but it cannot run models there. The app says so and points you to the Apple silicon download.

## Compatibility

Dawg Code reads Claude Code configuration files (`CLAUDE.md`, `.claude/skills`, `.claude/agents`, `.claude/commands`, hooks, `.mcp.json` and `.claude/launch.json`) so an existing setup carries over. It only reads them: dawg writes its own files under `.dawg/` and `~/.dawg/`, never under `.claude/`. [docs/compatibility.md](docs/compatibility.md) lists every feature and where it stands.

Where a project's own files could widen what dawg may do, dawg is stricter than Claude Code on purpose. The sandbox for shell commands (`sandbox` in settings) is one such place:

- A project's shared settings (`.claude/settings.json`, `.dawg/settings.json`) cannot let sandboxed commands run without asking, cannot loosen the sandbox's isolation (local ports, sockets, system services, weaker network or nested isolation), and can open writes only inside the project. Your own settings, and the project's personal file, can.
- Hosts a project's files let sandboxed commands reach (`sandbox.network.allowedDomains`, and `WebFetch(domain:…)` allow rules), in the shared or the personal file, wait for your approval of the project's setup, like its hooks and MCP servers. Your own settings' hosts do not.

`dawg compat` names each setting dawg ignores, and why.

## Development

Requires Node 24 or later. pnpm comes through Corepack, which ships with Node. Enable it once:

```bash
corepack enable
```

Then:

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

```bash
pnpm build
```

```bash
pnpm test
```

```bash
pnpm lint
```

Without `corepack enable`, prefix commands with `corepack` and call the recursive form directly, for example `corepack pnpm -r build`.

### Layout

| Path                  | Contents                                                          |
| --------------------- | ----------------------------------------------------------------- |
| `apps/desktop`        | The Electron app                                                  |
| `packages/protocol`   | Schemas for messages between the engine and its clients           |
| `packages/engine`     | The agent loop, tools, permissions, sessions                      |
| `packages/compat`     | Readers for Claude Code configuration conventions                 |
| `packages/models`     | Hardware probe, model catalog, downloader, runtime supervisor     |
| `packages/cli`        | The `dawg` command, with `dawg serve` and `dawg acp` for editors  |
| `packages/sdk`        | `@dawg/sdk`, dawg as a TypeScript library                         |
| `packages/mock-model` | A scripted model server for deterministic tests                   |
| `evals/runner`        | Eval task runner and scoreboard                                   |
| `evals/proxy`         | Recording proxy used by evals                                     |
| `evals/tasks`         | Eval tasks                                                        |
| `catalog`             | Model catalog data                                                |

### Conventions

- TypeScript, ES modules. Relative imports use the `.ts` extension.
- Only erasable TypeScript syntax (no enums, namespaces or parameter properties), so Node can run source files directly.
- Tests live next to the code as `*.test.ts` and run with Vitest.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
