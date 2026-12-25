/**
 * One valid and one invalid sample for every method and event. Typed against the registries, so
 * adding a method or event without samples fails the type-check.
 */
import type {
  BackgroundTask,
  CompatReport,
  CompatSource,
  HookInfo,
  ModelInfo,
  PermissionRequest,
  SessionSummary,
  SkillInfo,
  TaskItem,
  Usage,
} from "../common.ts";
import { PROTOCOL_VERSION } from "../common.ts";
import type { DawgGroup } from "../dawg-groups.ts";
import type { DawgJobAsk } from "../dawg-job-ask.ts";
import type { DawgJob } from "../dawg-jobs.ts";
import type { DawgEditProposal, DawgProposal } from "../dawg-proposals.ts";
import type { DawgMemoryChange } from "../dawg-memory.ts";
import type { DawgRunInfo } from "../dawg-runs.ts";
import type { DawgClone, DawgWorkspace } from "../dawg-workspace.ts";
import type { Dawg, DawgStartingRole, UnreadableDawg } from "../dawgs.ts";
import type { EventName, EventPayloadInput } from "../events.ts";
import type { McpServerInfo } from "../mcp.ts";
import type { PluginConfig } from "../plugin-values.ts";
import type { MarketplaceInfo, PluginInfo } from "../plugins.ts";
import type { OutputStyleChoice, OutputStyleInfo, StatusLine } from "../presentation.ts";
import type { PullRequestStatus } from "../pull-requests.ts";
import type { SubagentDefinition, SubagentInfo } from "../subagents.ts";
import type { MethodName, MethodParams, ResultInput } from "../methods.ts";
import type { SessionSnapshot } from "../methods.ts";
import type { WorkflowRun } from "../workflows.ts";

const base = { sessionId: "s1", seq: 1, time: 1_700_000_000_000 };
const cwd = "/tmp/project";

/** Added (round 5): output styles and the status line (presentation.ts). */
const outputStyleDefault: OutputStyleInfo = {
  name: "default",
  description: "dawg's own way of working, with no style added",
  builtIn: true,
  source: null,
  label: null,
  keepCodingInstructions: true,
  status: "loaded",
  overriddenBy: null,
  notes: [],
};
const outputStyleCustom: OutputStyleInfo = {
  name: "Diagrams first",
  description: "Lead every explanation with a diagram",
  builtIn: false,
  source: { path: "/Users/me/.dawg/output-styles/diagrams.md", origin: "dawg", scope: "user" },
  label: null,
  keepCodingInstructions: true,
  status: "partly-supported",
  overriddenBy: null,
  notes: ["Ignored front matter: colour."],
};
const outputStyleChoice: OutputStyleChoice = {
  value: "Diagrams first",
  name: "Diagrams first",
  source: { path: "/Users/me/tally/.dawg/settings.local.json", origin: "dawg", scope: "local" },
  unknown: false,
};
const statusLine: StatusLine = {
  command: "~/.dawg/statusline.sh",
  source: { path: "/Users/me/.dawg/settings.json", origin: "dawg", scope: "user" },
  padding: 0,
  lines: ["\u001b[32mmain\u001b[0m 12% context"],
  problem: null,
  needsApproval: false,
  updatedAt: 1_700_000_000_000,
};

/** Added (round 6): a session's pull request and its checks (pull-requests.ts). */
const pullRequestStatus: PullRequestStatus = {
  branch: "fix-split",
  repo: { host: "github.com", owner: "me", name: "tally" },
  pullRequest: {
    number: 12,
    title: "Fix the split",
    url: "https://github.com/me/tally/pull/12",
    state: "open",
    reviewDecision: "review-required",
    headBranch: "fix-split",
    baseBranch: "main",
    checks: [
      {
        id: "job:4567",
        name: "test (macos-latest)",
        workflow: "CI",
        status: "failing",
        url: "https://github.com/me/tally/actions/runs/123/job/4567",
        logAvailable: true,
      },
      {
        id: "status:0",
        name: "coverage",
        workflow: null,
        status: "pending",
        url: null,
        logAvailable: false,
      },
    ],
  },
  problem: null,
  checkedAt: 1_700_000_000_000,
  checking: false,
};

/** Added (round 8): a GitLab merge request, with a running job's log on offer. */
const mergeRequestStatus: PullRequestStatus = {
  branch: "fix-ledger",
  repo: { host: "gitlab.com", owner: "group/sub", name: "ledger" },
  pullRequest: {
    number: 7,
    title: "Fix the ledger",
    url: "https://gitlab.com/group/sub/ledger/-/merge_requests/7",
    state: "open",
    // Round 9: the merge request's approvals as its review decision.
    reviewDecision: "review-required",
    headBranch: "fix-ledger",
    baseBranch: "main",
    checks: [
      {
        id: "check:0123456789abcdef",
        name: "lint",
        workflow: "test",
        status: "pending",
        url: "https://gitlab.com/group/sub/ledger/-/jobs/13",
        logAvailable: true,
        logPartial: true,
      },
    ],
    kind: "mr",
    mergeable: false,
  },
  problem: null,
  checkedAt: 1_700_000_000_000,
  checking: false,
  kind: "mr",
};

export const summary: SessionSummary = {
  id: "s1",
  title: "Fix the failing test",
  cwd,
  projectDir: cwd,
  createdAt: 1_700_000_000_000,
  lastActivityAt: 1_700_000_100_000,
  status: "idle",
  queuePosition: null,
  mode: "default",
  model: "qwen-coder",
  effort: null,
  archived: false,
  forkedFrom: null,
  lastSeq: 0,
};

export const modelInfo: ModelInfo = {
  id: "qwen-coder",
  contextWindow: 131072,
  vision: false,
  reasoning: true,
  effortLevels: ["low", "medium", "high"],
};

export const usage: Usage = {
  contextWindow: 131072,
  contextUsed: 2048,
  last: {
    promptTokens: 2000,
    completionTokens: 48,
    cachedTokens: 1800,
    promptTokensPerSecond: 900,
    completionTokensPerSecond: 40,
  },
  totals: {
    requests: 1,
    promptTokens: 2000,
    completionTokens: 48,
    cachedTokens: 1800,
    malformedToolCalls: 0,
  },
  compactAt: 85196,
  breakdown: { systemPrompt: 900, instructions: 148, tools: 700, messages: 300 },
};

const tasks: TaskItem[] = [{ content: "Run the tests", status: "in_progress", activeForm: "Running the tests" }];

export const backgroundTask: BackgroundTask = {
  taskId: "bg1",
  command: "npm run dev",
  description: "Start the dev server",
  cwd,
  status: "running",
  exitCode: null,
  signal: null,
  stopReason: null,
  startedAt: 1_700_000_000_000,
  endedAt: null,
  outputBytes: 19,
};

export const permissionRequest: PermissionRequest = {
  requestId: "p1",
  toolCallId: "c1",
  toolName: "Bash",
  input: { command: "npm test" },
  title: "Run a shell command",
  reason: "No rule allows this command",
  suggestions: ["Bash(npm test *)"],
};

/** Added (round 7): a workflow run with two phases, one agent failed, one running (workflows.ts). */
export const workflowRun: WorkflowRun = {
  runId: "wf-1a2b3c4d",
  name: "audit-routes",
  description: "Audit every route handler for missing auth checks",
  status: "running",
  phases: [
    {
      title: "Find",
      declared: true,
      counts: { pending: 0, queued: 0, running: 0, completed: 1, failed: 0, stopped: 0 },
      agents: [
        {
          index: 0,
          label: "List the route files",
          phase: "Find",
          state: "completed",
          agentId: "agent-1",
          sessionId: "s1-agent-1",
          queuePosition: null,
          replayed: false,
          activity: null,
          result: '{"files":["src/routes/users.ts","src/routes/admin.ts"]}',
          error: null,
          startedAt: 1_700_000_000_000,
          endedAt: 1_700_000_030_000,
        },
      ],
      hidden: 0,
    },
    {
      title: "Audit",
      declared: true,
      counts: { pending: 0, queued: 0, running: 1, completed: 1, failed: 1, stopped: 0 },
      agents: [
        {
          index: 1,
          label: "src/routes/users.ts",
          phase: "Audit",
          state: "failed",
          agentId: "agent-2",
          sessionId: "s1-agent-2",
          queuePosition: null,
          replayed: false,
          activity: null,
          result: null,
          error: "The model's server stopped answering.",
          startedAt: 1_700_000_030_000,
          endedAt: 1_700_000_050_000,
        },
        {
          index: 2,
          label: "src/routes/admin.ts",
          phase: "Audit",
          state: "running",
          agentId: "agent-3",
          sessionId: "s1-agent-3",
          queuePosition: null,
          replayed: false,
          activity: "Read src/routes/admin.ts",
          result: null,
          error: null,
          startedAt: 1_700_000_030_000,
          endedAt: null,
          attempt: 2,
          retryReason: "stalled",
        },
        // Phase 6, milestone 14: a step handed to a dawg, a run of its own rather than a subagent.
        {
          index: 3,
          label: "Check the licences",
          phase: "Audit",
          state: "completed",
          agentId: null,
          sessionId: "r-scout-1",
          queuePosition: null,
          replayed: false,
          activity: null,
          result: "Both licences are MIT.",
          error: null,
          startedAt: 1_700_000_030_000,
          endedAt: 1_700_000_045_000,
          dawg: { id: "d-scout001", name: "Scout", handle: "scout" },
        },
      ],
      hidden: 0,
    },
  ],
  logs: ["Found 2 route files."],
  agentCount: 4,
  result: null,
  error: null,
  startedAt: 1_700_000_000_000,
  endedAt: null,
  turnId: "t1",
  scriptPath: "/Users/me/.dawg/projects/tally/s1/workflows/wf-1a2b3c4d/script.js",
  resumedFrom: null,
  notes: [],
  paused: false,
  sizeGuideline: "medium",
  tokens: 48_210,
};

/** Added (round 7): a Workflow call's permission request, with the plan it would run. */
export const workflowRequest: PermissionRequest = {
  requestId: "p2",
  toolCallId: "c2",
  toolName: "Workflow",
  input: { name: "audit-routes" },
  title: "Run the workflow audit-routes",
  reason: "No rule allows this tool",
  suggestions: ["Workflow(audit-routes)"],
  workflow: {
    name: "audit-routes",
    description: "Audit every route handler for missing auth checks",
    phases: [
      { title: "Find", description: null },
      { title: "Audit", description: "One agent per file" },
    ],
    source: "project",
    path: "/Users/me/tally/.claude/workflows/audit-routes.js",
    script: "export const meta = { name: 'audit-routes', description: 'Audit every route handler' }\nreturn await agent('List the route files.')\n",
    args: null,
    resumeFrom: null,
    digest: "sha256:4f2a9c0d1e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a29",
  },
};

export const snapshot: SessionSnapshot = {
  session: summary,
  modelInfo,
  additionalDirectories: [],
  tasks: [],
  usage: null,
  pending: [{ kind: "permission", turnId: "t1", request: permissionRequest }],
  activeTurnId: "t1",
  commands: [
    {
      name: "compact",
      description: "Summarise the conversation",
      argumentHint: "[focus]",
      source: "builtin",
      kind: "command",
    },
    {
      name: "review",
      description: "Review the staged changes",
      argumentHint: null,
      source: "project",
      kind: "skill",
    },
  ],
  background: [backgroundTask],
  contextPrefix: { systemPrompt: 2100, instructions: 640, tools: 8650 },
  promptSet: "full",
};

