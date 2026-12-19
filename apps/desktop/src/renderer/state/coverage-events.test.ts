/**
 * Phase 3's "Done when": every protocol event has a visible representation.
 *
 * The table below has one entry per event in the protocol's registry (`EVENT_NAMES`), so an
 * event added to the protocol without one fails here. Each entry is one or more scenarios: a
 * session in some state, the event, and what follows it. The check is counterfactual: the view
 * models the window renders (sidebar, title bar, transcript, composer, panes, model footer) are
 * built once with the event and once without it, and the view the entry names must differ. The
 * reducer must not ignore the event either; an event it may ignore would need its reason in
 * `IGNORED`, which holds none since milestone 8 shows the group chats' roster events.
 */
import {
  type Dawg,
  type DawgGroup,
  type DawgJob,
  type DawgMemoryChange,
  EVENT_NAMES,
  type EventName,
  type MethodResult,
  ROSTER_EVENT_NAMES,
  type RosterEvent,
  type RosterEventName,
  type SessionEventName,
  type SessionSnapshot,
} from "@dawg/protocol";
import { describe, expect, it, vi } from "vitest";
import { MOCK_MODELS } from "../../shared/mock-models.ts";
import { headline } from "../dawgs/headline.ts";
import { selectGroupEntries, selectRoster } from "../dawgs/select.ts";
import {
  createStream,
  HOME,
  makeBackgroundTask,
  makeSnapshot,
  makeSubagent,
  makeSummary,
  makeUsage,
  PROJECT,
  type Stream,
  T0,
} from "./__fixtures__/streams.ts";
import { makeWorkflowRun } from "./__fixtures__/workflows.ts";
import { createJobsRuntime, type JobsState, NO_JOBS } from "./dawg-jobs.ts";
import { createMemoryRuntime, type MemoryState, NO_DAWG_MEMORY } from "./dawg-memory.ts";
import { applyList, applyRosterEvent, type DawgsState, NO_DAWGS } from "./dawgs.ts";
import { selectPullRequest } from "./pull-requests.ts";
import { emptyEngineSlice, reduceAll } from "./reducer.ts";
import {
  selectComposer,
  selectModelFooter,
  selectPlanPane,
  selectSidebar,
  selectTasksPane,
  selectTitleBar,
  selectTranscript,
} from "./selectors.ts";
import { initialAppState } from "./store.ts";
import type { AppActions, AppStore, EngineSlice, ReducerInput } from "./types.ts";

const ID = "s1";
const NOW = T0 + 60_000;

/** What the window renders, by view model. */
const VIEWS = {
  sidebar: (state: AppStore) => selectSidebar(state, NOW),
  titleBar: (state: AppStore) => selectTitleBar(state),
  transcript: (state: AppStore) => selectTranscript(state, ID),
  composer: (state: AppStore) => selectComposer(state, ID),
  tasksPane: (state: AppStore) => selectTasksPane(state, ID),
  planPane: (state: AppStore) => selectPlanPane(state, ID),
  modelFooter: (state: AppStore) => selectModelFooter(state),
  /** Round 6: the header's pull request and checks (pull-request/PullRequestStatus.tsx). */
  pullRequest: (state: AppStore) => selectPullRequest(state, ID),
} as const;
type View = keyof typeof VIEWS;

interface Scenario {
  /** Where the event shows, and what a person sees there. */
  shows: { view: View; what: string };
  /** The session's snapshot when it opened. */
  snapshot?: Partial<Omit<SessionSnapshot, "session">>;
  /** Events before the one under test. */
  before?: (stream: Stream) => void;
  /** Emits the event under test (one event). */
  event: (stream: Stream) => void;
  /** Events after it, applied in both runs. */
  after?: (stream: Stream) => void;
  /** Apply every event as one replay page without deltas (as when a stored session opens). */
  replay?: boolean;
}

/** Events the reducer may ignore, with the reason. None since milestone 8. */
const IGNORED: Partial<Record<EventName, string>> = {};

// --- Building blocks ---------------------------------------------------------------------------

const working = (s: Stream) =>
  s.emit("session.status", { status: "working", waitingOn: null, message: null });

const turnStarted = (s: Stream, text = "Fix the failing split test") =>
  s.emit("turn.started", {
    turnId: "t1",
    prompt: { content: [{ type: "text", text }], mentions: [] },
    command: null,
  });

const running = (s: Stream) => {
  working(s);
  turnStarted(s);
};

const messageStarted = (s: Stream) => s.emit("message.started", { turnId: "t1", messageId: "m1" });

const replyWithCall = (s: Stream, toolName: string) => {
  messageStarted(s);
  s.emit("message.finished", {
    turnId: "t1",
    messageId: "m1",
    text: "",
    reasoning: null,
    toolCalls: [{ toolCallId: "c1", toolName }],
  });
};

