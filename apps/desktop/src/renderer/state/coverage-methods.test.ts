/**
 * Phase 3's "Done when": every request is reachable from the UI.
 *
 * The table below has one entry per method in the protocol's registry (`METHOD_NAMES`), so a
 * method added to the protocol without one fails here. An entry is either internal (the window
 * sends it on its own, with the reason) or names how a person reaches it:
 * - `wire`: the store actions that send it. Each runs against a real runtime and the fake engine
 *   (the protocol server over a message port), which must receive the method.
 * - `registry`: actions in the command palette and keymap (app/commands/registry.ts). Each runs,
 *   and must call one of the wire actions (or open the palette's own step that does).
 * - `components`: the components whose controls call one of the wire actions. Checked in their
 *   source; the component tests drive the clicks (SidebarContainer.test.tsx, Composer.test.tsx
 *   and ComposerContainer.test.tsx, cards.test.tsx, panes/tasks/tasks.test.tsx, the palette's
 *   tests, NewSessionDialog.test.tsx).
 */
import {
  type CompatItem,
  METHOD_NAMES,
  type MethodName,
  type PermissionResponse,
  type SessionSnapshot,
} from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { availability, commandById, dynamicCommands } from "../app/commands/registry.ts";
import { sessionsStore } from "../app/commands/testing.ts";
import type { CommandContext, PaletteUi } from "../app/commands/types.ts";
import { createFakeBridge, type FakeBridge } from "./__fixtures__/fake-bridge.ts";
import { FAKE_PREVIEW_CHANNEL, FakeEngine } from "./__fixtures__/fake-engine.ts";
import { makeBackgroundTask, makeSubagent, PROJECT } from "./__fixtures__/streams.ts";
import { makeWorkflowRun } from "./__fixtures__/workflows.ts";
import { ABOUT_PAGE, INDEX_PAGE, type MemoryPage, pageText } from "./dawg-memory.ts";
import type { DawgFields, GrantChange } from "./dawgs.ts";
import { type AppStoreApi, createAppStore } from "./store.ts";
import type { AppActions, UiState } from "./types.ts";

/** The renderer's sources as text, by path from here ("../app/SessionArea.tsx"). */
const SOURCES = import.meta.glob<string>(["../**/*.ts", "../**/*.tsx", "!../**/*.test.*"], {
  eager: true,
  query: "?raw",
  import: "default",
});
const ID = "s1";

type ActionName = keyof AppActions;

interface WirePath {
  action: ActionName;
  /** Puts the fake engine in the state the action needs (a running turn, a pending card). */
  setup?: (engine: FakeEngine) => void;
  /** Calls the action on the session `s1`, which is open and selected. */
  call: (actions: AppActions) => Promise<unknown>;
}

interface RegistryPath {
  /** A command id; "model:*" means the first dynamic command whose id starts with "model:". */
  id: string;
  /** The wire action it calls, or the palette step it opens (which calls one, see `components`). */
  calls: ActionName | "palette.rename" | "palette.confirmDelete";
  /** Snapshot fields of the selected session that make the command available. */
  snapshot?: Partial<Omit<SessionSnapshot, "session">>;
  /** UI state that makes it available (a held message). */
  ui?: Partial<UiState>;
}

interface ComponentPath {
  /** Under src/renderer. */
  file: string;
  action: ActionName;
  /** How the file uses it, when not as a call (`actions.<action>(`): a pattern. */
  uses?: string;
}

type Reach =
  | { internal: string }
  /** Phase 6: a method the window has no use for, and why. Others use it. */
  | { notByTheWindow: string }
  | { wire: WirePath[]; registry?: RegistryPath[]; components?: ComponentPath[] };

// --- Engine states the actions need --------------------------------------------------------------

function runningTurn(engine: FakeEngine): void {
  engine.emit(ID, "session.status", { status: "working", waitingOn: null, message: null });
  engine.emit(ID, "turn.started", {
    turnId: "t1",
    prompt: { content: [{ type: "text", text: "Fix the split" }], mentions: [] },
    command: null,
  });
}

function pendingPermission(engine: FakeEngine): void {
  runningTurn(engine);
  engine.emit(ID, "permission.requested", {
    turnId: "t1",
    request: {
      requestId: "p1",
      toolCallId: "c1",
      toolName: "Bash",
      input: { command: "uv run pytest -q" },
      title: "Run a shell command",
      reason: "No rule allows this command",
      suggestions: [],
    },
  });
  engine.emit(ID, "session.status", { status: "waiting", waitingOn: "permission", message: null });
}

function pendingQuestion(engine: FakeEngine): void {
  runningTurn(engine);
  engine.emit(ID, "question.asked", {
    turnId: "t1",
    requestId: "q1",
    toolCallId: "c1",
    questions: [{ question: "Which file?", options: [{ label: "a.py" }], multiSelect: false }],
  });
  engine.emit(ID, "session.status", { status: "waiting", waitingOn: "question", message: null });
}

function pendingPlan(engine: FakeEngine): void {
  runningTurn(engine);
  engine.emit(ID, "plan.proposed", {
    turnId: "t1",
    requestId: "r1",
    toolCallId: "c1",
    plan: "# Plan",
    planPath: null,
    modeBeforePlan: "default",
  });
  engine.emit(ID, "session.status", { status: "waiting", waitingOn: "plan", message: null });
}

function pendingElicitation(engine: FakeEngine): void {
  runningTurn(engine);
  engine.emit(ID, "elicitation.requested", {
    turnId: "t1",
    requestId: "e1",
    toolCallId: "c1",
    server: "tracker",
    message: "Which project?",
    mode: "form",
    fields: [
      {
        name: "project",
        type: "string",
        title: null,
        description: null,
        required: true,
        format: null,
        minLength: null,
        maxLength: null,
        default: null,
      },
    ],
    url: null,
  });
  engine.emit(ID, "session.status", {
    status: "waiting",
    waitingOn: "elicitation",
    message: null,
  });
}

/** A turn that has ended: the session has a checkpoint to rewind to. */
function turnDone(engine: FakeEngine): void {
  runningTurn(engine);
  engine.emit(ID, "turn.finished", {
    turnId: "t1",
    stopReason: "completed",
    finalText: "Done.",
    error: null,
    durationMs: 100,
  });
  engine.emit(ID, "session.status", { status: "idle", waitingOn: null, message: null });
}

// Phase 6: the Dawgs tab.
const REX = "d-rex00000";
/** A PNG's first bytes: all the mock engine looks at. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAE=";

/** The mockup's team of five. */
function team(engine: FakeEngine): void {
  engine.startWithTeam("five");
}

/** Milestone 8: the team, and a group chat of three of them. */
const RELEASE = "g-00000001";
function withRelease(engine: FakeEngine): void {
  team(engine);
  engine.addGroup({ id: RELEASE, members: [REX, "d-scout000", "d-biscuit0"] });
}

function pausedRelease(engine: FakeEngine): void {
  team(engine);
  const pause = { limit: "rounds" as const, count: 3 };
  engine.addGroup({
    id: RELEASE,
    members: [REX, "d-scout000", "d-biscuit0"],
    state: "paused",
    pause,
  });
}

/** Milestone 8: "New group chat", filled in and started. */
async function makeRelease(actions: AppActions): Promise<void> {
  actions.newGroup();
  actions.changeNewGroup({ name: "Release 0.9" });
  for (const id of [REX, "d-scout000", "d-biscuit0"]) actions.pickGroupMember(id);
  await actions.makeGroup();
}

/** Milestone 8: a group chat's row clicked; its page opens its conversation. */
async function openRelease(actions: AppActions): Promise<void> {
  await vi.waitFor(() =>
    expect(currentStore?.getState().dawgs.groups.groups[RELEASE]).toBeDefined(),
  );
  actions.openGroup(RELEASE);
}

/** A dawg made from a starting role, with a picture of the person's own when one is given. */
async function makeHazel(
  actions: AppActions,
  picture?: { kind: "chosen"; image: string },
): Promise<void> {
  await actions.newDawg({ kind: "startingRole", id: "planner" });
  if (picture !== undefined) actions.changeNewDawg({ picture });
  await actions.makeDawg();
}

/** Milestone 13: Rex's Activity, with the report it has to read opened. */
async function openReport(actions: AppActions): Promise<void> {
  const store = currentStore;
  if (!store) throw new Error("no harness");
  actions.openDawg(REX, "activity");
  await vi.waitFor(() => expect(store.getState().dawgs.runs[REX]).toBeDefined());
  actions.openRun(REX, "r-000000000001");
}

