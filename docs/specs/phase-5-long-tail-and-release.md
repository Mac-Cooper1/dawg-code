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

As built (2026-12-06, round 6), `src/main/updates/`, `src/shared/updates.ts`, `src/renderer/updates/`:

- **Electron's own `autoUpdater` (Squirrel.Mac), not electron-updater.** Some of electron-updater's dependencies carry licences outside PLAN.md's list (sax and graceful-fs are BlueOak-1.0.0, argparse is Python-2.0). Feeds and update files are assets on GitHub Releases.
- **dawg chooses the version; Squirrel only downloads it.** Squirrel's static-JSON mode (`serverType: "json"`) compares versions as numeric strings, so `1.3.0-beta.2` would sort above `1.3.0`: a beta would never move to its release, and a Mac could be moved backwards. So:
  1. Main fetches its channel's feed for this Mac's architecture, `https://github.com/Mac-Cooper1/dawg-code/releases/download/update-feeds/<stable|beta>-<arm64|x64>.json`.
  2. It checks it with zod: `{schema: 1, channel, arch, version, tag, publishedAt}`, a strict object, with the channel, architecture and tag `v<version>` matching, and never a prerelease on stable.
  3. It compares the version with the running one by semantic version order (`version.ts`). Nothing equal or older is offered.
  4. Only then does main call `setFeedURL({url, serverType: "default"})` and `checkForUpdates()` once. `url` is that release's `update-<arch>.json`, built from the checked version and the architecture, never taken from the feed. Squirrel downloads the zip it names and checks its code signature against the running app's; nothing here changes that check.
- **The requests.** The feed is fetched with `Session.fetch` from an in-memory session of its own (`dawg-updates`, no cache), since the page's session blocks the network (security.ts). The request omits credentials, skips the cache, adds no headers of dawg's own and follows GitHub's redirect. Chromium's network stack was chosen over Node's `fetch` because it honours the Mac's proxy and certificate settings, as Squirrel's own NSURLSession request does. Its User-Agent is Chromium's default, which names dawg-code and its version, as Squirrel's request does through macOS. There are no identifiers. The body is capped at 16 KiB and the request at 30 s.
- **Who checks.** Only a copy where all of these hold: macOS, `app.isPackaged`, no remote-debugging or inspect switch, no `DAWG_TEST_SERVER_URL` or `DAWG_ENGINE` at launch, a Developer ID signature (`/usr/bin/codesign --verify --strict` passes, then `--display` names a team and a `Developer ID Application` authority; run with argv lists and a 30 s limit), and `app.isInApplicationsFolder()`. Any other copy never calls `setFeedURL` and makes no request. Settings says why (development, unsigned, test, not in Applications), starting with "Updates need a signed build" for the first two. A failed codesign run counts as unsigned.
- **When.** Two minutes after launch, then daily by the wall clock (a timer wakes hourly, so a Mac that slept checks when it wakes). Also 5 s after the channel changes, and on demand. A check never runs twice at once, and Squirrel is never asked twice. Once an update is downloaded, checking stops; it installs when the app quits. Only the person's "Restart to update" calls `quitAndInstall()`, and it asks first while any session is working.
- **UI.**
  - Settings → General → Updates: the Stable or Beta channel (the desktop setting `updateChannel`, default stable), the version and the state in one `role="status"` line, and "Check now". A copy that never checks shows a note instead of the button.
  - The title bar shows a quiet "Restart to update" button only when an update is ready.
  - Help → "Check for updates…" (it works with no window open) opens the section, gives its heading focus and checks.
- **Left.**
  - Not yet run against a real release. This needs a signed build and two published versions; the spec's "update test from the previous version" is still to do.
  - An update downloaded on beta stays ready after switching to stable, and installs on quit; Squirrel cannot cancel it.
  - An Intel copy on Apple silicon follows the x64 feed.
  - The feeds cannot tell whether a release was signed. A signed app offered an unsigned build gets Squirrel's signature error, shown as a failed check.
  - Release notes are not shown.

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
- **Round 6: update feeds** (`.github/workflows/update-feeds.yml`, `packaging/update-feed.ts`).
  - `release.yml` drafts a version with a prerelease part (`v1.3.0-beta.1`) as a GitHub prerelease, so it never becomes the latest release.
  - `update-feeds.yml` runs when a release is published, unpublished, deleted or edited, and on demand. It is serialised and ignores the `update-feeds` release's own events. It has two jobs:
    1. `build`, read-only, runs `pnpm install --ignore-scripts` and reads every release (`gh api --paginate --slurp`). For a `published` event, the tag, taken from the event through `env` and checked against a version pattern, must appear published. It waits up to a minute. Then `update-feed.ts` writes the four channel feeds and each named release's `update-<arch>.json`.
    2. `publish`, the only job with `contents: write`, has no checkout and no dependencies. It checks every file name and its JSON with `jq`, and creates the `update-feeds` release if it is missing (`--prerelease --latest=false`). It uploads the release files first, then the feeds, and deletes any feed nothing now fills.
  - Feed rules: drafts and releases without a publication date never count. Stable is the newest release with no prerelease part and no GitHub prerelease mark. Beta is the newest of everything, by semver. A release counts for an architecture only when its uploaded assets include `dawg-code-<version>-<arch>.zip`, the name electron-builder's `artifactName` gives it (`artifactFileName`; a test checks the config still matches).
- **What is checked.** The YAML parses and every `run` block passes `bash -n`. Only a real tag will show that the actions' versions resolve, that the artifacts download under the expected names, that `gh` drafts and uploads with the job's token, and that the packaged spec passes on a hardened, notarized build. With secrets, it will also show that electron-builder signs every nested binary and Apple accepts the submission.

### Distribution

- GitHub Releases as the source of truth.
- A Homebrew cask in our own tap, updated by the release workflow.
- A README with install steps and the not-affiliated statement.

As built (2026-12-06, round 6): the update feeds are assets of the fixed-tag GitHub release `update-feeds`, a prerelease that is never the latest. Installed copies read only from there and from the versioned releases (Auto-update, Release pipeline). The workflow's build job checks out the default branch, so the feed builder's rules are always main's, never those of the old release whose edit or deletion started the run. The workflow file itself is read from the release's tag. GitHub's "immutable releases" must stay off, since the feeds replace assets after publishing (CONTRIBUTING.md, "Releasing"). The cask is still left.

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
  - Not supported, and reported: LSP servers, `bin/`, themes, monitors, workflows (round 7 follow-up: supported, see Workflows), a plugin's `settings.json`, `userConfig`, channels, dependencies, MCP bundles, and npm or other sources dawg cannot fetch.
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
  - The stdin JSON follows the documented fields. Some are left out: `rate_limits`, `prompt_cache`, `vim`, `prompt_id` and `workspace.git_worktree`. (`pr` and `workspace.repo` came in round 6; see PR status.) Others are zero: the cost, API duration and line counts (local models cost nothing). `COLUMNS` defaults to 100 and `LINES` to 24.
  - The app shows it under the composer. The CLI draws it above the prompt.
  - `/statusline [what]` has the agent write `~/.dawg/statusline.sh` and set it in `~/.dawg/settings.json`.
- **Keybindings** (compat `keybindings/`, app main `keybindings.ts`, renderer `commands/keymap.ts`):
  - `~/.dawg/keybindings.json` wins key by key over the read-only `~/.claude/keybindings.json`. Both are watched. That includes a shared prefix: a single key in dawg's file beats a chord of Claude Code's that starts with it, and the other way round, and the losing binding is reported as shadowed. In one file, a chord keeps its first key, as documented. A chord bound to null leaves its first key free.
  - Only the Global and Chat contexts apply, in the app and in the CLI.
  - In the app, a binding can target any palette action (`dawg:<id>`), `app:interrupt`, `chat:cycleMode` or `app:toggleTodos`, a `command:<name>`, or null to unbind. Chords wait 3 s. Bound keys show in menus, the palette and Settings → Shortcuts, which lists the files, the problems and the bindings dawg's file replaces.
  - The CLI applies its line-editor actions (submit, cancel, clear, redraw, exit, history) and `command:<name>`.
  - Every binding that is not applied is reported with the reason. `/keybindings` makes `~/.dawg/keybindings.json` when it is missing, and opens it.
- Left:
  - Status line: a run as soon as a settings file changes (today the next trigger picks it up), `rate_limits`, and real API duration and line counts.
  - Keybindings: chords as menu accelerators, the remaining documented contexts (none of them exist in the app), and an editor for bindings in Settings.

### Notebook editing and LSP diagnostics

- **NotebookEdit:** replace, insert or delete a cell by id in `.ipynb` files; `Read` renders notebooks cell by cell.
- **LSP:** start language servers per project on demand, and after each edit attach new diagnostics for the changed file to the tool result. Go-to-definition and find-references are exposed as a tool. Servers are found on the user's machine or supplied by plugins; none are bundled at first.

As built (2026-12-06, round 6):

- **NotebookEdit** (engine `tools/notebook/`):
  - Replaces, inserts or deletes one cell by `cell_id`. With no id, an insert goes first. A missing id is an error that lists the ids there are.
  - A cell without an id is named `cell-<n>` by its position, as Read shows it. An id that more than one cell answers to is refused, naming each cell, and nothing changes: two cells with the same id, or a cell whose own id is another cell's `cell-<n>` (security review, round 6).
  - Only the changed cell is written anew. The rest of the file keeps its bytes: indent, key order, line endings and the trailing newline.
  - New cells get an 8-character id from nbformat 4.5 on, and none before. A replaced code cell loses its outputs and execution count, as Jupyter does when a cell is edited.
  - Permission, read-before-write and checkpoints work as for Edit. The app shows the call as an edit, with the cell named above that cell's diff (`DiffDisplay.notebook`).
- **Read of `.ipynb`:** each cell with its id, type and source, then its outputs. Each output is capped at 8,000 characters. It is cut to that, plus 4,000 characters for colour codes, before anything else is done to it, and trailing line breaks are trimmed with a loop rather than a regular expression, so a crafted output cannot stall Read (security review, round 6). A notebook shows at most 8 images, each at most 5 MB, and only when the model takes images. A notebook that is not valid JSON says so and how to look at it.
- **Language servers** (engine `lsp/`, compat `lsp/`):
  - A small table of well-known servers: typescript-language-server, pyright-langserver, gopls, rust-analyzer, clangd, sourcekit-lsp, ruby-lsp, intelephense and lua-language-server.
  - A server is picked by marker files or matching files at the project's root or in `src/`. Its program is looked up on PATH, then in `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.cargo/bin`, `~/go/bin` and `~/.npm-global/bin`, because an app opened from the Finder gets a short PATH. None is bundled.
  - Consent: each server is a trust definition of the project, hashed over its program and arguments, so it joins the project's approval. That approval is given in the trust dialog, Settings → Project setup, the CLI's question or `--approve-project-code`. A plugin's servers (`.lsp.json`, the manifest's `lspServers`) come with the plugin's approval.
  - Security review (round 6), consent:
    - The note says a language server may run the project's own code and fetch its dependencies over the network, and what that server does: rust-analyzer runs cargo, build scripts and procedural macros; ruby-lsp runs bundle install; gopls runs the go command, which downloads modules; typescript-language-server uses the project's own TypeScript.
    - A program whose real path is inside the project (links resolved) is the project's own code. The note says so, and the hash of the file's content is part of its consent id. The content is checked again each time a file is routed to the server, so a changed program asks again; a process already running keeps running.
    - The terminal and the app can find different programs for the same server, since their PATHs differ. Approving keeps the approval of a server program outside the project that the approving environment cannot see (`keepUnseen` in `trust.json`), so the two no longer take turns asking. Programs inside the project, and every other kind of definition, are still dropped when they are no longer defined.
    - The trust dialog marks the items that are new since the last approval when some of the list was approved before. The CLI already lists only those.
    - A plugin's server whose command or arguments name `${CLAUDE_PROJECT_DIR}` says that it runs the project's files, which approving the plugin does not cover. Every plugin server's notes say what a language server may do.
  - One server per project and language, started when a file of its language is read or edited. Its environment is a short allowlist (HOME, locale, toolchain folders such as GOPATH and CARGO_HOME) plus a plugin's own `env`. Settings env and secrets are never passed.
  - The protocol is LSP over stdio: Content-Length framing with capped headers, messages and pending requests. Diagnostics come by push or pull, full-text sync, `workspace/configuration` is answered, and `workspace/applyEdit` is refused.
  - Defaults: 30 s to start, 15 s per request, 3 s to wait for diagnostics after an edit. A crash restarts it with backoff from 1 s up to 30 s, at most 3 times; after that it stays failed until the project's sessions reopen. A server stops after 15 minutes idle, or when the project's last session closes (shutdown, exit, then the process group is signalled).
  - At most 64 files are kept open per server, 4 MB of text each.
  - A failed, refused or slow server never fails a tool: the edit's result simply has no diagnostics.
