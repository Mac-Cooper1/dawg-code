# @dawg/desktop

The Dawg Code app: Electron main process, a sandboxed React renderer, and an engine host that
serves the engine protocol (`@dawg/protocol`). Spec: `docs/specs/phase-3-desktop-app.md`. The
visual design was approved on 2026-11-22 (see "Visual design" in the spec).

The engine host runs the **real engine** (`@dawg/engine`), and main runs the **model manager**
(`src/main/models`, on `@dawg/models`): the hardware probe, the catalog and its recommendation,
downloads, copies other apps already have, Ollama, LM Studio and remote servers, and the bundled
`llama-server`. A first run shows the welcome screen, which downloads and starts the recommended
model in one click; Settings → Models manages the rest.

`DAWG_ENGINE=mock` runs the **mock engine** instead, which replays recorded sessions against the
mock models; the end-to-end tour uses it. The mock engine sends everything the real one does:
queue positions, the mode a plan returns to, command output apart from what the model is told,
the context's split and compaction threshold, and `session.delete`. Its recordings are written by
`node src/mock-engine/record/write-fixtures.ts`; do not edit them by hand.

Before running the real engine in a checkout, fetch the pinned binaries from the repo root:
`pnpm fetch-runtime` (llama-server into `resources/runtime/<arch>/`) and `pnpm fetch-ripgrep`
(ripgrep into `resources/bin/<platform>-<arch>/`).

## Commands

Run from this folder (pnpm runs through corepack: `corepack pnpm …`).

| Command | What it does |
| --- | --- |
| `corepack pnpm dev` | Opens the app with hot reload (`electron-vite dev`) |
| `corepack pnpm build` | Bundles main, preload, engine host and renderer into `out/` |
| `corepack pnpm start` | Runs the built app |
| `corepack pnpm typecheck` | `tsc` over the Node side and the web side |
| `corepack pnpm test` | Vitest: `*.test.ts` in Node, `*.test.tsx` components in jsdom |
| `corepack pnpm e2e` | Builds, then drives the app with Playwright: the shell checks (`e2e/app.spec.ts`) and a tour of every screen, decision card and the delete dialog that saves screenshots in both themes to `e2e/screenshots/tour/` (`e2e/tour.spec.ts`), both on the mock engine; the real engine against the fake model server from `packages/mock-model`, through a relaunch (`e2e/real-engine.spec.ts`); the side panes and a worktree session against a real git repository (`e2e/panes.spec.ts`); and the everyday features on the real engine, with a model that can see: `@` mentions, an image, a rule added in Settings → Permissions, the Dock badge and a notification, the command palette and shortcuts (`e2e/daily-use.spec.ts`); quitting mid-turn and launching again, with a permission, a question and a plan card pending and a reply streaming, then queued and held messages (`e2e/resume.spec.ts`); and two worktree sessions running at once on one model's slot (`e2e/two-sessions.spec.ts`); the web tools: a WebFetch of an address on this Mac refused with the reason in the transcript, Settings → Web set to a local SearXNG stand-in, and a later session's WebSearch asking first and listing its results (`e2e/web.spec.ts`); MCP: a project's stdio test server approved in the trust dialog, a scripted call to `mcp__test__echo` asking first and showing the server's answer, and Settings → MCP servers listing it (`e2e/mcp.spec.ts`); rewind: a file the model edits in two turns, put back by Esc twice and "Restore files and conversation" at the first checkpoint, the window moved to the fork with its marker and the prompt back in the composer, the original kept, then `/memory` showing the project's memory in the Files pane (`e2e/rewind.spec.ts`). CI runs them all on Apple Silicon |

Lint runs from the repo root: `pnpm lint` (Biome).

Environment: `DAWG_HOME` moves the data root (default `~/.dawg`); `DAWG_MOCK_SPEED` speeds up
the mock engine's playback (`1` is recorded timing, `Infinity` is instant).

| Variable | Effect |
| --- | --- |
| `DAWG_ENGINE` | `mock` runs the mock engine and serves the mock models (`src/shared/mock-models.ts`); anything else, or unset, is the real engine and model manager |
| `DAWG_TEST_SERVER_URL` | For end-to-end tests: an OpenAI-compatible server (such as `packages/mock-model`) added as a remote server without a key, its first model the default. The scan for existing models and the Ollama and LM Studio probes are skipped, so nothing slow runs at start |
| `DAWG_TEST_SERVER_SLOTS` | `1`: sessions share the test server's slots as they share the bundled runtime's (one conversation slot), so they queue for it (`e2e/two-sessions.spec.ts`) |
| `DAWG_MOCK_LONG_SESSION` | With `DAWG_ENGINE=mock`: adds a synthetic session of that many transcript items (100 to 50,000), "Ledger: a long day of work" in `~/code/ledger` (`src/mock-engine/long-session.ts`), for the performance tests |
| `DAWG_MOCK_DAWGS` | With `DAWG_ENGINE=mock`: starts with a team of dawgs (Phase 6, `src/mock-engine/dawg-team.ts`): `five` is the approved mockup's (Rex, Scout, Biscuit, Moose, Juniper), `twenty` adds fifteen more, `unreadable` adds one that a newer Dawg Code made. Unset, there are none, so the first visit shows |
| `DAWG_CATALOG` | A catalog file to use instead of the bundled `catalog/catalog.json` |
| `DAWG_RUNTIME_BIN` | Another `llama-server` binary instead of `resources/runtime/<arch>/llama-server` |
| `DAWG_RUNTIME_TESTS` | `1` also runs the tests that load a real model with the pinned runtime (`.cache/test-models`) |