/** Milestone 17: a copy of the folder the person chose, made on their yes. */
async function makeCopy(actions: AppActions): Promise<void> {
  await actions.chooseDawgRepository(REX);
  await actions.makeDawgCopy(REX);
}

/** Milestone 17: one file's changes on the branch Rex's copy of Tally shows. */
async function openChange(actions: AppActions): Promise<void> {
  await actions.readDawgWorkspace(REX);
  await actions.toggleDawgChange(REX, "tally", "src/tally/import/csv.py");
}

/** Milestone 17: the branch Rex's copy of Tally shows, brought in as it was shown. */
async function bringBranch(actions: AppActions): Promise<void> {
  await actions.readDawgWorkspace(REX);
  actions.askBringDawgBranch(REX, "tally");
  await actions.bringDawgBranch(REX);
}

/** Milestone 5: Rex's Memory view, turned to a page. */
async function openPage(actions: AppActions, page: MemoryPage): Promise<void> {
  actions.openDawg(REX, "memory");
  actions.openMemoryPage(REX, page);
}

/** Milestone 5: a topic file of Rex's, once the listing is in. */
async function openReleaseNotes(actions: AppActions): Promise<void> {
  const store = currentStore;
  if (!store) throw new Error("no harness");
  actions.openDawg(REX, "memory");
  await vi.waitFor(() => expect(store.getState().dawgs.memory.dawgs[REX]?.listing).not.toBeNull());
  actions.openMemoryPage(REX, { kind: "note", name: "release-notes.md" });
}

/** Milestone 5: a page of Rex's Memory view, read, edited and saved. */
async function saveNotes(actions: AppActions, page: MemoryPage): Promise<void> {
  const store = currentStore;
  if (!store) throw new Error("no harness");
  await openPage(actions, page);
  await vi.waitFor(() => expect(pageText(store.getState().dawgs.memory, REX, page)).toBeDefined());
  actions.editMemory(REX);
  actions.changeMemoryDraft(REX, "- You ship on Thursdays now.\n");
  await actions.saveMemory(REX);
}

/** Milestone 5: the newest of Rex's changes, undone from the rail. */
async function undoLatest(actions: AppActions): Promise<void> {
  const store = currentStore;
  if (!store) throw new Error("no harness");
  actions.openDawg(REX, "memory");
  await vi.waitFor(() => expect(store.getState().dawgs.memory.dawgs[REX]?.listing).not.toBeNull());
  const [latest] = store.getState().dawgs.memory.dawgs[REX]?.listing?.changes ?? [];
  if (latest === undefined) throw new Error("Rex has no changes");
  expect(await actions.undoDawgMemory(REX, latest.id, latest.undone)).toBeNull();
}

/** About's grants, read, changed and saved. */
async function saveGrant(actions: AppActions, change: GrantChange): Promise<void> {
  const store = currentStore;
  if (!store) throw new Error("no harness");
  actions.openDawg(REX, "about");
  await vi.waitFor(() => expect(store.getState().dawgs.details[REX]?.grants).toBeTruthy());
  actions.editDawgGrant(REX, change);
  await actions.saveDawg(REX);
}

/** About, read, changed and saved. */
async function saveAbout(actions: AppActions, change: Partial<DawgFields>): Promise<void> {
  const store = currentStore;
  if (!store) throw new Error("no harness");
  actions.openDawg(REX, "about");
  await vi.waitFor(() => expect(store.getState().dawgs.details[REX]).toBeDefined());
  actions.editDawg(REX, change);
  await actions.saveDawg(REX);
}

function runningCommand(engine: FakeEngine): void {
  engine.emit(ID, "background.updated", { task: makeBackgroundTask("bash-1") });
  engine.backgroundOutput(ID, "bash-1", "listening on :3000\n");
}

function runningAgent(engine: FakeEngine): void {
  engine.emit(ID, "subagent.updated", { agent: makeSubagent("agent-1", { background: true }) });
}

/** Round 7: a workflow run whose agents still work. */
function runningWorkflow(engine: FakeEngine): void {
  engine.emit(ID, "workflow.updated", { run: makeWorkflowRun() });
}

/** Round 8: a workflow run the person paused. */
function pausedWorkflow(engine: FakeEngine): void {
  engine.emit(ID, "workflow.updated", { run: makeWorkflowRun("wf-1a2b3c4d", { paused: true }) });
}

/** Round 6: a loop the session runs every 5 minutes. */
function scheduledLoop(engine: FakeEngine): void {
  engine.emit(ID, "schedules.updated", {
    tasks: [
      {
        id: "a1b2c3d4",
        cron: "*/5 * * * *",
        humanSchedule: "every 5 minutes",
        prompt: "check the deploy",
        recurring: true,
        loop: "fixed",
        createdAt: 0,
        nextFireAt: 300_000,
        lastFiredAt: null,
        fireCount: 0,
        expiresAt: 30 * 86_400_000,
        reason: null,
      },
    ],
    active: true,
    inactiveReason: null,
  });
}

/** Round 6: the session's pull request, with a failing GitHub Actions job. */
function failingCheck(engine: FakeEngine): void {
  engine.emit(ID, "pullRequest.updated", {
    status: {
      branch: "fix-split",
      repo: { host: "github.com", owner: "me", name: "tally" },
      pullRequest: {
        number: 12,
        title: "Fix the split",
        url: "https://github.com/me/tally/pull/12",
        state: "open",
        reviewDecision: null,
        headBranch: "fix-split",
        baseBranch: "main",
        checks: [
          {
            id: "job:456",
            name: "test",
            workflow: "CI",
            status: "failing",
            url: "https://github.com/me/tally/actions/runs/123/job/456",
            logAvailable: true,
          },
        ],
      },
      problem: null,
      checkedAt: 1,
      checking: false,
    },
  });
}

/** Round 5: a background agent that has finished. */
function finishedAgent(engine: FakeEngine): void {
  engine.emit(ID, "subagent.updated", {
    agent: makeSubagent("agent-1", { background: true, status: "completed" }),
  });
}

/** Round 5: a session that runs in a worktree of the project. */
function worktreeSession(engine: FakeEngine): void {
  engine.addSession("wt", { cwd: `${PROJECT}/.dawg/worktrees/split-cents`, projectDir: PROJECT });
}

/** The project has a hook from its Claude Code settings waiting for the person's consent. */
function codeWaiting(engine: FakeEngine): void {
  const item: CompatItem = {
    kind: "hook",
    name: "PreToolUse on Bash: ./scripts/check-command.sh",
    source: { path: `${PROJECT}/.claude/settings.json`, origin: "claude", scope: "project" },
    status: "needs-approval",
    notes: ["Runs a command from the project's files."],
  };
  engine.overrides["project.inspect"] = (params) => ({
    projectDir: params.projectDir,
    items: [item],
    approval: { hash: "sha256:9f2c", approved: false, items: [item] },
  });
}

const ALLOW_ONCE: PermissionResponse = { behavior: "allow", scope: "once" };
const WORKING = { activeTurnId: "t1" };

// --- The table ---------------------------------------------------------------------------------