/** Where the sample hook comes from: a project's Claude Code settings. */
const hookSource: CompatSource = {
  path: "/Users/me/tally/.claude/settings.json",
  origin: "claude",
  scope: "project",
};

export const compatReport: CompatReport = {
  projectDir: "/Users/me/tally",
  items: [
    {
      kind: "skill",
      name: "review",
      source: {
        path: "/Users/me/tally/.claude/skills/review/SKILL.md",
        origin: "claude",
        scope: "project",
      },
      status: "loaded",
      notes: [],
    },
    {
      kind: "hook",
      name: "PreToolUse on Bash: ./scripts/check-command.sh",
      source: hookSource,
      status: "needs-approval",
      notes: ["Runs a command from the project's files."],
    },
  ],
  approval: {
    hash: "sha256:9f2c",
    approved: false,
    items: [
      {
        kind: "hook",
        name: "PreToolUse on Bash: ./scripts/check-command.sh",
        source: hookSource,
        status: "needs-approval",
        notes: ["Runs a command from the project's files."],
      },
    ],
  },
};

/** The sample hook as Settings → Hooks lists it. */
export const hookInfo: HookInfo = {
  id: "hook:7d1e",
  event: "PreToolUse",
  matcher: "Bash",
  type: "command",
  command: "./scripts/check-command.sh",
  timeout: null,
  source: hookSource,
  status: "needs-approval",
  notes: ["Runs a command from the project's files."],
  enabled: true,
};

/** Added (Phase 4, hooks): an http hook, with what it reaches. */
export const httpHookInfo: HookInfo = {
  ...hookInfo,
  id: "hook:9a2c",
  type: "http",
  command: "http://localhost:8080/hooks/pre-tool-use",
  status: "loaded",
  notes: [],
  reaches: { host: "localhost:8080", model: null, server: null, tool: null },
};

/** The sample skill as Settings → Skills and commands lists it. */
export const skillInfo: SkillInfo = {
  name: "review",
  kind: "skill",
  description: "Review the current changes for bugs and style",
  argumentHint: "[focus]",
  source: { path: "/Users/me/tally/.claude/skills/review/SKILL.md", origin: "claude", scope: "project" },
  userInvocable: true,
  modelInvocable: true,
  status: "partly-supported",
  notes: ["model “sonnet” is mapped to the session's model: model names are mapped, not obeyed."],
};

type MethodSamples = {
  [M in MethodName]: {
    params: MethodParams<M>;
    result: ResultInput<M>;
    badParams: unknown;
    badResult: unknown;
  };
};

export const mcpServer: McpServerInfo = {
  name: "github",
  scope: "project",
  source: { path: "/Users/me/tally/.mcp.json", origin: "claude", scope: "project" },
  transport: "stdio",
  target: "npx -y @modelcontextprotocol/server-github",
  state: "connected",
  reason: null,
  tools: [
    { name: "mcp__github__get_issue", tool: "get_issue", description: "Get an issue by number" },
  ],
  prompts: 1,
  resources: 0,
  enabled: true,
  notes: [],
  signIn: null,
};

/** A remote server that wants a sign-in (Phase 4, round 3). */
export const mcpRemoteServer: McpServerInfo = {
  ...mcpServer,
  name: "linear",
  scope: "user",
  source: { path: "/Users/me/.dawg/mcp.json", origin: "dawg", scope: "user" },
  transport: "http",
  target: "https://mcp.linear.app/mcp",
  state: "needs-sign-in",
  reason: "The server wants you to sign in first.",
  tools: [],
  prompts: 0,
  signIn: { status: "signed-out", problem: null, clientId: "dawg-linear", clientSecretSaved: true },
};

export const subagentInfo: SubagentInfo = {
  agentId: "agent-1",
  sessionId: "s1-agent-1",
  agentType: "Explore",
  description: "Find the config loader",
  toolCallId: "c1",
  turnId: "t1",
  fork: false,
  background: false,
  status: "running",
  queuePosition: null,
  worktree: null,
  startedAt: 1_700_000_000_000,
  endedAt: null,
  toolUses: 2,
  activity: "Read src/config.ts",
  result: null,
  error: null,
  name: "config-finder",
  color: "cyan",
  stoppedByPerson: false,
};

export const subagentDefinition: SubagentDefinition = {
  name: "code-reviewer",
  description: "Reviews code for quality and tests",
  builtIn: false,
  source: { path: "/Users/me/tally/.dawg/agents/code-reviewer.md", origin: "dawg", scope: "project" },
  tools: ["Read", "Grep", "mcp__github__*"],
  disallowedTools: [],
  model: "sonnet",
  mappedModel: null,
  permissionMode: null,
  readOnly: false,
  maxTurns: null,
  skills: [],
  memory: "project",
  memoryDirectory: "/Users/me/tally/.dawg/agent-memory/code-reviewer",
  mcpServers: [{ name: "github", inline: false }],
  background: false,
  isolation: null,
  status: "loaded",
  overriddenBy: null,
  notes: ["model “sonnet” is mapped to the session's model: model names are mapped, not obeyed."],
  hooks: [
    {
      event: "PreToolUse",
      matcher: "Bash",
      name: "PreToolUse on Bash: ./scripts/validate-command.sh",
      runs: true,
    },
  ],
  consent: "not-needed",
  effort: "high",
  omitClaudeMd: false,
  initialPrompt: null,
  autoCompactWindow: null,
  color: "blue",
};

const pluginInfo: PluginInfo = {
  id: "formatter@acme",
  name: "formatter",
  marketplace: "acme",
  version: "1.2.0",
  description: "Formats code after each edit",
  installedBy: "dawg",
  scope: "user",
  installPath: "/Users/me/.dawg/plugins/cache/acme/formatter/1.2.0",
  source: "acme (github: acme/plugins)",
  enabled: true,
  enabledIn: "/Users/me/.dawg/settings.json",
  consent: "approved",
  codeHash: "sha256:abc",
  status: "loaded",
  notes: [],
  components: [
    {
      kind: "command",
      name: "/formatter:fmt",
      detail: "Format the files you name",
      status: "loaded",
      notes: [],
      code: false,
    },
    {
      kind: "hook",
      name: "PostToolUse (Write|Edit)",
      detail: "${CLAUDE_PLUGIN_ROOT}/scripts/format.sh",
      status: "loaded",
      notes: [],
      code: true,
    },
  ],
  installedAt: "2026-12-04T10:00:00.000Z",
  lastUpdated: "2026-12-04T10:00:00.000Z",
};

const pluginConfig: PluginConfig = {
  id: "formatter@acme",
  name: "formatter",
  groups: [
    {
      server: null,
      title: "formatter",
      options: [
        {
          key: "style",
          type: "string",
          title: "Indent style",
          description: "Tabs or spaces",
          required: true,
          sensitive: false,
          multiple: false,
          choices: ["tabs", "spaces"],
          min: null,
          max: null,
          default: null,
          set: true,
          value: "tabs",
        },
        {
          key: "token",
          type: "string",
          title: "API token",
          description: "For the formatting service",
          required: false,
          sensitive: true,
          multiple: false,
          choices: null,
          min: null,
          max: null,
          default: null,
          set: false,
          value: null,
        },
      ],
      missing: [],
    },
  ],
};

const marketplaceInfo: MarketplaceInfo = {
  name: "acme",
  source: "github: acme/plugins",
  addedBy: "dawg",
  installLocation: "/Users/me/.dawg/plugins/marketplaces/acme",
  lastUpdated: "2026-12-04T10:00:00.000Z",
  pluginCount: 3,
  problems: [],
};

const pluginSamples = {
  "plugins.list": {
    params: { projectDir: "/Users/me/tally" },
    result: {
      projectDir: "/Users/me/tally",
      plugins: [pluginInfo],
      marketplaces: [marketplaceInfo],
      offers: [
        {
          kind: "plugin" as const,
          name: "linter@acme",
          source: null,
          declaredIn: "/Users/me/tally/.claude/settings.json",
        },
      ],
      storeDir: "/Users/me/.dawg/plugins",
    },
    badParams: { projectDir: 3 },
    badResult: {
      projectDir: null,
      plugins: [{ ...pluginInfo, scope: "team" }],
      marketplaces: [],
      offers: [],
      storeDir: "x",
    },
  },
  "plugins.preview": {
    params: { projectDir: "/Users/me/tally", source: "formatter@acme" },
    result: {
      previewId: "p1",
      id: "formatter@acme",
      name: "formatter",
      marketplace: "acme",
      version: "1.2.0",
      description: "Formats code after each edit",
      source: "acme (github: acme/plugins)",
      status: "loaded" as const,
      notes: [],
      components: pluginInfo.components,
      codeHash: "sha256:abc",
      installedIn: [],
      defaultEnabled: true,
    },
    badParams: { projectDir: "/Users/me/tally", source: "" },
    badResult: { previewId: "", id: "x" },
  },
  "plugins.install": {
    params: { projectDir: "/Users/me/tally", previewId: "p1", scope: "project" as const },
    result: { plugin: pluginInfo, settingsPath: "/Users/me/tally/.dawg/settings.json" },
    badParams: { projectDir: "/Users/me/tally", previewId: "p1", scope: "team" },
    badResult: { plugin: null, settingsPath: null },
  },
  "plugins.update": {
    params: { projectDir: "/Users/me/tally", id: "formatter@acme" },
    result: { plugin: pluginInfo, from: "1.1.0", to: "1.2.0", changed: true },
    badParams: { projectDir: "/Users/me/tally" },
    badResult: { plugin: pluginInfo, from: null, to: null },
  },
  "plugins.remove": {
    params: { projectDir: "/Users/me/tally", id: "formatter@acme", keepData: true },
    result: { scope: "user" as const },
    badParams: { projectDir: "/Users/me/tally", id: "" },
    badResult: { scope: "everywhere" },
  },
  "plugins.setEnabled": {
    params: { projectDir: "/Users/me/tally", id: "formatter@acme", enabled: false, scope: "local" as const },
    result: { path: "/Users/me/tally/.dawg/settings.local.json", plugin: pluginInfo },
    badParams: { projectDir: "/Users/me/tally", id: "formatter@acme" },
    badResult: { path: 3, plugin: null },
  },
  "plugins.approve": {
    params: { projectDir: "/Users/me/tally", id: "formatter@acme", hash: "sha256:abc" },
    result: { plugin: pluginInfo },
    badParams: { projectDir: "/Users/me/tally", id: "formatter@acme", hash: "" },
    badResult: { plugin: { ...pluginInfo, consent: "maybe" } },
  },
  // Round 9: the values a plugin asks for.
  "plugins.config": {
    params: { projectDir: "/Users/me/tally", id: "formatter@acme" },
    result: { config: pluginConfig },
    badParams: { projectDir: "/Users/me/tally", id: "" },
    badResult: { config: { ...pluginConfig, groups: [{ server: null, title: "x" }] } },
  },
  "plugins.configure": {
    params: {
      projectDir: "/Users/me/tally",
      id: "formatter@acme",
      values: { style: "tabs", width: 100 },
      clear: ["token"],
    },
    result: { config: pluginConfig },
    badParams: { projectDir: "/Users/me/tally", id: "formatter@acme", values: { style: {} } },
    badResult: { config: null },
  },
  "plugins.marketplaceAdd": {
    params: { projectDir: null, source: "acme/plugins" },
    result: { marketplace: marketplaceInfo },
    badParams: { projectDir: null, source: "" },
    badResult: { marketplace: { ...marketplaceInfo, addedBy: "someone" } },
  },
  "plugins.marketplaceUpdate": {
    params: { name: null },
    result: { updated: [marketplaceInfo] },
    badParams: { name: "" },
    badResult: { updated: [{}] },
  },
  "plugins.marketplaceRemove": {
    params: { name: "acme" },
    result: { removedPlugins: ["formatter@acme"] },
    badParams: {},
    badResult: { removedPlugins: [3] },
  },
  "plugins.marketplaceBrowse": {
    params: { projectDir: "/Users/me/tally", name: "acme" },
    result: {
      marketplace: marketplaceInfo,
      entries: [
        {
          name: "formatter",
          id: "formatter@acme",
          description: "Formats code after each edit",
          version: "1.2.0",
          category: "productivity",
          source: "./plugins/formatter",
          fetchable: true,
          reason: null,
          installed: true,
        },
      ],
    },
    badParams: { projectDir: "/Users/me/tally" },
    badResult: { marketplace: marketplaceInfo, entries: [{ name: "formatter" }] },
  },
};