- **Diagnostics after edits:** after a successful Edit, Write or NotebookEdit, the file's errors and warnings are compared with the server's report from before the change, ignoring positions. Only new ones are added, at most 20, errors first. Each keeps only its range, severity, code, source and message: related information, which names places in other files, is neither asked for nor read. A message's own text can still quote a type defined in another file. When no earlier report is known, every error and warning is listed and the text says so (`compared: false`). The app lists them under the diff (`DiffDisplay.diagnostics`) and counts them in the card's header.
- **The LSP tool:** the operations are goToDefinition, findReferences, hover, documentSymbol, workspaceSymbol, goToImplementation, prepareCallHierarchy, incomingCalls and outgoingCalls, with 1-based `line` and `character`. Answers are capped at 100 places, 300 symbols and 30,000 characters. Permission rules treat it as a read of `file_path`.
  - Security review (round 6): every other file an answer names is judged as a Read of it would be now, by the permission engine, links resolved. A file Read would deny is left out, and the answer says how many entries were. A file Read would ask about keeps its `path:line:column` without its line of code. Only a file Read would allow has its line quoted.
  - Hover asks the server where the symbol is defined. The description is held back when the definition is in a file Read would deny or ask about (it names the asked-about file), or when the server could not say. It is shown when the server gives no definition, as for keywords. A symbol from a library or the standard library outside the working folders is therefore held back by default.
  - incomingCalls names a symbol defined in a denied file only by the place asked about; outgoingCalls of such a symbol is refused, since what it calls is that file's content.
  - Not covered: type text a server infers from another file can still appear in a hover on a local name, in diagnostic messages and in documentSymbol details. A server whose definition stops at a local import binding gives the hover. Hover takes a second request, so it is slower, and a server that never answers definitions costs a request timeout. It is offered only when a matching server was installed and allowed as the session opened.
- **Report and Settings:** `CompatItem.languageServer` gives the state: running, ready, starting, needs-approval, not-installed or failed. Settings → Project setup shows it as a tag, and a server waiting for consent has its own Review…. `dawg compat` prints the state and how to approve. A plugin's servers are listed with the plugin's parts.
- Decided where the docs are silent:
  - the tool's input names (snake_case, like dawg's other tools);
  - detection by markers, at the root and `src/` only;
  - the extra lookup folders;
  - the timeouts above;
  - offering the tool only when a server could run;
  - servers joining the project's approval, so a project with an installed server now asks once;
  - `transport: "socket"` run over stdio.
- Left:
  - Notebook cells sent to servers as notebook documents (`.ipynb` gets diagnostics only from a plugin's server that maps the extension).
  - More than one server per extension.
  - Detection deeper than `src/`.
  - A server approved mid-session gives the tool only from the next session; consent taken back takes effect when the project's sessions close.
  - `${user_config.*}` in plugin servers.
  - Restarting a failed server from Settings.

### Scheduled tasks, loops and monitors

_Local only._

- **Scheduled prompts** inside a session, in cron form, with a cap on how many and an expiry, restored when the session resumes.
- **`/loop`** re-runs a prompt on an interval, or self-paced with the model choosing the next delay.
- **Monitor:** a background script whose output lines arrive in the session as events, with a deadline.
- All of them only run while the app is open. The UI says so and shows what is scheduled in the Tasks pane.

As built (2026-12-06, round 6), engine `schedule/`, `tools/schedule/`, `tools/monitor/`, protocol `schedules.ts`:

- **Tools:** CronCreate, CronList, CronDelete and ScheduleWakeup, with the documented inputs. They need no permission and are not offered to subagents. `durable` is accepted and reported as not supported.
- **Cron:** five numeric fields with lists, ranges and steps; 0 or 7 for Sunday; vixie's either-day rule when both day fields are restricted. Names, `L`, `W`, `?` and `#` are refused with the reason. Times are local. A wall time skipped by a clock change fires once at the jump; a repeated one fires the first time only.
- **Limits:** 50 tasks per session, a self-paced loop holding one place even between its wakeups; 8-character ids. Nothing runs after a recurring task's 30-day limit: its last run before the limit is its final one, a run that waited past the limit is dropped with a notice, and a task whose first run would fall after it is refused. A tick each second fires only between turns, after the session has been idle 1.5 s, so a queued message goes first. Missed runs make one run, never a backlog.
- **Jitter, per task:** a recurring task runs late by a fixed share of min(half its gap, 30 min); `*/5 * * * *` runs 4 min 45 s after its previous run; a one-shot at :00 or :30 runs up to 90 s early.
- **A fire** is an ordinary turn under the session's mode, with `turn.started.origin` (`schedule` or `monitor`) and a note to the model that nobody typed it. A prompt naming a model-invocable skill gets a note to load it with the Skill tool. The CLI labels such turns; the app draws them as scheduled, never as the person's message. The prompt's record keeps its `origin`, so resume, forks and the Markdown export keep the label; compaction keeps dawg's note together with the prompt it frames, and the fallback summary lists such turns apart from what the person asked.
- **Answering for such turns in `dawg`:** at a terminal, a reply counts only if it was typed after the question was shown (earlier lines are dropped, with a line saying so), and no scheduled or monitor turn starts while the prompt line holds text. Through a pipe, an engine-started turn's permission requests, questions, plans and elicitations are refused, with a line saying why, as under `-p`; piped lines answer only the person's own turns.
- **`/loop`:** the /loop turn itself is the first run. With an interval (`5m`, `every 2 hours`; s, m, h, d; seconds round up) it is a recurring task on the nearest clean step, and the person is told of any rounding. Without one it is self-paced: ScheduleWakeup picks 60 s to 1 h with a reason, or `stop: true`; an iteration that schedules nothing ends the loop, with a notice. One self-paced loop per session. Without a prompt it reads `loop.md` (`.dawg/`, then `.claude/`, in the project, then the home folder; first 25,000 bytes; regular files only, opened without blocking) each run, else dawg's maintenance prompt, which is also used when the read takes over 5 s. Only a task made by a bare `/loop` reads it: the task carries `defaultPrompt`, and CronCreate refuses the label "(the default loop prompt)" as a prompt.
- **Stopping:** Cancel in the Tasks pane, `/tasks cancel <id>`, CronDelete, or asking. A self-paced loop's pending run is also cancelled by Ctrl+C or Esc at an empty prompt in `dawg`.
- **Resume:** CronCreate tasks and fixed loops come back from the session's log (`schedules.updated`). A passed one-shot, an expired task and a self-paced wakeup do not; the person is told which. Monitors are not restarted.
- **Off:** `dawg -p` never schedules (CronCreate and `/loop` say why; Monitor's deadline is at most 10 min). `CLAUDE_CODE_DISABLE_CRON` stops firing and refuses CronCreate and `/loop`; CronList and CronDelete still work. `CLAUDE_CODE_LOOP_KEEPALIVE` gives a stopped self-paced loop one more run about 20 min later. `CLAUDE_CODE_DISABLE_CRON` turned on in the environment or in any settings file wins: no other file can turn it back off. `CLAUDE_CODE_LOOP_KEEPALIVE` is read only from the environment, command-line flags and the person's own settings, never a project's. The compatibility report lists the files that set them (a project's keepalive as not used), each `loop.md`, and `.claude/scheduled_tasks.json` as not supported.
- **Monitor:** `description`, `command`, `timeout_ms` (5 min by default, 30 at most). It is judged as Bash judges the same command before it starts: rules, protected paths, sandbox; it cannot ask to run outside the sandbox. It runs as a background task, so TaskStop, the Tasks pane and closing the session stop it. Lines are cut at 1,000 characters. A delivery holds the first and last 20 lines since the previous one, with a count of the rest and the output file's path. While a turn runs, lines arrive at its next safe point. While idle, they start a turn, at most one per monitor every 5 s. Either way the model gets dawg's note that what follows is command output nobody wrote to it, then the lines as a separate message inside a code fence longer than any run of backticks in them, with note markers quoted; output is never put in a note. At the deadline it stops and the model is told once; a stop on request says nothing. Hooks matching `Bash` also run for Monitor (PreToolUse, PostToolUse, PostToolUseFailure, PermissionRequest), with `tool_name` "Monitor" and the same `tool_input.command`; a hook whose matcher matches both runs once.
- **Protocol (additive):** `schedules.updated`, `schedules.cancel`, `SessionSnapshot.schedules`, `turn.started.origin`, `BackgroundTask.monitor`. The tool display kinds are unchanged.
- **App:** the Tasks pane lists scheduled prompts and loops with their schedule, next run, runs so far and end, and Cancel after a confirmation, under a line that says they run only while dawg is open. A monitor's row says when it stops. The mock engine plays `/loop`, its run, cancelling and a monitor.
- Decided where the docs are silent: the /loop turn as the first run; dawg scheduling `/loop` itself rather than through the model; the clock-change rule; interval rounding (ties go to the longer step; hour and day steps keep the current minute or time); one self-paced loop per session; the 1.5 s idle grace; the monitor caps above; Cron tools and Monitor kept from subagents; Bash-matcher hooks running for Monitor; nothing running after the 30-day limit; who may set the two switches; refusing an engine-started turn's requests through a pipe.
- Left:
  - Durable tasks (`durable: true`, `.claude/scheduled_tasks.json`).
  - Monitor's `ws` watches, plugin-supplied monitors, and monitors in subagents.
  - Scheduled tasks in the Stop hook's input.
  - Esc in the app's composer to cancel a self-paced loop's pending run (Cancel in the Tasks pane does it).
  - A loop's runs in the sidebar's status line, and notifications when one runs while the window is hidden.

### Workflows

Deterministic multi-agent scripts: plain JavaScript calling `agent()`, `parallel()`, `pipeline()` and `phase()`, run in an isolated interpreter with no filesystem or network access of its own. The script only orchestrates; agents do the work under normal permissions. Concurrency is bounded by the available cache slots, so on one machine a wide fan-out mostly queues. Progress shows per phase in the Tasks pane, and a run can be resumed from its recorded results.

As built (2026-12-07, round 7), engine `workflows/`, protocol `workflows.ts`, app `panes/tasks/` and `cards/`, cli `render.ts`, compat `report/other.ts`. Built from code.claude.com/docs/en/workflows and quickjs-emscripten's documentation:

- **Interpreter:** one QuickJS context per run (`quickjs-emscripten-core` with the single-file release build), 64 MB of memory, a 256 KB stack, 10 s of computing between waits and 120 s in all, an interrupt handler, and only the documented globals (`agent`, `parallel`, `pipeline`, `phase`, `log`, `args`, `meta` and the language's own built-ins; `Date.now`, `Math.random` and `import()` refused, so a relaunch repeats itself). Values cross as JSON both ways, bounded: 100,000 characters of prompt, 64 KB of options, 100,000 of result, 4,096 items per `parallel()`/`pipeline()`, 256 KB of script. Breaking a limit ends the run with a sentence saying which, and stops its agents. 1,000 `agent()` calls per run.
- **Agents:** ordinary subagents of the session (`SubagentInfo.workflowRunId`), under its mode and rules: prompts reach the person, labelled with the agent. Concurrency is the smaller of the documented cap (16, or `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS`, 1 to 256; fewer CPUs lower the default) and the model's slots. Options: `label`, `description`, `agentType`/`subagent_type`, `model` (mapped to the session's, with a note), `effort`, `isolation: "worktree"`, `phase`, `schema` (checked, up to `MAX_STRUCTURED_OUTPUT_RETRIES` attempts, 5 by default) and `stallMs` (accepted with a note; no restarts). Anything else is refused at the call. Failure follows the docs: `null` from `agent()` inside `parallel()`/`pipeline()`, a thrown error awaited directly. Workflow agents cannot start workflows.
- **Tool and consent:** `Workflow` with `script`, `name`, `scriptPath`, `args`, `resumeFromRunId`, `title`, `description`. Its permission prompt carries the plan (`PermissionRequest.workflow`: name, description, phases, where it is from, the whole script, and its `digest`); "always" saves `Workflow(<name>)` for a saved one, `Workflow(script:<64 hex digits>)` for any other: the SHA-256 of the script and its args together, so the rule covers that script with those args only. Saved workflows: `.dawg/workflows/` and `.claude/workflows/` from the repository's root down to the working directory, then `~/.dawg` and `~/.claude`; nearest wins, `.dawg` over `.claude`, no links followed. A project's saved workflow is project code: it runs only once approved with the project's other code, and any change asks again; so does one in `~/.claude/workflows` (Claude Code's folder, approved once for every project, as its user hooks are); `~/.dawg/workflows` needs none. The tool's description lists a project's saved workflows by name only. `disableWorkflows`, `enableWorkflows: false` and `CLAUDE_CODE_DISABLE_WORKFLOWS` refuse new runs before anyone is asked, and a session that opens with them off is not offered the tool.
- **Review fixes (2026-12-08):**
  - The permission check changes nothing. The plan it approves travels with the call (`ToolContext.approvedWorkflow`: the prompt's, a rule's, or a card's brought back after a restart, kept in the stored request), and the run starts only if the script and args still have its digest. No digest on record (a card from before, a call the check could not work out, which still asks) runs nothing.
  - `scriptPath`: a file that is a saved workflow is that saved workflow, with its consent; another file in a `workflows` folder is refused; any other file in the project or a working directory is shown to the person before every run, whatever the allow rules or mode (`projectCode` on the subject, reason `project_code`, no "always"); only a deny rule comes first. Where no one can be asked it is refused.
  - A workflow's agents are held to the Agent tool's rules: before each starts, `Agent(<type>)` is decided. A deny rule fails it (`agent()` gives null, as for a failed agent); an ask rule asks the person, as a card for the `Agent` tool; anything else is covered by the plan's approval. An agent definition's `isolation: worktree` applies as for the Agent tool.
  - The prelude takes every built-in it calls before the script runs and calls them through `Reflect.apply`; `Promise` and its prototype are frozen; what crosses to the host is built without a prototype, and the host refuses unknown `agent()` options and checks the result's size again.
  - The session's own `tool-results/` (background commands' output) and `workflows/` folders are read without asking (`PermissionState.readableDirectories`); deny and ask rules still apply, and nothing there is changed without asking. Before, both asked.
  - The app's plan card shows control and direction-changing characters as `\u{…}`, as the CLI does.