const REACH: Record<MethodName, Reach> = {
  initialize: {
    internal: "The connection sends it first on every engine port: at start and after a restart.",
  },
  "session.list": {
    internal: "The connection lists every stored session at each connect to fill the sidebar.",
  },
  // Round 9: the window answers each preview tool request on its channel (preview-agent.ts).
  "preview.respond": {
    internal:
      "The connection answers every preview.requested on its own channel with what the session's page did.",
  },
  "project.inspect": {
    // The trust dialog asks on its own when a project's session is first shown, and when the
    // person asks to review the project's code. Settings → Project setup shows the whole report
    // (and the first-open notice links there).
    wire: [
      { action: "reviewProjectCode", call: async (a) => a.reviewProjectCode(PROJECT) },
      { action: "inspectProject", call: (a) => a.inspectProject(PROJECT) },
    ],
    components: [
      { file: "app/SessionArea.tsx", action: "reviewProjectCode" },
      { file: "settings/SettingsContainer.tsx", action: "reviewProjectCode" },
      { file: "settings/ProjectSetupPageContainer.tsx", action: "inspectProject" },
    ],
  },
  "project.trust": {
    wire: [
      {
        action: "answerTrustReview",
        setup: codeWaiting,
        call: (a) => approveFromDialog(a),
      },
    ],
    components: [{ file: "trust/TrustDialog.tsx", action: "answerTrustReview" }],
  },
  // Round 9: a failed language server's Restart on Settings → Project setup.
  "lsp.restart": {
    wire: [
      {
        action: "restartLanguageServer",
        call: (a) => a.restartLanguageServer(PROJECT, "gopls"),
      },
    ],
    components: [
      { file: "settings/ProjectSetupPageContainer.tsx", action: "restartLanguageServer" },
    ],
  },
  "autoMode.inspect": {
    wire: [{ action: "inspectAutoMode", call: (a) => a.inspectAutoMode(PROJECT) }],
    // Settings → Permissions shows auto mode's rules for the project the person picks (round 8).
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "inspectAutoMode",
        uses: "inspectAutoMode=\\{actions\\.inspectAutoMode\\}",
      },
    ],
  },
  "autoMode.critique": {
    wire: [{ action: "critiqueAutoMode", call: (a) => a.critiqueAutoMode() }],
    // "Review my rules" under auto mode's rules on Settings → Permissions (round 8).
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "critiqueAutoMode",
        uses: "critiqueAutoMode=\\{actions\\.critiqueAutoMode\\}",
      },
    ],
  },
  "hooks.list": {
    wire: [{ action: "listHooks", call: (a) => a.listHooks(PROJECT) }],
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "listHooks",
        uses: "listHooks=\\{actions\\.listHooks\\}",
      },
    ],
  },
  "project.skills": {
    wire: [{ action: "listSkills", call: (a) => a.listSkills(PROJECT) }],
    // Settings → Skills and commands lists them for the project the person picks.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "listSkills",
        uses: "listSkills=\\{actions\\.listSkills\\}",
      },
    ],
  },
  "project.subagents": {
    wire: [{ action: "listSubagents", call: (a) => a.listSubagents(PROJECT) }],
    // Settings → Subagents lists them for the project the person picks.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "listSubagents",
        uses: "listSubagents=\\{actions\\.listSubagents\\}",
      },
    ],
  },
  "subagent.create": {
    wire: [
      {
        action: "createSubagent",
        call: (a) =>
          a.createSubagent({
            projectDir: PROJECT,
            scope: "user",
            name: "code-reviewer",
            description: "Reviews code",
            prompt: "You review code.",
            tools: null,
            memory: null,
          }),
      },
    ],
    // Settings → Subagents' "New subagent" form writes the file.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "createSubagent",
        uses: "createSubagent=\\{actions\\.createSubagent\\}",
      },
    ],
  },
  "hooks.setEnabled": {
    wire: [{ action: "setHookEnabled", call: (a) => a.setHookEnabled(PROJECT, "hook:1", false) }],
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "setHookEnabled",
        uses: "setHookEnabled=\\{actions\\.setHookEnabled\\}",
      },
    ],
  },
  "mcp.list": {
    wire: [{ action: "listMcpServers", call: (a) => a.listMcpServers(PROJECT) }],
    // Settings → MCP servers lists them for the project the person picks.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "listMcpServers",
        uses: "listMcpServers=\\{actions\\.listMcpServers\\}",
      },
    ],
  },
  "mcp.restart": {
    wire: [{ action: "restartMcpServer", call: (a) => a.restartMcpServer(PROJECT, "github") }],
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "restartMcpServer",
        uses: "restartMcpServer=\\{actions\\.restartMcpServer\\}",
      },
    ],
  },
  "mcp.setEnabled": {
    wire: [
      {
        action: "setMcpServerEnabled",
        call: (a) => a.setMcpServerEnabled(PROJECT, "github", false),
      },
    ],
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "setMcpServerEnabled",
        uses: "setMcpServerEnabled=\\{actions\\.setMcpServerEnabled\\}",
      },
    ],
  },
  "mcp.importPreview": {
    wire: [{ action: "previewMcpImport", call: (a) => a.previewMcpImport() }],
    // "Import…" on Settings → MCP servers shows what would be copied first.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "previewMcpImport",
        uses: "previewMcpImport=\\{actions\\.previewMcpImport\\}",
      },
    ],
  },
  "mcp.import": {
    wire: [{ action: "importMcpServers", call: (a) => a.importMcpServers("sha256:1a2b") }],
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "importMcpServers",
        uses: "importMcpServers=\\{actions\\.importMcpServers\\}",
      },
    ],
  },
  "mcp.signIn": {
    wire: [{ action: "signInMcpServer", call: (a) => a.signInMcpServer(PROJECT, "linear") }],
    // "Sign in" on Settings → MCP servers; the page opens the address it gets in the browser.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "signInMcpServer",
        uses: "signInMcpServer=\\{actions\\.signInMcpServer\\}",
      },
    ],
  },
  "mcp.signOut": {
    wire: [{ action: "signOutMcpServer", call: (a) => a.signOutMcpServer(PROJECT, "linear") }],
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "signOutMcpServer",
        uses: "signOutMcpServer=\\{actions\\.signOutMcpServer\\}",
      },
    ],
  },
  "mcp.cancelSignIn": {
    wire: [{ action: "cancelMcpSignIn", call: (a) => a.cancelMcpSignIn(PROJECT, "linear") }],
    // Cancel beside "Signing in…".
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "cancelMcpSignIn",
        uses: "cancelMcpSignIn=\\{actions\\.cancelMcpSignIn\\}",
      },
    ],
  },
  "memory.importPreview": {
    wire: [{ action: "previewMemoryImport", call: (a) => a.previewMemoryImport(PROJECT) }],
    // "Import…" on Claude Code's memory in Settings → Project setup (and `/memory import`, which
    // opens it there) shows what would be copied first.
    components: [{ file: "settings/ProjectSetupPageContainer.tsx", action: "previewMemoryImport" }],
  },
  "memory.import": {
    wire: [{ action: "importMemory", call: (a) => a.importMemory(PROJECT, "mem-1a2b") }],
    components: [{ file: "settings/ProjectSetupPageContainer.tsx", action: "importMemory" }],
  },
  "outputStyles.list": {
    wire: [{ action: "listOutputStyles", call: (a) => a.listOutputStyles(PROJECT) }],
    // Settings → General → Output style lists them for the project the person picks (round 5).
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "listOutputStyles",
        uses: "listOutputStyles=\\{actions\\.listOutputStyles\\}",
      },
    ],
  },
  "outputStyles.select": {
    wire: [
      { action: "selectOutputStyle", call: (a) => a.selectOutputStyle(PROJECT, "Explanatory") },
    ],
    // The picker saves the choice as soon as the person makes it (round 5).
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "selectOutputStyle",
        uses: "selectOutputStyle=\\{actions\\.selectOutputStyle\\}",
      },
    ],
  },
  "plugins.list": {
    wire: [{ action: "listPlugins", call: (a) => a.listPlugins(PROJECT) }],
    // Settings → Plugins lists them for the project the person picks (round 5).
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "listPlugins",
        uses: "listPlugins=\\{actions\\.listPlugins\\}",
      },
    ],
  },
  "plugins.preview": {
    wire: [{ action: "previewPlugin", call: (a) => a.previewPlugin(PROJECT, "./formatter") }],
    // Preview on Settings → Plugins, an offer's Preview… and a marketplace entry's Install…
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "previewPlugin",
        uses: "previewPlugin=\\{actions\\.previewPlugin\\}",
      },
    ],
  },
  "plugins.install": {
    wire: [{ action: "installPlugin", call: (a) => a.installPlugin(PROJECT, "preview-1", "user") }],
    // Install in the preview, once the person has seen what it holds.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "installPlugin",
        uses: "installPlugin=\\{actions\\.installPlugin\\}",
      },
    ],
  },
  "plugins.update": {
    wire: [{ action: "updatePlugin", call: (a) => a.updatePlugin(PROJECT, "formatter@acme") }],
    // Update on an installed plugin.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "updatePlugin",
        uses: "updatePlugin=\\{actions\\.updatePlugin\\}",
      },
    ],
  },
  "plugins.remove": {
    wire: [{ action: "removePlugin", call: (a) => a.removePlugin(PROJECT, "formatter@acme") }],
    // Remove… on an installed plugin, after a confirmation.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "removePlugin",
        uses: "removePlugin=\\{actions\\.removePlugin\\}",
      },
    ],
  },
  "plugins.setEnabled": {
    wire: [
      {
        action: "setPluginEnabled",
        call: (a) => a.setPluginEnabled(PROJECT, "formatter@acme", false),
      },
    ],
    // The switch on an installed plugin.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "setPluginEnabled",
        uses: "setPluginEnabled=\\{actions\\.setPluginEnabled\\}",
      },
    ],
  },
  "plugins.approve": {
    wire: [
      {
        action: "approvePlugin",
        call: (a) => a.approvePlugin(PROJECT, "formatter@acme", "sha256:abc"),
      },
    ],
    // Review and approve… on a plugin whose code waits.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "approvePlugin",
        uses: "approvePlugin=\\{actions\\.approvePlugin\\}",
      },
    ],
  },
  "plugins.marketplaceAdd": {
    wire: [{ action: "addMarketplace", call: (a) => a.addMarketplace(PROJECT, "acme/plugins") }],
    // Add under Marketplaces, and Add… on a marketplace a project's settings ask for.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "addMarketplace",
        uses: "addMarketplace=\\{actions\\.addMarketplace\\}",
      },
    ],
  },
  "plugins.marketplaceUpdate": {
    wire: [{ action: "updateMarketplace", call: (a) => a.updateMarketplace(null) }],
    // Update on a marketplace, and Update all.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "updateMarketplace",
        uses: "updateMarketplace=\\{actions\\.updateMarketplace\\}",
      },
    ],
  },
  "plugins.marketplaceRemove": {
    wire: [{ action: "removeMarketplace", call: (a) => a.removeMarketplace("acme") }],
    // Remove… on a marketplace, after a confirmation.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "removeMarketplace",
        uses: "removeMarketplace=\\{actions\\.removeMarketplace\\}",
      },
    ],
  },
  "plugins.marketplaceBrowse": {
    wire: [{ action: "browseMarketplace", call: (a) => a.browseMarketplace(PROJECT, "acme") }],
    // Browse a marketplace's plugins.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "browseMarketplace",
        uses: "browseMarketplace=\\{actions\\.browseMarketplace\\}",
      },
    ],
  },
  "plugins.config": {
    wire: [{ action: "pluginConfig", call: (a) => a.pluginConfig(PROJECT, "acme@tools") }],
    // Round 9: Values… on a plugin, and turning on one that still needs values.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "pluginConfig",
        uses: "pluginConfig=\\{actions\\.pluginConfig\\}",
      },
    ],
  },
  "plugins.configure": {
    wire: [
      {
        action: "configurePlugin",
        call: (a) => a.configurePlugin(PROJECT, "acme@tools", { values: { region: "eu" } }),
      },
    ],
    // Round 9: Save in the values dialog.
    components: [
      {
        file: "settings/SettingsContainer.tsx",
        action: "configurePlugin",
        uses: "configurePlugin=\\{actions\\.configurePlugin\\}",
      },
    ],
  },
  "mcp.session": {
    wire: [{ action: "mcpOffer", call: (a) => a.mcpOffer(ID) }],
    // The composer's @ menu offers the session's resources, its / menu the servers' prompts.
    components: [{ file: "composer/ComposerContainer.tsx", action: "mcpOffer" }],
  },
  "session.replay": {
    internal:
      "Opening a session replays its history into the transcript, and a reconnect catches up from the high-water mark.",
  },
  "session.create": {
    wire: [
      {
        action: "newSession",
        call: (a) => a.newSession({ projectDir: PROJECT, worktree: false }),
      },
      { action: "answerNewSessionOffer", call: (a) => newSessionFromDialog(a) },
    ],
    registry: [
      { id: "session.new", calls: "newSession" },
      { id: "session.new-worktree", calls: "newSession" },
      { id: "session.new-in-folder", calls: "newSession" },
    ],
    components: [
      { file: "sidebar/SidebarContainer.tsx", action: "newSession" },
      { file: "app/MainWindow.tsx", action: "newSession" },
      { file: "app/NewSessionDialog.tsx", action: "answerNewSessionOffer" },
    ],
  },
  "session.resume": {
    wire: [
      {
        action: "selectSession",
        setup: (engine) => engine.addSession("stored", { lastActivityAt: 0 }),
        call: async (a) => a.selectSession("stored"),
      },
    ],
    registry: [
      { id: "session.next", calls: "selectSession" },
      { id: "session.previous", calls: "selectSession" },
    ],
    components: [
      { file: "sidebar/SidebarContainer.tsx", action: "selectSession" },
      { file: "app/palette/CommandPalette.tsx", action: "selectSession" },
    ],
  },
  "session.fork": {
    wire: [{ action: "forkSession", call: (a) => a.forkSession(ID) }],
    registry: [{ id: "session.fork", calls: "forkSession" }],
    components: [{ file: "sidebar/SidebarContainer.tsx", action: "forkSession" }],
  },
  "session.rename": {
    wire: [{ action: "renameSession", call: (a) => a.renameSession(ID, "Split evenly") }],
    // The palette asks for the new title, then CommandPalette.tsx renames.
    registry: [{ id: "session.rename", calls: "palette.rename" }],
    components: [
      { file: "sidebar/SidebarContainer.tsx", action: "renameSession" },
      { file: "app/palette/CommandPalette.tsx", action: "renameSession" },
    ],
  },
  "session.archive": {
    wire: [{ action: "archiveSession", call: (a) => a.archiveSession(ID) }],
    registry: [{ id: "session.archive", calls: "archiveSession" }],
    components: [{ file: "sidebar/SidebarContainer.tsx", action: "archiveSession" }],
  },
  "session.delete": {
    wire: [{ action: "deleteSession", call: (a) => a.deleteSession(ID) }],
    // The palette asks first, then CommandPalette.tsx deletes.
    registry: [{ id: "session.delete", calls: "palette.confirmDelete" }],
    components: [
      { file: "sidebar/SidebarContainer.tsx", action: "deleteSession" },
      { file: "app/palette/CommandPalette.tsx", action: "deleteSession" },
    ],
  },
  "session.prompt": {
    wire: [
      { action: "submit", call: (a) => a.submit(ID, "Fix the failing split test") },
      {
        action: "sendQueuedNow",
        call: async (a) => {
          // A message held after a stop, sent with "Send now".
          await sendHeldNow(a);
        },
      },
    ],
    registry: [
      {
        id: "session.send-held",
        calls: "sendQueuedNow",
        ui: { queues: { fix: [{ id: "q1", text: "Then update the changelog", state: "held" }] } },
      },
    ],
    components: [
      { file: "composer/ComposerContainer.tsx", action: "submit" },
      { file: "composer/ComposerContainer.tsx", action: "sendQueuedNow" },
      // Comments on changes go to the agent as one message.
      { file: "panes/changes/index.tsx", action: "submit" },
    ],
  },
  "session.interrupt": {
    wire: [{ action: "interrupt", setup: runningTurn, call: (a) => a.interrupt(ID) }],
    registry: [{ id: "session.stop", calls: "interrupt", snapshot: WORKING }],
    components: [{ file: "composer/ComposerContainer.tsx", action: "interrupt" }],
  },
  "session.setMode": {
    wire: [
      { action: "setMode", call: (a) => a.setMode(ID, "plan") },
      { action: "cycleMode", call: (a) => a.cycleMode(ID) },
    ],
    registry: [
      { id: "mode.cycle", calls: "cycleMode" },
      { id: "mode.plan", calls: "setMode" },
    ],
    components: [
      { file: "composer/ComposerContainer.tsx", action: "setMode" },
      { file: "composer/ComposerContainer.tsx", action: "cycleMode" },
    ],
  },
  "session.setModel": {
    wire: [{ action: "setModel", call: (a) => a.setModel(ID, "another-model") }],
    registry: [{ id: "model:*", calls: "setModel" }],
    components: [{ file: "composer/ComposerContainer.tsx", action: "setModel" }],
  },
  "session.setEffort": {
    wire: [{ action: "setEffort", call: (a) => a.setEffort(ID, "high") }],
    registry: [{ id: "effort:*", calls: "setEffort" }],
    components: [{ file: "composer/ComposerContainer.tsx", action: "setEffort" }],
  },
  "session.command": {
    wire: [
      { action: "compact", call: (a) => a.compact(ID) },
      // "/help" typed in the composer: a command the session offers.
      { action: "submit", call: (a) => a.submit(ID, "/help") },
    ],
    registry: [{ id: "session.compact", calls: "compact" }],
    components: [
      { file: "composer/ComposerContainer.tsx", action: "compact" },
      { file: "composer/ComposerContainer.tsx", action: "submit" },
    ],
  },
  "session.checkpoints": {
    // The rewind dialog lists them: Esc twice in the composer, `/rewind`, or the palette.
    wire: [{ action: "openRewind", setup: turnDone, call: (a) => a.openRewind(ID) }],
    registry: [{ id: "session.rewind", calls: "openRewind" }],
    components: [{ file: "composer/ComposerContainer.tsx", action: "openRewind" }],
  },
  "session.rewind": {
    wire: [{ action: "rewind", setup: turnDone, call: (a) => rewindFromDialog(a) }],
    // The dialog's actions: restore files and conversation, conversation, files, summarise.
    components: [{ file: "rewind/RewindDialog.tsx", action: "rewind" }],
  },
  "background.output": {
    wire: [
      {
        action: "readBackgroundOutput",
        setup: runningCommand,
        call: (a) => a.readBackgroundOutput(ID, "bash-1", 0),
      },
    ],
    // The pane hands the action to each command's row, which reads as the person opens it.
    components: [
      {
        file: "panes/tasks/index.tsx",
        action: "readBackgroundOutput",
        uses: "read=\\{actions\\.readBackgroundOutput\\}",
      },
    ],
  },
  "background.stop": {
    wire: [
      {
        action: "stopBackground",
        setup: runningCommand,
        call: (a) => a.stopBackground(ID, "bash-1"),
      },
    ],
    components: [{ file: "panes/tasks/index.tsx", action: "stopBackground" }],
  },
  // Round 6: Cancel on a scheduled prompt's or loop's row in the Tasks pane.
  // Round 6: the header's pull request and checks (pull-request/PullRequestStatus.tsx).
  "pullRequest.watch": {
    wire: [{ action: "watchPullRequest", call: async (a) => a.watchPullRequest(ID, true) }],
    components: [{ file: "pull-request/PullRequestStatus.tsx", action: "watchPullRequest" }],
  },
  "pullRequest.status": {
    wire: [{ action: "refreshPullRequest", call: (a) => a.refreshPullRequest(ID) }],
    components: [{ file: "pull-request/PullRequestStatus.tsx", action: "refreshPullRequest" }],
  },
  "pullRequest.failedLog": {
    wire: [
      {
        action: "attachCheckLog",
        setup: failingCheck,
        call: (a) => a.attachCheckLog(ID, "job:456"),
      },
    ],
    components: [{ file: "pull-request/PullRequestStatus.tsx", action: "attachCheckLog" }],
  },
  "schedules.cancel": {
    wire: [
      {
        action: "cancelSchedule",
        setup: scheduledLoop,
        call: (a) => a.cancelSchedule(ID, "a1b2c3d4"),
      },
    ],
    components: [{ file: "panes/tasks/index.tsx", action: "cancelSchedule" }],
  },
  // Review (round 8): the composer holds the session's own turns while it has a draft.
  "schedules.hold": {
    wire: [
      {
        action: "holdScheduledTurns",
        call: (a) => a.holdScheduledTurns(ID, true),
      },
    ],
    components: [{ file: "composer/ComposerContainer.tsx", action: "holdScheduledTurns" }],
  },
  // Round 7: Stop on a workflow run's row in the Tasks pane.
  "workflow.cancel": {
    wire: [
      {
        action: "cancelWorkflow",
        setup: runningWorkflow,
        call: (a) => a.cancelWorkflow(ID, "wf-1a2b3c4d"),
      },
    ],
    components: [{ file: "panes/tasks/index.tsx", action: "cancelWorkflow" }],
  },
  // Round 8: Pause, Resume, an agent's Restart and Save on a workflow run's row.
  "workflow.pause": {
    wire: [
      {
        action: "pauseWorkflow",
        setup: runningWorkflow,
        call: (a) => a.pauseWorkflow(ID, "wf-1a2b3c4d"),
      },
    ],
    components: [{ file: "panes/tasks/index.tsx", action: "pauseWorkflow" }],
  },
  "workflow.resume": {
    wire: [
      {
        action: "resumeWorkflow",
        setup: pausedWorkflow,
        call: (a) => a.resumeWorkflow(ID, "wf-1a2b3c4d"),
      },
    ],
    components: [{ file: "panes/tasks/index.tsx", action: "resumeWorkflow" }],
  },
  "workflow.restartAgent": {
    wire: [
      {
        action: "restartWorkflowAgent",
        setup: runningWorkflow,
        call: (a) => a.restartWorkflowAgent(ID, "wf-1a2b3c4d", 2),
      },
    ],
    components: [{ file: "panes/tasks/index.tsx", action: "restartWorkflowAgent" }],
  },
  "workflow.save": {
    wire: [
      {
        action: "saveWorkflow",
        setup: runningWorkflow,
        call: (a) => a.saveWorkflow(ID, "wf-1a2b3c4d", { name: "triage", location: "project" }),
      },
    ],
    components: [{ file: "panes/tasks/index.tsx", action: "saveWorkflow" }],
  },
  "subagent.stop": {
    wire: [
      {
        action: "stopSubagent",
        setup: runningAgent,
        call: (a) => a.stopSubagent(ID, "agent-1"),
      },
    ],
    // A background agent's row in the Tasks pane has Stop.
    components: [{ file: "panes/tasks/index.tsx", action: "stopSubagent" }],
  },
  // Round 5: the person's message to an agent whose turn is over, from its transcript.
  "subagent.send": {
    wire: [
      {
        action: "sendToSubagent",
        setup: finishedAgent,
        call: (a) => a.sendToSubagent(ID, "agent-1", "Check the tests too"),
      },
    ],
    // The message field under a finished or stopped agent's transcript (SubagentPanel).
    components: [{ file: "app/SessionArea.tsx", action: "sendToSubagent" }],
  },
  // Round 5: a project's WorktreeCreate hooks make a new session's worktree in place of git.
  "worktreeHooks.create": {
    wire: [
      {
        action: "newSession",
        call: (a) =>
          a.newSession({ projectDir: PROJECT, worktree: { name: "split-cents", base: "main" } }),
      },
      { action: "answerNewSessionOffer", call: (a) => worktreeFromDialog(a) },
    ],
    registry: [{ id: "session.new-worktree", calls: "newSession" }],
    components: [{ file: "app/NewSessionDialog.tsx", action: "answerNewSessionOffer" }],
  },
  // Round 5: and their WorktreeRemove hooks remove one they made, when its session goes.
  "worktreeHooks.remove": {
    wire: [
      {
        action: "archiveSession",
        setup: worktreeSession,
        call: (a) => a.archiveSession("wt"),
      },
    ],
    registry: [{ id: "session.archive", calls: "archiveSession" }],
    components: [{ file: "sidebar/SidebarContainer.tsx", action: "archiveSession" }],
  },
  "permission.respond": {
    wire: [
      {
        action: "respondPermission",
        setup: pendingPermission,
        call: (a) => a.respondPermission(ID, "p1", ALLOW_ONCE),
      },
      // Text sent while the card is open denies the command with that note.
      { action: "submit", setup: pendingPermission, call: (a) => a.submit(ID, "Use make") },
    ],
    components: [
      { file: "app/SessionArea.tsx", action: "respondPermission" },
      { file: "composer/ComposerContainer.tsx", action: "submit" },
    ],
  },
  "question.respond": {
    wire: [
      {
        action: "respondQuestion",
        setup: pendingQuestion,
        call: (a) =>
          a.respondQuestion(ID, "q1", {
            outcome: "answered",
            answers: [{ question: "Which file?", selected: ["a.py"] }],
          }),
      },
      { action: "submit", setup: pendingQuestion, call: (a) => a.submit(ID, "b.py") },
    ],
    components: [
      { file: "app/SessionArea.tsx", action: "respondQuestion" },
      { file: "composer/ComposerContainer.tsx", action: "submit" },
    ],
  },
  "plan.respond": {
    wire: [
      {
        action: "respondPlan",
        setup: pendingPlan,
        call: (a) => a.respondPlan(ID, "r1", { decision: "approve" }),
      },
      { action: "submit", setup: pendingPlan, call: (a) => a.submit(ID, "Keep it smaller") },
    ],
    components: [
      { file: "app/SessionArea.tsx", action: "respondPlan" },
      { file: "composer/ComposerContainer.tsx", action: "submit" },
    ],
  },
  "elicitation.respond": {
    wire: [
      {
        action: "respondElicitation",
        setup: pendingElicitation,
        call: (a) =>
          a.respondElicitation(ID, "e1", { action: "accept", content: { project: "tally" } }),
      },
      // A message typed while the form waits declines it, and goes on as a queued message.
      { action: "submit", setup: pendingElicitation, call: (a) => a.submit(ID, "Not that one") },
    ],
    components: [
      { file: "app/SessionArea.tsx", action: "respondElicitation" },
      { file: "composer/ComposerContainer.tsx", action: "submit" },
    ],
  },
  // Phase 6, milestone 4: the Dawgs tab.
  "dawg.list": {
    notByTheWindow:
      "The window watches the roster instead (dawg.watch answers as dawg.list does); the command line lists it.",
  },
  // Milestone 12: runs with nobody there. The window shows them from milestone 13 (Activity) and
  // sends them from milestone 14 ("Send to a dawg…" in a coding session).
  "dawg.send": {
    wire: [
      {
        action: "sendToDawg",
        setup: team,
        call: (a) => a.sendToDawg(ID, REX, "Find out how other apps read 03/04."),
      },
    ],
    components: [{ file: "composer/SendToDawg.tsx", action: "sendToDawg" }],
  },
  // Milestone 13: the Activity view lists a dawg's runs when any of its pages shows.
  "dawg.runs": {
    wire: [
      { action: "openDawg", setup: team, call: async (a) => a.openDawg(REX, "activity") },
      { action: "readDawgRuns", setup: team, call: (a) => a.readDawgRuns(REX) },
    ],
    components: [
      { file: "dawgs/DawgPage.tsx", action: "openDawg" },
      { file: "dawgs/RosterRow.tsx", action: "openDawg" },
      { file: "dawgs/ActivityView.tsx", action: "readDawgRuns" },
    ],
  },
  "dawg.stop": {
    wire: [{ action: "stopRun", setup: team, call: (a) => a.stopRun(REX, "r-000000000002") }],
    components: [{ file: "dawgs/ActivityView.tsx", action: "stopRun" }],
  },
  // Milestone 13: a report shown in Activity is read.
  "dawg.markRead": {
    wire: [{ action: "openRun", setup: team, call: openReport }],
    components: [{ file: "dawgs/ActivityView.tsx", action: "openRun" }],
  },
  // Milestone 15: the Jobs view reads a dawg's jobs when it shows, and the person changes them
  // there. Only a yes on the card in a chat makes one (permission.respond).
  "dawg.jobs": {
    wire: [
      { action: "openDawg", setup: team, call: async (a) => a.openDawg(REX, "jobs") },
      { action: "readDawgJobs", setup: team, call: (a) => a.readDawgJobs(REX) },
    ],
    components: [
      { file: "dawgs/DawgPage.tsx", action: "openDawg" },
      { file: "dawgs/JobAsk.tsx", action: "openDawg" },
      { file: "dawgs/JobsView.tsx", action: "readDawgJobs" },
    ],
  },
  "dawg.job.update": {
    wire: [
      { action: "setJobPaused", setup: team, call: (a) => a.setJobPaused(REX, "0a1b2c3d", true) },
      {
        action: "setJobSchedule",
        setup: team,
        call: (a) => a.setJobSchedule(REX, "0a1b2c3d", "30 8 * * *"),
      },
    ],
    components: [
      { file: "dawgs/JobsView.tsx", action: "setJobPaused" },
      { file: "dawgs/JobsView.tsx", action: "setJobSchedule" },
    ],
  },
  "dawg.job.remove": {
    wire: [{ action: "deleteJob", setup: team, call: (a) => a.deleteJob(REX, "0a1b2c3d") }],
    components: [{ file: "dawgs/JobsView.tsx", action: "deleteJob" }],
  },
  "dawg.job.run": {
    wire: [{ action: "runJob", setup: team, call: (a) => a.runJob(REX, "0a1b2c3d") }],
    components: [{ file: "dawgs/JobsView.tsx", action: "runJob" }],
  },
  // Milestone 17: a dawg's Workspace view, its copies, and bringing a branch in.
  "dawg.workspace": {
    wire: [
      // Read each time the view comes to show, and again on "Measure again".
      { action: "openDawg", setup: team, call: async (a) => a.openDawg(REX, "workspace") },
      { action: "readDawgWorkspace", setup: team, call: (a) => a.readDawgWorkspace(REX) },
    ],
    components: [
      { file: "dawgs/DawgPage.tsx", action: "openDawg" },
      { file: "dawgs/WorkspaceView.tsx", action: "readDawgWorkspace" },
    ],
  },
  "dawg.clone.make": {
    wire: [{ action: "makeDawgCopy", setup: team, call: makeCopy }],
    // The confirm button of the question that "Make a copy of a repository…" opens.
    components: [{ file: "dawgs/WorkspaceView.tsx", action: "makeDawgCopy" }],
  },
  "dawg.clone.branch": {
    wire: [
      // The branch each copy shows is read with the view.
      { action: "readDawgWorkspace", setup: team, call: (a) => a.readDawgWorkspace(REX) },
      {
        action: "pickDawgBranch",
        setup: team,
        call: (a) => a.pickDawgBranch(REX, "tally", "csv-test-files"),
      },
    ],
    components: [
      { file: "dawgs/WorkspaceView.tsx", action: "readDawgWorkspace" },
      { file: "dawgs/CloneCard.tsx", action: "pickDawgBranch" },
    ],
  },
  "dawg.clone.diff": {
    wire: [{ action: "toggleDawgChange", setup: team, call: openChange }],
    components: [{ file: "dawgs/CloneCard.tsx", action: "toggleDawgChange" }],
  },
  "dawg.clone.bring": {
    wire: [{ action: "bringDawgBranch", setup: team, call: bringBranch }],
    // The confirm button of the question that "Bring the branch…" opens.
    components: [{ file: "dawgs/CloneCard.tsx", action: "bringDawgBranch" }],
  },
  "dawg.watch": {
    internal:
      "The window watches the roster from the moment it connects, so the switch can count who needs the person from either side.",
  },
  "dawg.settings": {
    internal: "Read with the roster at each connect, for the person's order.",
  },
  "dawg.startingRoles": {
    internal: "Read with the roster at each connect, for New dawg and the first visit.",
  },
  "dawg.get": {
    wire: [
      { action: "openDawg", setup: team, call: async (a) => a.openDawg(REX, "about") },
      { action: "newDawg", setup: team, call: (a) => a.newDawg({ kind: "dawg", dawgId: REX }) },
    ],
    components: [
      { file: "dawgs/RosterRow.tsx", action: "openDawg" },
      { file: "dawgs/RosterRow.tsx", action: "newDawg" },
      { file: "dawgs/About.tsx", action: "newDawg" },
    ],
  },
  "dawg.create": {
    wire: [{ action: "makeDawg", setup: team, call: makeHazel }],
    components: [{ file: "dawgs/NewDawg.tsx", action: "makeDawg" }],
  },
  "dawg.update": {
    wire: [
      { action: "setDawgPaused", setup: team, call: (a) => a.setDawgPaused(REX, true) },
      { action: "setDawgMode", setup: team, call: (a) => a.setDawgMode(REX, "plan") },
      { action: "saveDawg", setup: team, call: (a) => saveAbout(a, { role: "Organiser" }) },
      // Milestone 13: its own limits on runs, in About.
      {
        action: "setDawgBudgets",
        setup: team,
        call: (a) => a.setDawgBudgets(REX, { minutesPerRun: 20 }),
      },
    ],
    components: [
      { file: "dawgs/Limits.tsx", action: "setDawgBudgets" },
      { file: "dawgs/RosterRow.tsx", action: "setDawgPaused" },
      { file: "dawgs/AllDawgs.tsx", action: "setDawgPaused" },
      { file: "dawgs/DawgPage.tsx", action: "setDawgPaused" },
      { file: "dawgs/ModeMenu.tsx", action: "setDawgMode" },
      { file: "dawgs/About.tsx", action: "saveDawg" },
    ],
  },
  "dawg.setInstructions": {
    wire: [
      { action: "saveDawg", setup: team, call: (a) => saveAbout(a, { instructions: "Lead." }) },
    ],
    components: [{ file: "dawgs/About.tsx", action: "saveDawg" }],
  },
  "dawg.delete": {
    wire: [{ action: "deleteDawg", setup: team, call: (a) => a.deleteDawg(REX) }],
    components: [
      { file: "dawgs/DeleteDawg.tsx", action: "deleteDawg" },
      { file: "dawgs/DeleteForGood.tsx", action: "deleteDawg" },
    ],
  },
  "dawg.setSettings": {
    wire: [
      { action: "moveDawg", setup: team, call: (a) => a.moveDawg(REX, 2) },
      // Milestone 13: "Pause all", from the roster, All dawgs, Settings and the palette; the
      // default limits from Settings → Dawgs.
      { action: "setPauseAll", setup: team, call: (a) => a.setPauseAll(true) },
      {
        action: "setDawgDefaults",
        setup: team,
        call: (a) => a.setDawgDefaults({ runsPerDay: 20 }),
      },
    ],
    components: [
      { file: "dawgs/Roster.tsx", action: "moveDawg" },
      { file: "dawgs/Roster.tsx", action: "setPauseAll" },
      { file: "dawgs/AllDawgs.tsx", action: "setPauseAll" },
      { file: "settings/DawgsPage.tsx", action: "setPauseAll" },
      { file: "settings/DawgsPage.tsx", action: "setDawgDefaults" },
    ],
  },
  "dawg.setPicture": {
    wire: [
      {
        action: "makeDawg",
        setup: team,
        call: (a) => makeHazel(a, { kind: "chosen", image: PNG }),
      },
      {
        action: "saveDawg",
        setup: team,
        call: (a) => saveAbout(a, { picture: { kind: "chosen", image: PNG } }),
      },
    ],
    components: [
      { file: "dawgs/NewDawg.tsx", action: "makeDawg" },
      { file: "dawgs/About.tsx", action: "saveDawg" },
    ],
  },
  "dawg.picture": {
    // Showing the Dawgs side reads the pictures of the person's own that it shows.
    wire: [
      {
        action: "setView",
        setup: (engine) => {
          team(engine);
          engine.dawgs.setPicture({ dawgId: REX, image: PNG });
        },
        call: async (a) => a.setView("dawgs"),
      },
    ],
    registry: [{ id: "view.dawgs", calls: "setView" }],
    components: [{ file: "dawgs/SideSwitch.tsx", action: "setView" }],
  },
  "dawg.chats": {
    wire: [{ action: "listDawgChats", setup: team, call: (a) => a.listDawgChats(REX) }],
    components: [{ file: "dawgs/ChatsMenu.tsx", action: "listDawgChats" }],
  },
  "dawg.openChat": {
    wire: [
      // Its Chat view shows: the chat is opened then, and not before.
      { action: "openDawg", setup: team, call: async (a) => a.openDawg(REX) },
      {
        action: "openDawgChat",
        setup: team,
        call: async (a) => a.openDawgChat(REX, { kind: "new" }),
      },
    ],
    components: [
      { file: "dawgs/RosterRow.tsx", action: "openDawg" },
      { file: "dawgs/AllDawgs.tsx", action: "openDawg" },
      { file: "dawgs/ChatsMenu.tsx", action: "openDawgChat" },
    ],
  },
  // Phase 6, milestone 5: the Memory view, and the "Remembered" line in a chat.
  "dawg.memory": {
    wire: [
      // Its Memory view shows: the notes are read then, and not before.
      { action: "openDawg", setup: team, call: async (a) => a.openDawg(REX, "memory") },
      { action: "readDawgMemory", setup: team, call: (a) => a.readDawgMemory(REX) },
    ],
    components: [
      { file: "dawgs/DawgPage.tsx", action: "openDawg" },
      { file: "dawgs/MemoryView.tsx", action: "readDawgMemory" },
    ],
  },
  "dawg.memory.read": {
    wire: [
      { action: "openDawg", setup: team, call: async (a) => a.openDawg(REX, "memory") },
      { action: "openMemoryPage", setup: team, call: openReleaseNotes },
    ],
    components: [
      { file: "dawgs/DawgPage.tsx", action: "openDawg" },
      { file: "dawgs/MemoryView.tsx", action: "openMemoryPage" },
    ],
  },
  "dawg.memory.write": {
    wire: [{ action: "saveMemory", setup: team, call: (a) => saveNotes(a, INDEX_PAGE) }],
    components: [{ file: "dawgs/MemoryView.tsx", action: "saveMemory" }],
  },
  "dawg.memory.undo": {
    wire: [{ action: "undoDawgMemory", setup: team, call: undoLatest }],
    components: [
      { file: "dawgs/MemoryView.tsx", action: "undoDawgMemory" },
      // The "Remembered" line's Undo, through the transcript's environment.
      { file: "app/SessionArea.tsx", action: "undoDawgMemory" },
    ],
  },
  "dawg.about": {
    wire: [{ action: "openMemoryPage", setup: team, call: (a) => openPage(a, ABOUT_PAGE) }],
    components: [{ file: "dawgs/MemoryView.tsx", action: "openMemoryPage" }],
  },
  "dawg.setAbout": {
    wire: [{ action: "saveMemory", setup: team, call: (a) => saveNotes(a, ABOUT_PAGE) }],
    components: [{ file: "dawgs/MemoryView.tsx", action: "saveMemory" }],
  },
  // Milestone 4: About's grants, sent with Save changes.
  "dawg.grant": {
    wire: [
      {
        action: "saveDawg",
        setup: team,
        call: (a) => saveGrant(a, { section: "hosts", host: "docs.example.com", on: true }),
      },
      // Milestone 6: About's "May hand work to", given at once.
      {
        action: "setHandoffGrant",
        setup: team,
        call: (a) => a.setHandoffGrant(REX, "d-moose000", true),
      },
    ],
    components: [
      { file: "dawgs/About.tsx", action: "saveDawg" },
      { file: "dawgs/HandoffGrants.tsx", action: "setHandoffGrant" },
    ],
  },
  "dawg.revoke": {
    wire: [
      {
        action: "saveDawg",
        setup: team,
        call: (a) => saveGrant(a, { section: "mcp", server: "github", on: false }),
      },
      {
        action: "setHandoffGrant",
        setup: team,
        call: (a) => a.setHandoffGrant(REX, "d-moose000", false),
      },
    ],
    components: [
      { file: "dawgs/About.tsx", action: "saveDawg" },
      { file: "dawgs/HandoffGrants.tsx", action: "setHandoffGrant" },
    ],
  },
  // Phase 6, milestone 9: a dawg as files, and back through the card.
  "dawg.export": {
    wire: [{ action: "exportDawg", setup: team, call: (a) => a.exportDawg(REX) }],
    components: [{ file: "dawgs/RosterRow.tsx", action: "exportDawg" }],
  },
  "dawg.importPreview": {
    wire: [{ action: "importDawg", setup: team, call: (a) => a.importDawg() }],
    registry: [{ id: "dawgs.import", calls: "importDawg" }],
    components: [
      { file: "dawgs/NewDawg.tsx", action: "importDawg" },
      { file: "dawgs/ImportDawg.tsx", action: "importDawg" },
    ],
  },
  // Phase 6, milestone 8: group chats in the tab.
  "dawg.group.list": {
    notByTheWindow: "The roster's group chats come with dawg.watch, as the dawgs do.",
  },
  "dawg.group.create": {
    wire: [{ action: "makeGroup", setup: team, call: makeRelease }],
    components: [{ file: "dawgs/NewGroup.tsx", action: "makeGroup" }],
  },
  "dawg.group.update": {
    wire: [
      {
        action: "changeGroup",
        setup: withRelease,
        call: (a) => a.changeGroup(RELEASE, { kind: "lead", dawgId: "d-scout000" }),
      },
      {
        action: "changeGroup",
        setup: withRelease,
        call: (a) => a.changeGroup(RELEASE, { kind: "add", dawgId: "d-moose000" }),
      },
    ],
    components: [{ file: "dawgs/GroupPage.tsx", action: "changeGroup" }],
  },
  "dawg.group.delete": {
    wire: [{ action: "deleteGroup", setup: withRelease, call: (a) => a.deleteGroup(RELEASE) }],
    components: [{ file: "dawgs/GroupPage.tsx", action: "deleteGroup" }],
  },
  "dawg.group.open": {
    wire: [{ action: "openGroup", setup: withRelease, call: openRelease }],
    components: [{ file: "dawgs/GroupRows.tsx", action: "openGroup" }],
  },
  "dawg.group.continue": {
    wire: [
      { action: "continueGroup", setup: pausedRelease, call: (a) => a.continueGroup(RELEASE) },
    ],
    components: [{ file: "transcript/GroupMessage.tsx", action: "continueGroup" }],
  },
};