const bashStarted = (s: Stream) => {
  running(s);
  replyWithCall(s, "Bash");
  s.emit("tool.started", {
    turnId: "t1",
    messageId: "m1",
    toolCallId: "c1",
    toolName: "Bash",
    input: { command: "uv run pytest -q" },
  });
};

const permissionRequested = (s: Stream) =>
  s.emit("permission.requested", {
    turnId: "t1",
    request: {
      requestId: "p1",
      toolCallId: "c1",
      toolName: "Bash",
      input: { command: "uv run pytest -q" },
      title: "Run a shell command",
      reason: "No rule allows this command",
      suggestions: ["Bash(uv run pytest *)"],
    },
  });

const compactionStarted = (s: Stream) =>
  s.emit("compaction.started", {
    compactionId: "k1",
    trigger: "manual",
    turnId: null,
    contextUsed: 140_000,
    contextWindow: 204_800,
    focus: null,
  });

// --- The table ---------------------------------------------------------------------------------

/**
 * Phase 6, milestone 4: the roster's events belong to no session. Each is shown on the Dawgs side:
 * the roster and All dawgs, built from the Dawgs tab's state with the event and without it.
 */
interface RosterScenario {
  shows: string;
  event: RosterEvent;
  /**
   * Milestone 5: shown in the dawg's Memory view, which reads its notes again, rather than on the
   * roster (the test of the Memory view below).
   */
  memory?: true;
  /**
   * Milestone 12: kept in the Dawgs tab's state, the latest of each run, for the Activity view that
   * shows it (milestone 13); the roster's marks come from `dawg.updated`.
   */
  kept?: true;
  /**
   * Milestone 15: shown in the dawg's Jobs view, which reads its jobs again (the test of the Jobs
   * view below); the roster's "Next" comes from `dawg.updated`.
   */
  jobs?: true;
}

const AT = T0 + 1000;
const rex = (state: Dawg["state"], stateDetail: string | null = null): Dawg => ({
  id: "d-rex00000",
  handle: "rex",
  name: "Rex",
  role: "Lead",
  description: "Splits work among the others.",
  picture: { kind: "drawing", drawing: "shepherd", color: "orange" },
  state,
  stateDetail,
  mode: "default",
  tools: "all",
  skills: "all",
  model: null,
  effort: null,
  paused: state === "paused",
  createdAt: T0,
  updatedAt: AT,
});

/** Milestone 8: a group chat of Rex and Scout on the roster. */
const RELEASE: DawgGroup = {
  id: "g-00000001",
  name: "Release 0.9",
  members: ["d-rex00000", "d-scout000"],
  lead: "d-rex00000",
  answers: "lead",
  limits: { rounds: 3, turns: 8 },
  sessionId: "group-1",
  state: "resting",
  stateDetail: null,
  pause: null,
  readOnly: false,
  createdAt: T0,
  updatedAt: T0,
};

const ROSTER: Record<RosterEventName, RosterScenario[]> = {
  "dawg.updated": [
    {
      shows: "the row's line and mark, and the headline: Rex is working",
      event: {
        event: "dawg.updated",
        payload: {
          dawgId: "d-rex00000",
          seq: 2,
          time: AT,
          dawg: rex("working", "Reading notes.md"),
          unreadable: null,
        },
      },
    },
    {
      shows: "a dawg that cannot be read any more, with what is wrong",
      event: {
        event: "dawg.updated",
        payload: {
          dawgId: "d-rex00000",
          seq: 2,
          time: AT,
          dawg: null,
          unreadable: {
            id: "d-rex00000",
            problem: "newer",
            message: "Rex was made by a newer dawg-code. Update dawg-code to use it.",
            name: "Rex",
            handle: "rex",
          },
        },
      },
    },
  ],
  "dawg.removed": [
    {
      shows: "the row and the card go",
      event: { event: "dawg.removed", payload: { dawgId: "d-rex00000", seq: 2, time: AT } },
    },
  ],
  "dawg.memoryChanged": [
    {
      shows: "the Memory view that shows the dawg, with its notes and changes read again",
      event: { event: "dawg.memoryChanged", payload: { dawgId: "d-rex00000", seq: 2, time: AT } },
      memory: true,
    },
  ],
  // Milestone 8: the roster's group chats.
  "dawg.group.updated": [
    {
      shows: "the group chat's row says it paused",
      event: {
        event: "dawg.group.updated",
        payload: {
          groupId: RELEASE.id,
          seq: 2,
          time: AT,
          group: {
            ...RELEASE,
            state: "paused",
            stateDetail: "Paused after 3 rounds",
            pause: { limit: "rounds", count: 3 },
          },
          unreadable: null,
        },
      },
    },
    {
      shows: "a new group chat's row",
      event: {
        event: "dawg.group.updated",
        payload: {
          groupId: "g-00000002",
          seq: 1,
          time: AT,
          group: { ...RELEASE, id: "g-00000002", name: "Help pages", sessionId: "group-2" },
          unreadable: null,
        },
      },
    },
  ],
  "dawg.group.removed": [
    {
      shows: "the group chat's row goes",
      event: { event: "dawg.group.removed", payload: { groupId: RELEASE.id, seq: 2, time: AT } },
    },
  ],
  "dawg.run.updated": [
    {
      shows: "the dawg's run kept as it is now, for its Activity view",
      event: {
        event: "dawg.run.updated",
        payload: {
          dawgId: "d-rex00000",
          seq: 2,
          time: AT,
          run: {
            runId: "r-000000000001",
            dawgId: "d-rex00000",
            sessionId: "s-run",
            run: { cause: "send", from: null },
            asked: "Check the dependencies.",
            status: "waiting",
            sentAt: T0,
            startedAt: AT,
            endedAt: null,
            report: null,
          },
        },
      },
      kept: true,
    },
  ],
  "dawg.jobsChanged": [
    {
      shows: "the Jobs view that shows the dawg, with its jobs read again",
      event: { event: "dawg.jobsChanged", payload: { dawgId: "d-rex00000", seq: 2, time: AT } },
      jobs: true,
    },
  ],
};