To try the real engine without downloading a model, start the fake model server and point the
app at it: `node packages/mock-model/src/cli.ts --script <file.json> --port 0` prints its
`baseUrl`; then run the app with `DAWG_TEST_SERVER_URL=<baseUrl>`.

In a plain browser (the renderer served by Vite, with the in-memory bridge), `?models=none`
starts with nothing installed, so the welcome screen shows, and `?models=small` pretends to be a
16 GB Mac that no model in the mock catalog fits (the real catalog has models for every Apple
silicon Mac). Without it, every mock model is installed.

The model manager (`src/main/models`) keeps what it installs in `<data root>/models.json`, and
remote servers' keys encrypted with the Keychain (Electron's `safeStorage`) in
`<data root>/server-keys.json`. Downloads go to the shared Hugging Face cache. A model file added
by hand gets its window from its GGUF header (`readModelFileCache` in `@dawg/models`): the cache
cost per token and trained context are saved with its record, keyed by the file's size and
modification time, and the window is sized by the memory rule like a catalog model's, capped at
the trained context and 256K, and never under 32K (32K when the header does not say). The workspace
service keeps each session's base commit (what the Changes pane compares with) in
`<data root>/workspace.json`.

## Processes

```
Renderer (React, sandboxed) ──typed preload API──▶ Main ──▶ settings, window state, dialogs, models
       │
       └────── MessagePort (JSON-RPC) ──────────▶ Engine host (utility process) ──▶ engine ──▶ llama-server, servers
```

- **Main** (`src/main`) owns windows, menus, settings files, the model manager and the engine
  host. It hands each window a `MessagePort` straight to the engine host, so streamed events never
  pass through main, and restarts the engine host if it dies. The bundled `llama-server` runs
  under the models package's watchdog (built to `out/main/watchdog.js`), so it never outlives the
  app, even after a crash.
  With no window open, and after Quit when the person allows it (Settings → Dawgs), main and the
  engine host stay, so dawgs work on; "Quit completely", in the menu bar item's menu, ends both.
- **Preload** (`src/preload`) exposes `window.dawgPreload` through `contextBridge`. Every input is
  validated against the schemas in `src/shared/bridge.ts`, and again in main.
- **Engine host** (`src/engine-host`) serves the protocol on each port it is given. When a
  session needs a model it asks main over the parent port (`src/shared/engine-host-messages.ts`);
  main loads it if needed and answers with where to send requests and, for the bundled runtime,
  the slots the engine shares between sessions.