// --- Runtime harness -----------------------------------------------------------------------------

interface Harness {
  engine: FakeEngine;
  bridge: FakeBridge;
  store: AppStoreApi;
}

const harnesses: Harness[] = [];

afterEach(() => {
  for (const { store, bridge } of harnesses.splice(0)) {
    store.getState().actions.stop();
    bridge.close();
  }
});

/** A runtime on the fake engine with `s1` open and selected, after `setup`. */
async function started(setup?: (engine: FakeEngine) => void): Promise<Harness> {
  const engine = new FakeEngine();
  engine.addSession(ID);
  setup?.(engine);
  const bridge = createFakeBridge({
    engine,
    windowState: { selectedSessionId: ID },
    repos: { [PROJECT]: { current: "main", branches: ["main"] } },
    // Milestone 9: where a dawg is exported to, and imported from.
    folder: "/Users/me/Desktop/rex",
  });
  const store = createAppStore({ bridge });
  const harness = { engine, bridge, store };
  harnesses.push(harness);
  await store.getState().actions.start();
  await vi.waitFor(() => expect(store.getState().sessions[ID]?.loaded).toBe(true));
  return harness;
}

/** The harness of the wire test running now, for the calls that drive it in several steps. */
let currentStore: AppStoreApi | null = null;
let currentEngine: FakeEngine | null = null;

