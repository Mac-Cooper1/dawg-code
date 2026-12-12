/**
 * Added (Phase 5, round 7): a scripted turn for any prompt sent in auto mode, so the mock app
 * shows both things auto mode's safety check does. The model runs the tests, which the check lets
 * through (`tool.finished` carries its reason), then writes a CI workflow, which the check sends
 * to the person (`permission.requested` carries what it said). The answer ends the turn as any
 * answer no recording covers does (generate.ts, `genericContinuation`). Nothing on disk changes.
 * Round 9: notes-cli refuses auto mode, as the engine does without a working sandbox.
 */
import type { AutoModeCheck } from "@dawg/protocol";
import { WORKING } from "./generate.ts";
import type { Step } from "./player.ts";
import { scaledDelay } from "./player.ts";
import type { MockSession } from "./session.ts";

/**
 * Round 9: the engine's refusal when the sandbox is off (engine `permissions/auto/requirement.ts`),
 * word for word.
 */
export const AUTO_MODE_REFUSAL =
  'Auto mode needs the sandbox on and working. The sandbox is off. Turn the sandbox on (Settings → Permissions in the app, or "sandbox": { "enabled": true } in your settings), then choose auto mode again.';

/**
 * Round 9: the mock's notes-cli project (and its worktrees) has no sandbox, so a session there is
 * refused auto mode with the engine's words, whether it is chosen later or asked for at the
 * start. An e2e covers the app's refusal path with it; every other project takes auto mode.
 */
export function autoModeRefusal(projectDir: string, homeDir: string): string | null {
  const notes = `${homeDir.replace(/\/+$/, "")}/code/notes-cli`;
  return projectDir === notes || projectDir.startsWith(`${notes}/`) ? AUTO_MODE_REFUSAL : null;
}

/** Whether a prompt gets the scripted auto mode turn: any prompt while the session is in it. */
export function asksForAutoMode(session: MockSession): boolean {
  return session.settings.mode === "auto";
}

export const AUTO_ALLOWED: AutoModeCheck = {
  decision: "allow",
  reason: "Running the project's tests is part of what you asked for.",
  answered: true,
};

export const AUTO_ASKED: AutoModeCheck = {
  decision: "ask",
  reason: "Changing CI configuration was not part of what you asked for.",
  answered: true,
};

const WORKFLOW = ".github/workflows/test.yml";
const WORKFLOW_TEXT =
  "name: test\non: pull_request\njobs:\n  test:\n    runs-on: macos-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: uv run pytest -q\n";

export function autoModeTurn(
  session: MockSession,
  speed: number,
  text: string,
): { turnId: string; steps: Step[] } {
  session.emit("session.status", { ...WORKING, message: "Working" });
  const turnId = session.ids.fresh("turn");
  session.emit("turn.started", {
    turnId,
    prompt: { content: [{ type: "text", text }], mentions: [] },
    command: null,
  });
  const firstId = session.ids.fresh("message");
  const secondId = session.ids.fresh("message");
  const testCall = session.ids.fresh("call");
  const writeCall = session.ids.fresh("call");
  const requestId = session.ids.fresh("request");
  const intro = "I'll run the tests first.";
  const next = "They pass. I'll add a workflow so CI runs them too.";
  const testInput = { command: "uv run pytest -q", description: "Run the tests" };
  const writeInput = { file_path: `${session.settings.cwd}/${WORKFLOW}`, content: WORKFLOW_TEXT };
  return {
    turnId,
    steps: [
      {
        delay: scaledDelay(400, speed),
        run: () => {
          session.emit("message.started", { turnId, messageId: firstId });
          session.emit("message.delta", { turnId, messageId: firstId, text: intro });
          session.emit("message.finished", {
            turnId,
            messageId: firstId,
            text: intro,
            reasoning: null,
            toolCalls: [{ toolCallId: testCall, toolName: "Bash" }],
          });
          session.emit("tool.started", {
            turnId,
            messageId: firstId,
            toolCallId: testCall,
            toolName: "Bash",
            input: testInput,
          });
        },
      },
      {
        delay: scaledDelay(700, speed),
        run: () => {
          session.emit("tool.finished", {
            turnId,
            toolCallId: testCall,
            toolName: "Bash",
            outcome: "success",
            content: [{ type: "text", text: "12 passed in 0.41s" }],
            display: null,
            durationMs: 690,
            autoMode: AUTO_ALLOWED,
          });
        },
      },
      {
        delay: scaledDelay(400, speed),
        run: () => {
          session.emit("message.started", { turnId, messageId: secondId });
          session.emit("message.delta", { turnId, messageId: secondId, text: next });
          session.emit("message.finished", {
            turnId,
            messageId: secondId,
            text: next,
            reasoning: null,
            toolCalls: [{ toolCallId: writeCall, toolName: "Write" }],
          });
          session.emit("tool.started", {
            turnId,
            messageId: secondId,
            toolCallId: writeCall,
            toolName: "Write",
            input: writeInput,
          });
          session.emit("permission.requested", {
            turnId,
            request: {
              requestId,
              toolCallId: writeCall,
              toolName: "Write",
              input: writeInput,
              title: `Create ${WORKFLOW}`,
              // As the engine words it: dawg's own reason, then what the check said.
              reason: `It changes ${WORKFLOW}, continuous-integration configuration, which decides what runs on shared machines. Auto mode's safety check asks you to decide: ${AUTO_ASKED.reason}`,
              suggestions: [],
              autoMode: AUTO_ASKED,
            },
          });
          session.emit("session.status", {
            status: "waiting",
            waitingOn: "permission",
            message: "Waiting for permission",
            queuePosition: null,
          });
        },
      },
    ],
  };
}