- **The helper model** (`src/main/models/manager.ts`) is the catalog's tiny `role: "helper"` entry
  (MiniCPM5 1B): a second llama-server, under its own supervisor and watchdog, with its own port,
  key, logs (`helper-runtime.log`, `helper-llama-server.log`) and one 32K slot. It answers side
  requests (session titles, WebFetch's page summaries) so they never wait for the main model or
  take its slots, whatever the main model is (bundled, Ollama, LM Studio or remote). It starts
  with the main model, when it is downloaded and on (Settings → Models; the choice is in
  `<data root>/helper-model.json`, which the command line follows too), unloads with the
  idle-unload setting and is restarted by its supervisor if it dies. Grants carry its endpoint
  while it is ready; the engine host sends side requests there and falls back to the main model,
  saying so in its log, when it does not answer. Its memory (weights, its cache, 512 MiB) is
  taken off the budget before the main model's window is chosen, so it is offered from 48 GB.
- **Renderer** (`src/renderer`) reaches all of the above through `getBridge()` only. In a plain
  browser (the Vite dev server) `getBridge()` falls back to an in-memory bridge whose engine is the
  mock engine running in the page.

## Layout

| Folder | Holds |
| --- | --- |
| `src/shared` | Contracts used on both sides: the bridge API and schemas, the main ⇄ engine host messages, mock model data |
| `src/main`, `src/preload`, `src/engine-host` | The Electron side |
| `src/main/models` | The model manager: state, downloads, the bundled runtime, servers and their keys |
| `src/main/web` | Settings → Web: the search service WebSearch uses. The choice (and a SearXNG address) is in `<data root>/web-search.json`, which the command line reads too; Brave Search and Tavily keys are encrypted with `safeStorage` in `<data root>/search-keys.json` and never sent back to a window. Main hands the engine host the service with its key in a `web-config` message (`shared/engine-host-messages.ts`) as soon as the host starts, before any window connects, and after every change; sessions opened from then on offer WebSearch when one is set. The page is `renderer/settings/WebPage.tsx`; WebFetch and WebSearch cards are `renderer/transcript/WebToolBodies.tsx` |
| `src/main/workspace` | Git and files for the panes (changes, diffs, reverts, listing, saving, watching), limited to a session's directories, worktrees, and the file index behind `@` mentions (`file-index.ts`, ranked by `src/shared/fuzzy.ts`) |
| `src/main/notifications.ts` | macOS notifications and the Dock badge; windows decide when to ask for sessions (`src/renderer/state/attention.ts`). Phase 6, milestone 13: a dawg's are raised by main from the engine host's word, window or none: the engine host watches the dawgs on a protocol connection of its own (`src/engine-host/dawg-attention.ts`) and posts `dawg-notice` and `dawg-attention` (`shared/engine-host-messages.ts`, words in `shared/dawg-notices.ts`: the dawg's name and Dawg Code's words, never a prompt or a report). Main shows them under Settings → General's switch, not for a dawg muted from its row's menu (`mutedDawgs`), and adds the dawgs that need the person to the Dock badge; a click opens the dawg at its run (`notificationsOpenDawg`, or the window state when no window is open). Milestone 15: a job's run is named by its job ("Rex finished: Weekly dependency check"), never its prompt |
| `src/main/away/` | Phase 6, milestone 16: dawgs at work while the person is away. `away.ts` decides what Quit does (to the menu bar, a question first, or out), when the menu bar item shows, when the Mac is held from idle sleep, and whether the battery holds new runs back; `leave.ts` is the order things stop in (the runs, then the models; nothing held while the Mac shuts down); `tray-menu.ts` and `tray-icon.ts` are the item's menu and its own drawing. `system.ts` is the one seam to macOS (`Tray`, `setLoginItemSettings`, `powerSaveBlocker`, `powerMonitor`): in a copy a test started it is a stand-in that records (`globalThis.__dawgAway`), by the same rule as updates, and a copy that is not packaged never becomes a login item. The four settings are the app's own (`keepDawgsWorking`, `openAtLogin`, `keepAwakeForRuns`, `pauseOnBattery`). The engine host says what work there is (`src/engine-host/dawg-away.ts`: `dawg-working`, `away-ask`, `away-state`). In the window: the Quit question (`dawgs/QuitQuestion.tsx`), Settings → Dawgs's "Working while you are away" (`settings/BackgroundWork.tsx`), and the offer made once at the first job, under its card in the chat (`dawgs/BackgroundOffer.tsx`, shown by `actions.offerBackgroundWork`). Every word is in `src/shared/away-words.ts`. `e2e/dawgs-away.spec.ts` runs it on the mock engine in both themes, `e2e/dawgs-away-real.spec.ts` on the real one beside `dawg dawgs host`; `e2e/app-nap.spec.ts` measures timers with no window (`DAWG_APP_NAP_MINUTES=5`) |
| `src/main/terminal` | The person's shells (`node-pty`), batched to windows, with a backlog for reloads |
| `src/engine-host` | The engine switch (`engine.ts`), the real engine (`real-engine.ts`) and its model provider |
| `src/mock-engine` | The mock engine, its recorded sessions (`fixtures/`) and the recording format |
| `src/renderer/bridge` | `getBridge()` and the in-memory bridge |
| `src/renderer/state` | Event reducer, Zustand store, selectors, engine connection (`types.ts` is the contract) |
| `src/renderer/app` | Window layout: title bar, panes dock, notices, theme |
| `src/renderer/app/commands`, `app/palette` | Every action and its shortcut in one registry (`commands/registry.ts`), which drives the window's shortcuts, the command palette (⌘K), Settings → Shortcuts, and the menu bar and Dock menu (`commands/menu.ts`, shown by `src/main/menu.ts`) |
| `src/renderer/sidebar`, `composer`, `settings` | Those parts of the window (the composer's `@` menu is `composer/MentionMenu.tsx` and its images `composer/images.ts`; Settings → Models is `settings/ModelsPage.tsx`; Settings → Permissions is `settings/PermissionsPage.tsx`, which edits dawg's settings files through `src/main/permissions.ts`; a worktree session's personal settings are its project's, so "Personal for this project" reaches it too) |
| `src/renderer/onboarding`, `models` | The first run (welcome, download, start) and the model pieces it shares with Settings |
| `src/renderer/panes` | The side panes, one folder each (`changes`, `files`, `terminal`, `plan`, `tasks`), registered in `panes/index.ts` |
| `src/renderer/code` | Monaco, loaded on first use, with its worker, themes and the editor and diff components the panes share |
| `src/renderer/transcript`, `cards`, `markdown` | Transcript items, decision cards, streaming Markdown |
| `src/renderer/rewind` | The rewind dialog (Phase 4, "Checkpoints and rewind"): Esc twice in the empty composer while nothing runs, `/rewind` typed in the composer (caught before it is sent; the engine's command only lists, for other clients), or the palette's "Rewind to an earlier point…". It lists `session.checkpoints` newest first (each message, its time and the files its turn changed, those a subagent changed marked with it) and offers restore files and conversation, restore conversation, restore files (only with files to put back) and summarise from here, with 1 to 4; Esc goes back a step. Files changed outside dawg since stop it with a question before overwriting. It says that shell commands are not tracked, with a way to the Changes pane. `session.rewind` with the conversation opens a fork from before the message: the window moves to it with the message back in its composer, and the original stays in the sidebar. A forked session's transcript shows where its own conversation starts (`transcript/ForkMarker.tsx`): "Rewound from “…”" just before its first new message, or "Forked from" a plain fork, with "Open the original" |
| `/memory` | Runs the engine's `memory` command (its listing goes in the transcript; it makes the project's memory folder and an empty MEMORY.md), then shows the folder in the Files pane with MEMORY.md open: tracking asks main for `memory`, and main adds the folder as a read and write root of that session, named "Project memory". Main works the folder out itself from the session's project and the data root (`memoryDirectory` from `@dawg/engine`, loaded when first needed): a window never sends that path, so it cannot widen what the panes may touch. Chosen over opening the files in the person's editor because the Files pane already edits a session's files with save conflicts handled, and keeps the person in the app. Instruction files inside the project are already in the Files pane; the person's own `~/.claude/CLAUDE.md` is listed, not opened, since dawg never writes under `.claude/` |
| `src/renderer/trust` | The project trust dialog: the hooks (later MCP servers) a project supplies, approved or put off before they run (`project.inspect`, `project.trust`); it opens by itself the first time a project's session is shown with code waiting, and on `hook.skipped`. Settings → Hooks is `settings/HooksPage.tsx` (`hooks.list`, `hooks.setEnabled`); hook lines in the transcript are `transcript/HookView.tsx`. Settings → Skills and commands is `settings/SkillsPage.tsx` (`project.skills`); the composer's `/` menu tags a custom command or skill "personal" or "project" |
| Subagents | A session's agents come from `subagent.updated` (`state/reducer.ts`, kept per session and on the call that started each task). The `Agent`, `SendMessage` and forked `Skill` calls draw as `transcript/AgentCard.tsx`; "Open transcript" shows the agent's own session read-only in place of its parent's (`app/SubagentPanel.tsx`), read with `session.replay` on the agent's session and again on each update while it shows. Background agents are listed in the Tasks pane with Stop (`subagent.stop`). A permission card an agent raised names it. The mock engine scripts an Explore agent for any prompt that asks for an agent (`src/mock-engine/subagents.ts`); `e2e/subagents.spec.ts` runs one on the real engine |
| `src/renderer/settings/SubagentsPage.tsx` | Settings → Subagents (named so because "Agents" is kept for a later feature): every agent a project's new sessions can start (`project.subagents`), grouped as Built in, Yours (`~/.claude/agents`, `~/.dawg/agents`) and This project, each with its file, tools, model as written and as mapped, mode, memory folder, MCP servers, background and isolation, its status (needs approval, partly supported, could not be loaded, overridden) and notes. "New subagent" writes `<name>.md` in the documented front matter format to `~/.dawg/agents` or the project's `.dawg/agents` (`subagent.create`; never `.claude`, never over an existing file), and says that a project file's tool grants wait for the project's code to be approved. `/agents` typed in the composer opens it (caught before it is sent, like `/rewind`; the engine's command only lists, for other clients), as does the palette's "Settings: Subagents". The mock engine's agents are `src/mock-engine/subagent-files.ts`; `e2e/subagents-settings.spec.ts` runs it on the real engine |
| Open file | Settings → Subagents and Settings → Skills and commands open a file in the app macOS opens Markdown with (`shell.openConfigFile` in the bridge). Main opens only a `.md` file under an `agents`, `skills` or `commands` folder of a `.claude` or `.dawg` folder that is a regular Markdown file once links are followed (`src/main/config-files.ts`), since opening a file with the system can start a program. The person edits the file in their own editor; dawg never writes under `.claude` |
| `src/renderer/settings/McpPage.tsx` | Settings → MCP servers: each server's source, transport, state and tools, restart and a switch (`mcp.list`, `mcp.restart`, `mcp.setEnabled`), and the import of Claude Code's servers after showing what would be copied (`mcp.importPreview`, `mcp.import`). "Sign in" on a remote server that needs it opens the authorization page through `openExternal` (`mcp.signIn`), "Signing in…" offers Cancel (`mcp.cancelSignIn`), and a signed-in server offers "Sign out" (`mcp.signOut`); `e2e/mcp-sign-in.spec.ts` runs it against the engine's test authorization server, with `shell.openExternal` stubbed. MCP calls in the transcript are `transcript/McpToolBody.tsx`; the composer's `@` menu offers the session's resources and its `/` menu the servers' prompts (`mcp.session`, `composer/mcpResources.ts`). The mock engine's servers are `src/mock-engine/mcp.ts` |
| `src/renderer/cards/ElicitationCard.tsx` | An MCP server's request for input (`elicitation.requested`, answered with `elicitation.respond`), drawn where decision cards are and labelled with the server: a form built from the request's fields (each checked with the protocol's `elicitationFieldIssue` when left and on Submit; Submit, Decline, Cancel), or a page to open, showing its site and whole address and opened in the browser only on "Open page". The server's words are plain text, never Markdown or links. It waits and notifies like a question; a message typed meanwhile declines it and is queued behind the turn. One a subagent's call caused is shown in the parent's transcript and names the agent, as its permission cards do. The mock engine scripts one for a prompt that mentions "MCP form" or "MCP page" (`src/mock-engine/elicitation.ts`), and `e2e/mcp-elicitation.spec.ts` fills one on the real engine against `packages/engine/src/mcp/__fixtures__/elicit-server.ts`; `ListMcpResourcesTool` and `ReadMcpResourceTool` calls draw with the MCP result body |
| `src/renderer/settings/ProjectSetupPage.tsx` | Settings → Project setup: the compatibility report for a project and the home folder (`project.inspect`, through `actions.inspectProject`), grouped as Loaded, Needs approval, Partly supported, Not supported and Invalid, with the consent shown read-only and "Review…" opening the trust dialog. The first time a session's project with a Claude Code setup is shown, `state/project-setup.ts` says what was found in a notice that links there, once per project (`projectSetupNoticed` in the desktop settings). The mock engine's report is `src/mock-engine/compat.ts` |
| Output styles, status line | Settings → General → Output style (`settings/OutputStylePicker.tsx`): the styles with where each comes from, saved at once in dawg's own file (`outputStyles.list`, `outputStyles.select`; the mock engine's are `src/mock-engine/output-styles.ts`). The status line is drawn under the composer (`composer/StatusLine.tsx`) from `statusLine.updated` and the snapshot, colours mapped to the theme. `e2e/presentation.spec.ts` runs both on the real engine |
| Keybindings | Main reads `~/.dawg/keybindings.json` over `~/.claude/keybindings.json`, watches both and sends the result to every window (`src/main/keybindings.ts`, `keybindings` in the bridge). The window turns it into a keymap (`app/commands/keymap.ts`): bound keys run palette actions or send `/name`, chords wait 3 s, and an action's keys in the menu bar, the palette and Settings → Shortcuts follow the file. `/keybindings` typed in the composer, or the palette's "Open the keybindings file", makes the file if needed and opens it |
| `src/renderer/dawgs` | Phase 6, the Dawgs tab: the Code and Dawgs switch above the sidebar (⌘1, ⌘2), the roster (its order is the person's, by dragging or the row menu's Move up and Move down, kept by the engine in `dawgs/settings.json`), All dawgs with its headline (`headline.ts`), the first visit, New dawg, a dawg's page with its Chat (the session area, on `dawg.openChat`) and About (with milestone 3's grants: MCP servers, folders and sites, sent with Save changes through `dawg.grant` and `dawg.revoke`; `Grants.tsx`), and Delete. Its state is `state/dawgs.ts` and `state/dawg-actions.ts`; every word is in `words.ts`; tools are shown in groups (`tools.ts`, with a test that every engine tool is in one or left out on purpose); the eight drawings are `heads.ts`. A picture of the person's own is checked and scaled to 256 px PNG in the window (`own-picture.ts`) and checked again by the engine. A chat is never in the sidebar, the palette or the Dock badge, and a coding session never on the Dawgs side. Deleting moves the dawg's folder to the Trash through main (`src/main/dawg-trash.ts`, asked by id, never by path). Main runs no git or other program in a dawg's folders (`src/main/dawg-folders.ts`): its files are listed by reading them, no shell starts there, and the Changes and Terminal panes wait for milestone 17. The tests run the whole window on the mock engine's teams (`dawgs/testing.tsx`); `e2e/dawgs.spec.ts` saves a screenshot of each screen in both themes when `DAWG_SHOTS` names a folder; `e2e/dawgs-real.spec.ts` runs the tab on the real engine with the scripted model, a relaunch and deleting included. Milestone 9: what a dawg suggests has cards of its own (`dawgs/Proposal.tsx`), chosen by `request.dawg` or `.dawgEdit`, never by the tool's name: a new dawg with every field editable and its grants as unticked boxes, and a change to itself beside its text now; every text is written out as shown and as typed, and a yes the engine refuses stands at its field. "Import a dawg…" (New dawg, the palette) and "Export…" (a row's menu) use the folder picker; an import is shown on the same card (`dawgs/ImportDawg.tsx`). The mock engine suggests Pepper when a chat's message asks whether anyone tries the app, or for a new dawg or a tester ("hidden" in it adds characters that hide text), and a change to the dawg itself when asked to be the lead (`src/mock-engine/dawg-proposals.ts`); `e2e/dawgs-asking.spec.ts` runs it all on the real engine. Milestone 8: group chats. The sidebar's New is a menu (New dawg, New group chat), and the roster lists the group chats above the dawgs (`dawgs/GroupRows.tsx`). "New group chat" (`dawgs/NewGroup.tsx`) takes a name, the dawgs in it (the first picked leads), who answers when nobody is named and the rounds before a pause. A group chat's page (`dawgs/GroupPage.tsx`) is the session area of its conversation (`dawg.group.open`) under a head with its menu (members, lead, who answers, rounds, delete): each member's message under its picture and name, its turn as a line while it works and for a pass, the pause line with Continue (`transcript/GroupMessage.tsx`), and `@` in the composer offering the members by handle (`composer/PeopleMenu.tsx`). "Show work" opens a member's session read-only in the subagent panel. A message sent while the rounds run waits in line, the rounds stop, and then it goes (`state/actions.ts`). A dawg whose ask waits in a group chat (`DawgGroup.asking`) is answered there from its row. Its state is `state/dawg-groups.ts`; its words are `dawgs/group-words.ts`. The mock engine plays group chats by the protocol's rules (`src/mock-engine/dawg-groups.ts`); `e2e/dawgs-groups.spec.ts` runs them dark and light, `e2e/dawgs-groups-real.spec.ts` on the real engine. Milestone 13: a dawg's Activity view (`ActivityView.tsx`, `state/dawg-activity.ts`): its runs (`dawg.runs`, `dawg.run.updated`) by day with the unread ones marked and counted on the tab, the one that shows with its report card and its own transcript read with `session.replay` while it works, its asks answered there by the run's session, and a report marked read (`dawg.markRead`) when the person opens it or it shows while they can see the window; the card gives a grant it offers (`dawg.grant`), undoes a remembered line (milestone 5's undo) and goes on in a new chat with the report quoted, and its figures stand against the dawg's limits; a strip above the chat to a run that waits; "Pause all" (All dawgs, the roster's strip, Settings → Dawgs, the palette); the limits on runs (`Limits.tsx`: the defaults in Settings → Dawgs, a dawg's own in About); mute in a row's menu. Their words are `report-words.ts`. The mock engine runs messages (`src/mock-engine/dawg-runs.ts`), and its team "alone" starts with runs of each kind; `e2e/dawgs-alone.spec.ts` runs it in both themes, a notification with no window included. Milestone 15: a dawg's Jobs view (`JobsView.tsx`, `state/dawg-jobs.ts`): its jobs (`dawg.jobs`, read again on `dawg.jobsChanged` and its runs' `dawg.run.updated`), each with its schedule beside its cron, Next, Last and the mode, Run now (`dawg.job.run`), Pause or Resume and Change the schedule (`dawg.job.update`: a day and a time, or five cron fields for any other schedule, a refusal under the field) and Delete… (`dawg.job.remove`, after a question); the card on which the person makes a job a dawg asks for in a chat (`JobAsk.tsx`, chosen by `request.dawgJob`), its name theirs to change; a job's run called by its job in Activity; "Next: 07:30" on a resting dawg's row (`Dawg.nextJobAt`). Their words are `job-words.ts`. The mock engine keeps jobs (`src/mock-engine/dawg-jobs.ts`; the team "alone" has the mockup's), raises the card when a dawg's chat asks for something every Monday, every morning or every two hours, and runs "Run now" through its runner; `e2e/dawgs-jobs.spec.ts` runs it in both themes. Milestone 18: a job that starts on an event (`DawgJob.trigger`, `DawgJobAsk.trigger`) has its event where the schedule is, on the card and in Jobs (`job-event.tsx`), written out in full; Jobs says whether it watches and why not, and offers no schedule; a run's first message shows what happened apart from the job's prompt (`happened.ts`, `transcript/SentMessage.tsx`). The mock engine's are in `src/mock-engine/dawg-triggers.ts` (the team "alone" gives Biscuit one of each kind); `e2e/dawgs-triggers.spec.ts` and `e2e/dawgs-triggers-real.spec.ts` run them |
| `src/renderer/ui`, `styles`, `lib` | Shared primitives, design tokens, formatting helpers |
| `e2e` | Playwright tests that drive the built app |

## Native modules

`node-pty` is the only one. It ships prebuilt binaries for macOS on arm64 and x64, built against
Node-API, so Electron loads them as they are and its install scripts stay off
(`allowBuilds` in `pnpm-workspace.yaml`). Version 1.1.0 ships its `spawn-helper` without the
executable bit; the terminal service sets it before the first shell starts. A packaged build
keeps it outside the asar archive, with the bit set (see Packaging).

## Packaging

`Dawg Code.app` for macOS, unsigned for now, one app per architecture: Apple silicon (arm64) first,
Intel (x64) best-effort. Run from this folder:

| Command | What it builds |
| --- | --- |
| `corepack pnpm package` | This Mac's architecture |
| `corepack pnpm package:arm64` | Apple silicon |
| `corepack pnpm package:x64` | Intel |
| `corepack pnpm notices` | Only the third-party notices, into `dist/stage/` (what the menu item opens in a checkout) |

Each first checks that the programs it bundles are fetched for that architecture and stops,
naming the command, when one is not (`pnpm fetch-runtime --arch <arch>`,
`pnpm fetch-ripgrep --target darwin-<arch>`, from the repository root). Then it builds with
electron-vite into `dist/stage/out` (never `out/`, which the end-to-end tests use), writes the
third-party notices (`scripts/generate-notices.ts`, which fails on a shipped licence outside
PLAN.md's list), and runs electron-builder with `electron-builder.config.ts`. The results are in
`dist/`: `dawg-code-<version>-<arch>.dmg` and `.zip`, and the app itself in `dist/mac-arm64/` or
`dist/mac/`. `node packaging/package.ts --arch x64 --dir` stops at the app. The version is
`version` in this folder's `package.json`; the bundle id is `APP_ID` in
`electron-builder.config.ts`, and nowhere else.

What is inside `Dawg Code.app/Contents/Resources` (`packaging/bundle.ts` lists it, and checks
every build after packing: each program is there, is built for the architecture and is
executable, and every library `llama-server` loads is beside it):

| Path | What |
| --- | --- |
| `app.asar` | electron-vite's output (main, the engine host with the engine bundled into it, the watchdog, the preload, the page) and node-pty's JavaScript. No other module: everything else is bundled |
| `app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-<arch>/` | node-pty's `pty.node` and `spawn-helper`, loaded and run from disk |
| `runtime/<arch>/` | `llama-server`, the libraries it loads (with their version links) and llama.cpp's licence |
| `bin/darwin-<arch>/` | `rg` and ripgrep's licence files |
| `catalog.json` | The model catalog |
| `THIRD-PARTY-NOTICES.txt` | The licences of everything above, Electron and Chromium; Dawg Code → Third-party notices opens a read-only copy (`src/main/notices.ts`) |

Models are not bundled; they are downloaded on first run. The mock engine is compiled in but
cannot be reached: a packaged app ignores `DAWG_ENGINE=mock`.

`e2e/packaged.spec.ts` tests a built app. It is skipped unless `DAWG_PACKAGED_APP` names one:

```sh
DAWG_PACKAGED_APP="$PWD/dist/mac/Dawg Code.app" corepack pnpm exec playwright test e2e/packaged.spec.ts
```

With a temporary home, data root and temporary folder, and no ripgrep on `PATH`, it checks that
the window opens on the real engine, that Grep finds the bundled `rg` and a command runs in the
sandbox, that a terminal starts through node-pty, that `llama-server` runs from the bundle through
the watchdog as main starts it, that the menu opens the notices, and that nothing is written to
the real home. CI's `package` job packages both architectures on every pull request, runs this
test on each, and keeps the `.dmg` and `.zip` for 7 days.

Signing and notarization run only in the release workflow (`.github/workflows/release.yml`), and
only when its secrets are set (the `release` environment's: CONTRIBUTING.md, "Releasing"):
`node packaging/package.ts --arch <arch> --sign` turns them on
(`packaging/signing.ts`) and stops first if `CSC_LINK`, `CSC_KEY_PASSWORD` or a notarization set
(`APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, or `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`) is missing. The app is signed, notarized and
stapled; the `.dmg` around it is left unsigned, since electron-builder notarizes only the app. Every
other build is unsigned, as
`electron-builder.config.ts` says (`identity: null`, so no build looks for a certificate). Not
yet: auto-update. A build made on the Mac itself opens directly. One
downloaded from the internet (CI's artifacts included) carries the quarantine flag, and
Gatekeeper refuses it ("cannot be opened" or "is damaged"). To open it on your own Mac, after
copying it to Applications, clear the flag:

```sh
xattr -dr com.apple.quarantine "/Applications/Dawg Code.app"
```

or try to open it once, then choose Open Anyway in System Settings → Privacy & Security.

The x64 app on an Apple silicon Mac runs through Rosetta. Main reads
`app.runningUnderARM64Translation` and the model manager then treats the Mac as an Intel one for
local models (`translated` in `src/main/models/manager.ts`): the welcome screen and Settings →
Models say so and link to the releases page for the Apple silicon download.

## Diagnostics

| Where | What |
| --- | --- |
| `src/main/diagnostics/log.ts` | `<data root>/logs/main.log`: main's console (and so the engine host's output) copied line by line, redacted and stamped, rotated at 5 MB with three older files. The console prints as before |
| `src/main/diagnostics/redact.ts` | What a log line loses: keys and tokens by name and by shape (inside other values too), Authorization values, OAuth values, a URL's password, private key blocks, and prompt, tool and file text (replaced by its length). Lines are cut to 8,000 characters before they are searched |
| `src/main/diagnostics/crash.ts` | Electron's crash reporter, uploads off, dumps in `<data root>/crashes`, set before it starts |
| `src/main/diagnostics/export.ts`, `ipc.ts` | Export diagnostics: what a zip holds (listed to the person first), the zip (`ditto`), saved where main's save panel says; Show in Finder only for a zip saved in this run |
| `src/renderer/diagnostics/` | The dialog, opened from Help → Export diagnostics…, the palette and Settings → General; the transcript and crash reports go in only when their boxes, which start off, are ticked |

`e2e/diagnostics.spec.ts` runs the export on the mock engine with the save panel stubbed and a fake crash dump in the data root.

## Conventions

- Everything the renderer shows is derived from protocol events and snapshots; it can be rebuilt
  by replaying a session. Only UI state (selection, layout, drafts, the client-side message queue)
  lives in the renderer alone.
- Each window saves its state to `<data root>/state.json` (`WindowStateSchema` in
  `src/shared/bridge.ts`, debounced in `src/renderer/state/window-state.ts`, and at once when the
  window goes): layout, selection, seen marks, and what the person typed and has not sent, so a
  quit loses none of it. That is each session's draft (with the paths its `@` menu inserted) and
  its queued and held messages, text and mentions. Images are not saved; the message says its
  images were not kept. After a relaunch every saved message is held, with Send now and Remove:
  nothing is sent without the person asking. Entries for sessions that are gone are dropped once
  the engine has listed the sessions. Fields are added with defaults, so older files still load.
- Colours come only from the variables in `src/renderer/styles/tokens.css`. Dark is the default;
  `<html data-theme="light">` switches. Every component is tested in both themes.
- Fonts are the macOS system fonts (SF Pro, SF Mono); nothing is bundled.
- Styles are CSS modules next to their components; shared pieces are in `src/renderer/ui`.
- Relative imports carry their `.ts` / `.tsx` extension.

## Performance

The Phase 3 budgets, and one of our own, are asserted by `e2e/performance.spec.ts` on the mock
engine with a 5,000-item session (`DAWG_MOCK_LONG_SESSION=5000`: prompts, Markdown answers with
code, reasoning, reads, searches, edits with diffs, command output, interrupted turns,
compactions and answered decisions) and a temporary git repository. `PERF_PROFILE_DIR=<dir>`
also writes CPU profiles of the open and the stream there and prints where the time went. On CI
(GitHub's shared macOS runners, which render through a virtual GPU) every time budget gets twice
the room and the spec retries once; the numbers below are the strict ones, for a real Mac.

Measured on the reference laptop for this work, a 2019 Intel MacBook Pro (i7-8557U, 16 GB), with
other work running; ranges are several runs.

| Budget | Before | After | Asserted |
| --- | --- | --- | --- |
| Window visible, from the process starting | 1.05–1.3 s | 0.85–1.04 s | < 2 s (the spec) |
| Open a 5,000-item session: newest items painted | 2.5–8.1 s | 0.28–0.30 s | < 1 s |
| … longest main-thread task while it opens and draws the rest | 1.8–6.4 s | none over 50 ms | < 300 ms |
| … the whole session drawn, in the background | (with the above) | 2.0–2.2 s | < 20 s |
| Scrolling it (3,600 px/s): 95th percentile frame, worst frame | 34–161 ms, 39–243 ms | 18 ms, 19–21 ms | < 25 ms; at most 1 frame in 200 over 100 ms |
| Text streaming into it: 95th percentile frame | 118 ms (about 10 frames a second) | 19–20 ms | < 25 ms |
| … transcript commits per frame, and what a delta makes React visit | 1, all 5,000 items | 1, one group of 25 | 1, at most 2 groups touched |
| A 5,000-line diff (1,000 hunks) in Changes: drawn, longest task | 0.18–0.34 s, up to 168 ms | 0.17–0.18 s, none | < 2 s, < 300 ms |

What changed:

- **The transcript** (`src/renderer/transcript/Transcript.tsx`) draws items in memoised groups of
  25. Each group is a `content-visibility: auto` box, so the browser lays out and paints only
  what is near the screen; a delta re-renders one group and its item. A session opens with its
  newest 30 items, then draws older ones in steps of 50 as React transitions while the window is
  idle. Everything stays in the page (no windowing), so selection across items, VoiceOver's
  reading order, the cards' shortcuts and "Show the card again" work as before. The groups'
  `overflow-clip-margin` keeps shadows and focus rings from being cut at their edges.
- **The reducer** found items by scanning the transcript, so each new item read all the others:
  replaying 5,000 items took 0.42 s and 10,000 took 1.8 s. Lookups now go through an index
  (`src/renderer/state/item-index.ts`): 30 ms and 65 ms.
- **Startup**: run from a checkout, main set the Dock icon from the 1,024 px artwork, which held
  the window back by 0.35–0.6 s; it now uses a 256 px copy. Main logs the time to the window
  showing, from the process starting.
- **The large diff** needed nothing: main diffs with git, Monaco diffs in its worker and folds
  unchanged lines, and a whole-file rewrite of 6,000 lines draws as quickly.

Why the budgets are what they are: GitHub's Apple Silicon runners are two to three times as fast
as this laptop. The opening budget (1 s) is over three times this laptop's figure and still
below what the old transcript took on a faster machine; the 300 ms task limit is a pause a person
notices, far from the multi-second freezes before. The frame budgets allow one late frame in
twenty, at 60 Hz or faster; the old transcript missed them several times over. The diff budgets
guard against a regression that would freeze the window, and the window's 2 s is the spec's.

Not yet done, found on the way: replies to `session.replay` are validated with zod event by event,
about 0.3 s of a 5,000-item open on this laptop (`packages/protocol`), and streamed Markdown is
parsed again in full for every frame of a long answer (`src/renderer/markdown`).