/** The new-session dialog, answered with "in the project folder". */
async function newSessionFromDialog(actions: AppActions): Promise<unknown> {
  const made = actions.newSession({ projectDir: PROJECT, ask: true });
  await vi.waitFor(() => expect(currentStore?.getState().newSessionOffer).not.toBeNull());
  await actions.answerNewSessionOffer({ worktree: null });
  return made;
}

/** Round 5: the new-session dialog, answered with a new worktree. */
async function worktreeFromDialog(actions: AppActions): Promise<unknown> {
  const made = actions.newSession({ projectDir: PROJECT, ask: true });
  await vi.waitFor(() => expect(currentStore?.getState().newSessionOffer).not.toBeNull());
  await actions.answerNewSessionOffer({ worktree: { name: "split-cents", base: "main" } });
  return made;
}

/** Opens the trust dialog for the project and approves what it lists. */
async function approveFromDialog(actions: AppActions): Promise<void> {
  const store = currentStore;
  if (!store) throw new Error("no harness");
  actions.reviewProjectCode(PROJECT);
  await vi.waitFor(() => expect(store.getState().trustReview?.phase).toBe("ready"));
  await actions.answerTrustReview(true);
}

/** Opens the rewind dialog and goes back to before the first prompt, files and conversation. */
async function rewindFromDialog(actions: AppActions): Promise<void> {
  const store = currentStore;
  if (!store) throw new Error("no harness");
  await actions.openRewind(ID);
  await vi.waitFor(() => expect(store.getState().rewind?.phase).toBe("ready"));
  const checkpoint = store.getState().rewind?.checkpoints[0];
  if (!checkpoint) throw new Error("no checkpoint listed");
  await actions.rewind(checkpoint.id, "both");
}

