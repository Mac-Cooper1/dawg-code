# Phase 5 — Long tail and release

_Draft spec. Roadmap: [PLAN.md](../../PLAN.md) section 9. Shared conventions: [README](README.md)._

## Outcome

Two things. First, a download anyone can install: signed, notarized, and able to update itself. Second, the remaining Claude Code features, built in order of how much people use them.

The two halves are independent. **Release engineering does not wait for the feature list**: it can start as soon as Phase 3 produces an app worth installing, and the first public build can ship with whatever features exist.

## Scope

**In**

- Release: packaging, signing, notarization, auto-update, distribution, diagnostics, documentation.
- Features: plugins and marketplaces, output styles, status line, keybindings, notebook editing, LSP diagnostics, scheduled and looping tasks, monitors, multi-agent workflows, browser preview pane, split view, PR and CI status, auto mode, the MLX engine pack, an ACP adapter, and a library API.

**Out**

- Anything that needs Anthropic's cloud (PLAN.md section 8).
- Windows and Linux builds.
- Mac App Store distribution. The app needs to spawn processes and read arbitrary folders, which the App Store sandbox does not allow.

## Depends on

- Release: Phase 3. An Apple Developer Program membership.
- Features: Phases 2–4, each noted below.

## Part A — Release engineering

### Packaging

| Item               | Choice                                                                  |
| ------------------ | ----------------------------------------------------------------------- |
| Tool               | electron-builder                                                        |
| Primary artefact   | Apple Silicon `.dmg`, plus a `.zip` for the updater                     |
| Secondary artefact | Intel `.dmg`, best-effort: it can only attach to a remote endpoint      |
| Bundled binaries   | `llama-server` and its libraries, ripgrep, the terminal's native module |
| Not bundled        | Models. They are downloaded on first run.                               |
| Versioning         | Semantic versions; the protocol version is separate                     |

As built (2026-12-04, round 4), unsigned local packaging:

- electron-builder 26.18.1 (a development dependency of apps/desktop), configured in `apps/desktop/electron-builder.config.ts`. `pnpm --filter @dawg/desktop package` builds this Mac's architecture, `package:arm64` and `package:x64` name one (`packaging/package.ts`): it checks the fetched runtime and ripgrep against their lock files and stops naming the fetch command, builds with electron-vite into `dist/stage/out`, writes the third-party notices, then packs. Output: `dist/dawg-code-<version>-<arch>.dmg` and `.zip`, one per architecture, no universal build. Bundle id `io.github.mac-cooper1.dawg-code` (`APP_ID`, the only place it is written), product name `dawg-code`, version from apps/desktop's `package.json` (still `0.0.0`; the first release is to be chosen), macOS 14 or later.
- What ships: `app.asar` holds electron-vite's output and node-pty's JavaScript, and no other module (the engine and every other dependency are bundled into it); node-pty's `pty.node` and `spawn-helper` for the architecture are unpacked (its Node-API prebuilds load in Electron as they are, so nothing is rebuilt); `runtime/<arch>` (llama-server and its libraries), `bin/darwin-<arch>/rg`, `catalog.json` and `THIRD-PARTY-NOTICES.txt` sit beside it. The sandbox runtime is bundled too and needs nothing unpacked on macOS: it runs the system's `sandbox-exec`, and its Linux and Windows helpers stay out. After packing, every build is checked (`packaging/bundle.ts`): each program is there, is a Mach-O for the architecture and is executable, every library llama-server loads is beside it, and no other architecture's node-pty build came along.
- The mock engine is compiled in, not removed (main, the engine host and the page share the code that chooses it, and taking it out would mean a second build of each), but a packaged app cannot reach it: main ignores `DAWG_ENGINE=mock` when packaged, and the page's in-memory bridge runs only without a preload. Test fixtures are not in the app.
- Signing settings are written and off: `identity: null` (nothing looks for a certificate), hardened runtime, `packaging/entitlements.mac.plist` (JIT only), no notarization. The comment in the config says what the signing step turns on.
- `apps/desktop/e2e/packaged.spec.ts` drives a built app (`DAWG_PACKAGED_APP`), skipped otherwise. CI's `package` job packages arm64 on `macos-latest` and x64 on `macos-15-intel` on every pull request, runs that test, and keeps the `.dmg` and `.zip` for 7 days.
- Third-party notices: `scripts/generate-notices.ts` writes one file for every shipped package (the production closure of apps/desktop through the workspace packages) and bundled program, with Electron's and Chromium's own licence files, and fails on a licence outside PLAN.md's list (an `OR` with an allowed option passes and is named). dawg-code → Third-party notices opens a read-only copy with the system's viewer.
- The x64 app on an Apple silicon Mac (Rosetta): see the round 5 note below.
- On an Intel Mac no catalog model fits. The welcome screen says catalog models need a Mac with Apple silicon and offers Connect to a server first (`onboarding/Welcome.tsx`), rather than blaming memory.