/** Phase 6, milestone 17: a copy of the person's repository in a dawg's home (dawg-workspace.ts). */
const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);
export const dawgClone: DawgClone = {
  name: "tally",
  folder: "/Users/me/.dawg/dawgs/d-7k2m9x4q/home/tally",
  source: "/Users/me/code/tally",
  sourceBranch: "main",
  base: COMMIT_A,
  madeAt: 1_700_000_000_000,
  problem: null,
  current: "csv-date-order",
  branches: [
    {
      name: "csv-date-order",
      commit: COMMIT_B,
      commits: 2,
      current: true,
      bringAs: "dawg/rex/csv-date-order",
      why: null,
      brought: null,
    },
    {
      name: "main",
      commit: COMMIT_A,
      commits: 0,
      current: false,
      bringAs: "dawg/rex/main",
      why: null,
      brought: null,
    },
  ],
  uncommitted: 0,
  leftOut: [{ path: ".mcp.json", kind: "mcp" }],
  leftOutMore: 0,
};
export const dawgWorkspace: DawgWorkspace = {
  home: "/Users/me/.dawg/dawgs/d-7k2m9x4q/home",
  disk: { bytes: 2_400_000_000, limit: 10_000_000_000, complete: true, measuredAt: 1_700_000_000_000 },
  files: [
    { name: "tally", kind: "folder", bytes: 2_300_000_000 },
    { name: "check-links.py", kind: "file", bytes: 3_000 },
  ],
  more: 0,
  folders: [{ path: "/Users/me/code/tally", access: "read", broken: null }],
  clones: [dawgClone],
  clonesProblem: null,
};

/** Phase 6, milestone 1: dawgs (dawgs.ts). */
export const dawg: Dawg = {
  id: "d-7k2m9x4q",
  handle: "rex",
  name: "Rex",
  role: "Researcher",
  description: "Finds and reads sources. Ask it when you need facts with links.",
  picture: { kind: "drawing", drawing: "mark", color: "blue" },
  state: "resting",
  stateDetail: null,
  mode: "default",
  tools: ["Read", "Write", "Edit", "Glob", "Grep", "WebFetch", "WebSearch"],
  skills: "all",
  model: null,
  effort: null,
  paused: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};
const unreadableDawg: UnreadableDawg = {
  id: "d-00000000",
  problem: "newer",
  message: "Scout was made by a newer Dawg Code. Update Dawg Code to use it.",
  name: "Scout",
  handle: "scout",
};
const startingRole: DawgStartingRole = {
  id: "researcher",
  role: "Researcher",
  description: "Finds and reads sources.",
  instructions: "You find things out.",
  tools: ["Read", "Write", "Edit"],
  picture: { kind: "drawing", drawing: "hound", color: "blue" },
  names: ["Scout", "Finn"],
};
const dawgList = { dawgs: [dawg], unreadable: [unreadableDawg] };
/** Phase 6, milestone 9: Rex suggests a new dawg, and a change to itself (dawg-proposals.ts). */
export const dawgProposal: DawgProposal = {
  by: { dawgId: dawg.id, name: "Rex" },
  name: "Pepper",
  handle: "pepper",
  role: "Tester",
  description: "Uses each build the way a new person would.",
  instructions: "You try things out as someone who has never seen them.\\u{200b}",
  tools: ["Read", "Bash"],
  skills: "all",
  picture: { kind: "drawing", drawing: "terrier", color: "green" },
  grants: [
    { kind: "folder", path: "/Users/me/code/tally", write: false, why: "To read the app" },
    { kind: "host", host: "tally.example", why: "Where the download page is" },
  ],
  writtenOut: ["instructions"],
  problems: {},
};
export const dawgEditProposal: DawgEditProposal = {
  by: { dawgId: dawg.id, name: "Rex" },
  changes: { role: { now: "Researcher", suggested: "Lead" } },
  writtenOut: [],
  problems: {},
};
const proposalRequest: PermissionRequest = {
  requestId: "p3",
  toolCallId: "c3",
  toolName: "DawgCreate",
  input: { name: "Pepper", role: "Tester", description: "Uses each build." },
  title: "Rex suggests a new dawg",
  reason: "Only you can make a dawg.",
  suggestions: [],
  onceOnly: true,
  dawg: dawgProposal,
};
const editRequest: PermissionRequest = {
  requestId: "p4",
  toolCallId: "c4",
  toolName: "DawgEdit",
  input: { role: "Lead" },
  title: "Rex suggests a change to itself",
  reason: "Only you can change a dawg.",
  suggestions: [],
  onceOnly: true,
  dawgEdit: dawgEditProposal,
};
/** Phase 6, milestone 15: a dawg asks to make a job. */
const jobAsk: DawgJobAsk = {
  by: { dawgId: "d-7k2m9x4q", name: "Rex" },
  name: "Weekly dependency check",
  cron: "0 9 * * 1",
  schedule: "every Monday at 09:00",
  recurring: true,
  firstAt: 1_700_600_000_000,
  prompt: "Check the dependencies for new versions, and say which ones matter before the release.",
  mode: "default",
  writtenOut: [],
  replaces: null,
  problems: {},
};
const jobRequest: PermissionRequest = {
  requestId: "p5",
  toolCallId: "c5",
  toolName: "CronCreate",
  input: { cron: "0 9 * * 1", prompt: jobAsk.prompt, durable: true, name: jobAsk.name },
  title: "Rex wants to run this every Monday at 09:00",
  reason: "Only you can make a job.",
  suggestions: [],
  onceOnly: true,
  dawgJob: jobAsk,
};
/** Phase 6, milestone 18: a dawg asks for a job that starts when a command prints a line. */
const triggerAsk: DawgJobAsk = {
  ...jobAsk,
  name: "Failing builds",
  cron: "",
  schedule: "when a line comes from a command",
  firstAt: 0,
  prompt: "Say what failed, and why.",
  trigger: { kind: "command", command: "tail -n 0 -F logs/build.log | grep --line-buffered FAIL" },
};
const triggerRequest: PermissionRequest = {
  ...jobRequest,
  requestId: "p6",
  toolCallId: "c6",
  input: { command: "tail -n 0 -F logs/build.log", prompt: triggerAsk.prompt, durable: true },
  title: "Rex wants to run this when a line comes from a command",
  dawgJob: triggerAsk,
};
// Milestone 3: what a dawg may touch beside its own folder.
const dawgGrants = {
  folders: [
    { path: "/Users/me/papers", access: "write" as const, broken: null },
    { path: "/Users/me/old", access: "read" as const, broken: "It is gone." },
  ],
  hosts: ["*.arxiv.org"],
  mcp: ["zotero"],
  // Milestone 6: the teammates it may hand work to.
  dawgs: ["d-00000002"],
};
const dawgBase = { dawgId: dawg.id, seq: 1, time: 1_700_000_000_000 };

/** Milestone 12: a message waiting in a dawg's inbox, and a run that ended with its report. */
const queuedRun: DawgRunInfo = {
  runId: "r-0a1b2c3d4e5f",
  dawgId: dawg.id,
  sessionId: null,
  run: { cause: "send", from: null },
  asked: "Check the dependencies for updates.",
  status: "queued",
  sentAt: 1_700_000_000_000,
  startedAt: null,
  endedAt: null,
  report: null,
};
const endedRun: DawgRunInfo = {
  ...queuedRun,
  runId: "r-9z8y7x6w5v4u",
  sessionId: "s9",
  status: "ended",
  startedAt: 1_700_000_001_000,
  endedAt: 1_700_000_061_000,
  report: {
    outcome: "needs-you",
    limit: null,
    why: null,
    answer: "Two packages have updates. I could not run the tests: nobody allowed it.",
    workMs: 42_000,
    tokens: 18_500,
    files: { changed: ["report.md"], more: 0 },
    homeBytes: 20_480,
    remembered: ["The tests are run with pnpm test."],
    unanswered: ["Run a command: pnpm test"],
    notRun: [],
  },
  // Milestone 13: not opened yet.
  read: false,
};
/** Phase 6, milestone 15: a job's run, and the job. */
const jobRun: DawgRunInfo = {
  ...endedRun,
  runId: "r-4k5l6m7n8p9q",
  run: {
    cause: "job",
    from: null,
    job: { id: "0a1b2c3d", name: "Weekly dependency check", schedule: "every Monday at 09:00" },
  },
};
const job: DawgJob = {
  id: "0a1b2c3d",
  dawgId: "d-7k2m9x4q",
  name: "Weekly dependency check",
  cron: "0 9 * * 1",
  schedule: "every Monday at 09:00",
  recurring: true,
  prompt: "Check the dependencies for new versions, and say which ones matter before the release.",
  paused: false,
  nextAt: 1_700_600_000_000,
  mode: "default",
  createdAt: 1_700_000_000_000,
  madeIn: { sessionId: "s1", title: "Weekly checks" },
  lastRun: jobRun,
  caughtUp: { missed: 3, at: 1_700_000_001_000 },
};
/** Phase 6, milestone 18: a job that starts when something changes in a folder. */
const triggerJob: DawgJob = {
  ...job,
  id: "8c9d0e1f",
  name: "New notes",
  cron: "",
  schedule: "when something changes in ~/notes",
  nextAt: 0,
  lastRun: {
    ...queuedRun,
    run: {
      cause: "trigger",
      from: null,
      job: { id: "8c9d0e1f", name: "New notes", schedule: "when something changes in ~/notes" },
    },
  },
  caughtUp: null,
  trigger: {
    event: { kind: "folder", path: "/Users/me/notes", own: false },
    watching: true,
    why: null,
    held: "At today's limit of 48 runs: its messages wait until tomorrow",
    lastFiredAt: 1_700_000_000_000,
  },
};
/** Phase 6, milestone 2: a chat's summary: a session's, with its dawg. */
const chat: SessionSummary = {
  ...summary,
  cwd: "/Users/me/.dawg/dawgs/d-7k2m9x4q/home",
  projectDir: "/Users/me/.dawg/dawgs/d-7k2m9x4q/home",
  dawg: { id: dawg.id, main: true },
};