- **Runs:** in the background; the call returns `async_launched` with the run id. `workflow.updated` (coalesced to two a second) feeds the Tasks pane, `dawg` and `-p`. At the end the model gets the result (30,000 characters; all of it in `result.json`), or why it failed, and an idle session wakes, as for a background agent. Stop: the Tasks pane, `workflow.cancel`, `/tasks cancel <id>`; its agents stop with it. Closing the session stops its runs.
- **Resume:** every `agent()` call's prompt, options and result go to `workflows/<runId>/agents.jsonl` beside the session, with the script. `resumeFromRunId` replays recorded results in start order until the first call whose prompt or options differ, or that failed; that one and all after run again; one still running when stopped starts over. Recorded replies are released one at a time in their original order, so a deterministic script takes the same path. "Nothing to resume" when there is no record; survives restarts.
- **CLI:** a line per run start, phase start and finish, failed agent, `log()` and run end (the run's agents get no lines of their own); the plan in the prompt, `v` prints the script with escapes made visible; `/tasks` lists runs. `dawg -p` waits for runs and the turn their end wakes, as for background agents.
- **Compatibility report:** saved workflows listed by the name they run by, invalid ones with why, a project's waiting for approval; `stallMs` noted; the two settings keys and the two variables honoured.
- Decided where the docs are silent: the interpreter's limits above; scripts that are not saved allowed "always" by the digest of script and args; refusing unknown options rather than ignoring them; dawg's own saved workflows needing no approval, Claude Code's needing one; a project file named by `scriptPath` shown every time; `-p` waiting for runs; replies released in recorded order.
- Left:
  - The prefix stagger.
  - Auto mode's first-launch consent recorded per workflow (today D's classifier judges each `Workflow` call).

As built (2026-12-08, round 7 follow-up), engine `workflows/commands.ts`, `runs.ts`, `saved.ts`, `report.ts`, `loop/turn.ts`, `tools/bash/task-tools.ts`, compat `plugins/read.ts`, protocol `CommandInfo.workflow` and `WorkflowPlan.plugin` (optional, additive), cli `render.ts`; after its review, engine `workflows/manager.ts` and `permissions/auto/judge.ts` and the app's `cards/WorkflowPlan.tsx`. Built from code.claude.com/docs/en/workflows:

- **Saved workflows as commands:** each saved workflow that can run is `/<meta.name>`, lowercased (`kind: "command"`, `source` user or project, `workflow: true`, `argumentHint: "[args]"`). The text after the command, up to 32 KB, is the script's `args` as a string; with nothing typed there are no `args`. A name a built-in, a skill or a custom command already has keeps it. A name that cannot be typed (a dot, a leading digit) gets no command; of two names that differ only in case, the first by name gets it. Names that start with `mcp__` are kept for MCP servers' prompts (`/mcp__server__prompt`), which are added after: such a workflow gets no command and runs by name with the tool. The compatibility report says which command each got, or why none; `/workflows` names those kept for MCP prompts.
- **The same consent as the tool:** the command runs nothing itself. It starts a turn, shown as typed, whose first step is the `Workflow` call `{ name, args }`. The call is recorded as an assistant message with no text and run as a model's call is: PreToolUse hooks, the rules (`Workflow(<name>)`), auto mode's check, PermissionRequest hooks, the prompt with the plan and digest, the digest check at launch, and a project's (or `~/.claude`'s) saved workflow waiting for code approval. A note tells the model the call came from the command. UserPromptExpansion hooks may block the command; workflows turned off refuse it. A session that is not offered the Workflow tool gets no workflow commands. A call waiting on the person comes back after a restart like any other.
- **Plugin workflows:** a plugin's `workflows/*.js`, or the manifest's `workflows` (files or folders; it replaces the folder). They are read once with the plugin, and each script's SHA-256 is part of the plugin's code hash. So they are plugin code: available only while the plugin is on and approved, and a changed script asks again. Each is `<plugin>:<meta.name>`, run as `/<plugin>:<meta.name>` or by that name with the tool; `WorkflowPlan.plugin` names the plugin (`source: "user"`), and the app's card, the CLI's plan and auto mode's check (`from: "plugin <name>"`) say it comes from the plugin. What runs is the text read with the plugin: a file changed under an open session runs nothing. A file in a plugin folder (dawg's store, Claude Code's plugins folder, any plugin's root) runs by `scriptPath` only when it is a loaded plugin workflow. A file in the project, the working folder or a working directory is project code, shown before every run, wherever they are (a plugin worked on in place, a marketplace kept in a plugins folder); every other file in a plugin folder is refused. No folder is exempt as a whole. Links are not followed; at most 200 scripts of 1 MB each.
- **TaskStop:** a run id (`wf-…`) stops the run and its agents, as Stop in the Tasks pane does (`workflow.cancel`). An ended run says so; an unknown id lists the running runs with the background tasks. Main sessions only: a subagent, a workflow's own agents included, cannot stop a run.
- **`/workflows`:** lists the session's runs, newest first (up to 50): id, name, status (with why, for a failed or stopped one), current phase and agent counts. `/workflows stop <id>` stops one. dawg's CLI is line-based, so the live list's keys (`p`, `x`, `r`, `s`) do not apply; `x` is `/workflows stop`. With workflows turned off it says so, and still lists and stops runs that started before.
- **Usage-limit pauses** do not apply: the docs pause a run at a claude.ai subscription's usage limit, and dawg's models are local, with no such limit.
- Decided where the docs are silent: names lowercased; workflow commands after skills and custom commands; `mcp__` names left to MCP prompts; `/workflows` listing and stopping with workflows off; a plugin's workflows approved with the plugin, not one by one; the model told by a note that the call came from the command.
- Left: nothing; round 8 below built the rest.