As built (2026-12-05, round 5), the x64 app on an Apple silicon Mac:

- Main reads Electron's `app.runningUnderARM64Translation` once and hands `translated` to the model manager (`main/models/manager.ts`). Nothing else sets it: no environment variable or setting can fake it in a packaged app.
- Translated, the app is an Intel Mac for local models. No catalog model is recommended or fits (each says "Needs the Apple silicon download of dawg-code."), downloads, model files and the helper model are refused, and a model left installed by an earlier arm64 copy is not loaded. Servers work as before.
- The bridge's machine info gains an optional `translated`. The welcome screen says this is the Intel version running through Rosetta and offers Connect to a server… and Get the Apple silicon download. Settings → Models shows the same notice at the top and hides Add a model file. The link opens the project's releases page in the browser (`RELEASES_URL`); nothing is fetched. The hardware line reads "Apple silicon, this app through Rosetta".
- Tested with the flag stubbed: `manager.test.ts` (nothing offered, nothing loaded, servers still work, nothing changes without the flag), `FirstRun.test.tsx` and `ModelsPage.test.tsx`. No CI runner runs the x64 build under Rosetta (CI's x64 job is on an Intel runner), so a real translated run has not been seen.

### Signing and notarization

1. Sign every nested executable and library with the Developer ID certificate, hardened runtime on, innermost first: the runtime binaries, ripgrep, native modules, Electron's helpers, then the app.
2. Entitlements are the minimum Electron needs (JIT for the JavaScript engine). Bundled binaries are signed by us, so library validation stays on.
3. Submit to Apple's notary service with `notarytool`, wait for the result, and staple the ticket to the app and the disk image.
4. Verify in CI with Gatekeeper's assessment tool, and by launching the app on a clean runner.

The sandbox for shell commands (Phase 4) and the bundled runtime are re-tested in the signed build, because hardened runtime changes what child processes may do.

### Auto-update

- electron-updater reading from GitHub Releases.
- Checks at launch and daily. Downloads in the background, verifies the signature, and applies on the next quit. Never interrupts a running session.
- Two channels: stable and beta.
- The update server is only ever told the current version and channel.

### Release pipeline

A tag starts a workflow that builds, signs, notarizes, runs the end-to-end suite against the signed app, and drafts a release with the artefacts and generated notes. A person publishes the draft. Signing credentials live in CI secrets and are available only to that workflow on protected tags.

As built (2026-12-05, round 5), `.github/workflows/release.yml`, not yet run:

- **On a `v*` tag**, three jobs run. The top-level permission is `contents: read`, and checkouts keep no credentials. `plan` and `package`, the jobs that read the signing secrets, run in the `release` environment.
  1. `plan` refuses a tag that is not `v` plus `apps/desktop/package.json`'s version. It also decides whether to sign: only whether each secret is set leaves that step.
  2. `package` repeats CI's `package` job for arm64 (`macos-latest`) and x64 (`macos-15-intel`), with `fail-fast` on and a 60-minute limit for notarization. Unsigned builds run `package:<arch>`. Signed builds run `packaging/package.ts --arch <arch> --sign`, then `codesign --verify --deep --strict`, `spctl --assess` and `stapler validate`. Both run `e2e/packaged.spec.ts` against the build and keep the `.dmg` and `.zip`.
  3. `draft` is the only job with `contents: write`. It checks that all four files are there, writes `SHA256SUMS.txt`, and runs `gh release create --draft --verify-tag --generate-notes`. The notes above the generated ones say whether the build is signed; an unsigned one points to the README's steps. It never publishes.
  - A re-run for the same tag looks for the tag's release first. A draft gets this run's files (`gh release upload --clobber`) and notes, so there is never a second draft. A published release stops the run: `plan` checks before anything is built, and `draft` again before it writes.
  - `package` installs without `cache: pnpm`: a release builds from the lockfile alone, never from a cache another workflow saved.
- **Signing** (`packaging/signing.ts`) changes nothing unless `--sign` is given.
  - With it, the config drops `identity: null` (the identity comes from `CSC_LINK`) and turns on notarization. The hardened runtime and entitlements stay as the config sets them.
  - The app inside the disk image is signed, notarized and stapled; the disk image itself stays unsigned (`dmg.sign: false`). electron-builder 26 notarizes only the app, and a signed but unnotarized disk image would meet Gatekeeper's warning when it is opened.
  - When both notarization sets are present, the API key's is used, and `package.ts` takes the Apple ID's variables out of the environment before electron-builder runs, so it sees one set.
  - Follow-up, not done: build in a step without the secrets and sign in a separate one. Today the signed step runs the whole packaging (electron-vite, the notices, electron-builder) with the secrets in its environment. Splitting it means packing the `.app` unsigned, then signing, notarizing and making the `.dmg` and `.zip` from it (electron-builder's `prepackaged`), which needs a real certificate to test.
  - It refuses to start without `CSC_LINK`, `CSC_KEY_PASSWORD` and one notarization set. The sets are `APPLE_API_KEY`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`, or `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`. These are electron-builder's variables, and the secrets have the same names. They are meant to be the `release` environment's secrets, which a deployment rule limits to `v*` tags. `APPLE_API_KEY` holds the .p8 contents, which the step writes to a private temporary file.
  - With only some of the secrets set, the build is unsigned and the run warns.
- **Not as specified yet.**
  - The packaged-app spec runs against the build, not the whole end-to-end suite.
  - The environment's tag rule, the secrets themselves and a ruleset protecting `v*` tags are settings of the repository, which a maintainer makes once (CONTRIBUTING.md, "Releasing"). Until then the `release` environment is created bare on the first run, without a rule.
  - There is no Homebrew cask (Distribution).
- **What is checked.** The YAML parses and every `run` block passes `bash -n`. Only a real tag will show that the actions' versions resolve, that the artifacts download under the expected names, that `gh` drafts and uploads with the job's token, and that the packaged spec passes on a hardened, notarized build. With secrets, it will also show that electron-builder signs every nested binary and Apple accepts the submission.

### Distribution

- GitHub Releases as the source of truth.
- A Homebrew cask in our own tap, updated by the release workflow.
- A README with install steps and the not-affiliated statement.

### Diagnostics

- Logs are local, rotated, and redact secrets and file contents by default.
- "Export diagnostics" builds a zip the user can inspect and attach to an issue: logs, hardware profile, app and runtime versions, runtime settings. No transcripts unless the user ticks a box.
- Crash reports are saved locally. Nothing is uploaded automatically.

As built (2026-12-05, round 5):

- **Logs.** Main's console is copied to `<data root>/logs/main.log` (`main/diagnostics/log.ts`), rotated at 5 MB with three older files, as the runtime's own log is (`RotatingLog` from @dawg/models). Each line is stamped with the time, warnings and errors are marked, and writes are synchronous so the lines before a crash are on disk. The console prints exactly what it did before. The engine host's output reaches the file through main's existing `[engine-host]` forwarding. The runtime keeps writing `runtime.log`, `llama-server.log` and the helper's two logs in the same folder. `app.setAppLogsPath` points Electron's `logs` path there too, so nothing makes `~/Library/Logs/dawg-code`. A log that cannot be written stops trying and never breaks the console.
- **Redaction** (`main/diagnostics/redact.ts`), on every line of `main.log` as it is written and on every log again when it is exported:
  - A line is cut to 8,000 characters before it is searched (a key the cut lands in goes whole), and to 2,000 after, so a huge line costs no more than a long one.
  - Authorization and Proxy-Authorization values, Bearer, Basic and Token credentials, a URL's user and password, and the whole of a passphrase are taken out.
  - So are OAuth values, keys and signatures in addresses (`code`, `state`, `code_verifier`, tokens, `private_token`, `client_secret`, `key`, `sig`, `X-Amz-Signature`, `X-Amz-Credential` and so on), and the value of any name ending in a secret word (`apiKey`, `client_secret`, `GITHUB_TOKEN`, `DJANGO_SECRET_KEY`, `password`, `cookie`, `credentials`), ending in `_AUTH` or `_PAT`, or an environment variable ending in `_KEY`. `code` and `state` fields are taken out when their value looks like an OAuth value rather than an error code or a status.
  - A value under any other name is searched too: a key inside an error message, a tool's output or JSON inside a JSON string is still found.
  - Keys of the shapes services hand out are taken out wherever they appear (`sk-…`, `sk_live_…` and `rk_live_…`, `ghp_…`, `github_pat_…`, `glpat-…`, `hf_…`, Slack, AWS key ids `AKIA…` and `ASIA…`, Google API keys, JWTs), as are PEM private key blocks and exact strings main registers. Main registers each stored server key as it is read or stored, and the search key in use; an export takes those out too.
  - Prompt, tool and file text (`content`, `text`, `prompt`, `command`, `old_string`, `new_string`, `stdout`, `arguments` and others) becomes "[N characters]": in JSON, in JSON inside a JSON string, and as Node prints an object. In llama-server's `got exception:` lines only the description is kept.
  - Unquoted numbers, booleans and null after a colon are kept, so counts and flags still read. A quoted value, or one after `=` (`DB_PASSWORD=1234`), under a secret's name goes.
  - It knows names and shapes, not every secret: the dialog, the user guide and SECURITY.md say to look through a zip before sharing it.
- **Crash reports** (`main/diagnostics/crash.ts`). Before the app is ready, `crashDumps` is set to `<data root>/crashes` and then `crashReporter.start({ uploadToServer: false })`. If the path cannot be set the reporter is not started. The minidumps cover main, the windows and the engine host. llama-server is a separate program: a crash of it is left to macOS.
- **Export diagnostics** (`main/diagnostics/export.ts` and `ipc.ts`, `renderer/diagnostics/`).
  - It opens from Help → Export diagnostics… (with no window open, a window opens first), the palette, and Settings → General → Diagnostics.
  - The dialog lists each part with its files, their sizes and a few facts (chip and memory, versions, the default model, the compatibility counts) before anything is written. The preview only lists files (`lstat`); they are read, redacted and capped when the zip is written.
  - Only regular files inside `<data root>/logs` and `<data root>/crashes` are taken. A link, to a file or a folder, is passed over, and each file is opened with `O_NOFOLLOW` in case it was swapped since it was listed.
  - The home folder is written `~` in every text file. The app's settings keep a list (the projects whose setup notice was shown) only as its count.
  - The parts that always go in:
    - every file in `<data root>/logs` (the last 10 MB of each);
    - `hardware.json`;
    - `versions.json` (the app, Electron, Chromium, Node, V8, the protocol, and `llama-server --version`);
    - `runtime-settings.json`: the default model, idle unload, the runtime's state, the models, the helper, each server's address without credentials, whether it answered, its model count and whether a key is stored, unfinished downloads, and the app's settings;
    - `compatibility.json`: the person's own setup and the shown session's project, with each item's kind, name, status, path from `~`, and the notes of items not loaded; never file contents.
  - Two parts go in only when their boxes are ticked. Both boxes start off, under "Left out unless you tick them":
    - The transcript is the shown session's `.jsonl`. It is offered only when the file exists, behind "Include this session's transcript". Keys and tokens are taken out of it; the conversation is kept, since that is what was asked for. Only its last 10 MB goes in, from a whole line on: the preview says so, and the file's first line is a JSON note of how many bytes were left out.
    - Crash reports are the newest ten `.dmp` files under `<data root>/crashes`, behind "Include crash reports" (`includeCrashReports` in the save's input, false unless sent). A minidump holds pieces of memory, such as prompt text, file contents or keys, and nothing can be taken out of it, so it stays out of an export by default, as file content does. The box shows how many there are, the newest one's date, and that sentence. With none on the Mac, the dialog says so and offers no box.
  - Main shows the save panel itself, so the window never names a path to write. It stages the files in a private temporary folder (0700, files 0600) and zips it with `ditto -c -k --norsrc --noextattr --noqtn --noacl --keepParent` (`zip` off macOS, for tests). Then it removes the stage. Show in Finder works only for a zip saved in this run. Nothing is uploaded.
- **Tests.**
  - Unit: redaction (with the reviewer's probe cases), rotation at small limits, the tee, the crash reporter's order, the export's contents with and without the transcript and the crash reports (a real zip with `ditto` on macOS), links passed over, the preview reading nothing, `~` in every file, the transcript cap, and the IPC's validation, cancel, the two boxes and the Finder rule.
  - The dialog, in both themes, with and without crash reports to offer.
  - `e2e/diagnostics.spec.ts` on the unpacked app with a temporary HOME and DAWG_HOME, a fake `.dmp` in the crash folder, and the save panel and Finder stubbed. It checks that the log redacts what main printed, the crash folder, the listed parts, a zip with neither the transcript nor the dump by default, and the dump in the zip once its box is ticked.

### Licences and documents

- A generated third-party notices file in the app, covering every bundled dependency and binary.
- Each model's licence is shown before download (already in Phase 1).
- A user guide, a compatibility matrix against Claude Code's features, a contributing guide, and a security policy with a private reporting address.

As built (2026-12-05, round 5):

- **README.md.**
  - An Install section: which file for which Mac, macOS 14, and dragging the app to Applications.
  - Opening an unsigned build, with `xattr -dr com.apple.quarantine` or Open Anyway, only for a copy from this repository, with the release's `SHA256SUMS.txt` to check it.
  - The Intel build on an Apple silicon Mac.
  - The not-affiliated statement, moved up under Status, and links to the documents.
- **docs/user-guide.md.** Getting started, models, sessions, permissions, an existing Claude Code setup, the `dawg` command, diagnostics, and where dawg keeps things.
- **docs/compatibility.md.** Claude Code's features against dawg's, from the specs and the compatibility report. The rows being built in round 5 say "In progress, round 5": plugins and marketplaces, output styles, the status line, keybindings, `--agent`, resuming a stopped agent, FileChanged and the worktree hooks. The lead updates them at the end of the round.
- **CONTRIBUTING.md.**
  - The toolchain, the test commands and the rules that keep tests off the person's data.
  - One end-to-end run at a time per checkout, under a lock folder (`.cache/e2e.lock`, which git ignores), since a build rewrites `apps/desktop/out`, and never `electron-vite dev`.
  - The clean-room rules, protocol versioning, style, "As built" notes, CI and the release workflow.
- **SECURITY.md.** Reports go through GitHub's private vulnerability reporting. There is no email address: "a private reporting address" is GitHub's form until the person chooses to add one. It also gives the scope and the advice for unsigned builds and diagnostics zips.
- **Sources that disagree,** found while writing:
  - Phase 4 lists FileChanged and WorktreeRemove both as not supported and as left for later.
  - Phase 0 names a `smoke` job that `ci.yml` does not have (it is its own workflow).
  - PLAN.md section 8 lists worktree tools that no spec builds.
  - Phase 1 says "Load a model file" where the app says "Add a model file…". The documents use the app's words.

### Done when (release)

- A fresh Mac downloads the disk image, opens the app with no Gatekeeper warning, and completes the Phase 1 one-click flow.
- A build from the previous version updates itself to the new one and keeps its sessions and settings.
- The whole pipeline runs from a tag with no manual step except publishing.

## Part B — Features

Listed in build order. Each gets its own short design note when work starts; what follows is the shape and the main decision in each.

### Plugins and marketplaces

_Needs Phase 4._ A plugin is a folder with a manifest that bundles skills, commands, agents, hooks and MCP servers, all of which already work by then.

- Read the documented manifest and component folders. Set the documented plugin-root variable for hooks and servers.
- Install from a local path or a git URL; enable and disable per user or per project; list and update.
- Marketplaces are catalogs of plugins in a git repo. The file format was not confirmed in our research and must be read from the docs first.
- A plugin is third-party code. Installing shows what it contains, and its hooks and servers go through the same consent as project-supplied ones.

As built (2026-12-05, round 5):

- **Reading** (compat `plugins/`): the documented manifest and its folders: skills, commands, agents, `hooks/hooks.json`, `.mcp.json`, output styles, and the manifest's own paths with their rules.
  - The manifest is optional. Without one, a plugin is named as its install is: the catalogue entry's name, or, from a folder or git, the folder's or repository's name made safe. It is never named after its version folder.
  - Manifest paths must start with `./` and stay inside the plugin. A path that leaves it makes the plugin invalid. A missing path is a note.
  - Every file read from a plugin must be inside its folder once links are followed. A file that leads outside is not read, with a note. A manifest that does makes the plugin invalid. An output-style folder holding such a link is left out.
  - A marketplace entry adds to the manifest in strict mode. Without strict mode, a clash with the manifest makes the plugin invalid.
  - Not supported, and reported: LSP servers, `bin/`, themes, monitors, workflows, a plugin's `settings.json`, `userConfig`, channels, dependencies, MCP bundles, and npm or other sources dawg cannot fetch.
  - Output styles come in through B's `extraFolders` and are not namespaced.
- **Names**: `/<plugin>:<command>`, `<plugin>:<skill>`, `<plugin>:<folder>:<agent>`, and MCP servers named `plugin:<plugin>:<server>`. The plugin is a new optional `plugin` field on `CommandInfo` and `CompatSource`, shown in the `/` menu, Settings and the report.
  - Plugin, catalogue entry and marketplace names, and both halves of an id, must match `^[A-Za-z0-9][A-Za-z0-9._-]*$`, without `..` and at most 128 characters. This is narrower than the docs' rule, so a name can never be a path or hide characters. A catalogue entry that breaks it is left out with a note.
  - The Mac's disk does not tell letter case apart. A marketplace or plugin whose name differs from a known one only in case is refused, as is a plugin whose data folder name another plugin has.
  - The app sends an entry picked from a list (a catalogue's entry, a settings file's offer) as `entry: { marketplace, name }` on `plugins.preview`, an additive optional field. It is never parsed as typed text.
- **Variables**: `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}` (`<data root>/plugins/data/<id>`, made before first use) and `${CLAUDE_PROJECT_DIR}`. They are set in the environment of hooks and local servers.
  - They are written into exec-form hooks (with `args`), HTTP hook URLs and headers, MCP definitions and agent prompts.
  - Shell-form hook commands are left as written, and the shell expands the variables from the environment. A folder's name is never read as shell code.
  - Skill and command bodies get the plugin's two folders when read, and `${CLAUDE_PROJECT_DIR}` only when used, after their `!` commands are found. Whether a body runs commands is judged after that.
- **Where things live**: dawg installs under `<data root>/plugins/` and keeps its own `installed_plugins.json`, `known_marketplaces.json` and `consent.json` there.
  - Plugins installed from a folder or git URL are `name@direct`.
  - `enabledPlugins` and `extraKnownMarketplaces` are read from dawg's and Claude Code's settings and written only to `.dawg` files. Any `.dawg` mention wins; after that local beats project, and project beats user.
  - Claude Code's installs and marketplaces are read in place from `~/.claude/plugins` and never written.
- **Consent**: a hash covers hooks, MCP servers, skills that run shell or grant tools, and agents that grant tools, as written. Until it is approved those parts are held back and the rest still load.
  - For a plugin with such parts, the hash also covers every file in its folder: names, bytes, permissions, and links as links (not followed). Any change asks again, including a script-only update or a Claude Code update to a new folder. Each file's hash is cached by path, inode, size and modification and change times, so an edit is always seen. Links that lead outside the folder are named in the notes.
  - The preview, `/plugin approve`, `dawg plugin approve` and Settings say that approving covers the plugin's files. HTTP hooks show their headers and `allowedEnvVars`.
  - Installing after the preview counts as approval. An update that changes the hash waits for approval again.
  - Each of Claude Code's plugins needs one approval in dawg.
  - Plugins and marketplaces that settings ask for are offered, never installed or fetched by themselves.
- **Managing** (engine `plugins/`): preview, install, update (stays on or off), remove, on or off per scope, and approve. Marketplaces can be added, listed, updated, removed and browsed.
  - Copies live at `cache/<marketplace>/<name>/<version>`, built from the id. An update whose manifest names another plugin is refused. An install or update whose copy would replace, hold or sit inside another plugin's copy is also refused.
  - A catalogue's relative source must not be a link or lead outside the marketplace. `metadata.pluginRoot` must stay inside it, or it is ignored with a note. A folder the person names is copied, not linked.
  - Two plugins' hooks written alike both run: identical handlers are merged only within one plugin's environment.
  - Git is the system's, with a timeout and `GIT_TERMINAL_PROMPT=0`. The network is used only for preview, update and adding or updating a marketplace.
  - Clones allow only the https, ssh, git and file transports (`protocol.allow=never`, then each one named). They run from the destination's folder, never a project's, and ssh runs with `-o BatchMode=yes`, keeping the person's own ssh command. Host keys are checked as before.
  - A ref may not start with `-`. A pinned sha must be 40 hex digits and is checked out with `checkout --detach <sha> --`.
  - The same `plugins.*` protocol methods (`plugins.ts`) serve Settings → Plugins, `/plugin` in the app and the CLI, and `dawg plugin …`. `install` asks first; with no terminal it needs `--yes`.
  - `-p` sessions load what is installed.
- Left: LSP servers, `bin/` on PATH, `userConfig`, dependencies, MCP bundles, npm sources, settings-defined (`settings`) marketplace sources, a reload of open sessions (changes apply to sessions opened afterwards), and checking against Claude Code's own CLI output.

### Output styles, status line, keybindings

- **Output styles:** markdown files that adjust the system prompt, in the documented locations, chosen with `/output-style`. Changing style changes the prompt prefix, so it takes effect at the next session or compaction.
- **Status line:** a user command that receives session JSON on stdin and prints one line, shown in the app's footer and the CLI. Run on a debounce, with a timeout.
- **Keybindings:** a user file mapping actions to keys, reloaded when it changes, with conflicts reported.

As built (2026-12-05, round 5):

- **Output styles** (compat `output-styles/`, engine `output-styles/`):
  - Five built-ins, written in dawg's own words: Default, Proactive, Concise, Explanatory and Learning.
  - Custom styles come from `output-styles/*.md` in `~/.claude`, `~/.dawg`, and the project's `.claude` and `.dawg` from the working directory up to the repository root.
  - A name clash goes to the folder closest to the working directory, the project over the person, and `.dawg` over `.claude`. Plugin folders come last, through the loader's `extraFolders`.
  - The style text goes at the end of the system prompt. A custom style drops dawg's coding instructions unless `keep-coding-instructions` is set.
  - The style is settled when a session opens and again at each compaction. This is a deliberate difference: Claude Code applies a change from the next message, while dawg waits for the next session or compaction (or `/compact`) so the prompt prefix, and with it the cache, stays stable.
  - Choosing a style: `/output-style [name]` in the app and the CLI, Settings → General → Output style, or `outputStyles.list` and `outputStyles.select`. The choice is saved in `.dawg/settings.local.json`, or `~/.dawg/settings.json` with no project.
- **Status line** (engine `status-line/`, the `statusLine.updated` event):
  - The engine runs the command for main sessions in the app and the interactive CLI. A `dawg -p` run never starts it (the engine's `statusLine: false`), since nobody sees the line. It runs when the session opens, after each reply, after a compaction, when the mode or model changes, and every `refreshInterval` seconds. Each run re-reads the setting and its consent.
  - Each run waits for the last 300 ms debounce and stops after 5 s. Output is capped at 8 KiB and 16 lines.
  - Several lines and ANSI colour are supported. `padding` is honoured. `hideVimModeIndicator` is read but changes nothing, since dawg has no vim mode.
  - A command from a project's settings, or from Claude Code's user settings, waits for consent as hooks do.
  - The stdin JSON follows the documented fields. Some are left out: `rate_limits`, `prompt_cache`, `vim`, `pr`, `prompt_id`, `workspace.git_worktree` and `workspace.repo`. Others are zero: the cost, API duration and line counts (local models cost nothing). `COLUMNS` defaults to 100 and `LINES` to 24.
  - The app shows it under the composer. The CLI draws it above the prompt.
  - `/statusline [what]` has the agent write `~/.dawg/statusline.sh` and set it in `~/.dawg/settings.json`.
- **Keybindings** (compat `keybindings/`, app main `keybindings.ts`, renderer `commands/keymap.ts`):
  - `~/.dawg/keybindings.json` wins key by key over the read-only `~/.claude/keybindings.json`. Both are watched. That includes a shared prefix: a single key in dawg's file beats a chord of Claude Code's that starts with it, and the other way round, and the losing binding is reported as shadowed. In one file, a chord keeps its first key, as documented. A chord bound to null leaves its first key free.
  - Only the Global and Chat contexts apply, in the app and in the CLI.
  - In the app, a binding can target any palette action (`dawg:<id>`), `app:interrupt`, `chat:cycleMode` or `app:toggleTodos`, a `command:<name>`, or null to unbind. Chords wait 3 s. Bound keys show in menus, the palette and Settings → Shortcuts, which lists the files, the problems and the bindings dawg's file replaces.
  - The CLI applies its line-editor actions (submit, cancel, clear, redraw, exit, history) and `command:<name>`.
  - Every binding that is not applied is reported with the reason. `/keybindings` makes `~/.dawg/keybindings.json` when it is missing, and opens it.
- Left:
  - Status line: a run as soon as a settings file changes (today the next trigger picks it up), `rate_limits`, the `pr` and `repo` data, and real API duration and line counts.
  - Keybindings: chords as menu accelerators, the remaining documented contexts (none of them exist in the app), and an editor for bindings in Settings.

### Notebook editing and LSP diagnostics

- **NotebookEdit:** replace, insert or delete a cell by id in `.ipynb` files; `Read` renders notebooks cell by cell.
- **LSP:** start language servers per project on demand, and after each edit attach new diagnostics for the changed file to the tool result. Go-to-definition and find-references are exposed as a tool. Servers are found on the user's machine or supplied by plugins; none are bundled at first.

### Scheduled tasks, loops and monitors

_Local only._

- **Scheduled prompts** inside a session, in cron form, with a cap on how many and an expiry, restored when the session resumes.
- **`/loop`** re-runs a prompt on an interval, or self-paced with the model choosing the next delay.
- **Monitor:** a background script whose output lines arrive in the session as events, with a deadline.
- All of them only run while the app is open. The UI says so and shows what is scheduled in the Tasks pane.

### Workflows

Deterministic multi-agent scripts: plain JavaScript calling `agent()`, `parallel()`, `pipeline()` and `phase()`, run in an isolated interpreter with no filesystem or network access of its own. The script only orchestrates; agents do the work under normal permissions. Concurrency is bounded by the available cache slots, so on one machine a wide fan-out mostly queues. Progress shows per phase in the Tasks pane, and a run can be resumed from its recorded results.

### Browser preview, split view, PR status

- **Preview pane:** an isolated web view for the project's dev server, with detection of the port a command started listening on, reload, and console output the user can send to the agent.
- **Split view:** two sessions side by side in one window.
- **PR and CI:** when a session's branch has a pull request, show its checks and review state through the `gh` command-line tool, and offer to hand a failing check's log to the agent. Nothing is pushed or merged without an explicit action.

### Auto mode

A permission mode where a classifier decides whether each action is safe to run without asking.

- The classifier is a call to a local model with the action, the recent conversation and a fixed rubric, returning allow or ask. It never returns deny on its own; uncertain means ask.
- Deny rules, protected paths and the sandbox still apply, and auto mode requires the sandbox to be on.
- A local classifier is weaker than a hosted one. It ships labelled experimental, with its accuracy on a labelled set of safe and unsafe actions published alongside it.

### MLX engine pack

An optional download that runs models through Apple's MLX for faster generation.

- Delivered as a separate signed bundle (a self-contained Python environment and server), installed from settings, so the base app stays small.
- It presents the same `Endpoint` shape as the bundled runtime. Catalog entries gain an optional MLX source alongside the GGUF one.
- The choice of MLX server is made then, on three tests: tool-call reliability on our suite, prompt-cache behaviour across turns and across restarts, and measured speed on the reference Mac.
- It becomes the default for a model only if it beats the bundled runtime on that model in our own measurements.

### ACP adapter and library API

- **`dawg acp`:** speaks the Agent Client Protocol on stdio, translating to and from our protocol, so editors that support it can drive the engine. Features with no ACP equivalent are omitted there.
- **Library:** `@dawg/sdk`, a thin package that starts an engine and returns an async stream of events for a prompt, with a callback for permission decisions and a way to define in-process tools. It is the headless CLI's internals with a stable surface.

### Done when (features)

Each feature is done when it has tests, documentation, a row in the compatibility matrix, and no regression on the eval suite. There is no single finish line for this half.

## Work breakdown

**Release (in order)**

1. electron-builder configuration and unsigned local packaging.
2. Signing of nested binaries; notarization; CI verification.
3. Auto-update with a beta channel; update test from the previous version.
4. Release workflow from a tag; Homebrew cask.
5. Diagnostics export; notices file; user-facing documents.

**Features (suggested order)**

1. Plugins and marketplaces.
2. Output styles, status line, keybindings.
3. Browser preview pane and split view.
4. PR and CI status.
5. LSP diagnostics; notebook editing.
6. Scheduled tasks, loops, monitors.
7. MLX engine pack.
8. ACP adapter; library API.
9. Workflows.
10. Auto mode.

## Testing

| Area       | What                                                                                                                                                                                           |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Release    | The signed build passes Gatekeeper and the end-to-end suite on a clean runner; an update from the previous release preserves data; the bundled runtime and sandbox work under hardened runtime |
| Plugins    | Fixture plugins covering each component type; install, disable, update, remove; consent enforced                                                                                               |
| Scheduling | Fake-clock tests for cron, expiry and resume                                                                                                                                                   |
| Workflows  | Scripts run against the scripted engine; isolation tests proving a script cannot reach files or the network                                                                                    |
| Auto mode  | A labelled set of safe and unsafe actions, with the miss rate tracked release to release                                                                                                       |
| MLX pack   | The same supervisor and eval tests as the bundled runtime                                                                                                                                      |

## Open questions

- Whether to ship a universal build instead of two artefacts.
- How to deliver and update the MLX pack: its own release artefact, or a download managed like models.
- Whether workflows are worth their complexity on single-machine hardware, where parallelism is limited by memory.
- A public roadmap and how outside contributions are reviewed, once the repo has users.