/** Phase 6, milestone 5: a change to a dawg's memory, made in its main chat. */
const memoryChange: DawgMemoryChange = {
  id: "c-0a1b2c3d4e5f",
  time: 1_700_000_000_000,
  note: "MEMORY.md",
  kind: "added",
  line: "You want release notes in the past tense.",
  about: "line",
  chat: { sessionId: "s1", title: "Notes for 0.9" },
  undone: false,
  cannotUndo: null,
};
const noteVersion = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

/** Phase 6, milestone 7: a group chat of three, paused after its third round. */
export const dawgGroup: DawgGroup = {
  id: "g-4h8k2m0p",
  name: "Release",
  members: [dawg.id, "d-00000002", "d-00000003"],
  lead: dawg.id,
  answers: "lead",
  limits: { rounds: 3, turns: 8 },
  sessionId: "s-group",
  state: "paused",
  stateDetail: "Paused after 3 rounds",
  pause: { limit: "rounds", count: 3 },
  readOnly: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};
const groupBase = { groupId: dawgGroup.id, seq: 1, time: 1_700_000_000_000 };
/** The group chat's session, as `dawg.group.open` answers. */
const groupChat: SessionSummary = {
  ...summary,
  id: "s-group",
  cwd: "/Users/me/.dawg/dawgs/groups/g-4h8k2m0p",
  projectDir: "/Users/me/.dawg/dawgs/groups/g-4h8k2m0p",
  group: { id: dawgGroup.id, pause: { limit: "rounds", count: 3 } },
};
const dawgSamples = {
  "dawg.list": {
    params: {},
    result: dawgList,
    badParams: [],
    badResult: { dawgs: [{ ...dawg, mode: "bypassPermissions" }], unreadable: [] },
  },
  "dawg.watch": {
    params: {},
    result: { ...dawgList, lastSeqs: { [dawg.id]: 3 } },
    badParams: [],
    badResult: { dawgs: [{ ...dawg, state: "asleep" }], unreadable: [], lastSeqs: {} },
  },
  "dawg.get": {
    params: { dawgId: dawg.id },
    result: {
      dawg,
      instructions: "You find things out.",
      instructionsProblem: null,
      grants: dawgGrants,
    },
    badParams: { dawgId: "../../etc" },
    badResult: { dawg },
  },
  "dawg.create": {
    params: {
      name: "Rex",
      description: "Finds papers on batteries.",
      from: { kind: "startingRole" as const, id: "researcher" },
      picture: { kind: "drawing" as const, drawing: "mark" as const, color: "blue" as const },
    },
    result: { dawg },
    badParams: { name: "Rex", from: { kind: "startingRole" } },
    badResult: { dawg: { ...dawg, id: "rex" } },
  },
  "dawg.update": {
    // Milestone 12: limits of its own on its runs; null puts one back to the default.
    params: {
      dawgId: dawg.id,
      role: "Librarian",
      mode: "acceptEdits" as const,
      paused: true,
      budgets: { minutesPerRun: 10, tokensPerRun: null },
    },
    result: { dawg: { ...dawg, role: "Librarian", paused: true, state: "paused" as const } },
    badParams: { dawgId: dawg.id, mode: "bypassPermissions" },
    badResult: { dawg: null },
  },
  "dawg.setInstructions": {
    params: { dawgId: dawg.id, instructions: "You find papers on batteries." },
    result: { dawg },
    badParams: { dawgId: dawg.id },
    badResult: {},
  },
  "dawg.delete": {
    params: { dawgId: dawg.id, forGood: true },
    result: {},
    badParams: { dawgId: "rex" },
    badResult: null,
  },
  "dawg.startingRoles": {
    params: {},
    result: { roles: [startingRole] },
    badParams: [],
    badResult: { roles: [{ ...startingRole, tools: "none" }] },
  },
  // Milestone 4 (dawg-tab.ts).
  "dawg.settings": {
    params: {},
    // Milestone 12: "Pause all" and the default limits on runs too.
    result: {
      settings: {
        order: [dawg.id],
        hopsPerChain: 1,
        pauseAll: false,
        budgets: { minutesPerRun: 20, runsPerDay: 12 },
      },
      problem: null,
      // Milestone 16: a terminal's `dawg dawgs host` runs the dawgs' work, not this engine.
      host: {
        here: false,
        holder: {
          pid: 4242,
          host: "studio.local",
          since: "2026-12-16T09:00:00.000Z",
          by: "terminal" as const,
          lock: "/Users/me/.dawg/dawgs/host.lock",
        },
        problem: null,
        onBattery: false,
      },
    },
    badParams: [],
    badResult: { settings: { order: ["rex"] }, problem: null },
  },
  "dawg.setSettings": {
    // Milestone 6: the hop limit too.
    params: { order: [dawg.id], hopsPerChain: 2 },
    result: { settings: { order: [dawg.id] }, problem: null },
    badParams: { order: ["../../etc"], hopsPerChain: 5 },
    badResult: { settings: {} },
  },
  "dawg.setPicture": {
    params: { dawgId: dawg.id, image: "iVBORw0KGgo=" },
    result: {
      dawg: { ...dawg, picture: { kind: "image" as const, id: "0123456789abcdef" } },
    },
    badParams: { dawgId: dawg.id, image: "<svg/>" },
    badResult: { dawg: { ...dawg, picture: { kind: "image", id: "../x" } } },
  },
  "dawg.picture": {
    params: { dawgId: dawg.id },
    result: { image: "iVBORw0KGgo=" },
    badParams: { dawgId: "rex" },
    badResult: { image: "" },
  },
  "dawg.chats": {
    params: { dawgId: dawg.id, includeArchived: true },
    result: { chats: [chat, { ...chat, id: "s-other", dawg: { id: dawg.id, main: false } }] },
    badParams: { dawgId: "rex" },
    badResult: { chats: [{ ...chat, dawg: { id: dawg.id } }] },
  },
  "dawg.openChat": {
    params: { dawgId: dawg.id, chat: { kind: "saved" as const, sessionId: chat.id } },
    // Milestone 9: a chat waiting on the person's answer to two of Rex's proposals.
    result: {
      ...snapshot,
      session: chat,
      pending: [
        { kind: "permission" as const, turnId: "t1", request: proposalRequest },
        { kind: "permission" as const, turnId: "t1", request: editRequest },
        // Milestone 15: and a job it asks to make.
        { kind: "permission" as const, turnId: "t1", request: jobRequest },
        // Milestone 18: and one that starts on an event.
        { kind: "permission" as const, turnId: "t1", request: triggerRequest },
      ],
    },
    badParams: { dawgId: dawg.id, chat: { kind: "saved" } },
    badResult: {
      ...snapshot,
      session: chat,
      pending: [
        {
          kind: "permission",
          turnId: "t1",
          request: { ...proposalRequest, dawg: { ...dawgProposal, grants: [{ kind: "disk" }] } },
        },
      ],
    },
  },
  "dawg.export": {
    params: { dawgId: dawg.id, folder: "/Users/me/Desktop/rex" },
    result: { folder: "/Users/me/Desktop/rex" },
    badParams: { dawgId: dawg.id, folder: "" },
    badResult: {},
  },
  "dawg.importPreview": {
    params: { folder: "/Users/me/Desktop/rex" },
    result: { proposal: { ...dawgProposal, by: null, grants: [] } },
    badParams: { folder: 7 },
    badResult: { proposal: { ...dawgProposal, picture: { kind: "image" } } },
  },
  // Milestone 12: runs with nobody there (dawg-runs.ts).
  "dawg.send": {
    params: { dawgId: dawg.id, message: "Check the dependencies for updates." },
    result: { run: queuedRun },
    badParams: { dawgId: dawg.id, message: "" },
    badResult: { run: { ...queuedRun, runId: "run-1" } },
  },
  "dawg.runs": {
    params: { dawgId: dawg.id, limit: 20 },
    result: {
      runs: [queuedRun, { ...queuedRun, status: "working" as const, elsewhere: true }, endedRun],
    },
    badParams: { dawgId: dawg.id, limit: 0 },
    badResult: { runs: [{ ...endedRun, report: { ...endedRun.report, outcome: "done" } }] },
  },
  "dawg.stop": {
    params: { dawgId: dawg.id, runId: queuedRun.runId },
    result: { stopped: true },
    badParams: { dawgId: dawg.id },
    badResult: {},
  },
  // Milestone 17: the workspace and copies of repositories (dawg-workspace.ts).
  "dawg.workspace": {
    params: { dawgId: dawg.id },
    result: dawgWorkspace,
    badParams: { dawgId: "rex" },
    badResult: { ...dawgWorkspace, disk: { ...dawgWorkspace.disk, limit: 0 } },
  },
  "dawg.clone.make": {
    params: { dawgId: dawg.id, source: "/Users/me/code/tally" },
    result: { clone: dawgClone },
    badParams: { dawgId: dawg.id, source: "" },
    badResult: { clone: { ...dawgClone, base: "main" } },
  },
  "dawg.clone.branch": {
    params: { dawgId: dawg.id, clone: "tally", branch: "csv-date-order" },
    result: {
      branch: dawgClone.branches[0] as DawgClone["branches"][number],
      commits: [{ commit: COMMIT_B, subject: "Read day-first dates", at: 1_700_000_000_000 }],
      changes: [
        {
          path: "src/tally/import/csv.py",
          status: "changed" as const,
          added: 18,
          removed: 6,
          code: null,
        },
        {
          path: ".vscode/tasks.json",
          status: "added" as const,
          added: null,
          removed: null,
          code: "editor" as const,
        },
      ],
      more: 0,
    },
    badParams: { dawgId: dawg.id, clone: "../tally", branch: "main" },
    badResult: {
      branch: dawgClone.branches[0],
      commits: [],
      changes: [{ path: "a.py", status: "renamed", added: 1, removed: 0 }],
      more: 0,
    },
  },
  "dawg.clone.diff": {
    params: {
      dawgId: dawg.id,
      clone: "tally",
      commit: COMMIT_B,
      path: "src/tally/import/csv.py",
    },
    result: {
      lines: [
        { kind: "hunk" as const, text: "@@ -1,3 +1,4 @@ def read_date(text, order=None):" },
        { kind: "removed" as const, text: '    return datetime.strptime(text, "%m/%d/%Y").date()' },
        { kind: "added" as const, text: "    if order is None:" },
      ],
      cut: false,
    },
    badParams: { dawgId: dawg.id, clone: "tally", commit: "main", path: "a.py" },
    badResult: { lines: [{ kind: "moved", text: "x" }], cut: false },
  },
  "dawg.clone.bring": {
    params: {
      dawgId: dawg.id,
      clone: "tally",
      branch: "csv-date-order",
      commit: COMMIT_B,
      as: "dawg/rex/csv-date-order",
    },
    result: {
      brought: {
        branch: "csv-date-order",
        as: "dawg/rex/csv-date-order",
        commit: COMMIT_B,
        at: 1_700_000_000_000,
        repository: "/Users/me/code/tally",
        commits: 2,
      },
    },
    badParams: {
      dawgId: dawg.id,
      clone: "tally",
      branch: "--upload-pack=touch",
      commit: COMMIT_B,
      as: "dawg/rex/x",
    },
    badResult: { brought: { branch: "main", as: "dawg/rex/main", commit: "main", at: 1 } },
  },
  // Milestone 13: reports the person has read (dawg-activity.ts).
  "dawg.markRead": {
    params: { dawgId: dawg.id, runIds: [endedRun.runId] },
    result: {},
    badParams: { dawgId: dawg.id, runIds: [] },
    badResult: null,
  },
  // Milestone 15: a dawg's jobs (dawg-jobs.ts).
  "dawg.jobs": {
    params: { dawgId: dawg.id },
    result: {
      jobs: [job, { ...job, id: "4e5f6a7b", paused: true, lastRun: null, caughtUp: null }, triggerJob],
      problem: null,
    },
    badParams: { dawgId: "rex" },
    badResult: { jobs: [{ ...job, id: "job-1" }], problem: null },
  },
  "dawg.job.update": {
    params: { dawgId: dawg.id, jobId: job.id, paused: true, cron: "30 8 * * *" },
    result: { job: { ...job, paused: true } },
    badParams: { dawgId: dawg.id, jobId: job.id, cron: "" },
    badResult: { job: { ...job, mode: "careful" } },
  },
  "dawg.job.remove": {
    params: { dawgId: dawg.id, jobId: job.id },
    result: { removed: true },
    badParams: { dawgId: dawg.id, jobId: "x" },
    badResult: { removed: "yes" },
  },
  "dawg.job.run": {
    params: { dawgId: dawg.id, jobId: job.id },
    result: { run: { ...queuedRun, run: jobRun.run } },
    badParams: { dawgId: dawg.id },
    badResult: { run: { ...queuedRun, run: { ...jobRun.run, job: { id: "x" } } } },
  },
  // Milestone 5 (dawg-memory.ts).
  "dawg.memory": {
    params: { dawgId: dawg.id },
    result: {
      index: { name: "MEMORY.md", bytes: 412 },
      notes: [{ name: "release-notes.md", bytes: 1_200 }],
      unlisted: 0,
      days: ["2026-12-15", "2026-12-11"],
      changes: [
        memoryChange,
        {
          ...memoryChange,
          id: "c-1a2b3c4d5e6f",
          note: "release-notes.md",
          kind: "changed" as const,
          line: "release-notes.md changed",
          about: "note" as const,
          chat: undefined,
          person: true,
          undone: true,
        },
        {
          ...memoryChange,
          id: "c-2a2b3c4d5e6f",
          note: "n01.md",
          notes: ["n01.md", "n02.md", "n03.md", "n04.md"],
          kind: "changed" as const,
          line: "4 notes changed",
          about: "note" as const,
          chat: undefined,
          outside: true,
          undoLeaves:
            "Undo puts back the others, and leaves n04.md as it is: its text was too long to keep.",
        },
      ],
      problem: null,
    },
    badParams: { dawgId: "rex" },
    badResult: { index: null, notes: [], unlisted: 0, days: ["yesterday"], changes: [], problem: null },
  },
  "dawg.memory.read": {
    params: { dawgId: dawg.id, page: { kind: "day" as const, day: "2026-12-15" } },
    result: { text: "# 10:41 Notes for 0.9\n\nPlanned the notes.\n", version: noteVersion, problem: null },
    badParams: { dawgId: dawg.id, page: { kind: "note", name: "../dawg.json" } },
    badResult: { text: "", problem: null },
  },
  "dawg.memory.write": {
    params: { dawgId: dawg.id, name: "MEMORY.md", text: "- You ship on Fridays.\n", version: "none" },
    result: { written: true, text: "- You ship on Fridays.\n", version: noteVersion, change: memoryChange },
    badParams: { dawgId: dawg.id, name: ".hidden", text: "", version: "none" },
    badResult: { written: true, version: noteVersion },
  },
  "dawg.memory.undo": {
    params: { dawgId: dawg.id, changeId: memoryChange.id, undone: false },
    result: { change: { ...memoryChange, undone: true } },
    badParams: { dawgId: dawg.id, changeId: "1" },
    badResult: { change: { ...memoryChange, kind: "moved" } },
  },
  "dawg.about": {
    params: {},
    result: { text: "I make Tally, an app that splits a bill.", version: noteVersion, problem: null },
    badParams: [],
    badResult: { text: 4, version: noteVersion, problem: null },
  },
  "dawg.setAbout": {
    params: { text: "Plain and short, please.", version: noteVersion },
    result: { written: false, text: "Dates day first.", version: noteVersion },
    badParams: { text: "Plain and short, please." },
    badResult: { written: "no", text: null, version: noteVersion },
  },
  "dawg.grant": {
    params: {
      dawgId: dawg.id,
      grant: { kind: "folder" as const, path: "/Users/me/papers", write: true },
    },
    result: { grants: dawgGrants },
    badParams: { dawgId: dawg.id, grant: { kind: "folder" } },
    badResult: { grants: { ...dawgGrants, hosts: "*" } },
  },
  "dawg.revoke": {
    params: { dawgId: dawg.id, grant: { kind: "host" as const, host: "*.arxiv.org" } },
    result: { grants: { ...dawgGrants, hosts: [] } },
    badParams: { dawgId: dawg.id, grant: { kind: "address", host: "10.0.0.1" } },
    badResult: {},
  },
  // Milestone 7: group chats (dawg-groups.ts).
  "dawg.group.list": {
    params: {},
    result: {
      groups: [dawgGroup],
      unreadable: [
        {
          id: "g-00000009",
          problem: "newer" as const,
          message: "Made by a newer Dawg Code.",
          name: "Launch",
        },
      ],
    },
    badParams: [],
    badResult: { groups: [{ ...dawgGroup, id: "release" }], unreadable: [] },
  },
  "dawg.group.create": {
    params: {
      name: "Release",
      members: [dawg.id, "d-00000002", "d-00000003"],
      lead: dawg.id,
      limits: { rounds: 4 },
    },
    result: { group: { ...dawgGroup, state: "resting" as const, stateDetail: null, pause: null } },
    badParams: { name: "Release", members: ["rex", "scout"] },
    badResult: { group: { ...dawgGroup, answers: "anyone" } },
  },
  "dawg.group.update": {
    params: { groupId: dawgGroup.id, answers: "everyone" as const, limits: { turns: 12 } },
    result: { group: { ...dawgGroup, answers: "everyone" as const } },
    badParams: { groupId: dawgGroup.id, limits: { rounds: 0 } },
    badResult: { group: { ...dawgGroup, limits: { rounds: 3 } } },
  },
  "dawg.group.delete": {
    params: { groupId: dawgGroup.id },
    result: {},
    badParams: { groupId: dawg.id },
    badResult: null,
  },
  "dawg.group.open": {
    params: { groupId: dawgGroup.id },
    result: { ...snapshot, session: groupChat },
    badParams: { groupId: "../g-4h8k2m0p" },
    badResult: { ...snapshot, session: { ...groupChat, group: { id: dawgGroup.id } } },
  },
  "dawg.group.continue": {
    params: { groupId: dawgGroup.id },
    result: { turnId: "turn-12" },
    badParams: {},
    badResult: { turnId: "" },
  },
};