/** Queues a message behind a running turn, stops the turn (the message is held), then sends it. */
async function sendHeldNow(actions: AppActions): Promise<void> {
  const store = currentStore;
  const engine = currentEngine;
  if (!store || !engine) throw new Error("no harness");
  runningTurn(engine);
  await vi.waitFor(() => expect(store.getState().sessions[ID]?.activeTurnId).toBe("t1"));
  await actions.submit(ID, "Then update the changelog");
  await actions.interrupt(ID);
  engine.emit(ID, "turn.finished", {
    turnId: "t1",
    stopReason: "interrupted",
    finalText: null,
    error: null,
    durationMs: 100,
  });
  engine.emit(ID, "session.status", { status: "idle", waitingOn: null, message: null });
  await vi.waitFor(() => expect(store.getState().sessions[ID]?.activeTurnId).toBeNull());
  const held = store.getState().ui.queues[ID]?.find((message) => message.state === "held");
  if (!held) throw new Error("the message was not held");
  await actions.sendQueuedNow(ID, held.id);
}

// --- Registry harness ----------------------------------------------------------------------------

function registryRun(entry: RegistryPath) {
  const test = sessionsStore({
    ...(entry.snapshot ? { open: { fix: entry.snapshot } } : {}),
    patch: (state) => ({ ui: { ...state.ui, ...entry.ui } }),
  });
  const state = test.store.getState();
  const palette: PaletteUi = {
    open: vi.fn(),
    close: vi.fn(),
    toggle: vi.fn(),
    rename: vi.fn(),
    confirmDelete: vi.fn(),
    // Nothing is open: the task runs at once.
    whenClosed: (task) => task(),
  };
  const command = entry.id.endsWith("*")
    ? dynamicCommands(state).find((candidate) => candidate.id.startsWith(entry.id.slice(0, -1)))
    : commandById(entry.id);
  if (!command) throw new Error(`No command ${entry.id} in the registry`);
  const context: CommandContext = {
    state,
    actions: state.actions,
    store: test.store,
    os: "darwin",
    palette,
  };
  return { test, command, context, palette };
}