/** Milestone 5: a change to Rex's memory, made in a chat, as the engine tells it. */
const remembered = (undone = false): DawgMemoryChange => ({
  id: "c-000000000001",
  time: AT,
  note: "MEMORY.md",
  kind: "added",
  line: "You want release notes in the past tense.",
  about: "line",
  chat: { sessionId: ID, title: "Notes for 0.9" },
  undone,
  cannotUndo: null,
});

const COVERAGE: Record<SessionEventName, Scenario[]> & Record<RosterEventName, RosterScenario[]> = {
  ...ROSTER,
  "session.status": [
    {
      shows: { view: "sidebar", what: "the row's status mark: working" },
      event: working,
    },
    {
      shows: { view: "modelFooter", what: "“Ready · 1 queued”: the turn waits for the model" },
      event: (s) =>
        s.emit("session.status", {
          status: "working",
          waitingOn: null,
          message: "Waiting for the model",
          queuePosition: 1,
        }),
    },
  ],
  "session.deleted": [
    {
      shows: { view: "sidebar", what: "the session's row leaves the sidebar" },
      event: (s) => s.emit("session.deleted", {}),
    },
  ],
  "session.updated": [
    {
      shows: { view: "titleBar", what: "the session's new title" },
      event: (s) =>
        s.emit("session.updated", {
          title: "Split the bill evenly",
          mode: "default",
          model: "qwen3.8-27b-q8",
          modelInfo: null,
          effort: null,
          archived: false,
          additionalDirectories: [],
          changed: ["title"],
        }),
    },
  ],
  "turn.started": [
    {
      shows: { view: "transcript", what: "the person's message" },
      before: working,
      event: (s) => turnStarted(s),
    },
    // Round 6: a turn the engine started by itself is drawn as scheduled, never as typed.
    {
      shows: { view: "transcript", what: "the scheduled prompt, under its schedule" },
      before: working,
      event: (s) =>
        s.emit("turn.started", {
          turnId: "t1",
          prompt: { content: [{ type: "text", text: "check the deploy" }], mentions: [] },
          command: null,
          origin: {
            kind: "schedule",
            scheduleId: "a1b2c3d4",
            humanSchedule: "every 5 minutes",
            loop: "fixed",
          },
        }),
    },
  ],
  "turn.finished": [
    {
      shows: { view: "transcript", what: "the turn summary under the reply" },
      before: running,
      event: (s) =>
        s.emit("turn.finished", {
          turnId: "t1",
          stopReason: "completed",
          finalText: "Done.",
          error: null,
          durationMs: 4800,
        }),
    },
  ],
  "message.started": [
    {
      shows: { view: "transcript", what: "the prompt-reading line gives way to the reply" },
      before: (s) => {
        running(s);
        s.emit("prompt.progress", { turnId: "t1", total: 20_000, cached: 0, processed: 4_000 });
      },
      event: messageStarted,
    },
    {
      shows: { view: "transcript", what: "“Thought for 6 s”: reasoning timed from the start" },
      replay: true,
      before: running,
      event: messageStarted,
      after: (s) =>
        s.emit(
          "message.finished",
          {
            turnId: "t1",
            messageId: "m1",
            text: "The split rounds each share.",
            reasoning: "Each share is rounded down.",
            toolCalls: [],
          },
          6000,
        ),
    },
  ],
  "message.delta": [
    {
      shows: { view: "transcript", what: "the reply's text as it streams" },
      before: (s) => {
        running(s);
        messageStarted(s);
      },
      event: (s) => s.emit("message.delta", { turnId: "t1", messageId: "m1", text: "Let me " }),
    },
  ],
  "message.finished": [
    {
      shows: { view: "transcript", what: "the reply in full" },
      before: (s) => {
        running(s);
        messageStarted(s);
      },
      event: (s) =>
        s.emit("message.finished", {
          turnId: "t1",
          messageId: "m1",
          text: "Found it: rounding each share loses a cent.",
          reasoning: null,
          toolCalls: [],
        }),
    },
  ],
  "reasoning.delta": [
    {
      shows: { view: "transcript", what: "the reasoning block as it streams" },
      before: (s) => {
        running(s);
        messageStarted(s);
      },
      event: (s) =>
        s.emit("reasoning.delta", { turnId: "t1", messageId: "m1", text: "The split rounds " }),
    },
  ],
  "tool.started": [
    {
      shows: { view: "transcript", what: "the tool card, running" },
      before: (s) => {
        running(s);
        replyWithCall(s, "Read");
      },
      event: (s) =>
        s.emit("tool.started", {
          turnId: "t1",
          messageId: "m1",
          toolCallId: "c1",
          toolName: "Read",
          input: { file_path: `${PROJECT}/src/tally/money.py` },
        }),
    },
  ],
  "tool.progress": [
    {
      shows: { view: "transcript", what: "the command's live output in its card" },
      before: bashStarted,
      event: (s) =>
        s.emit("tool.progress", {
          turnId: "t1",
          toolCallId: "c1",
          progress: { kind: "output", stream: "stdout", text: "..F..\n" },
        }),
    },
    {
      shows: { view: "transcript", what: "the card's status line" },
      before: bashStarted,
      event: (s) =>
        s.emit("tool.progress", {
          turnId: "t1",
          toolCallId: "c1",
          progress: { kind: "status", message: "8 of 8 tests · 1 failure" },
        }),
    },
  ],
  "tool.finished": [
    {
      shows: { view: "transcript", what: "the card's result and state" },
      before: bashStarted,
      event: (s) =>
        s.emit("tool.finished", {
          turnId: "t1",
          toolCallId: "c1",
          toolName: "Bash",
          outcome: "success",
          content: [{ type: "text", text: "8 passed" }],
          display: null,
          durationMs: 2100,
        }),
    },
  ],
  "permission.requested": [
    {
      shows: { view: "transcript", what: "the permission card" },
      before: bashStarted,
      event: permissionRequested,
    },
  ],
  "question.asked": [
    {
      shows: { view: "transcript", what: "the question card" },
      before: (s) => {
        running(s);
        replyWithCall(s, "AskUserQuestion");
      },
      event: (s) =>
        s.emit("question.asked", {
          turnId: "t1",
          requestId: "q1",
          toolCallId: "c1",
          questions: [
            { question: "Which file?", options: [{ label: "a.py" }], multiSelect: false },
          ],
        }),
    },
  ],
  "plan.proposed": [
    {
      shows: { view: "planPane", what: "the proposed plan" },
      before: (s) => {
        running(s);
        replyWithCall(s, "ExitPlanMode");
      },
      event: (s) =>
        s.emit("plan.proposed", {
          turnId: "t1",
          requestId: "r1",
          toolCallId: "c1",
          plan: "# Plan\n\n1. Round once at the end.",
          planPath: null,
          modeBeforePlan: "default",
        }),
    },
  ],
  "elicitation.requested": [
    {
      shows: { view: "transcript", what: "the server's form, labelled with the server" },
      before: (s) => {
        running(s);
        replyWithCall(s, "mcp__tracker__create_issue");
        s.emit("tool.started", {
          turnId: "t1",
          messageId: "m1",
          toolCallId: "c1",
          toolName: "mcp__tracker__create_issue",
          input: {},
        });
      },
      event: (s) =>
        s.emit("elicitation.requested", {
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
        }),
    },
    {
      shows: { view: "sidebar", what: "“Needs you: open a page for tracker”" },
      before: running,
      event: (s) =>
        s.emit("elicitation.requested", {
          turnId: "t1",
          requestId: "e2",
          toolCallId: null,
          server: "tracker",
          message: "Sign in",
          mode: "url",
          fields: [],
          url: "https://tracker.example.com/connect",
        }),
    },
  ],
  "request.resolved": [
    {
      shows: { view: "transcript", what: "the card closes to its one-line record" },
      before: (s) => {
        bashStarted(s);
        permissionRequested(s);
      },
      event: (s) =>
        s.emit("request.resolved", {
          kind: "permission",
          turnId: "t1",
          requestId: "p1",
          outcome: "answered",
          response: { behavior: "allow", scope: "once" },
        }),
    },
  ],
  "tasks.updated": [
    {
      shows: { view: "titleBar", what: "the task count, “1 of 2”" },
      before: running,
      event: (s) =>
        s.emit("tasks.updated", {
          tasks: [
            { content: "Add tests for refunds", status: "completed" },
            { content: "Handle negative totals", status: "pending" },
          ],
        }),
    },
  ],
  "hook.ran": [
    {
      shows: { view: "transcript", what: "“PreToolUse hook blocked Bash: …” beside the call" },
      before: bashStarted,
      event: (s) =>
        s.emit("hook.ran", {
          turnId: "t1",
          toolCallId: "c1",
          hook: {
            event: "PreToolUse",
            matcher: "Bash",
            type: "command",
            command: "./scripts/check-command.sh",
            source: {
              path: `${PROJECT}/.claude/settings.json`,
              origin: "claude",
              scope: "project",
            },
          },
          outcome: "blocked",
          exitCode: 2,
          durationMs: 41,
          decision: "deny",
          message: "rm -rf is not allowed in this project",
        }),
    },
    {
      shows: { view: "transcript", what: "a SessionStart hook's line, outside any turn" },
      event: (s) =>
        s.emit("hook.ran", {
          turnId: null,
          toolCallId: null,
          hook: {
            event: "SessionStart",
            matcher: "startup",
            type: "command",
            command: "./scripts/context.sh",
            source: { path: `${HOME}/.dawg/settings.json`, origin: "dawg", scope: "user" },
          },
          outcome: "success",
          exitCode: 0,
          durationMs: 12,
          decision: null,
          message: null,
        }),
    },
  ],
  // Phase 6, milestone 5: a dawg's chat remembered something, and an undo of it.
  "memory.changed": [
    {
      shows: { view: "transcript", what: "the line that says what was remembered, with Undo" },
      before: running,
      event: (s) =>
        s.emit("memory.changed", {
          turnId: "t1",
          toolCallId: "c1",
          dawgId: "d-rex00000",
          change: remembered(),
        }),
    },
    {
      shows: { view: "transcript", what: "the same line, forgotten, with Remember it" },
      before: (s) => {
        running(s);
        s.emit("memory.changed", {
          turnId: "t1",
          toolCallId: "c1",
          dawgId: "d-rex00000",
          change: remembered(),
        });
      },
      event: (s) =>
        s.emit("memory.changed", {
          turnId: null,
          toolCallId: null,
          dawgId: "d-rex00000",
          change: remembered(true),
        }),
    },
  ],
  "hook.skipped": [
    {
      shows: { view: "transcript", what: "the quiet line about hooks waiting for approval" },
      before: running,
      event: (s) =>
        s.emit("hook.skipped", {
          turnId: "t1",
          projectDir: PROJECT,
          sources: [
            { path: `${PROJECT}/.claude/settings.json`, origin: "claude", scope: "project" },
          ],
        }),
    },
  ],
  "background.updated": [
    {
      shows: { view: "tasksPane", what: "the background command and its state" },
      event: (s) => s.emit("background.updated", { task: makeBackgroundTask("bash-1") }),
    },
  ],
  "subagent.updated": [
    {
      shows: { view: "transcript", what: "the Agent card's live state" },
      before: (s) => {
        running(s);
        replyWithCall(s, "Agent");
        s.emit("tool.started", {
          turnId: "t1",
          messageId: "m1",
          toolCallId: "c1",
          toolName: "Agent",
          input: {
            description: "Find the config loader",
            prompt: "Find where the config is loaded",
            subagent_type: "Explore",
          },
        });
      },
      event: (s) => s.emit("subagent.updated", { agent: makeSubagent("agent-1") }),
    },
    {
      shows: { view: "tasksPane", what: "the background agent and its state" },
      event: (s) =>
        s.emit("subagent.updated", {
          agent: makeSubagent("agent-1", { background: true, status: "queued", queuePosition: 1 }),
        }),
    },
  ],
  // Round 6: the session's scheduled prompts and loops.
  "pullRequest.updated": [
    {
      shows: { view: "pullRequest", what: "the pull request and its checks in the header" },
      event: (s) =>
        s.emit("pullRequest.updated", {
          status: {
            branch: "fix-split",
            repo: { host: "github.com", owner: "me", name: "tally" },
            pullRequest: {
              number: 12,
              title: "Fix the split",
              url: "https://github.com/me/tally/pull/12",
              state: "open",
              reviewDecision: "approved",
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
            checkedAt: T0,
            checking: false,
          },
        }),
    },
  ],
  // Round 9: the agent's preview tool at work, on its call's line (the window also acts on it).
  "preview.requested": [
    {
      shows: { view: "transcript", what: "the preview tool's card says what it does in the page" },
      before: (s) => {
        running(s);
        replyWithCall(s, "PreviewClick");
        s.emit("tool.started", {
          turnId: "t1",
          messageId: "m1",
          toolCallId: "c1",
          toolName: "PreviewClick",
          input: { ref: "e3" },
        });
      },
      event: (s) =>
        s.emit("preview.requested", {
          requestId: "r1",
          toolCallId: "c1",
          channel: "window-1",
          agent: null,
          action: { kind: "click", ref: "e3" },
        }),
    },
  ],
  // Round 7: a workflow run, its phases and their agents.
  "workflow.updated": [
    {
      shows: { view: "tasksPane", what: "the workflow's row with its phases and agents" },
      event: (s) => s.emit("workflow.updated", { run: makeWorkflowRun() }),
    },
  ],
  // Round 8: a workflow saved while the session was open joins its commands.
  "workflowCommands.updated": [
    {
      shows: { view: "composer", what: "the saved workflow in the / menu, as /triage" },
      event: (s) =>
        s.emit("workflowCommands.updated", {
          commands: [
            {
              name: "triage",
              description: "Sort the open issues by area",
              argumentHint: "[args]",
              source: "project",
              workflow: true,
            },
          ],
        }),
    },
  ],
  "schedules.updated": [
    {
      shows: { view: "tasksPane", what: "the scheduled prompts and loops, each with its next run" },
      event: (s) =>
        s.emit("schedules.updated", {
          tasks: [
            {
              id: "a1b2c3d4",
              cron: "*/5 * * * *",
              humanSchedule: "every 5 minutes",
              prompt: "check the deploy",
              recurring: true,
              loop: "fixed",
              createdAt: T0,
              nextFireAt: T0 + 300_000,
              lastFiredAt: null,
              fireCount: 0,
              expiresAt: T0 + 30 * 86_400_000,
              reason: null,
            },
          ],
          active: true,
          inactiveReason: null,
        }),
    },
  ],
  "statusLine.updated": [
    {
      shows: { view: "composer", what: "the status line under the composer (round 5)" },
      event: (s) =>
        s.emit("statusLine.updated", {
          statusLine: {
            command: "~/.dawg/statusline.sh",
            source: { path: `${HOME}/.dawg/settings.json`, origin: "dawg", scope: "user" },
            padding: 0,
            lines: ["\u001b[32mmain\u001b[0m · 42% of context"],
            problem: null,
            needsApproval: false,
            updatedAt: T0,
          },
        }),
    },
  ],
  "usage.updated": [
    {
      shows: { view: "composer", what: "the context meter" },
      event: (s) =>
        s.emit("usage.updated", {
          usage: makeUsage({ requests: 3, promptTokens: 9000, cachedTokens: 8000 }),
        }),
    },
  ],
  "prompt.progress": [
    {
      shows: { view: "transcript", what: "the line saying how far the prompt is read" },
      before: running,
      event: (s) =>
        s.emit("prompt.progress", { turnId: "t1", total: 20_000, cached: 0, processed: 4_000 }),
    },
  ],
  "compaction.started": [
    {
      shows: { view: "transcript", what: "the “Compacting” divider" },
      event: compactionStarted,
    },
  ],
  "compaction.finished": [
    {
      shows: { view: "transcript", what: "the divider's result, context before and after" },
      before: compactionStarted,
      event: (s) =>
        s.emit("compaction.finished", {
          compactionId: "k1",
          outcome: "completed",
          summary: "We fixed the split.",
          contextBefore: 140_000,
          contextAfter: 21_600,
          error: null,
        }),
    },
  ],
  error: [
    {
      shows: { view: "transcript", what: "the error card" },
      before: running,
      event: (s) =>
        s.emit("error", {
          turnId: "t1",
          error: {
            kind: "model_unavailable",
            message: "The model stopped responding.",
            detail: null,
            retryable: true,
          },
        }),
    },
  ],
};

// --- Running a scenario ------------------------------------------------------------------------

function appState(slice: EngineSlice): AppStore {
  const option = MOCK_MODELS[0]?.option;
  const base = initialAppState(HOME);
  return {
    ...base,
    ...slice,
    models: MOCK_MODELS.map((model) => model.option),
    modelStatus: {
      state: "ready",
      modelId: option?.id ?? null,
      label: null,
      message: null,
      memoryBytes: null,
    },
    layout: { ...base.layout, selectedSessionId: ID },
    resolvedTheme: "dark",
    actions: {} as AppActions,
  };
}

/** The session open and loaded, then `events` as live events or as one replay. */
function build(scenario: Scenario, events: ReturnType<Stream["emit"]>[]): EngineSlice {
  const summary = makeSummary(ID, { lastActivityAt: T0 - 60_000 });
  const opened: ReducerInput[] = [
    { type: "snapshot", snapshot: makeSnapshot(summary, scenario.snapshot ?? {}) },
  ];
  if (scenario.replay) {
    return reduceAll(emptyEngineSlice(), [
      ...opened,
      { type: "replay", sessionId: ID, events, done: true },
    ]);
  }
  let slice = reduceAll(emptyEngineSlice(), [
    ...opened,
    { type: "replay", sessionId: ID, events: [], done: true },
  ]);
  for (const event of events) slice = reduceAll(slice, [{ type: "event", event }]);
  return slice;
}

function run(scenario: Scenario) {
  const stream = createStream(ID);
  scenario.before?.(stream);
  const at = stream.events.length;
  scenario.event(stream);
  if (stream.events.length !== at + 1) throw new Error("A scenario's `event` emits one event.");
  const event = stream.events[at];
  scenario.after?.(stream);
  const all = [...stream.events];
  const without = all.filter((_, index) => index !== at);
  return {
    event,
    withEvent: build(scenario, all),
    withoutEvent: build(scenario, without),
  };
}

/** The slice as plain data, without high-water marks (every applied event raises them). */
function engineFacts(slice: EngineSlice): string {
  const sessions = Object.fromEntries(
    Object.entries(slice.sessions).map(([id, session]) => [id, { ...session, highWaterSeq: 0 }]),
  );
  return JSON.stringify({ ...slice, sessions });
}

function rendered(slice: EngineSlice, view: View): string {
  return JSON.stringify(VIEWS[view](appState(slice)) ?? null);
}

describe("every protocol event has a visible representation", () => {
  it("covers exactly the protocol's events", () => {
    expect(Object.keys(COVERAGE).sort()).toEqual([...EVENT_NAMES].sort());
    expect(Object.keys(IGNORED)).toEqual([]);
  });

  const roster = ROSTER_EVENT_NAMES.flatMap((name) =>
    ROSTER[name].flatMap((scenario) =>
      scenario.memory || scenario.kept || scenario.jobs ? [] : [{ name, scenario }],
    ),
  );
  it.each(roster)("$name: the Dawgs side shows $scenario.shows", ({ name, scenario }) => {
    expect(scenario.event.event).toBe(name);
    const before = applyList(NO_DAWGS, {
      dawgs: [rex("resting")],
      unreadable: [],
      lastSeqs: { "d-rex00000": 1 },
      // Milestone 8: and a group chat.
      groups: { groups: [RELEASE], unreadable: [] },
      groupLastSeqs: { [RELEASE.id]: 1 },
    });
    const after = applyRosterEvent(before, scenario.event);
    expect(after).not.toEqual(before);
    const shown = (dawgs: DawgsState) =>
      JSON.stringify({
        roster: selectRoster({ dawgs }),
        groups: selectGroupEntries({ dawgs }),
        headline: headline(Object.values(dawgs.dawgs)),
      });
    expect(shown(after)).not.toBe(shown(before));
  });

  const kept = ROSTER_EVENT_NAMES.flatMap((name) =>
    ROSTER[name].flatMap((scenario) => (scenario.kept ? [{ name, scenario }] : [])),
  );
  it.each(kept)("$name: $scenario.shows", ({ name, scenario }) => {
    expect(scenario.event.event).toBe(name);
    const before = applyList(NO_DAWGS, {
      dawgs: [rex("resting")],
      unreadable: [],
      lastSeqs: { "d-rex00000": 1 },
    });
    const after = applyRosterEvent(before, scenario.event);
    if (scenario.event.event !== "dawg.run.updated") throw new Error("Only runs are kept.");
    const { run } = scenario.event.payload;
    expect(after.runs["d-rex00000"]?.[run.runId]).toEqual(run);
    // An older event of the same run changes nothing.
    expect(applyRosterEvent(after, scenario.event)).toBe(after);
  });

  const memoryEvents = ROSTER_EVENT_NAMES.flatMap((name) =>
    ROSTER[name].flatMap((scenario) => (scenario.memory ? [{ name, scenario }] : [])),
  );
  it.each(memoryEvents)("$name: $scenario.shows", async ({ name, scenario }) => {
    expect(scenario.event.event).toBe(name);
    // Rex's Memory view shows, read before the change.
    const listing = (changes: DawgMemoryChange[]): MethodResult<"dawg.memory"> => ({
      index: { name: "MEMORY.md", bytes: 10 },
      notes: [],
      unlisted: 0,
      days: [],
      changes,
      problem: null,
    });
    let memory: MemoryState = {
      about: null,
      dawgs: {
        "d-rex00000": {
          ...NO_DAWG_MEMORY,
          listing: listing([]),
          texts: { "note:MEMORY.md": { text: "", version: "none", problem: null } },
        },
      },
    };
    const before = memory;
    const runtime = createMemoryRuntime({
      get: () => memory,
      set: (next) => {
        memory = next;
      },
      request: (async (method: string) =>
        method === "dawg.memory"
          ? listing([remembered()])
          : {
              text: "- You want release notes in the past tense.\n",
              version: "v2",
              problem: null,
            }) as never,
      sentence: String,
      shown: () => "d-rex00000",
    });
    runtime.heard(scenario.event);
    await vi.waitFor(() => expect(memory.dawgs["d-rex00000"]?.listing?.changes).toHaveLength(1));
    expect(memory.dawgs["d-rex00000"]?.texts["note:MEMORY.md"]?.version).toBe("v2");
    expect(memory).not.toEqual(before);
  });

  const jobsEvents = ROSTER_EVENT_NAMES.flatMap((name) =>
    ROSTER[name].flatMap((scenario) => (scenario.jobs ? [{ name, scenario }] : [])),
  );
  it.each(jobsEvents)("$name: $scenario.shows", async ({ name, scenario }) => {
    expect(scenario.event.event).toBe(name);
    // Rex's Jobs view shows, read before the change: no jobs.
    const job = (paused: boolean): DawgJob => ({
      id: "0a1b2c3d",
      dawgId: "d-rex00000",
      name: "Weekly dependency check",
      cron: "0 9 * * 1",
      schedule: "every Monday at 09:00",
      recurring: true,
      prompt: "Check the dependencies.",
      paused,
      nextAt: AT,
      mode: "default",
      createdAt: T0,
      madeIn: null,
      lastRun: null,
      caughtUp: null,
    });
    let jobs: JobsState = {
      ...NO_JOBS,
      dawgs: {
        "d-rex00000": { phase: "ready", jobs: [job(false)], problem: null, error: null },
      },
    };
    const before = jobs;
    const runtime = createJobsRuntime({
      get: () => jobs,
      set: (next) => {
        jobs = next;
      },
      request: (async () => ({ jobs: [job(true)], problem: null })) as never,
      sentence: String,
      shown: () => ({ dawgId: "d-rex00000", page: "jobs" }),
      notice: () => {},
    });
    runtime.heard(scenario.event);
    await vi.waitFor(() => expect(jobs.dawgs["d-rex00000"]?.jobs[0]?.paused).toBe(true));
    expect(jobs).not.toEqual(before);
    // And the roster's state takes it in, as the newest of the dawg's events.
    const listed = applyList(NO_DAWGS, {
      dawgs: [rex("resting")],
      unreadable: [],
      lastSeqs: { "d-rex00000": 1 },
    });
    expect(applyRosterEvent(listed, scenario.event).seqs["d-rex00000"]).toBe(2);
  });

  it("keeps the roster's events out of the sessions", () => {
    const slice = reduceAll(emptyEngineSlice(), [
      { type: "snapshot", snapshot: makeSnapshot(makeSummary(ID), {}) },
    ]);
    // A dawg's event that came all the same, even one named as the open session, changes nothing.
    const event = { event: "dawg.removed", payload: { dawgId: ID, seq: 99, time: T0 } };
    expect(reduceAll(slice, [{ type: "event", event: event as RosterEvent }])).toEqual(slice);
  });

  const cases = Object.entries(COVERAGE).flatMap(([name, entry]) =>
    (ROSTER_EVENT_NAMES as readonly string[]).includes(name)
      ? []
      : (entry as Scenario[]).map((scenario) => ({ name, scenario })),
  );
  it.each(cases)("$name: $scenario.shows.view shows $scenario.shows.what", ({ name, scenario }) => {
    expect(scenario.event).toBeDefined();
    const { event, withEvent, withoutEvent } = run(scenario);
    expect(event?.event).toBe(name);
    // The reducer takes the event in.
    if (!(name in IGNORED)) expect(engineFacts(withEvent)).not.toBe(engineFacts(withoutEvent));
    // And the window draws something different because of it.
    const view = scenario.shows.view;
    expect(rendered(withEvent, view)).not.toBe(rendered(withoutEvent, view));
  });
});