export const methodSamples: MethodSamples = {
  ...pluginSamples,
  ...dawgSamples,
  initialize: {
    params: {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: "test", version: "0.0.0" },
      capabilities: {},
    },
    result: {
      protocolVersion: PROTOCOL_VERSION,
      engine: { name: "engine", version: "0.0.0" },
      capabilities: { methods: ["initialize"], events: ["session.status"], maxMessageLength: null },
    },
    badParams: { protocolVersion: "1", client: { name: "test", version: "0" } },
    badResult: { protocolVersion: 1, engine: { name: "engine" } },
  },
  "session.create": {
    params: {
      cwd,
      mode: "plan",
      mcpServers: { docs: { type: "http", url: "https://docs.example.com/mcp" } },
      strictMcpConfig: false,
      agents: { reviewer: { description: "Reviews code", prompt: "You review code.", tools: ["Read"] } },
      agent: "reviewer",
      // Round 7 follow-up: structured output.
      outputFormat: {
        type: "json_schema",
        schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      },
    },
    result: { ...snapshot, session: { ...snapshot.session, agent: "reviewer" } },
    badParams: { cwd: "" },
    badResult: { ...snapshot, pending: [{ kind: "telepathy" }] },
  },
  "session.resume": {
    params: {
      sessionId: "s1",
      mcpServers: { docs: { command: "npx", args: ["docs-server"] } },
      strictMcpConfig: true,
      agents: { reviewer: { description: "Reviews code" } },
    },
    // Round 7: a resumed session's workflow runs, and a Workflow call waiting with its plan.
    result: {
      ...snapshot,
      pending: [{ kind: "permission", turnId: "t1", request: workflowRequest }],
      workflows: [{ ...workflowRun, status: "stopped", error: "The session closed." }],
    },
    badParams: { sessionId: 7 },
    badResult: { session: summary },
  },
  "session.fork": {
    params: { sessionId: "s1", point: { position: "beforeTurn", turnId: "t2" } },
    result: {
      ...snapshot,
      session: {
        ...summary,
        id: "s2",
        forkedFrom: { sessionId: "s1", point: { position: "beforeTurn", turnId: "t2" } },
      },
    },
    badParams: { sessionId: "s1", point: { position: "beforeTurn" } },
    badResult: { ...snapshot, activeTurnId: 3 },
  },
  "session.list": {
    params: { includeArchived: true, limit: 50 },
    result: { sessions: [summary], nextCursor: null },
    badParams: { limit: 0 },
    badResult: { sessions: [{ ...summary, status: "sleeping" }], nextCursor: null },
  },
  "session.rename": {
    params: { sessionId: "s1", title: "New title" },
    result: { session: { ...summary, title: "New title" } },
    badParams: { sessionId: "s1", title: "" },
    badResult: { session: { ...summary, archived: "no" } },
  },
  "session.archive": {
    params: { sessionId: "s1" },
    result: { session: { ...summary, archived: true } },
    badParams: { sessionId: "s1", archived: "yes" },
    badResult: {},
  },
  "session.delete": {
    params: { sessionId: "s1" },
    result: {},
    badParams: { sessionId: "" },
    badResult: null,
  },
  "session.prompt": {
    params: {
      sessionId: "s1",
      prompt: {
        content: [
          { type: "text", text: "Why does this fail?" },
          { type: "image", mediaType: "image/png", data: "iVBORw0KGgo=" },
        ],
        mentions: [{ path: "src/a.ts", startLine: 1, endLine: 20 }],
      },
    },
    result: { turnId: "t1" },
    badParams: { sessionId: "s1", prompt: { content: [] } },
    badResult: { turnId: "" },
  },
  "session.interrupt": {
    params: { sessionId: "s1" },
    result: { interrupted: true },
    badParams: {},
    badResult: { interrupted: "yes" },
  },
  "session.setMode": {
    params: { sessionId: "s1", mode: "acceptEdits", forSession: true },
    result: { mode: "acceptEdits" },
    badParams: { sessionId: "s1", mode: "yolo" },
    badResult: { mode: "yolo" },
  },
  "session.setModel": {
    params: { sessionId: "s1", model: "qwen-coder" },
    result: { model: "qwen-coder", modelInfo, effort: null },
    badParams: { sessionId: "s1", model: "" },
    badResult: { model: "qwen-coder" },
  },
  "session.setEffort": {
    params: { sessionId: "s1", effort: "high" },
    result: { effort: "high" },
    badParams: { sessionId: "s1", effort: "" },
    badResult: { effort: 3 },
  },
  "session.command": {
    params: { sessionId: "s1", name: "compact", args: "keep the test names" },
    result: { output: null, turnId: null, openedSession: null },
    badParams: { sessionId: "s1", name: "" },
    badResult: { output: null, turnId: null },
  },
  "session.replay": {
    params: { sessionId: "s1", afterSeq: 0, limit: 100 },
    result: {
      events: [
        {
          event: "session.status",
          payload: { ...base, status: "working", waitingOn: null, message: null },
        },
      ],
      lastSeq: 1,
      hasMore: false,
    },
    badParams: { sessionId: "s1", afterSeq: -1 },
    badResult: {
      events: [{ event: "session.status", payload: { ...base, status: "dancing" } }],
      lastSeq: 1,
      hasMore: false,
    },
  },
  "session.checkpoints": {
    params: { sessionId: "s1" },
    result: {
      checkpoints: [
        {
          id: "turn-4",
          turnId: "turn-4",
          time: 1_700_000_000_000,
          prompt: "Add a greeting",
          tracked: true,
          files: [{ path: `${cwd}/hello.txt`, change: "created" }],
          restore: [{ path: `${cwd}/hello.txt`, action: "delete", changedOutside: false }],
        },
      ],
      retention: 100,
    },
    badParams: { sessionId: "" },
    badResult: {
      checkpoints: [{ id: "turn-4", turnId: "turn-4", time: 1, prompt: "", tracked: true, files: [], restore: [{ path: "/a", action: "shred", changedOutside: false }] }],
      retention: 100,
    },
  },
  "session.rewind": {
    params: { sessionId: "s1", checkpointId: "turn-4", action: "both" },
    result: {
      outcome: "done",
      conflicts: [],
      files: { restored: [`${cwd}/readme.md`], deleted: [`${cwd}/hello.txt`], skipped: [] },
      session: snapshot,
      prompt: "Add a greeting",
    },
    badParams: { sessionId: "s1", checkpointId: "turn-4", action: "undo-everything" },
    badResult: { outcome: "maybe", conflicts: [], files: null, session: null, prompt: null },
  },
  "background.output": {
    params: { sessionId: "s1", taskId: "bg1" },
    result: { text: "listening on :3000\n", nextOffset: 19, totalBytes: 19, done: false },
    badParams: { sessionId: "s1", taskId: "bg1", limit: 0 },
    badResult: { text: 1, nextOffset: 0, totalBytes: 0, done: false },
  },
  "background.stop": {
    params: { sessionId: "s1", taskId: "bg1" },
    result: { stopped: true },
    badParams: { sessionId: "s1" },
    badResult: {},
  },
  "schedules.cancel": {
    params: { sessionId: "s1", id: "a1b2c3d4" },
    result: { cancelled: true },
    badParams: { sessionId: "s1", id: "" },
    badResult: { cancelled: "yes" },
  },
  // Added in review (round 8).
  "schedules.hold": {
    params: { sessionId: "s1", held: true },
    result: { held: true },
    badParams: { sessionId: "s1", held: "yes" },
    badResult: { held: 1 },
  },
  // Added (Phase 5, round 7): stopping a workflow run and its agents.
  "workflow.cancel": {
    params: { sessionId: "s1", runId: "wf-1a2b3c4d" },
    result: { stopped: true },
    badParams: { sessionId: "s1", runId: "" },
    badResult: { stopped: "yes" },
  },
  // Added (round 8): pausing, resuming, restarting one agent and saving a workflow run.
  "workflow.pause": {
    params: { sessionId: "s1", runId: "wf-1a2b3c4d" },
    result: { paused: true, reason: null },
    badParams: { sessionId: "s1" },
    badResult: { paused: true },
  },
  "workflow.resume": {
    params: { sessionId: "s1", runId: "wf-1a2b3c4d" },
    result: { resumed: false, reason: "That workflow has already ended." },
    badParams: { sessionId: "s1", runId: "" },
    badResult: { resumed: "yes", reason: null },
  },
  "workflow.restartAgent": {
    params: { sessionId: "s1", runId: "wf-1a2b3c4d", index: 2 },
    result: { restarted: true, reason: null },
    badParams: { sessionId: "s1", runId: "wf-1a2b3c4d", index: -1 },
    badResult: { restarted: true },
  },
  "workflow.save": {
    params: { sessionId: "s1", runId: "wf-1a2b3c4d", name: "triage", location: "project" },
    result: {
      saved: false,
      path: "/Users/me/code/app/.dawg/workflows/triage.js",
      name: "triage",
      exists: true,
      reason: "A saved workflow called triage is already there.",
    },
    badParams: { sessionId: "s1", runId: "wf-1a2b3c4d", location: "claude" },
    badResult: { saved: true, path: "/x.js", name: "x", reason: null },
  },
  "subagent.stop": {
    params: { sessionId: "s1", agentId: "agent-1" },
    result: { stopped: true },
    badParams: { sessionId: "s1", agentId: "" },
    badResult: { stopped: "yes" },
  },
  // Added (Phase 4, round 5): the person's own message to a stopped or finished agent.
  "subagent.send": {
    params: { sessionId: "s1", agentId: "agent-1", message: "Carry on with the tests too." },
    result: { agent: { ...subagentInfo, status: "queued", background: true } },
    badParams: { sessionId: "s1", agentId: "agent-1", message: "  " },
    badResult: { agent: { ...subagentInfo, status: "thinking" } },
  },
  "project.inspect": {
    params: { projectDir: "/Users/me/tally" },
    result: compatReport,
    badParams: { projectDir: "" },
    badResult: { ...compatReport, items: [{ ...compatReport.items[0], status: "maybe" }] },
  },
  "project.trust": {
    params: { projectDir: "/Users/me/tally", hash: "sha256:9f2c", approved: true },
    result: { approved: true },
    badParams: { projectDir: "/Users/me/tally", hash: "", approved: true },
    badResult: { approved: "yes" },
  },
  // Round 9: a failed language server started again.
  "lsp.restart": {
    params: { projectDir: "/Users/me/tally", server: "gopls" },
    result: { state: "running", failure: null },
    badParams: { projectDir: "/Users/me/tally", server: "" },
    badResult: { state: "stopped", failure: null },
  },
  // Round 8: auto mode's rules for Settings → Permissions.
  "autoMode.inspect": {
    params: { projectDir: "/Users/me/tally" },
    result: {
      projectDir: "/Users/me/tally",
      lists: {
        allow: {
          rules: [
            {
              text: "Deploying to staging.example.com is fine.",
              from: "own",
              path: "/Users/me/.dawg/settings.json",
              cut: false,
            },
            { text: "Reading the project: any file in it.", from: "default", path: null, cut: false },
          ],
          defaults: "spliced",
          splicedAt: 1,
          setBy: ["/Users/me/.dawg/settings.json"],
          omitted: 0,
        },
        soft_deny: { rules: [], defaults: "replaced", splicedAt: null, setBy: [], omitted: 0 },
        hard_deny: { rules: [], defaults: "kept", splicedAt: null, setBy: [], omitted: 0 },
        environment: { rules: [], defaults: "kept", splicedAt: null, setBy: [], omitted: 0 },
      },
      defaults: {
        allow: ["Reading the project: any file in it."],
        soft_deny: [],
        hard_deny: [],
        environment: [],
      },
      files: [
        {
          path: "/Users/me/.dawg/settings.json",
          origin: "dawg",
          exists: true,
          sets: ["allow"],
          problems: [],
        },
        {
          path: "/Users/me/.claude/settings.json",
          origin: "claude",
          exists: false,
          sets: null,
          problems: [],
        },
      ],
      ignored: [
        {
          path: "/Users/me/tally/.claude/settings.json",
          reason: "A project cannot change what auto mode allows.",
        },
      ],
      classifyAllShell: false,
      disabled: false,
      model: { asked: "claude-sonnet-4-6", from: "/Users/me/.claude/settings.json" },
    },
    badParams: { projectDir: "" },
    badResult: {
      projectDir: null,
      lists: {},
      defaults: {},
      files: [],
      ignored: [],
      classifyAllShell: "no",
      disabled: false,
    },
  },
  "autoMode.critique": {
    params: {},
    result: {
      kind: "reviewed",
      text: "Entry allow 1 is clear.",
      model: "qwen3-4b",
      sent: 1,
      cut: 0,
      leftOut: 0,
      truncated: false,
      notes: [],
    },
    badParams: null,
    badResult: { kind: "maybe" },
  },
  "hooks.list": {
    params: { projectDir: "/Users/me/tally" },
    result: { projectDir: "/Users/me/tally", hooks: [hookInfo, httpHookInfo], disabledBy: null },
    badParams: { projectDir: 3 },
    badResult: {
      projectDir: "/Users/me/tally",
      hooks: [{ ...hookInfo, enabled: "yes" }],
      disabledBy: null,
    },
  },
  "hooks.setEnabled": {
    params: { projectDir: "/Users/me/tally", id: hookInfo.id, enabled: false },
    result: { enabled: false },
    badParams: { projectDir: "/Users/me/tally", id: "", enabled: false },
    badResult: { enabled: null },
  },
  // Added (Phase 4, round 5): a project's WorktreeCreate and WorktreeRemove hooks for the app.
  "worktreeHooks.create": {
    params: { projectDir: "/Users/me/tally", name: "fix-login" },
    result: { path: "/Users/me/tally-worktrees/fix-login", waitingForApproval: false },
    badParams: { projectDir: "/Users/me/tally", name: "" },
    badResult: { path: 3, waitingForApproval: false },
  },
  "worktreeHooks.remove": {
    params: {
      projectDir: "/Users/me/tally",
      worktreePath: "/Users/me/tally-worktrees/fix-login",
      sessionId: "s1",
      confirmed: true,
    },
    result: { handled: true, removed: false, reason: "The WorktreeRemove hook failed." },
    badParams: { projectDir: "/Users/me/tally" },
    badResult: { handled: "yes", removed: false, reason: null },
  },
  "project.skills": {
    params: { projectDir: "/Users/me/tally" },
    result: {
      projectDir: "/Users/me/tally",
      skills: [skillInfo],
      commands: [
        {
          ...skillInfo,
          name: "frontend:test",
          kind: "command",
          description: "Run the frontend tests",
          argumentHint: null,
          source: {
            path: "/Users/me/.claude/commands/frontend/test.md",
            origin: "claude",
            scope: "user",
          },
          modelInvocable: false,
          status: "loaded",
          notes: [],
        },
      ],
    },
    badParams: { projectDir: "" },
    badResult: { projectDir: null, skills: [{ ...skillInfo, kind: "agent" }], commands: [] },
  },
  "project.subagents": {
    params: { projectDir: "/Users/me/tally" },
    result: {
      projectDir: "/Users/me/tally",
      agents: [subagentDefinition],
      folders: { user: "/Users/me/.dawg/agents", project: "/Users/me/tally/.dawg/agents" },
      defaultAgent: {
        name: "reviewer",
        source: { path: "/Users/me/tally/.dawg/settings.json", origin: "dawg", scope: "project" },
      },
    },
    badParams: { projectDir: "" },
    badResult: {
      projectDir: null,
      agents: [{ ...subagentDefinition, status: "sleeping" }],
      folders: { user: "/Users/me/.dawg/agents", project: null },
    },
  },
  "subagent.create": {
    params: {
      projectDir: "/Users/me/tally",
      scope: "project",
      name: "code-reviewer",
      description: "Reviews code for quality and tests",
      prompt: "You review code.",
      tools: ["Read", "Grep"],
      memory: "project",
      effort: "high",
      color: "blue",
    },
    result: { path: "/Users/me/tally/.dawg/agents/code-reviewer.md", agent: subagentDefinition },
    badParams: { projectDir: null, scope: "team", name: "x", description: "X" },
    badResult: { path: 3, agent: subagentDefinition },
  },
  "mcp.list": {
    params: { projectDir: "/Users/me/tally" },
    result: { projectDir: "/Users/me/tally", servers: [mcpServer], importable: 2 },
    badParams: { projectDir: 3 },
    badResult: {
      projectDir: "/Users/me/tally",
      servers: [{ ...mcpServer, state: "sleeping" }],
      importable: 0,
    },
  },
  "mcp.restart": {
    params: { projectDir: "/Users/me/tally", name: "github" },
    result: { server: mcpServer },
    badParams: { projectDir: "/Users/me/tally", name: "" },
    badResult: { server: { ...mcpServer, tools: null } },
  },
  "mcp.setEnabled": {
    params: { projectDir: null, name: "github", enabled: false },
    result: { enabled: false },
    badParams: { projectDir: null, name: "github" },
    badResult: { enabled: "no" },
  },
  "mcp.importPreview": {
    params: {},
    result: {
      from: "/Users/me/.claude.json",
      to: "/Users/me/.dawg/mcp.json",
      hash: "sha256:abc",
      items: [
        {
          name: "github",
          project: null,
          transport: "stdio",
          target: "npx -y @modelcontextprotocol/server-github",
          secrets: ["env GITHUB_TOKEN"],
          action: "copy",
          reason: null,
        },
      ],
    },
    badParams: null,
    badResult: { from: "/Users/me/.claude.json", to: "x", hash: null, items: [{ name: "" }] },
  },
  "mcp.import": {
    params: { hash: "sha256:abc" },
    result: { imported: 1, path: "/Users/me/.dawg/mcp.json" },
    badParams: { hash: "" },
    badResult: { imported: -1, path: "/Users/me/.dawg/mcp.json" },
  },
  "mcp.session": {
    params: { sessionId: "s1" },
    result: {
      resources: [
        {
          server: "docs",
          uri: "file://api/auth.md",
          name: "Authentication",
          description: "How the API signs requests",
          mimeType: "text/markdown",
          mention: "@docs:file://api/auth.md",
        },
      ],
      prompts: [
        {
          name: "mcp__github__pr_review",
          description: "Review a pull request (MCP)",
          argumentHint: "<number>",
          source: "user",
          kind: "command",
        },
      ],
    },
    badParams: { sessionId: "" },
    badResult: { resources: [{ server: "docs" }], prompts: [] },
  },
  "mcp.signIn": {
    params: {
      projectDir: "/Users/me/tally",
      name: "linear",
      sessionId: "s1",
      clientSecret: "typed-by-the-person",
    },
    result: {
      url: "https://auth.example.com/authorize?response_type=code&client_id=dawg&code_challenge=abc&code_challenge_method=S256&state=xyz",
    },
    badParams: { projectDir: "/Users/me/tally" },
    badResult: { url: "" },
  },
  "mcp.signOut": {
    params: { projectDir: null, name: "linear" },
    result: { server: mcpRemoteServer },
    badParams: { projectDir: null, name: "" },
    badResult: { server: { ...mcpRemoteServer, signIn: { status: "maybe", problem: null } } },
  },
  "mcp.cancelSignIn": {
    params: { projectDir: "/Users/me/tally", name: "linear" },
    result: {
      server: {
        ...mcpRemoteServer,
        signIn: { status: "signed-out", problem: null },
      },
    },
    badParams: { name: "linear" },
    badResult: { server: { ...mcpRemoteServer, signIn: { status: "signed-out" } } },
  },
  "permission.respond": {
    params: {
      sessionId: "s1",
      requestId: "p1",
      response: { behavior: "allow", scope: "always", rules: ["Bash(npm test *)"] },
    },
    result: {},
    badParams: { sessionId: "s1", requestId: "p1", response: { behavior: "maybe" } },
    badResult: null,
  },
  "question.respond": {
    params: {
      sessionId: "s1",
      requestId: "q1",
      response: {
        outcome: "answered",
        answers: [{ question: "Which database?", selected: ["SQLite"] }],
      },
    },
    result: {},
    badParams: { sessionId: "s1", requestId: "q1", response: { outcome: "answered" } },
    badResult: "ok",
  },
  "plan.respond": {
    params: {
      sessionId: "s1",
      requestId: "plan1",
      response: { decision: "approve", mode: "acceptEdits" },
    },
    result: {},
    badParams: { sessionId: "s1", requestId: "plan1", response: { decision: "approve", mode: "x" } },
    badResult: [],
  },
  "elicitation.respond": {
    params: {
      sessionId: "s1",
      requestId: "e1",
      action: "accept",
      content: { name: "tally", count: 3, public: false, colours: ["red"] },
    },
    result: {},
    badParams: { sessionId: "s1", requestId: "e1", action: "maybe" },
    badResult: "ok",
  },
  "memory.importPreview": {
    params: { projectDir: "/Users/me/tally" },
    result: {
      projectDir: "/Users/me/tally",
      from: "/Users/me/.claude/projects/-Users-me-tally/memory",
      to: "/Users/me/.dawg/projects/tally-1a2b3c/memory",
      hash: "sha256:abc",
      files: [
        { name: "MEMORY.md", bytes: 120, action: "merge", target: "MEMORY.md", reason: null },
        {
          name: "testing.md",
          bytes: 300,
          action: "keep-both",
          target: "testing.claude-code.md",
          reason: "dawg has a different testing.md, which stays as it is.",
        },
      ],
      indexLines: ["- [Testing](testing.claude-code.md): run the suite with pnpm test"],
      heading: "## Imported from Claude Code's memory (2026-12-04)",
      importedAt: null,
    },
    badParams: { projectDir: "" },
    badResult: { projectDir: "/Users/me/tally", from: null, to: "x", hash: null, files: [{}] },
  },
  "memory.import": {
    params: { projectDir: "/Users/me/tally", hash: "sha256:abc" },
    result: {
      copied: 1,
      renamed: 1,
      indexLines: 1,
      path: "/Users/me/.dawg/projects/tally-1a2b3c/memory",
    },
    badParams: { projectDir: "/Users/me/tally" },
    badResult: { copied: -1, renamed: 0, indexLines: 0, path: "x" },
  },
  "outputStyles.list": {
    params: { projectDir: "/Users/me/tally", sessionId: "s1" },
    result: {
      projectDir: "/Users/me/tally",
      styles: [outputStyleDefault, outputStyleCustom],
      selected: outputStyleChoice,
      active: "default",
      files: {
        local: "/Users/me/tally/.dawg/settings.local.json",
        user: "/Users/me/.dawg/settings.json",
      },
    },
    badParams: { projectDir: "" },
    badResult: {
      projectDir: null,
      styles: [{ ...outputStyleCustom, status: "sleeping" }],
      selected: outputStyleChoice,
      active: null,
      files: { local: null, user: "x" },
    },
  },
  "outputStyles.select": {
    params: { projectDir: "/Users/me/tally", name: "Diagrams first", scope: "local" },
    result: {
      name: "Diagrams first",
      path: "/Users/me/tally/.dawg/settings.local.json",
      selected: outputStyleChoice,
    },
    badParams: { projectDir: "/Users/me/tally", name: "", scope: "project" },
    badResult: { name: "Diagrams first", path: "x" },
  },
  "pullRequest.status": {
    params: { sessionId: "s1", refresh: true },
    result: { status: pullRequestStatus },
    badParams: { sessionId: "" },
    badResult: { status: { ...pullRequestStatus, checking: "no" } },
  },
  "pullRequest.watch": {
    params: { sessionId: "s1", watching: true },
    result: {
      status: {
        ...pullRequestStatus,
        pullRequest: null,
        problem: {
          kind: "signed-out",
          message: "gh is not signed in to github.com.",
          fix: "Run gh auth login in a terminal.",
        },
      },
    },
    badParams: { sessionId: "s1" },
    badResult: {
      status: {
        ...pullRequestStatus,
        problem: { kind: "offline", message: "x", fix: null },
      },
    },
  },
  "pullRequest.failedLog": {
    params: { sessionId: "s1", checkId: "job:4567" },
    result: {
      log: {
        checkName: "test (macos-latest)",
        workflow: "CI",
        number: 12,
        url: "https://github.com/me/tally/actions/runs/123/job/4567",
        text: "== Run tests ==\nFAIL split.test.ts\n",
        lines: 2,
        omittedLines: 0,
      },
    },
    badParams: { sessionId: "s1", checkId: "" },
    badResult: { log: { checkName: "test", text: "x", lines: -1 } },
  },
  // Round 9: the app's answer to preview.requested (preview.ts).
  "preview.respond": {
    params: {
      sessionId: "s1",
      requestId: "preview-1",
      result: {
        ok: true,
        note: "Clicked e3. The page did not change its address.",
        content: '- heading "Totals" [e1]\n- button "Split evenly" [e3]',
        image: null,
        page: { url: "http://localhost:5173/", title: "Tally" },
        cursor: null,
      },
    },
    result: {},
    badParams: {
      sessionId: "s1",
      requestId: "preview-1",
      result: { ok: true, note: "x", content: null, image: { mediaType: "image/gif", data: "" } },
    },
    badResult: null,
  },
};