// --- Tests -------------------------------------------------------------------------------------

describe("every request is reachable from the UI", () => {
  it("covers exactly the protocol's methods", () => {
    expect(Object.keys(REACH).sort()).toEqual([...METHOD_NAMES].sort());
    for (const [method, reach] of Object.entries(REACH)) {
      if (!("wire" in reach)) continue;
      // A person reaches it from the palette or a control, not only from code.
      const ways = (reach.registry?.length ?? 0) + (reach.components?.length ?? 0);
      expect(ways, method).toBeGreaterThan(0);
    }
  });

  it("leaves out only the roster's lists, which the window watches instead (milestones 13 and 14)", async () => {
    const unused = Object.entries(REACH).filter(([, reach]) => "notByTheWindow" in reach);
    // Milestone 13 reads and stops runs in Activity; milestone 14 sends them.
    expect(unused.map(([method]) => method)).toEqual(["dawg.list", "dawg.group.list"]);
    const { engine, store } = await started(withRelease);
    expect(engine.callsOf("dawg.list")).toEqual([]);
    expect(engine.callsOf("dawg.group.list")).toEqual([]);
    expect(engine.callsOf("dawg.watch")).toHaveLength(1);
    // Milestone 8: the group chats come with it.
    await vi.waitFor(() => expect(store.getState().dawgs.groups.made).toEqual([RELEASE]));
  });

  it("sends the internal methods by itself when it starts and opens a session", async () => {
    const { engine } = await started();
    expect(engine.callsOf("initialize")).toHaveLength(1);
    expect(engine.callsOf("session.list").length).toBeGreaterThan(0);
    expect(engine.callsOf("session.replay")).toContainEqual(
      expect.objectContaining({ sessionId: ID }),
    );
  });

  it("answers a preview request on its channel with what the session's page did (round 9)", async () => {
    const { engine, bridge } = await started();
    expect(engine.callsOf("initialize")[0]).toMatchObject({ capabilities: { preview: true } });
    const ask = (channel: string, requestId: string) =>
      engine.emit(ID, "preview.requested", {
        requestId,
        toolCallId: "c1",
        channel,
        agent: null,
        action: { kind: "snapshot" },
      });
    // Another window's request is not this one's to answer.
    ask("another-window", "r0");
    ask(FAKE_PREVIEW_CHANNEL, "r1");
    await vi.waitFor(() => expect(engine.callsOf("preview.respond")).toHaveLength(1));
    expect(engine.callsOf("preview.respond")[0]).toMatchObject({
      sessionId: ID,
      requestId: "r1",
      result: { ok: true, note: "Done." },
    });
    expect(bridge.fakePreview.acted).toEqual([
      { sessionId: ID, folder: PROJECT, action: { kind: "snapshot" } },
    ]);
  });

  const wires = Object.entries(REACH).flatMap(([method, reach]) =>
    !("wire" in reach) ? [] : reach.wire.map((wire) => ({ method, wire })),
  );
  it.each(wires)("$method is sent by actions.$wire.action", async ({ method, wire }) => {
    const harness = await started(wire.setup);
    currentStore = harness.store;
    currentEngine = harness.engine;
    try {
      const before = harness.engine.callsOf(method).length;
      await wire.call(harness.store.getState().actions);
      await vi.waitFor(() => expect(harness.engine.callsOf(method).length).toBeGreaterThan(before));
      // Nothing went wrong on the way.
      expect(harness.store.getState().notices.filter((notice) => notice.tone === "error")).toEqual(
        [],
      );
    } finally {
      currentStore = null;
      currentEngine = null;
    }
  });

  const commands = Object.entries(REACH).flatMap(([method, reach]) =>
    !("wire" in reach) ? [] : (reach.registry ?? []).map((entry) => ({ method, entry, reach })),
  );
  it.each(commands)("$method: the palette's $entry.id calls $entry.calls", ({ entry, reach }) => {
    if (!("wire" in reach)) return;
    const { test, command, context, palette } = registryRun(entry);
    expect(availability(command, context.state)).toBe(true);
    command.run?.(context);
    if (entry.calls === "palette.rename") {
      expect(palette.rename).toHaveBeenCalledWith("fix");
    } else if (entry.calls === "palette.confirmDelete") {
      expect(palette.confirmDelete).toHaveBeenCalledWith("fix");
    } else {
      expect(reach.wire.map((wire) => wire.action)).toContain(entry.calls);
      expect(test.actions[entry.calls]).toHaveBeenCalled();
    }
  });

  const controls = Object.entries(REACH).flatMap(([method, reach]) =>
    !("wire" in reach) ? [] : (reach.components ?? []).map((entry) => ({ method, entry, reach })),
  );
  it.each(controls)("$method: $entry.file calls actions.$entry.action", ({ entry, reach }) => {
    if (!("wire" in reach)) return;
    expect(reach.wire.map((wire) => wire.action)).toContain(entry.action);
    const source = SOURCES[`../${entry.file}`];
    expect(source, entry.file).toBeDefined();
    expect(source).toMatch(new RegExp(entry.uses ?? `\\.${entry.action}\\(`));
  });
});
