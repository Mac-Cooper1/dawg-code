# Contributing to Dawg Code

Dawg Code is in early development. [PLAN.md](PLAN.md) says what is being built and why, and [docs/specs](docs/specs/README.md) has a technical spec for each phase. Read the spec for the area you are changing before you start. For anything large, open an issue first so the design can be agreed.

## Toolchain

The versions below are the ones in the `package.json` files when this was written. Those files are the source of truth.

| Tool       | Version     | Notes                                                                                  |
| ---------- | ----------- | -------------------------------------------------------------------------------------- |
| Node       | 24 or later | `engines` in the root `package.json`. CI uses Node 24.                                 |
| pnpm       | 12.21.0     | Through Corepack, which ships with Node (`packageManager` in the root `package.json`). |
| TypeScript | 7           | Strict mode, ES modules, erasable syntax only, so Node runs source files directly.     |
| Vitest     | 5           | Unit and integration tests.                                                            |
| Biome      | 2           | Lint and formatting, one config at the root (`biome.json`).                            |
| Playwright | 1.65        | The desktop app's end-to-end tests, through its Electron support.                      |
| Electron   | 45.4.1      | With electron-vite 6 for builds and electron-builder 26.18.1 for packaging.            |

## Setup

Enable Corepack once:

```bash
corepack enable
```

Then, from the repository root:

```bash
pnpm install
pnpm fetch-runtime
pnpm fetch-ripgrep
pnpm build
```

`pnpm fetch-runtime` and `pnpm fetch-ripgrep` fetch the pinned `llama-server` runtime and ripgrep, each checked against the SHA-256 recorded in `runtime.lock.json` or `ripgrep.lock.json` before it is unpacked. Without `corepack enable`, prefix commands with `corepack`, for example `corepack pnpm -r build`.