type EventSamples = { [E in EventName]: { payload: EventPayloadInput<E>; bad: unknown } };

const errorInfo = {
  kind: "model_unavailable" as const,
  message: "The model server is not responding.",
  detail: null,
  retryable: true,
};

export const eventSamples: EventSamples = {
  "session.status": {
    payload: { ...base, status: "waiting", waitingOn: "permission", message: null },
    bad: { ...base, status: "waiting" },
  },
  "session.deleted": {
    payload: { ...base },
    bad: { ...base, time: -1 },
  },
  "session.updated": {
    payload: {
      ...base,
      title: "Fix the failing test",
      mode: "plan",
      model: "qwen-coder",
      modelInfo,
      effort: null,
      archived: false,
      additionalDirectories: [],
      changed: ["mode"],
    },
    bad: { ...base, title: null, mode: "plan" },
  },
  "turn.started": {
    payload: {
      ...base,
      turnId: "t1",
      prompt: { content: [{ type: "text", text: "Fix it" }] },
      command: null,
    },
    bad: { ...base, turnId: "t1", prompt: { content: [{ type: "audio" }] }, command: null },
  },
  "turn.finished": {
    payload: {
      ...base,
      turnId: "t1",
      stopReason: "completed",
      finalText: "Done.",
      error: null,
      durationMs: 1234,
      // Round 7 follow-up: the turn's structured answer.
      structuredOutput: { output: { name: "dawg" }, rejected: 1, limitReached: false },
    },
    bad: { ...base, turnId: "t1", stopReason: "bored", finalText: null, error: null, durationMs: 1 },
  },
  "message.started": {
    payload: { ...base, turnId: "t1", messageId: "m1" },
    bad: { ...base, turnId: "t1" },
  },
  "message.delta": {
    payload: { ...base, turnId: "t1", messageId: "m1", text: "Hel" },
    bad: { ...base, turnId: "t1", messageId: "m1", text: 5 },
  },
  "message.finished": {
    payload: {
      ...base,
      turnId: "t1",
      messageId: "m1",
      text: "Hello",
      reasoning: "The user greets me.",
      toolCalls: [{ toolCallId: "c1", toolName: "Read" }],
    },
    bad: { ...base, turnId: "t1", messageId: "m1", text: "Hello", reasoning: null },
  },
  "reasoning.delta": {
    payload: { ...base, turnId: "t1", messageId: "m1", text: "Thinking" },
    bad: { ...base, messageId: "m1", text: "Thinking" },
  },
  "tool.started": {
    payload: {
      ...base,
      turnId: "t1",
      messageId: "m1",
      toolCallId: "c1",
      toolName: "Read",
      input: { file_path: "/tmp/project/a.ts" },
    },
    bad: { ...base, turnId: "t1", messageId: "m1", toolCallId: "c1", toolName: "Read", input: "x" },
  },
  "tool.progress": {
    payload: {
      ...base,
      turnId: "t1",
      toolCallId: "c1",
      progress: { kind: "output", stream: "stdout", text: "PASS\n" },
    },
    bad: { ...base, turnId: "t1", toolCallId: "c1", progress: { kind: "output", text: "x" } },
  },
  "tool.finished": {
    payload: {
      ...base,
      turnId: "t1",
      toolCallId: "c1",
      toolName: "Edit",
      outcome: "success",
      content: [{ type: "text", text: "Edited a.ts" }],
      display: {
        kind: "diff",
        filePath: "/tmp/project/a.ts",
        created: false,
        hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }],
        additions: 1,
        deletions: 1,
      },
      durationMs: 12,
      // Round 7: what auto mode's safety check said about the call.
      autoMode: { decision: "allow", reason: "An edit the person asked for.", answered: true },
    },
    bad: {
      ...base,
      turnId: "t1",
      toolCallId: "c1",
      toolName: "Edit",
      outcome: "exploded",
      content: [],
      display: null,
      durationMs: null,
    },
  },
  "permission.requested": {
    payload: {
      ...base,
      turnId: "t1",
      // Round 7: a request auto mode's safety check sent to the person.
      request: {
        ...permissionRequest,
        autoMode: { decision: "ask", reason: "It pushes to the main branch.", answered: true },
      },
    },
    bad: { ...base, turnId: "t1", request: { ...permissionRequest, suggestions: "none" } },
  },
  "question.asked": {
    payload: {
      ...base,
      turnId: "t1",
      requestId: "q1",
      toolCallId: "c2",
      questions: [
        {
          question: "Which database?",
          header: "Database",
          options: [{ label: "SQLite" }, { label: "Postgres", description: "Needs a server" }],
          multiSelect: false,
        },
      ],
    },
    bad: { ...base, turnId: "t1", requestId: "q1", toolCallId: "c2", questions: [] },
  },
  "plan.proposed": {
    payload: {
      ...base,
      turnId: "t1",
      requestId: "plan1",
      toolCallId: "c3",
      plan: "# Plan\n\n1. Do the thing",
      planPath: null,
    },
    bad: { ...base, turnId: "t1", requestId: "plan1", toolCallId: "c3", planPath: null },
  },
  "request.resolved": {
    payload: {
      ...base,
      kind: "permission",
      turnId: "t1",
      requestId: "p1",
      outcome: "answered",
      response: { behavior: "deny", message: "Not now" },
    },
    bad: {
      ...base,
      kind: "plan",
      turnId: "t1",
      requestId: "plan1",
      outcome: "answered",
      response: { behavior: "deny" },
    },
  },
  "elicitation.requested": {
    payload: {
      ...base,
      turnId: "t1",
      requestId: "e1",
      toolCallId: "c4",
      server: "tracker",
      message: "Which project should the issue go in?",
      mode: "form",
      fields: [
        {
          name: "project",
          type: "select",
          title: "Project",
          description: null,
          required: true,
          options: [
            { value: "tally", title: "Tally" },
            { value: "ledger", title: null },
          ],
          default: null,
        },
        {
          name: "due",
          type: "string",
          title: "Due date",
          description: null,
          required: false,
          format: "date",
          minLength: null,
          maxLength: null,
          default: null,
        },
      ],
      url: null,
    },
    bad: {
      ...base,
      turnId: "t1",
      requestId: "e1",
      toolCallId: null,
      server: "tracker",
      message: "Sign in",
      mode: "browser",
      fields: [],
      url: "https://example.com/connect",
    },
  },
  "tasks.updated": {
    payload: { ...base, tasks },
    bad: { ...base, tasks: [{ content: "x", status: "blocked" }] },
  },
  "background.updated": {
    payload: { ...base, task: backgroundTask },
    bad: { ...base, task: { ...backgroundTask, status: "paused" } },
  },
  "schedules.updated": {
    payload: {
      ...base,
      tasks: [
        {
          id: "a1b2c3d4",
          cron: "*/5 * * * *",
          humanSchedule: "every 5 minutes",
          prompt: "check the deploy",
          recurring: true,
          loop: "fixed",
          createdAt: 1_700_000_000_000,
          nextFireAt: 1_700_000_285_000,
          lastFiredAt: null,
          fireCount: 0,
          expiresAt: 1_702_592_000_000,
          reason: null,
        },
        // Round 8: a durable task, kept for the folder across sessions and restarts.
        {
          id: "e5f6a7b8",
          cron: "3 9 * * 1-5",
          humanSchedule: "at 09:03 on weekdays",
          prompt: "summarise last night's CI runs",
          recurring: true,
          loop: null,
          createdAt: 1_700_000_000_000,
          nextFireAt: 1_700_040_000_000,
          lastFiredAt: null,
          fireCount: 0,
          expiresAt: 1_702_592_000_000,
          reason: null,
          durable: true,
        },
      ],
      active: true,
      inactiveReason: null,
    },
    bad: { ...base, tasks: [{ id: "a1b2c3d4", loop: "hourly" }], active: true, inactiveReason: null },
  },
  "workflow.updated": {
    payload: { ...base, run: workflowRun },
    bad: { ...base, run: { ...workflowRun, status: "paused" } },
  },
  // Added (round 8): a workflow saved while the session is open reaches its commands.
  "workflowCommands.updated": {
    payload: {
      ...base,
      commands: [
        {
          name: "triage",
          description: "Sort the open issues by area",
          argumentHint: "[args]",
          source: "project",
          workflow: true,
        },
      ],
    },
    bad: {
      ...base,
      commands: [{ name: "triage", description: "", argumentHint: null, workflow: false }],
    },
  },
  "subagent.updated": {
    payload: { ...base, agent: subagentInfo },
    bad: { ...base, agent: { ...subagentInfo, status: "sleeping" } },
  },
  "hook.ran": {
    payload: {
      ...base,
      turnId: "t1",
      toolCallId: "c1",
      hook: {
        event: "PreToolUse",
        matcher: "Bash",
        type: "command",
        command: "./scripts/check-command.sh",
        source: hookSource,
      },
      outcome: "blocked",
      exitCode: 2,
      durationMs: 41,
      decision: "deny",
      message: "rm -rf is not allowed in this project",
    },
    bad: {
      ...base,
      turnId: "t1",
      toolCallId: "c1",
      hook: { event: "PreToolUse", matcher: null, type: "command", command: "x", source: hookSource },
      outcome: "exploded",
      exitCode: 1,
      durationMs: 1,
      decision: null,
      message: null,
    },
  },
  "hook.skipped": {
    payload: { ...base, turnId: "t1", projectDir: "/Users/me/tally", sources: [hookSource] },
    bad: { ...base, turnId: "t1", projectDir: "/Users/me/tally", sources: [{ path: "" }] },
  },
  "usage.updated": {
    payload: { ...base, usage },
    bad: { ...base, usage: { ...usage, contextUsed: -1 } },
  },
  "prompt.progress": {
    payload: { ...base, turnId: "t1", total: 2000, cached: 1800, processed: 1900 },
    bad: { ...base, turnId: "t1", total: 2000, cached: 1800 },
  },
  "compaction.started": {
    payload: {
      ...base,
      compactionId: "k1",
      trigger: "manual",
      turnId: null,
      contextUsed: 90000,
      contextWindow: 131072,
      focus: "keep test names",
    },
    bad: { ...base, compactionId: "k1", trigger: "sometimes", turnId: null },
  },
  "compaction.finished": {
    payload: {
      ...base,
      compactionId: "k1",
      outcome: "completed",
      summary: "Goal: fix the test.",
      contextBefore: 90000,
      contextAfter: 12000,
      error: null,
    },
    bad: { ...base, compactionId: "k1", outcome: "completed" },
  },
  "statusLine.updated": {
    payload: { ...base, statusLine },
    bad: { ...base, statusLine: { ...statusLine, lines: "main" } },
  },
  "pullRequest.updated": {
    payload: { ...base, status: mergeRequestStatus },
    bad: { ...base, status: { ...mergeRequestStatus, kind: "pr" } },
  },
  "preview.requested": {
    payload: {
      ...base,
      requestId: "preview-1",
      toolCallId: "call-1",
      channel: "c0ffee",
      agent: null,
      action: { kind: "fill", fields: [{ ref: "e4", value: "Ada" }, { ref: "e5", value: true }] },
    },
    bad: {
      ...base,
      requestId: "preview-1",
      toolCallId: "call-1",
      channel: "c0ffee",
      agent: null,
      action: { kind: "click", ref: "button.save" },
    },
  },
  "dawg.updated": {
    payload: { ...dawgBase, dawg, unreadable: null },
    bad: { ...dawgBase, dawg },
  },
  "dawg.removed": {
    payload: { ...dawgBase, seq: 2 },
    bad: { ...dawgBase, dawgId: "" },
  },
  "memory.changed": {
    payload: { ...base, turnId: "t1", toolCallId: "c1", dawgId: dawg.id, change: memoryChange },
    bad: { ...base, turnId: "t1", toolCallId: null, change: memoryChange },
  },
  "dawg.memoryChanged": {
    payload: { ...dawgBase, seq: 3 },
    bad: { ...dawgBase, seq: 0 },
  },
  "dawg.group.updated": {
    payload: { ...groupBase, group: dawgGroup, unreadable: null },
    bad: { ...groupBase, group: { ...dawgGroup, members: "all" }, unreadable: null },
  },
  "dawg.group.removed": {
    payload: { ...groupBase, seq: 2 },
    bad: { ...groupBase, groupId: dawg.id },
  },
  "dawg.run.updated": {
    payload: { ...dawgBase, seq: 4, run: endedRun },
    bad: { ...dawgBase, seq: 4, run: { ...endedRun, status: "done" } },
  },
  // Milestone 15: a dawg's jobs changed (dawg-jobs.ts).
  "dawg.jobsChanged": {
    payload: { ...dawgBase, seq: 5 },
    bad: { ...dawgBase, seq: 0 },
  },
  error: {
    payload: { ...base, turnId: null, error: errorInfo },
    bad: { ...base, turnId: null, error: { message: "x" } },
  },
};