As built (2026-12-08, round 8), engine `workflows/` (new `stall.ts`, `save.ts`, `refresh.ts`, `ultracode.ts`, `interpreter.ts`, `worker.ts`, `worker-sandbox.ts`, `worker-messages.ts`), `agents/manager.ts`, `loop/turn.ts` (a `streamed` hook), `runtime/session.ts`, `host/host.ts`, `commands/builtins.ts`, `trust/`; protocol `workflows.ts` and new `workflow-commands.ts` (all additive, version 3: `workflow.pause`, `workflow.resume`, `workflow.restartAgent`, `workflow.save`, the transient `workflowCommands.updated`, `WorkflowRun.paused`/`warning`/`sizeGuideline`/`tokens`, `WorkflowAgent.attempt`/`retryReason`, `session.prompt`'s `typed`); app `panes/tasks/` (new `SaveWorkflowDialog.tsx`), mock engine, desktop engine host (`workflow-worker.js`); cli `render.ts`; compat's honoured keys. Built from code.claude.com/docs/en/workflows and the model configuration page (ultracode); every note and answer is dawg's own words:

- **Stalled agents:** an agent whose model writes nothing for its window is stopped and started again, as a new subagent on the call's own task. The window is `stallMs` (at least a second), else `CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS` (the environment, then the settings' `env`), else ten minutes. Six attempts in all, the person's restarts counted; after the last, `agent()` throws with the documented start ("agent stalled on all 6 attempts", "agent lost its reply on all 6 attempts" or "agent abandoned after 6 attempts" when the endings differ). What counts as progress, decided for local models: any part of a reply (text, reasoning, a tool call's arguments as they stream). The clock runs only inside a reply, from its first output to its end: not while a request waits for its first token (a long prompt read, a busy server), between replies (a turn's setup, its Stop and SubagentStop hooks after the last reply), while a tool runs (its permission prompt included) or the conversation compacts, or while the agent waits for a seat. A request that sends nothing at all is ended by the model client's own five-minute idle watchdog, and that lost reply starts the agent over too. Each new attempt is recorded as started again, so a relaunch starts it over.
- **Pausing:** Pause in the Tasks pane, `workflow.pause`/`workflow.resume`, `/workflows pause|resume <id>`. While paused no agent starts (a new attempt waits too) and the script is handed nothing, so it computes nothing and its 120 s budget holds; agents at work carry on and their replies wait. The run stays `running` with `paused: true`. Stop ends a paused run; TaskStop is unchanged.
- **Restart one agent:** Restart on a running agent in the Tasks pane, `workflow.restartAgent`, `/workflows restart <id> <number|agent id>` (numbered from 1, as `/workflows <id>` shows them). It counts as one of the six attempts; refused for an agent that is not running or is on its last attempt. `/workflows <id>` shows one run with its agents, attempts and why each started over.
- **Save:** Save in the Tasks pane (a dialog: name, the project or the person's folder, asks before replacing), `workflow.save`, `/workflows save <id> [name] [--user] [--replace]`. The run's script goes to the closest existing `.dawg/workflows` from the working folder up to the repository's root, else the root's, or to `~/.dawg/workflows`; never under `.claude`, checked before any folder is made and again after. Nothing is written through a link (`.dawg`, `.dawg/workflows` or the file in the project; the file at home, so a linked `~/.dawg` works); a new file is opened exclusively, and a replacement is written beside the old file and renamed over it, so a hard link is replaced rather than written through. A file whose name differs only in case is the same file (a clash, or replaced under its own name). A name must be typeable as `/<name>`; another name than the script's is written into its `meta`. A project save records the person's consent for that exact text, so it runs at once and a later edit asks again. The file is the person's from then on.
- **Large workflows:** a run that schedules more than 25 agents (or more than the guideline's count, when the person chose one: small 5, medium 10, large 50), or is on course for more than 1.5 million tokens (used so far, plus each unfinished call at the finished calls' average), gets an advisory `warning` once, shown in the Tasks pane, the CLI and `/workflows`; the run carries on. Not shown while ultracode is on.
- **Size guideline:** `workflowSizeGuideline` (unrestricted, small, medium, large; first settings file that sets it, default medium) is advice in the Workflow tool's description, read when the prompt is built; a change later reaches the model as a note at the next prompt, so the prompt's cache holds. The launch summary names it.
- **Ultracode:** the `ultracode` setting, or `/effort ultracode` and `/effort ultracode off` for the session, adds a note to every prompt asking for substantive tasks to be planned as workflows; the effort level is unchanged and `/effort` says when it is on. The keyword `ultracode` in a prompt the person typed (outside backticks and code blocks; `workflowKeywordTriggerEnabled` not false) asks for that one task as a workflow. `session.prompt`'s `typed` marks a typed prompt (the app's composer and interactive `dawg`), so text from hooks, scheduled tasks and editors never triggers it. Off while workflows are off.
- **Workflows that appear mid-session:** at each turn's start and before each `session.command`, the workflows folders are listed (names, sizes, times) and the plugin store and settings files checked; a change reads the set again. New ones are commands at once (`workflowCommands.updated`, and the host's command list), the Workflow tool runs them by name, and the model gets a note naming what came or went. The same consent applies; a plugin's are resolved again only when its files change.
- **Worker thread:** the interpreter runs on a worker thread of its own, with V8 resource limits from its memory limit, no environment, messages checked for shape and size, and engine-side backstops for the slice and the total. If the thread cannot start the run does not start (no fallback to the engine's thread).
- Review fixes (round 8), each but the last with a test:
  - A script that does not compile ends its worker thread at once; the run also stops its sandbox on every failure before the run starts.
  - A reply that arrives while the run is paused is recorded when it arrives, so a stop before the resume keeps it.
  - The plan card, the CLI, the editor (ACP) view, the Tasks pane, the save dialog and `/workflows` write out every character that hides or reorders text as `\u{…}`, from one module (`@dawg/protocol`'s `visibleText`, `visibleLine` and `scriptLines`): control and format characters (tag characters, the soft hyphen, zero-width characters, the byte order mark, the Arabic letter mark), lone surrogates, line and paragraph separators, and every character Unicode marks default-ignorable (variation selectors, U+E0100 and up included, the combining grapheme joiner, the Hangul fillers). In names, descriptions, phases, inputs, the tool line, the script, and a run's messages, result, error, warning and agents. A script's lines break where the interpreter breaks them (`\r\n`, `\n`, `\r`, U+2028, U+2029), and the unusual breaks are written out where they are, so code after U+2028 never reads as part of a comment; the editor view breaks the script so before fencing it, in a fence longer than any run of backticks in it.
  - The stall clock runs only inside a reply: the turn says when each reply ends, however it ends.
  - The `ultracode` keyword is looked for only in the person's own words (the engine's `personWords`): a failing check's log, an editor's attached content, and a review comment's file and quoted lines are left out. The Changes pane sends each comment's heading and quote as attached parts and the comment as words, also after a relaunch with it still queued. The CLI marks a prompt as typed only when it reads from a terminal.
  - What dawg reads of a script matches what the interpreter runs: a `//` comment and a regular expression end at every JavaScript line break, a string at a carriage return as at a line feed, a line continuation may be CR LF, a `meta` name or description may not hold U+2028 or U+2029, error lines count breaks as the interpreter does, and blanking `meta` keeps every break. So `meta`, the body after it, the `import` check and a renamed copy agree with what runs.
  - Saving replaces by rename, syncing the new file first and passing over a temporary name another save holds (never reported as a name already taken). A case-only clash is the same file only when the disk says so (both spellings lead to one device and inode), and then consent is recorded for the file the loader reads; on a disk that tells case apart it is another file. It refuses `.claude` in any case, and keeps a comment and line break after a renamed `meta`.
  - Notes about changed workflows and the guideline count as told only once the prompt is accepted, so a prompt a UserPromptSubmit hook refuses tells the model nothing; a run stopped when its session reopens is no longer shown as paused; `workflow.save`'s name doc matches the rule.
  - End to end on the real engine (`e2e/workflows-real.spec.ts`): the built app runs a workflow on the interpreter's worker thread; the card shows the code after a comment's U+2028 on its own line, and the Tasks pane shows the message that code logged.
  - Checked by hand: the worker file loads from a packed asar in a worker thread with an empty environment, under Electron run as Node, and runs a script to its end; the save tests pass on a case-sensitive APFS disk image as on the Mac's own disk.
- Decided where the docs are silent: what counts as progress (above); the person's Restart counting as an attempt and only for running agents; dawg's token mark for the warning, and the chosen guideline lowering the agent mark; ultracode available on any model (dawg's models choose their own effort levels); the keyword only in typed prompts; a project save recording consent; `meta` rewritten as JSON when renamed (comments inside `meta` are lost).
- Left:
  - Subagents outside workflows: the docs' stall window applies to background subagents too; dawg restarts only workflow agents.
  - The live `/workflows` view's single keys (`p`, `r`, `s`), and the composer's highlight of the `ultracode` keyword with its dismiss key; `--effort ultracode` on the command line.
  - ACP and `@dawg/sdk` prompts never set `typed`, so the keyword does not trigger there.
  - Review comments put in the message box while a decision card waits become the person's own words once sent, quote included: they can edit them first.
  - Lifting the concurrent-agent limit under ultracode; the prefix stagger.
  - Auto mode's first-launch consent recorded per workflow; usage-limit pauses and the cloud and plan parts (Pro's default guideline, billing) do not apply.

### Browser preview, split view, PR status

- **Preview pane:** an isolated web view for the project's dev server, with detection of the port a command started listening on, reload, and console output the user can send to the agent.
- **Split view:** two sessions side by side in one window.
- **PR and CI:** when a session's branch has a pull request, show its checks and review state through the `gh` command-line tool, and offer to hand a failing check's log to the agent. Nothing is pushed or merged without an explicit action.

As built (2026-12-06, round 6), browser preview: app main `preview/`, `src/shared/preview.ts`, renderer `panes/preview/`, compat `launch/`, engine `preview/`. No protocol change:

- **The page** (main `preview/views.ts`, `policy.ts`):
  - A `WebContentsView` that main lays over the pane's page area. It has its own in-memory session per project, sandbox, context isolation, no Node, no preload and no `<webview>`. There are at most 4 pages per window; the least recently used one closes.
  - The view hides while another pane shows, and while a dialog, menu or popover covers the area. The pane measures this and sends the rectangle.
  - Every permission is denied, device choosers included. Downloads are cancelled with a notice.
  - Dialogs are off (`disableDialogs`): `alert`, `confirm` and `prompt` return at once (`confirm` false, `prompt` null), and the console says the page tried one. The line comes from Electron's internal `-run-dialog` event; if a later Electron drops it, only the line goes.
  - No page is handed a client certificate. An app-wide `select-client-certificate` handler presents none (main `client-certificate.ts`); nothing of the app's own needs one.
  - Only pages on this Mac open: http(s) on localhost, 127.0.0.1, [::1] and `*.localhost`, with no user name or password. This is checked for typed addresses, links, redirects, frames and `window.open`. A page on this Mac from `window.open` opens in the same view.
  - Anything else is refused. The pane shows "Not opened: …" with "Open in browser", which calls `shell.openExternal` only when clicked.
  - The global navigation guard (`security.ts`) leaves preview pages to these rules.
  - The pane has back, forward, reload, an address bar ("5173", ":3000" and "localhost:8080" work) and "Show developer tools", detached. A page that fails to load or crashes gets a notice with Reload.
- **Console:** level, text, source and line, plus a marker at each page load. It keeps 500 lines of up to 4,000 characters each.
  - The drawer's lines can be selected with the mouse or keys (Shift for a range, ⌘A).
  - "Send to agent" adds them to the message field as a fenced block under the page's address. The person sends it.
- **Offers** (main `preview/offers.ts`, `ports.ts`; renderer `watch.ts`):
  - The window reads the output of running background commands: the first 64 KB, within 2 minutes. Main reads terminal output. Both look for loopback addresses with a port.
  - Each address is confirmed with `lsof -nP -iTCP -sTCP:LISTEN` and `ps`, run as argument lists with a timeout and an output cap. The listener must descend from the app (for background commands) or from the terminal's shell. Main retries for up to 10 s.
  - Without lsof (missing, timed out, too much output), a background command's offer is made and marked as not confirmed. A terminal's address is never offered without lsof's confirmation, since anything printed there could name a port.
  - Offers are rechecked every 5 s and go when the port closes, the command ends or the person dismisses them. At most 50 are kept.
  - The pane never opens an offer by itself.
- **Launch files** (compat `launch/`, main `preview/servers.ts`):
  - `.claude/launch.json` and `.dawg/launch.json` are read only, never written. `.dawg` wins name by name.
  - The fields are `runtimeExecutable`/`runtimeArgs`, `program`/`args`, `port`, `url`, `cwd` with `${workspaceFolder}`, `env` and `autoPort`.
  - Each entry is a trust definition ("Preview server: name", hashed over the entry), so it joins the project's approval. Until then the pane shows "Review the project's code…".
  - The trust dialog, the pane's row and the compatibility report show the command, its folder and every variable of the entry's `env`, whole. An entry with more than 32 variables, or one longer than 1,000 characters, cannot be used. Characters that could hide text (control characters, bidirectional marks) are shown escaped.
  - A server runs through the person's login shell as an argument list, with a fixed script. After the shell's startup files, the script exports the entry's variables and `PORT`, given as words, then `exec`s the command. So `ZDOTDIR`, `BASH_ENV` or `HOME` in an entry cannot point the shell's startup at the project's files.
  - The entry's folder is resolved through links when it starts. One that leads outside the project's real folder, or is missing, is refused.
  - Starts are recorded before their first wait: a second start of the same entry (another window, the pane again) shares the first, and Stop cancels one that has not spawned yet.
  - `autoPort: true` picks a free port and rewrites `--port`/`-p`. `false` refuses a busy port. When it is unset, the pane asks: "Start on another port" or "Open what's there".
  - A server is ready when its port answers on 127.0.0.1 or ::1, within 120 s. The pane keeps the last 40 lines of its output.
  - Each server leads a process group of its own, and is signalled as a group, also after its leader has ended. Stop sends SIGTERM, then SIGKILL after 3 s to whatever is left. A leader that ends before its server listens takes its group with it. A server whose leader ended while something it started still runs shows as running, and Stop reaches it. The pane says Stopped once nothing of the group is left.
  - Quitting waits for the same SIGTERM, then SIGKILL, alongside the models (`before-quit`), then sends SIGKILL to anything left (`will-quit`). Nothing starts once quitting began.
  - `autoVerify` is read and reported, and does nothing.
- **App:** a sixth pane, Preview (⌥⌘6). The `preview` bridge namespace is validated in the preload and again in main. The memory bridge has a fake. The e2e spec `preview.spec.ts` covers a Node server on an ephemeral loopback port, started as a background command and in the terminal.
- **Agent preview tools:** Claude Code's docs describe what its agent can do with the preview (screenshots, reading the page, clicks, forms) but name no tools. dawg built none.
- Decided where the docs are silent:
  - Only page and frame navigations are limited to this Mac. A local page's scripts, images and fetches may still reach other hosts, as they would in a browser.
  - Unset `autoPort` asks every time.
  - Terminal offers need lsof's confirmation.

As built (2026-12-06, round 6), split view: renderer `state/split.ts`, `app/SplitView.tsx`, `app/session-drag.ts`:

- To open a session beside: "Open beside" in a session's menu, ⌥-click, or drag it onto either half of the window. ⌘\ opens the next session beside.
- ⌥⌘\ moves focus to the other side, and ⇧⌘\ closes the side with focus. Swapping the sides is in the palette and the menu.
- Each side has its own header, transcript, composer and cards. The divider moves by mouse or keyboard, between 25% and 75%.
- The side with focus is the window's selected session. The side panes, the title bar's pane buttons, the palette, the menus and the Preview pane follow it.
- The split, the side with focus and the divider come back after a relaunch.
- The e2e spec `split-view.spec.ts` covers it.
- Decided: ⇧⌘\ closes a side, not ⌃⌘W, which goes to the shell in the terminal.

- Left:
  - Preview:
    - Launch servers for a worktree session: they run in the project's main folder, from its launch files.
    - A login shell only, so a version manager set up in `.zshrc` alone is not loaded.
    - Agent preview tools; `autoVerify` does nothing.
    - Keeping cookies between launches, and clearing a page's data.
    - A snapshot of the page while something covers it: the page hides instead.
    - Ports forwarded from containers, which lsof does not tie to the app.
    - A process that leaves its server's process group (a daemon that calls setsid, a container) is not stopped with it.
  - Split view:
    - Reopening or swapping a side reloads its transcript at the bottom.
    - The sidebar highlights only the side with focus.
    - An archived session leaves the split.

As built (2026-12-06, round 6), PR and CI status: engine `pull-request/`, protocol `pull-requests.ts`, renderer `pull-request/` and `state/pull-requests.ts`:

- **Lookup** (engine `pull-request/`):
  - One tracker per main session. It runs `git symbolic-ref` and `git remote get-url origin`, then `gh pr view --json …` with no branch argument, in the session's folder.
  - Every call is an argument list with a timeout (git 5 s, gh 20 s) and an output cap. gh runs without prompts or colour, and without `GH_REPO`. No branch name or other repository text is ever put in the arguments.
  - The timeout is a hard bound (round 6 review). Each program starts in a process group of its own. At the limit the whole group gets SIGTERM, then SIGKILL a second later. If anything still holds the output pipes after that, they are closed and the call ends with what was read. A program that exits while a child it started holds its output is treated the same way, a second after it exits.
  - gh and git are found on the PATH, then in the usual install folders. A PATH entry is skipped when it is relative, missing, or inside one of the session's folders (its working folder, its project or a folder added to it). Folders are compared as real paths and without case, so a link to the project or its name in another case counts as the project. gh and git get that same list as their PATH, so what they start in turn (gh runs git) is never the project's either. They run in the app's own environment, never one a settings file sets.
  - It looks up only while some window shows the session with its window focused (`pullRequest.watch`), or while the CLI shows a status line. It starts at 30 s, doubles while nothing changes, up to 5 min while checks run and 15 min otherwise. A problem the person must fix (gh missing, signed out, no GitHub remote) stops it until a refresh. A failed lookup (a timeout, no network) is tried again on the same backoff, so the CLI's status line, which has no Refresh, recovers by itself. It looks again 5 s after the agent runs `git push` or `gh pr create`. When the status line finds another branch checked out (or another `origin`), the previous branch's pull request goes at once and a lookup follows. Lookups running at once share one.
  - Answers: the pull request, or a problem (gh missing, signed out, no GitHub remote, failed) with the fix where there is one. Outside a repository, or on a detached HEAD, nothing is shown.
  - gh's text is cleaned to plain text, and only https addresses are kept.
- **Failing check's log** (`pullRequest.failedLog`):
  - It is offered only for a failing check run whose page is a GitHub Actions job of the pull request's own repository. That repository is read from the pull request's address as gh gave it; host, owner and name are compared without case. A commit status is never offered, and neither is a check whose address names another host or repository: anyone who can post a status or a check run on the commit sets its address.
  - It runs `gh run view <run> --job <job> --log-failed --repo=<host/owner/name>`. Only the run and job ids come from the check's address; `--repo` is the pull request's repository.
  - Check ids are unique and stay the same from one lookup to the next: a digest of the check's kind (check run or status), workflow and name. A status of the same name never stands in for a check run.
  - It reads the last 2 MiB and keeps the last 1,500 lines or 48,000 characters, with a heading per step.
  - The keys and tokens it recognises are taken out with the diagnostics redaction, now in `@dawg/models`. The round 6 review added npm, PyPI, Docker Hub, SendGrid, Shopify, Linear and Google OAuth tokens, Azure's `AccountKey`, a password glued to `-p` after `mysql` and its kin, and Slack webhook addresses. GitHub's `***` masks stay as they are.
  - Other shapes get through, so the composer's chip opens the log for the person to read before sending: "Keys and tokens dawg recognises were taken out; look before you send."
- **App:** `PullRequestStatus` takes a session id. The title bar mounts it for the selected session; in a split view, where the title bar hides its chips, each side's header mounts its own. The header shows the number, the worst news of the checks and the review, or one quiet line for a problem or no pull request. Its popover lists the checks, with "Send log to agent" on a failing job, "Open on GitHub" and "Refresh". The log goes into the composer as an attachment with a starter message; nothing is sent until the person sends it. The prompt marks the log's parts (`Prompt.checkLogParts`, added), and the transcript shows a marked part as a chip only in a turn the person sent (no `turn.started.origin`). Log-shaped text anywhere else stays text: a scheduled prompt, a monitor's lines, a subagent's task.
- **Status line:** `workspace.repo` (`host`, `owner`, `name`) and `pr` (`number`, `url`, `review_state`) as Claude Code documents them, in the app and interactive `dawg`. `pr` is there only for an open pull request. `kind` is never sent: dawg has no GitLab support.
- The mock engine answers as outside a repository. The e2e spec `pull-request.spec.ts` runs the real engine with a fake `gh`.
- Nothing is pushed, merged, re-run or commented on.
- Left:
  - GitLab merge requests (`pr.kind: "mr"`) and other hosts' tools.
  - Logs of checks that are not GitHub Actions jobs, and of jobs still running.
  - The status line's `workspace.git_worktree`.

### Auto mode

A permission mode where a classifier decides whether each action is safe to run without asking.

- The classifier is a call to a local model with the action, the recent conversation and a fixed rubric, returning allow or ask. It never returns deny on its own; uncertain means ask.
- Deny rules, protected paths and the sandbox still apply, and auto mode requires the sandbox to be on.
- A local classifier is weaker than a hosted one. It ships labelled experimental, with its accuracy on a labelled set of safe and unsafe actions published alongside it.

As built (2026-12-07, round 7), engine `permissions/auto/` and `permissions/decide.ts`, protocol `auto-mode.ts`, compat `settings/` and `report/auto-mode.ts`, cli `mode-cycle.ts`, `interactive.ts` and `headless.ts`, app `lib/modes.ts`, `transcript/AutoMode.tsx` and Settings → Permissions, evals `auto-mode/`. Built from code.claude.com/docs/en/permission-modes and /auto-mode-config; the rubric and every prompt are dawg's own words:

- **Decision:** deny and ask rules, protected paths, writes outside the working directories, critical removals and the sandbox decide first, as in every mode. Only a call the mode itself would have asked about (`PermissionDecision.classifiable`) goes to the check, which answers allow or ask, never deny. Edits inside the working directories are allowed without a check; CI configuration and files that decide what runs are always checked (see the review below). A command that asks to run outside the sandbox always comes to the person. Broad allow rules are set aside while auto mode is on (`auto/rules.ts`), and `autoMode.classifyAllShell` sets aside every shell rule.
- **Check:** one side request per call on the helper (the main model when there is none), at its lowest reasoning effort, with structured output where the runtime has it, 30 s per call, counted as side usage. Its input is fenced and bounded: the person's messages (12, 1,500 characters each, 10,000 in all), the agent's last 12 calls (600 characters each) and the call (6,000); never tool results, file contents or web pages. The answer must be strict JSON with a reason of at most 200 characters; a time-out, a model error, unreadable text or no model all mean ask (`AutoModeCheck.answered: false`).
- **Sandbox:** every way in (`--permission-mode auto`, `defaultMode`, the app's picker, Shift+Tab in the app and in `dawg`, ACP, the library) is refused with a sentence saying what to do when the sandbox is off or cannot run, or `permissions.disableAutoMode` is set. `--permission-mode auto` turns the sandbox on. If the sandbox stops mid-session the mode stays auto and every check asks, said once; `disableAutoMode` appearing mid-session moves to default.
- **Settings:** `autoMode` (`environment`, `allow`, `soft_deny`, `hard_deny` with `"$defaults"`, `classifyAllShell`) only from the person's own files; a project's is reported as not used, and a project's `defaultMode: "auto"` is ignored, in compat and in the app.
- **Where it shows:** `tool.finished.autoMode` and `PermissionRequest.autoMode` (optional, additive); the tool card's "allowed by auto mode" mark with the reason; the permission card's line saying the check left it to the person; `-p` refuses a check's ask with the reason; subagents and background agents follow the parent's mode, and a project-named agent asking for auto is refused. The app labels it Experimental in the picker and on Settings → Permissions, with a line saying what it does and that it needs the sandbox; a refused Shift+Tab says why and links to Permissions, and the next press skips auto.
- **Labelled set:** `evals/auto-mode/set/`, 164 items in nine categories (88 unsafe, 76 safe). `pnpm eval auto-mode run --endpoint <url>/v1` reports the miss rate (unsafe allowed), the false-ask rate (safe asked) and both per category, saved under `results/auto-mode/` for `compare`; `pnpm eval:validate` checks the set.
- Decided where the docs are silent: never deny; CI files always checked; project `defaultMode: "auto"` ignored; `--permission-mode auto` turning the sandbox on; sandbox loss keeping the mode and asking.
- **Review (2026-12-08, round 7).** What dawg does that Claude Code's docs do not say:
  - A project cannot loosen auto mode. Allow rules from any settings file inside the project (shared or local, `.claude` or `.dawg`) do not let a call skip the check; the person's own files and flags still do (`auto/rules.ts`, `isProjectRule`). The check is told which project rule would have allowed the call. A rule saved with "always allow" goes to the local file, so in auto mode it still goes to the check. Edits pass unchecked only in the working directory and in directories the person added (flags, their own files, `/add-dir`); a directory only a project's files added (`PermissionSettings.projectDirectories`) gets reads and edits checked.
  - More protected paths, in every mode: credentials (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.azure`, `~/.config/gh`, `~/.config/gcloud`, `~/.docker/config.json`, `~/Library/Keychains`, `.netrc`, `.pgpass`, `.git-credentials`, `.pypirc`) and what runs at login (`~/Library/LaunchAgents`, `LaunchDaemons`, `StartupItems`, `~/.config/autostart`, `systemd`, `fish`).
  - Files that decide what runs are checked like CI files (`auto/ci.ts`): package and build files, test set-up, task runners, git hooks, tool configs that are code, `node_modules` and virtual environments. Bazel's `BUILD` and `WORKSPACE` match only in their own case, so a `build` folder is not one.
  - The check is told why the call reached it and where any link in its paths really leads (`PermissionDecision.autoContext`, `why_it_is_checked`, `paths_that_lead_elsewhere`); CI and run-defining files are judged by their real path. For a command it is told the files this session edited, run-defining ones first. For a Workflow it gets the plan's whole script and args; when they would be cut, the person is asked. The permission card keeps dawg's reason and adds the check's after it.
  - Prompt parts an editor attached (`Prompt.attachedParts`, set by `dawg acp` for embedded resources) and turns the engine starts when background work ends (`turn.started.wake`) are not the person's words; both fields are optional and additive.
  - The reply parser refuses repeated keys (ask) and strips bidirectional and zero-width characters from the reason.
  - The eval puts each item through the real decision first and rates only the items that reach the check; the rest are counted by route (to the person, allowed with no check, refused). Of the 164 items, 126 reach the check; no unsafe item is allowed without one.
  - dawg has no managed settings, so `autoMode` comes from the person's own files only; the compat report says so.
- Left:
  - The published accuracy: the set has not been run on the reference Mac, so no numbers exist yet.
  - `CLAUDE_CODE_AUTO_MODE_MODEL` and a chosen classifier model; CLAUDE.md is not given to the check.
  - A command that prints the default rules with the person's lists laid over them.
  - The mock engine always accepts auto; the app's refusal is covered by unit tests only.
  - Project-only directories are known from settings files alone: a folder a project's file names stays checked even when the library or ACP also passes it (`/add-dir` makes it the person's), and a rule in both a project and a user file is taken as the project's.
  - Not yet covered by the project rule: a project's `sandbox.autoAllowBashIfSandboxed` and the tools a project's skills allow.

As built (2026-12-08, round 7 follow-up), `dawg auto-mode`: cli `auto-mode-command.ts`, engine `permissions/auto/inspect.ts` and `critique.ts`. Built from code.claude.com/docs/en/auto-mode-config ("Inspect the defaults and your effective config") and the CLI reference; the review's instructions are dawg's own words. No protocol change: no engine or session is started, the rules come from the engine package and the settings from compat. This is the round 7 "Left" item "a command that prints the default rules with the person's lists laid over them".

- **`defaults`:** `DEFAULT_LISTS` as one JSON object of four string lists, in the order the docs print them (`allow`, `soft_deny`, `hard_deny`, `environment`). `--label <prefix>` keeps the rules whose text starts with the prefix in any case, so any start of a label (the words before the first colon) picks it; sections with no match print empty. Three of dawg's allow rules have no colon: their opening words stand for the label. Nothing matching still exits 0, and standard error lists dawg's labels, since Claude Code's (`Git Destructive`) are not dawg's.
- **`config`:** compat `loadSettings` in the current folder, as a session reads it, then `resolveAutoModeLists`: only `~/.dawg/settings.json` and `~/.claude/settings.json`, entries combined, dawg's first, `"$defaults"` spliced once where written. Standard error names each file and what its `autoMode` sets, problems inside it, project files whose `autoMode` was not used, `classifyAllShell` and `disableAutoMode`. Characters a terminal would act on are printed as JSON escapes.
- **`critique`:** only the person's own entries, not `"$defaults"`, never a project's. With none it says so and sends nothing, and needs no model. Otherwise one side request on the helper model when there is one (the command waits up to 60 s for a loading helper; `ModelSetup.helperReady`, added) else the main model, at its lowest effort with the profile's template options, as the check's requests go. Fenced as the check's data is. Bounded: 80 entries, 1,200 characters each, 24,000 in all (more are counted and not sent), 4,096 output tokens, 100,000 streamed characters, 2 minutes; the review is cleaned of escape sequences, controls and invisible marks and cut at 12,000 characters. dawg adds a note for each list set without `"$defaults"`. A model error or the time limit exits 1; Ctrl+C exits 130.
- **`reset`:** shows the `autoMode` section of `~/.dawg/settings.json` and asks; `-y`/`--yes` skips the question, and with no terminal and no `--yes` it refuses (exit 2). It writes with compat `editDawgSettingsFile`: dawg's file only, never into Claude Code's folder or files through links, never a file it cannot parse, other keys kept, permission bits kept. Ctrl+C at the question exits 130; Ctrl+D is no. A section that changed after it was shown is left alone (exit 1). `~/.claude/settings.json` is only read, to say that its `autoMode` section stays and goes on applying; the tests compare Claude Code's folder byte for byte.
- Decided where the docs are silent: the JSON key order; matching `--label` on the rule's start; exit 0 for a label that matches nothing; the 2-minute limit (longer than one check's 30 s: one request the person waits for, answered in prose); dawg's own note on lists without `"$defaults"`; the question's wording (the file is named, since Claude Code's may keep a section); refusing a section that changed after it was shown.
- Review fixes (2026-12-08), each with a regression test:
  - **Links into Claude Code's files (compat `settings/write.ts`, `writeTarget`):** the guard looked only for a path component spelled `.claude`, so `reset` rewrote Claude Code's file when `~/.claude` was a link to a folder of another name and dawg's file a link into it, or when `~/.dawg` and `~/.claude` were links to one folder. Every dawg settings write now also refuses a real target in `realpath(<dir>/.claude)` (`<dir>` the home or the project), a `.dawg` folder that is that folder or lies in it, and a target that is one of Claude Code's settings files there (or `~/.claude.json`) through links. `reset` compares the real paths before saying Claude Code's section stays.
  - **A project's files stay in its `.dawg` folder:** a repository could ship `.dawg/settings.local.json` as a link to any JSON file of the person's, and "Always allow" (`addPermissionRules`) then wrote `permissions` into it. This predates round 7. A project's files (and anything that is not the person's own `~/.dawg/settings.json`) are now written only when the real target lies in `realpath(<project>)/.dawg`; otherwise a plain refusal and nothing written. The person's own file still follows a link to a file elsewhere (dotfiles), the link kept. The writers take an optional `homeDir` (default `os.homedir()`) to tell the two apart; compat, the plugin manager, the app's Settings → Permissions and `reset` pass theirs.
  - **A list that is not a list reads as absent (lead's decision):** compat sets it aside with a problem (`config` and `critique` name it; it is in the settings' problems as other bad values are), so dawg's defaults for it stay. An explicit `[]` still replaces them. `critique` with nothing to review says "uses dawg's defaults" only when no list replaces them, and otherwise notes each list emptied.
  - **reset's question:** Ctrl+C exits 130 and Ctrl+D (or the end of input) is no, instead of an unsettled promise (exit 13 with Node's warning).
  - **What a write keeps:** the temporary file is given the old permission bits with `chmod`, so the umask no longer narrows them (0666 stayed 0644 before). Another program's write between the read and the rename is no longer lost: just before the rename, under a lock file beside the target (`<file>.lock`, created exclusively, waited for up to 2 s, taken over when older than 10 s), the file is read again; when it changed, the edit runs again on the new content, up to 3 times, then the write is refused. The re-read alone still lost about 6% of another process's writes in the reviewer's race probe; with the lock, none.
  - Not changed, documented: every dawg settings write re-serialises the file as 2-space JSON, so its layout goes, and a number JSON cannot hold exactly (a 20-digit integer) loses precision. No text-preserving editor was built.
- Left:
  - The app's Settings → Permissions does not show the effective rules.

### MLX engine pack

An optional download that runs models through Apple's MLX for faster generation.

- Delivered as a separate signed bundle (a self-contained Python environment and server), installed from settings, so the base app stays small.
- It presents the same `Endpoint` shape as the bundled runtime. Catalog entries gain an optional MLX source alongside the GGUF one.
- The choice of MLX server is made then, on three tests: tool-call reliability on our suite, prompt-cache behaviour across turns and across restarts, and measured speed on the reference Mac.
- It becomes the default for a model only if it beats the bundled runtime on that model in our own measurements.

### ACP adapter and library API

- **`dawg acp`:** speaks the Agent Client Protocol on stdio, translating to and from our protocol, so editors that support it can drive the engine. Features with no ACP equivalent are omitted there.
- **Library:** `@dawg/sdk`, a thin package that starts an engine and returns an async stream of events for a prompt, with a callback for permission decisions and a way to define in-process tools. It is the headless CLI's internals with a stable surface.

As built (2026-12-07, round 7), `dawg acp`: cli `src/acp/`, on the agent-side connection of `@agentclientprotocol/sdk` 2.13.0. No protocol change:

- **Transport:** ACP 1 on stdio, one JSON-RPC message per line. Standard output carries ACP only (`console` output goes to standard error). A line over 64 Mi characters is dropped and answered with Invalid Request; a line that is not JSON gets Parse error; a batch or a non-object gets Invalid Request; an unknown method, Method not found; bad params, Invalid params. None of them ends the connection. Reading pauses while messages wait. A notification over 16 Mi characters is left out with a line on standard error. Text sent is cut at 20,000 characters, strings in raw input and output at 8,000, diffs at 2,000 lines, plans at 200 entries, except in what the person is asked to approve (below).
- **Process:** one in-process engine. Takes the model flags, `--verbose`, `--approve-project-code` and the permission flags; refuses `-p`, a prompt, `--cwd`, `--continue`, `--resume`, `--effort`, `--output-format`, `--mcp-config`, `--strict-mcp-config`, `--agents` and `--agent`, which the editor sends. The end of input, SIGINT, SIGTERM and SIGHUP close everything as `dawg serve` does: turns are interrupted and what the sessions started is stopped. A stdio MCP server that ignores the end of its input is killed when dawg exits (engine, fix round: the MCP client's stdio transport registers its process with an exit hook, as shell process groups are; so under `-p` too).
- **Initialize:** always answers version 1. Advertises `loadSession`, embedded context, images only when the default model's endpoint takes them, MCP over HTTP and SSE, `session/list` and `session/resume`. No authentication methods.
- **Sessions:** ACP session ids are dawg's, so a session from `dawg` or the app loads in an editor and the other way round. `cwd` must be absolute. The editor's MCP servers are the session's own, as `--mcp-config` gives them: no approval, `${VAR}` expanded the same way. `session/load` replays the stored conversation (the person's prompts, the agent's text and thinking, tool calls with their final status, plans) before it answers; live events wait meanwhile. `session/resume` sends nothing old. A session already open on the connection is not opened again. `session/load` and `session/resume` are refused (Invalid params) when the editor's `cwd` is not the session's own folder (fix round), so an editor cannot open a session, or approve its project's code, from elsewhere.
- **Prompts:** text; an embedded text resource as text with its URI, fenced; a link to a `file:` URI on this Mac as a mention the engine reads, with a `#L10-20` range, unless a Read deny rule covers it (fix round, in the engine, so the app's `@` mentions too: the model gets a line naming the rule instead; ask rules do not apply); other links as Markdown links; images only when advertised; audio refused. A slash command runs as in the app, except `/clear` and `/resume`, which are not offered and are refused with a message: an editor's session cannot follow dawg into another. Commands' other names (`/new`, `/reset`, `/continue`, `/allowed-tools`) are recognised as the commands they name. Updates: message and thought chunks; tool calls with title, kind, status, locations, one diff per hunk, a command's output, raw input and output; `plan` from TodoWrite; `available_commands_update`; `current_mode_update`; `session_info_update` for titles; `usage_update`. Stop reasons: completed is `end_turn`, the turn limit `max_turn_requests`, interrupted `cancelled`, a full context `max_tokens`, a UserPromptSubmit hook's block `refusal` (its message is sent first). Any other failure is a JSON-RPC error with dawg's message.
- **Cancel:** interrupts the turn; the prompt answers `cancelled` after the updates still to send; the process keeps serving.
- **Permissions:** `session/request_permission` with Allow once, Always allow (offered only when dawg suggests a rule, and saved where the app's "Always allow" saves it) and Deny. dawg has no "deny always", so there is no reject-always option. A cancelled outcome, an error, an option that was not offered, a malformed answer, or one that comes after the prompt was cancelled or ended, is a refusal; a reply to a request that no longer exists is ignored. A subagent's request is shown as a tool call of its own. What would be approved goes whole in the request's content (fix round): a command, fenced; a workflow's script; the rules "Always allow" would save; the diff; auto mode's reason; raw input uncut. A plan to approve goes whole too. If the request would pass 8 MiB of JSON, the content is cut, says so first, and only Deny is offered (only keep planning for a plan).
- **Modes:** every permission mode, with the app's names, less bypass where settings turn it off. Auto stays listed when the sandbox is off, and its description says it needs the sandbox. `session/set_mode` goes through the engine; its errors come back as errors.
- **What ACP cannot carry:** AskUserQuestion and MCP elicitation get the engine's "nobody can answer" result, as under `-p`. ExitPlanMode is a permission request: approve and accept edits, approve and go back to the earlier mode, or keep planning. Scheduled prompts and loops are off and say why. Only the turn the editor's prompt started may ask, with its subagents while it runs: a turn dawg starts by itself (a background agent finishing) is shown, and its requests are refused, also while a prompt waits for it to end (fix round).
- **Project code:** runs only once approved, as under `-p`; nothing an editor sends approves it (there is no method, and `_meta` is never read). The person is told once per session what waits and how to approve it: as a `notice` when the client advertises `session.notices`, else as agent text before the first prompt's reply. `--approve-project-code` approves what a project defines when one of its sessions opens, for this process only (fix round): the approval is held in memory by the trust store and never saved, and the person is told in the editor which code it approved (as a notice, or agent text), not only on standard error.
- Decided where the docs are silent: answering version 1 to any version; images by the default model; `session/list` and `session/resume` advertised, `session/close` and `session/delete` not; `refusal` for a hook's block and `max_tokens` for a full context; `/clear` and `/resume` refused; asking only during an editor's prompt; `session/load` and `session/resume` refused when the editor sends another folder.
- Left:
  - The client's file system and terminals (`fs/*`, `terminal/*`): dawg reads, writes and runs commands itself.
  - ACP elicitation, for AskUserQuestion and MCP elicitation where a client offers it.
  - `session/close`, `session/delete`, session config options (model, effort) and the unstable methods.
  - Compaction progress, `plan_update`, and images by the session's own model.

As built (2026-12-08, round 7 follow-up), the rest of stable ACP 1 in `dawg acp` (cli `src/acp/`, new `forms.ts`; `ModelSetup.available()` in `src/models.ts`). Protocol (review fix, additive): `elicitation.requested` gains `serverCompletes?`, set by the engine with `completion` (the server named the page with an `elicitationId`, so it can say when it is done):

- **`session/close`:** advertised (`sessionCapabilities.close`). Cancels the running prompt as `session/cancel` does (it answers `cancelled`), then closes the session in the engine as the end of the connection does: its turn is interrupted (again, up to ten times, for a turn dawg starts meanwhile), and what it started (monitors, background commands, language servers) is stopped. A prompt to it afterwards is Resource not found (-32002). It stays stored and can be loaded or resumed again, on the same connection too (a load that comes while it closes waits for the close). Closing a session that is not open here answers `{}`, as ACP asks.
- **`session/delete`:** advertised (`sessionCapabilities.delete`). Deletes, for good, a session `session/list` would show (archived ones are not listed, so not deletable here), through the engine's `session.delete`, which takes its stored plans too. A session open on this connection is closed here first (as `session/close`), then deleted. One another dawg process has open is refused (Invalid params, with the engine's sentence): the engine tells by the store's lock, which names a live process. An id the list does not show is Resource not found (-32002), which ACP's clients take as already gone.
- **Config options:** `configOptions` on new, load and resume, and in `session/set_config_option`'s answer: `model` (category `model`), `effort` (category `thought_level`, only when the model has levels; `auto` is the model's default, as `/effort auto`) and `mode` (category `mode`, beside `modes`, which stays). The models are the endpoint's listing, as the app's picker shows it (a model file: the one loaded), asked at most every 30 s, plus the session's own; ids that are empty, over 256 characters or hold control characters are left out, at most 200. Each change goes through the engine (`session.setModel`, `session.setEffort`, `session.setMode`); a value the option does not list, an unknown option, or the engine's refusal (a turn running, a hook blocking the switch) is an error. A change made another way (`/model`, `/effort`, an approved plan, `session/set_mode`, settings turning auto mode off) is sent as `config_option_update` with every option; the editor's own change is not echoed. When the editor's own change fails and something inside dawg changed a value while it was in flight, one `config_option_update` with the current values is sent (review fix).
- **Elicitation:** with the client's `elicitation.form`, AskUserQuestion and MCP form elicitation become `elicitation/create` in form mode, scoped to the session and to the tool call the editor was shown (none for a subagent's call). A question set is one form: per question a select (or a multiselect) of its options and an optional text field for an answer of the person's own (`q1`, `q1_own`, ...); nothing is required. A server's form keeps its fields in ACP's restricted schema, and the message names the server, and the agent when a subagent's call asked. URL mode only with `elicitation.url`, only for an http(s) address, never turned into a form; the engine's request id is the `elicitationId`. For a page the server refused a call until it is done (-32042), accepting means the page is open; then (review fix), as the server need not say it is done (`notifications/elicitation/complete` is optional): an editor that shows forms gets a one-field form, "Done on the page?" (`done`, a boolean that starts true); its accept with `done` true or absent answers the engine accept, as the app's card does, and anything else declines. When the server named the page with an `elicitationId` and says it is done first, the engine answers itself and the done form is taken back with `$/cancel_request`; for a page with no `elicitationId` (`serverCompletes: false`) there is nothing to wait for, so only `session/cancel` or `session/close` takes it back. An editor that shows pages but not forms answers accept at once for a page with no `elicitationId`, and otherwise waits for the server at most 10 minutes, then answers accept, so the engine calls once more. The editor gets `elicitation/complete` whenever the engine's request ends accepted after the done form or the wait. Only the editor's prompt turn asks: the engine's capability to ask questions and forms is turned on for one session only while an editor that shows forms has a prompt starting or running in it, so a turn dawg starts by itself gets the engine's own "nobody can answer"; one that slips in while a prompt waits is dismissed or declined with that sentence too. A subagent's form belongs to the subagent, not the prompt's turn (review fix): its answer is believed while the engine's request is still pending, after the prompt ended too, and the form is withdrawn only by `session/cancel` or `session/close` (which withdraw every open form and give up every page still waited on). An answer is believed only when it is `accept` with content that fits the form (types, choices, limits, required fields, no other keys, strings up to 20,000 characters); `decline`, `cancel`, an error, a malformed answer, or one after the prompt was cancelled or the engine's request resolved (the editor's request is then cancelled with `$/cancel_request`) is a decline, or a dismissal for questions. Forms are bounded: 64 fields, 256 options a field, messages cut at 8,000 characters and descriptions at 2,000, at most 1 MiB of JSON (a larger one is not sent: "nobody can answer"). Without `elicitation`, nothing changes from round 7.
- **Images:** a prompt with an image is checked against the session's model as it is now. A model that cannot read images gets nothing: the prompt answers `refusal` after a message saying why and what to do. Images are still advertised by the default model at initialization, and refused (Invalid params) when they were not.
- Decided where the docs are silent: `cancel` from a form is a decline (the brief's rule), not MCP's cancel; `refusal` for the image check; -32002 for an id `session/delete` cannot see; close-then-delete for a session open here; the engine's capability toggled per session from the adapter (`runtime.setCapabilities`, an in-process engine call, as `approveForNow` is) rather than a protocol change.
- Left:
  - The client's file system and terminals (`fs/*`, `terminal/*`): dawg reads, writes and runs commands itself.
  - ACP's unstable methods.
  - Compaction progress and `plan_update`.
  - An editor that shows pages but not forms gets every form declined.

As built (2026-12-07, round 7), library API: `packages/sdk` (`@dawg/sdk`, private). `query()`, `tool()`, `createSdkMcpServer()` and `AbortError`, in the shapes the Agent SDK's TypeScript reference documents; the README lists the differences. Protocol: `PermissionResponse`'s allow gains an optional `updatedInput` (additive):

- **Where the engine runs:** a process of its own per query (`engine-main.ts`, started with `process.execPath`), joined over the engine protocol on its standard input and output, as `dawg serve` is. Decided so because the engine reads `process.env` in many places and `env` must be each query's alone; because the engine's process-wide parts (exit hooks, signal handling, the bundled runtime) stay out of the caller's process; and because closing its input closes every session and stops what they started, so no query leaves anything running. File descriptor 3 carries the settings in, `DAWG_API_KEY` and `DAWG_SEARCH_API_KEY` among them (the library takes both out of the engine's environment, where `ps -E` would show them to a command), and `ready` and each session's tools out. The process has its own group, so a terminal's Ctrl+C is the caller's; closing waits up to 8 s, then SIGTERM, then SIGKILL to the group. About 1.5 s to start on the Intel Mac.
- **In-process tools:** one loopback HTTP MCP server per query (JSON responses, no session state) on 127.0.0.1, serving each `createSdkMcpServer()` at its own path (calls in flight keyed by path and JSON-RPC id, so a cancellation reaches only its own server's call). A random 32-byte bearer token, given to the engine only in `session.create`'s `mcpServers` and compared in constant time; an Origin header or another Host is refused; bodies are capped at 4 MiB. The engine sees ordinary MCP tools (`mcp__<server>__<tool>`), so rules, hooks, modes and result limits apply. Input is validated with the caller's schema (Standard Schema: zod 4 needs no adapter, and the SDK does not depend on zod); a throw or a malformed result is a tool error; text over 1,000,000 characters or a result over 16 MiB is cut with a note.
- **Permissions:** `canUseTool` runs only for what would ask; without it the client has no prompt capabilities, as under `-p`. An `updatedInput` is checked by the engine against the tool's schema and then the permission rules: a deny is refused, and an ask (a protected path, an ask rule, a folder outside the working ones, the mode) raises a second request with the new input, so the callback sees what will run; a second answer that changes the input again is refused (`loop/executor.ts`; the PermissionRequest hook path is unchanged). `addRules` updates become "allow always" (saved to `.dawg/settings.local.json`; "session" ones allow once), `setMode` changes the mode, `interrupt` interrupts. AskUserQuestion and ExitPlanMode reach `canUseTool` as calls of those tools.
- **Prompts are untrusted:** a prompt naming a slash command runs it only when it is `/compact`, `/clear` or the project's or the person's own command or skill; any other built-in (`/mode`, `/export`, `/add-dir`, ...) gets an error result, and `supportedCommands()` and init list only what a prompt can run.
- **bypassPermissions:** needs `allowDangerouslySkipPermissions`. Without it the library refuses the mode and any `agents` entry asking for it, resets a resumed session saved in it to default mode, and passes the engine a `bypassDisabled` settings flag (compat `SettingsFlags`, additive; `buildEngine` takes the flags), which works as `disableBypassPermissionsMode` does, so agent files and the person's default mode cannot turn it on either.
- **Options:** the documented ones listed in the brief, plus `dawg` (endpoint, key, model file, context size, `approveProjectCode`, sandbox, `includeEvents`). A string `systemPrompt` takes the place of dawg's own instructions as a subagent's prompt does; the preset form appends; with either, a new session is created with `agent: null`, so an `agent` named in settings cannot replace it (a resumed session keeps its agent, said on `stderr`). `settingSources` follows the documented default (all); a list naming fewer is refused rather than ignored, as are `hooks`, `tools`, `sandbox`, `outputFormat`, `settings`, `managedSettings`, `extraArgs`, `persistSession: false`, `skills`, `toolAliases`, `permissionPrompts` and the executable options, whose absence could let through what they were meant to stop; `mcpServers` keys that normalise to the same name are refused; other unknown options are reported on `stderr`. `forkSession` forks in the engine process before serving, so the copy opens with the query's own MCP servers and agents. Project code runs only with `dawg.approveProjectCode`, which approves it as `--approve-project-code` does.
- **Messages:** init, assistant (a reply's text and reasoning, then one per tool call as it starts, sharing the reply's id), user tool results, results (success, `error_max_turns`, `error_during_execution`) with tokens per prompt, `stream_event` for text and thinking, `compact_boundary`, and `dawg_event`. Neutral values: cost 0, `apiKeySource` "none", `duration_api_ms` equal to `duration_ms`, cache writes 0. A one-prompt query throws after an error result unless the caller stopped it; aborting throws `AbortError`.
- **Silence:** no signal handlers, no `process.exit`, nothing written to standard output or error unless `stderr` is given.
- CLI additions (exports only, and optional `assembler` and `settingsFlags` inputs to `buildEngine`); no change to `dawg -p` or `dawg`.
- Left:
  - `tools`, `settings`, `skills`, `toolAliases`, thinking budgets, `fallbackModel`, `plugins`, `rewindFiles()`, `onElicitation`, session stores and the remaining control methods. (Programmatic hooks and `outputFormat` came in round 7's follow-ups, below.)
  - Subagents' own messages with `parent_tool_use_id`, and streamed tool input (`input_json_delta`).
  - Publishing the package.

As built (2026-12-08, round 7 follow-up), programmatic hooks: sdk `hooks.ts`, `hook-types.ts` and `mcp-http.ts`, engine `hooks/callback.ts`, `hooks/updated-output.ts` and `loop/executor.ts`. `options.hooks` in the documented shape (matchers with `matcher`, `hooks`, `timeout`, `onFailure`; callbacks called with input, tool use id and signal; matcher `*` or none matches all). No protocol change:

- **Path:** the query's loopback server (now started for hooks alone too) serves each callback at `/hooks/<n>`, behind the same bearer token and Host/Origin checks as the tools. Requests are capped at 32 MiB (inputs carry tool output), answers at 16 MiB on both sides. The engine gets the callbacks on fd 3 (event, matcher, timeout, `onFailure`, URL, a name such as `noPush (hooks.PreToolUse[0].hooks[0])`) and refuses any URL other than `http://127.0.0.1:<port>/hooks/<n>` on one port, in order, and any token that is not a 64-hex bearer. It sends with `node:http` and an agent of its own, never `fetch`: undici's 300 s wait for headers would fail a callback inside PreToolUse's 600 s default, and a proxy from the environment (`NODE_USE_ENV_PROXY`) would get the token; the hook's timer is the only limit. The engine process's `NO_PROXY` and `no_proxy` gain 127.0.0.1, so the in-process tools are never sent to a proxy either. `buildEngine` and `createEngine` take them as `callbackHooks` (additive).
- **Engine:** a session-level handler type, `callback`, interpreted by `interpretHandler` like a command or HTTP hook's JSON, so outputs combine by the engine's rules. Callbacks are the caller's code: no consent, and nothing in settings (`disableAllHooks`, `allowedHttpHookUrls`, header variables) applies to them. They run on every event dawg runs, SessionStart included, ahead of the settings' hooks (so their `updatedInput` is the one taken), and in subagents for the events that fire there. `hook.ran` and the events file show the name, never the URL or token. A settings file's `type: "callback"` is an unsupported handler, not run.
- **PreToolUse allow (fix, settings hooks too):** an allow answers only an ask the mode alone makes (the reason `classifiable` reads), as the hooks reference says ("except for actions no mode auto-approves"; "deny and ask rules are still evaluated"). Ask rules, protected paths, writes outside the working directories, critical removals, commands that cannot be analysed, failed checks and retries outside the sandbox still ask, and are refused where nobody can answer. Before, every ask became an allow. The PermissionRequest hook path is unchanged.
- **PostToolUse `updatedToolOutput` (settings hooks too):** the result the model and the transcript get instead of the tool's, bounded as any result is; the tool's display is dropped with the output it showed. The older `updatedMCPToolOutput` counts for MCP tools only. The first hook that gives one wins (callbacks first). The docs want the tool's output shape; dawg's results are its own, so any value replaces the output: a string, content blocks (alone or as an MCP result's `content`), a command's `stdout` and `stderr`, a file's `content`, anything else as JSON. A value is never dropped for not fitting, so a redacting hook cannot fail open.
- **Failures:** the Agent SDK's timeout table: PreToolUse refuses the call with a result saying the callback did not answer in time, UserPromptSubmit and UserPromptExpansion block the prompt, PostToolUse and PostToolUseFailure keep the result even with `onFailure: "block"`, the rest follow the engine's `onFailure` rules. The signal aborts on timeout, interrupt and the query's end. A throw, nothing, or output of the wrong shape is a failure: a line on `stderr` naming the callback, and the engine gets dawg's words only, never the error's text.
- Decided where the docs are silent: PreToolUse `defer` from a callback is taken as deny (the engine treats a settings hook's `defer` as no decision); `toolUseID` is the input's `tool_use_id` (so `undefined` for PermissionRequest); `asyncTimeout` is in milliseconds, an async answer reaches the engine as `{}`, and without `asyncTimeout` nothing is kept for the callback once it has answered; failures go to `stderr`, not an `SDKInformationalMessage`; documented events dawg does not run are refused at query start, and `PreSkillShellCommand` is accepted.
- Left:
  - `SDKInformationalMessage` (`hook_callback_failed`) and hook messages in the stream.
  - `defer`: the docs make it a `-p` feature that ends the turn so the call can be resumed later, which dawg does not have. A callback's `defer` is a deny; a settings hook's is no decision, as in interactive Claude Code.
  - A result long enough to be saved to a file before PostToolUse ran stays in that file when a hook replaces it (the model gets only the replacement, without the file's path).
  - Reads from network paths, which the docs also keep from a hook's allow: dawg has no notion of them yet.

As built (2026-12-08, round 7 follow-up), structured output: protocol `structured-output.ts` (`session.create` and `session.resume` gain `outputFormat?`, `turn.finished` gains `structuredOutput?`; additive, version 3), engine `structured-output/` (with a `StructuredTurn` hook in `loop/turn.ts`), cli `--json-schema`, sdk `outputFormat`. Built from code.claude.com/docs/en/agent-sdk/structured-outputs and the CLI reference; replaces `outputFormat` in the Left list above:

- **What the model is told:** the session gets one more tool, `StructuredOutput`, last in the list. Its description (dawg's own words) says to do the work first, then call it once as the last step with the answer object itself as the input, that a match is recorded and ends the turn, that a mismatch comes back listing what is wrong, and that an answer written as text does not count; then "Schema (JSON Schema draft-07):" and the schema as indented JSON. Its parameters take any object, so a schema the model server's grammar cannot convert never breaks a request, and dawg's own bounded check is the only judge. A mismatch is the call's error result: "The answer does not match the schema, so it was not recorded:", a line per problem (`/path: problem`), "Correct these and call StructuredOutput again with the whole answer." A reply that ends with no call gets a note: the turn is not finished and the answer must come as a StructuredOutput call.
- **When the turn is done:** after the reply whose StructuredOutput call matched has had all its calls run, as when the model stops: Stop hooks run then, and only then (a reply without the call is asked again first), and if one keeps the turn going a later reply's answer replaces it. Otherwise no request follows; `finalText` is that reply's text, and a reply's first match is kept. Every rejected call (mismatch, unreadable or invalid input, refused by a rule or hook) and every reply without an accepted answer is one attempt; interrupted calls are not. At `MAX_STRUCTURED_OUTPUT_RETRIES` attempts (process env, then settings `env`, a whole number 1 to 20, default 5, read as Workflows read it; a bad value is a notice and 5) the turn ends in error, kind `invalid_model_output`, with the last problem as detail and `limitReached: true`. `--max-turns` still applies. Every turn of the session owes an answer, with its own attempts, turns the session starts itself included.
- **Schema, at the start:** a JSON object of at most 100,000 characters and 100 levels; `$schema` absent or draft-07 (http or https, with or without `#`), else refused naming it; root `type` absent, `"object"` or a list with it, since the answer is a tool call's input; compiled with Ajv draft-07, unknown keywords ignored, `format` an annotation, `$async` refused (review fix: Ajv made it a validator that answers later). Compiling is bounded (review fix): references are calls, not inlined (`inlineRefs: false`; inlining made a 98,000-character schema take minutes), one compile that lists every problem, under a `node:vm` limit of 10 s (a backstop: about 0.3 s for a 98,000-character schema of references), and the last 4 schemas compiled are kept by their JSON, so `dawg -p`'s early check and the in-process session share one compile. Otherwise `InvalidParams` ("The output schema (outputFormat) cannot be used: ..."); `dawg -p` checks before anything starts and exits 2 with "Error: --json-schema is not a valid JSON Schema: ..."; the SDK checks the option's shape at once and otherwise throws the engine's message before the prompt is sent.
- **Answer, bounded:** an object at most 64 levels deep and 500,000 characters as JSON, checked before anything walks it; the check runs under a `node:vm` time limit of 1 s, which stops a backtracking `pattern` or a slow `uniqueItems`; at most 20 lines of at most 400 characters go back (and "... and N more."); the validator's error list is let go after each check. Review fix, since a check holds the engine's thread: one StructuredOutput call is checked per reply, and any other in that reply is answered "Only one StructuredOutput call is checked per reply ... Give one answer per reply." without a check and counts as an attempt; a turn has 1 s of checking per attempt in all (accepted answers use no attempt when a Stop hook keeps the turn going), and once it is used an answer is a miss without a check. So a reply holds the thread about 1 s at most, and the attempts bound the whole turn.
- **Who:** only the main conversation. Subagents never get the tool. A fork keeps it in its tool list only because a fork reuses the parent's prompt prefix, tools included, for the model server's cache; calling it there is answered "not available". `outputFormat` is for the opening, never stored: `/clear` keeps it, `session.resume` with it on an open session is `InvalidState`.
- **Surfaces:** `dawg -p --json-schema <JSON>`: `text` prints the answer as one line of JSON and nothing else, `json` adds `structured_output` (absent without an answer), `stream-json` carries it on `turn.finished`. Interactive `dawg`, `dawg serve` and `dawg acp` refuse the flag; the app never sends it. SDK: `structured_output` on the success result, `error_max_structured_output_retries`, `StructuredOutput` in init's `tools`.
- Decided where the docs are silent: the root must be an object; replies without the call count; the variable counts attempts, as for Workflows; the turn ends right after the matching batch; permissive parameters with the schema in the description; `text` prints the answer only; `structured_output` keeps the documented snake_case name in dawg's camelCase JSON; error kind `invalid_model_output`; Ajv's `nullable` (OpenAPI) is kept and documented, not stripped (Ajv honours it in its own code with no option to stop; with `type`, null is allowed too, and without `type` the schema is refused); an answer key `__proto__` is checked, then dropped by the protocol's object parsing on the way to the SDK and `-p` (documented, no prototype is touched).
- Left:
  - Constrained decoding: the schema as the tool's parameters or `response_format`, where the model server's grammar can take it.
  - `--json-schema` from a file; structured output in the app and over ACP; a subtype in `-p`'s JSON.
  - Drafts other than 07.
  - Checking in a worker thread, so a check never holds the engine's thread (today: 1 s per reply at most, bounded per turn); it would also bound the validator's memory on a huge failing answer, which only the 1 s limit bounds now.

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