`pnpm build` also builds the desktop app into `apps/desktop/out`. If other people or agents share your checkout, read [Coding agents working in this repository](#coding-agents-working-in-this-repository) first.

## Tests

| Command                           | Where              | What it does                                                                                |
| --------------------------------- | ------------------ | ------------------------------------------------------------------------------------------- |
| `pnpm test`                       | Repository root    | Every package's tests, carrying on past failures.                                           |
| `pnpm exec vitest run <paths>`    | A package's folder | Only the test files you name.                                                               |
| `pnpm typecheck`                  | Repository root    | `tsc` over every package and the scripts.                                                   |
| `pnpm lint`                       | Repository root    | Biome over the whole repository.                                                            |
| `pnpm exec biome check <paths>`   | Repository root    | Biome over the files you name. `pnpm format` writes Biome's fixes.                          |
| `pnpm --filter @dawg/desktop e2e` | Repository root    | Builds the app into `apps/desktop/out`, then drives it with Playwright, one test at a time. |
| `pnpm eval:validate`              | Repository root    | Checks each eval task: its fixture fails and its reference solution passes.                 |

The end-to-end tests need ripgrep fetched but no model: they use the mock engine or the scripted model server in `packages/mock-model`. `apps/desktop/README.md` describes each spec. `e2e/packaged.spec.ts` tests a packaged app and is skipped unless `DAWG_PACKAGED_APP` names one. `DAWG_RUNTIME_TESTS=1` also runs the tests that load a real model with the pinned runtime.

Tests live next to the code as `*.test.ts`. In `apps/desktop`, `*.test.tsx` component tests run in jsdom. Every component is tested in both themes.

### Rules for tests

Tests must never touch the person's real data or reach outside the machine.

- **A temporary home.** Give each test that reads or writes user data a temporary `HOME` and `DAWG_HOME`. Nothing may read or write the real `~/.dawg`, `~/.claude`, `~/.claude.json` or `~/Library`.
- **No real Keychain.** Set `DAWG_CREDENTIAL_STORE=file` (a file under the temporary data root) or `memory`. The Playwright config sets `file` for every app it launches.
- **No network.** Use local servers: the scripted model server, local test servers for downloads, MCP and OAuth, and local stand-ins for web search. No test downloads a real model or fetches a real site.
- **No real browser.** Stub whatever would open a page, as the MCP sign-in test stubs `shell.openExternal`. On the command line, `BROWSER=none` only prints the address.
- **Git in isolation.** Run git with a temporary `HOME` and `GIT_CONFIG_NOSYSTEM=1`, so neither the person's nor the system's git configuration leaks in.
- **Deterministic models.** Anything that talks to a model runs against the mock model server.

Changes to prompts, tool descriptions or tool behaviour are also judged on the eval suite (`evals/`), not on unit tests alone.

## Coding agents working in this repository

Several coding agents, and people, may share one checkout at the same time. Change only the files your task covers, and leave other work in the tree alone.

**One end-to-end run at a time.** Building the desktop app rewrites `apps/desktop/out`, and a running end-to-end test launches the app from there. A build in the middle of someone else's run breaks it. So only one end-to-end run may happen at a time, and nothing else may build the app while it runs. Take a lock around the build and the run together: an exclusive `mkdir` of a lock folder, waiting while another holds it.

```sh
mkdir -p .cache
until mkdir .cache/e2e.lock 2>/dev/null; do sleep 15; done
trap 'rmdir .cache/e2e.lock' EXIT
pnpm --filter @dawg/desktop e2e
```

Run these lines in one shell, from the repository root (`.cache/` is ignored by git). To run a single spec, keep the lock and run `pnpm exec electron-vite build && pnpm exec playwright test e2e/<name>.spec.ts` from `apps/desktop`.

- The lock covers anything that writes `apps/desktop/out`: the end-to-end command, `pnpm --filter @dawg/desktop build`, and `pnpm build` at the root, which builds the app too.
- Packaging builds into `apps/desktop/dist/stage/out`, not `out/`, so it does not need the lock.
- If a lock was left behind by a run that died, make sure no end-to-end run is still going (`pgrep -fl playwright`) before you remove it with `rmdir .cache/e2e.lock`.

**Never run `electron-vite dev`** (`pnpm dev` in `apps/desktop`). It starts the app against the person's real data. Use the end-to-end tests, which give the app a temporary home.

## Clean room

From [PLAN.md](PLAN.md) section 12. These rules are not optional.

- **Never read Claude Code's source.** Claude Code is proprietary. Its source leaked through an npm source map on 2026-03-31 and Anthropic issued takedowns. Do not read that code or anything derived from it, including projects that describe themselves as rewrites of it.
- **Build from public documentation and our own testing.** Where a spec says "as documented", it means Claude Code's public documentation (PLAN.md section 14), re-read at the time you implement. Describe what it says in your own words; do not copy its text into code, comments or documents.
- **Write prompts from scratch.** System prompts and tool descriptions are written for this project.
- **Our own name, look and wording.** No "Claude", "Anthropic" or lookalike names and logos in the product. Say "compatible with Claude Code configuration files".
- **Permissive licences only.** Dependencies must be under MIT, Apache-2.0, ISC, 0BSD, BSD-2-Clause or BSD-3-Clause, with their notices kept. A package offered under a choice of licences is used under the permissive one. Do not copy from AGPL, GPL or source-available projects. Code ported from MIT or Apache projects is credited in [NOTICE](NOTICE). `scripts/generate-notices.ts` fails packaging on a shipped licence outside the list.

## The engine protocol

The app, the `dawg` command and the tests all talk to the engine through one protocol, defined as zod schemas in `packages/protocol`. [packages/protocol/README.md](packages/protocol/README.md) is the reference. In short:

- `PROTOCOL_VERSION` names one wire format. Additive changes keep it: new methods, new events, new optional parameters, new result or event fields.
- Anything else bumps it, including a new value in an enum the engine sends (except `ErrorInfo.kind`, where unknown kinds arrive as `"other"`). A bump gets a row in the README's version table.
- Schemas strip unknown fields and clients ignore unknown events, so a newer peer can talk to an older one.
- The engine speaks one version and refuses a client with another at `initialize`. Stored sessions keep the version they were written with.

## Style

- **Comments** are plain English and say why, not what. Name the spec section or document a rule comes from.
- **Interface text** is sentence case, plain words, no exclamation marks. It says what happened and what the person can do.
- **Dark and light themes are both first-class.** Colours come only from the variables in `apps/desktop/src/renderer/styles/tokens.css`. Every screen is designed and tested in both themes, and designs are shown dark first.
- **Keyboard and VoiceOver are complete.** Every action is in the command registry (`apps/desktop/src/renderer/app/commands/registry.ts`) and reachable from the keyboard. Controls and status marks carry VoiceOver labels. Text, status marks and focus rings meet WCAG 2.2 AA in both themes, checked by `src/renderer/styles/contrast.test.ts`. Reduced motion and Increase contrast are respected.
- **TypeScript:** ES modules; relative imports carry their `.ts` or `.tsx` extension; only erasable syntax (no enums, namespaces or parameter properties). Biome formats.

## Specs and "As built" notes

Each spec has the same sections: Outcome, Scope, Depends on, Design, Work breakdown, Testing, Done when, Open questions. The depth is general; finer details are settled in code and pull requests, and the spec is updated when a decision changes.

When you build part of a spec, add an "As built" note under the section it belongs to, with the date and round, for example "As built (2026-12-04, round 4)". It says what really exists, how dawg settles a point the public documentation leaves open, and what is left for later. When an open question is settled, say so where it is asked. The notes are what other documents, including [docs/compatibility.md](docs/compatibility.md), are checked against.

A change to what dawg supports from a Claude Code setup also updates its compatibility report provider (`packages/compat/src/report` and the feature's own `report.ts`) and the compatibility page.

## Pull requests and CI

Branch from `main` and open a pull request against it. Before you push, run `pnpm lint`, `pnpm typecheck` and the tests of the packages you changed, and the end-to-end tests, under the lock, if you changed the app. Do not commit `.env` files or keys.

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs on every pull request and every push to `main`. It installs with `pnpm install --frozen-lockfile`, so commit `pnpm-lock.yaml` with any dependency change.

| Job       | Runs on                             | Does                                                                                                                              |
| --------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `check`   | Linux                               | Lint, type-check, fetch ripgrep, then every package's tests.                                                                      |
| `build`   | macOS on Apple silicon and on Intel | Build every package, fetch ripgrep, run the tests one package at a time, and validate the eval tasks.                             |
| `e2e`     | macOS on Apple silicon              | Fetch ripgrep, build the app and run the end-to-end tests. A failed run's test output is kept for 7 days.                         |
| `package` | macOS on Apple silicon and on Intel | Fetch the pinned runtime and ripgrep, package the app unsigned, test the packaged app, and keep the `.dmg` and `.zip` for 7 days. |

CI uses no secrets.

The release workflow ([.github/workflows/release.yml](.github/workflows/release.yml)) runs on a `v*` tag. It refuses a tag that does not match `apps/desktop/package.json`'s version, packages and tests both Macs' builds as the `package` job does, and drafts a GitHub release with the `.dmg` and `.zip` files, their SHA-256 sums and generated notes. In a release the two `.dmg` files carry no version in their names (`dawg-code-arm64.dmg`, `dawg-code-x64.dmg`), so the README's download buttons, which point at `releases/latest/download/<name>`, always fetch the newest release. The `.zip` files keep the version: the update feeds look them up by it. It never publishes: a person does. It signs and notarizes only when every signing secret is set (see [Releasing](#releasing)); otherwise the build is unsigned and the draft says so. Only the job that makes the draft can write to the repository.

Contributions are made under the project's licence, Apache-2.0 (see section 5 of [LICENSE](LICENSE)).

## Releasing

A maintainer sets up three things once, in the repository's settings on GitHub. The release workflow's `plan` and `package` jobs run in the `release` environment, so the signing secrets reach those jobs on a `v*` tag and nothing else.

1. **The `release` environment.** Settings → Environments → New environment, named `release`. Under "Deployment branches and tags", choose selected branches and tags and add a tag rule for `v*`. Required reviewers are optional: with them, each release waits for a person to approve its packaging.
2. **The signing secrets, as that environment's secrets**, not the repository's. They are named after electron-builder's environment variables:
   - `CSC_LINK`, the Developer ID Application certificate as a base64 `.p12`, and `CSC_KEY_PASSWORD`;
   - for notarization, either `APPLE_API_KEY` (the App Store Connect key's `.p8` contents), `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`, or `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`.

   Without all of them, releases are drafted unsigned and the draft says so.
3. **A ruleset protecting `v*` tags.** Settings → Rules → Rulesets → New tag ruleset, targeting `v*`, restricting creations, updates and deletions, with only maintainers allowed to bypass. Then only a maintainer can push a release tag, and a pushed tag cannot be moved or deleted.

To release, set `version` in `apps/desktop/package.json`, merge that to `main`, tag the commit `v<version>` and push the tag. The workflow drafts the release. Check the draft and its files, then publish it on GitHub. Re-running the workflow for the same tag replaces the draft's files and notes; once the release is published, a re-run stops before it builds anything.

A version with a prerelease part (`1.3.0-beta.1`, tagged `v1.3.0-beta.1`) is a beta. The draft is marked as a prerelease, so it never becomes the latest release.

### Update feeds

Installed copies of Dawg Code check for updates only when they are signed with a Developer ID and in an Applications folder. They read a small feed for their channel and architecture from the release tagged `update-feeds`:

```
https://github.com/Mac-Cooper1/dawg-code/releases/download/update-feeds/<stable|beta>-<arm64|x64>.json
```

The update-feeds workflow ([.github/workflows/update-feeds.yml](.github/workflows/update-feeds.yml)) keeps those feeds in step with the published releases. It runs when a release is published, unpublished, deleted or edited, and from the Actions tab (Run workflow). It builds the feeds from the list of releases (`apps/desktop/packaging/update-feed.ts`) in a read-only job. A second job then uploads them; it is the only one that can write:

1. each release a feed names gets `update-<arch>.json`, which points Squirrel.Mac at that release's `dawg-code-<version>-<arch>.zip`;
2. then the four channel feeds go to the `update-feeds` release. The workflow creates that release the first time, as a prerelease that is never the latest.

The rules:

- drafts never count;
- stable is the newest release without a prerelease part or GitHub's prerelease mark;
- beta is the newest of all, by semantic version order;
- a release counts for an architecture only when its zip for that architecture is uploaded.

To check the feeds by hand from a checkout:

```bash
gh api --paginate --slurp "repos/Mac-Cooper1/dawg-code/releases?per_page=100" > /tmp/releases.json
cd apps/desktop && node packaging/update-feed.ts --releases /tmp/releases.json --out /tmp/feeds
```

Do not delete the `update-feeds` release or edit its assets by hand: run the workflow instead. Unpublishing or deleting a release moves the feeds back to the newest release still published. An unsigned release is offered like any other, and a signed app refuses it with a signature error. So publish unsigned builds only before the first signed one, or as drafts.

The feed builder always comes from the default branch: the workflow checks it out whichever release started the run, so editing or deleting an old release never rebuilds the feeds with that release's older rules. The workflow file itself is another matter: for a release event GitHub reads `update-feeds.yml` from the commit the release's tag points at. A change to the workflow's own steps therefore applies to releases tagged after it; run it from the Actions tab to use main's copy.

Keep GitHub's "immutable releases" setting off for this repository. The workflow replaces assets after a release is published (each release's `update-<arch>.json`, and the channel feeds on `update-feeds`), which an immutable release refuses.
