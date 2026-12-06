/**
 * The protocol's pull request methods, for the host (../host/host.ts). Watching belongs to the
 * connection (`holder`), so a window that closes stops its watch with it (the host's release).
 */
import type { Handlers } from "@dawg/protocol";
import { RuntimeError } from "../runtime/errors.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { PullRequestTracker } from "./tracker.ts";

type PullRequestHandlers = Pick<
  Handlers,
  "pullRequest.status" | "pullRequest.watch" | "pullRequest.failedLog"
>;

function trackerOf(runtime: SessionRuntime): PullRequestTracker {
  const tracker = runtime.pullRequest;
  if (tracker === null) {
    throw new RuntimeError("InvalidState", "This session does not look up a pull request.");
  }
  return tracker;
}

export function pullRequestHandlers(
  requireOpen: (sessionId: string) => Promise<SessionRuntime>,
  holder: unknown,
): PullRequestHandlers {
  return {
    "pullRequest.status": async (params) => {
      const tracker = trackerOf(await requireOpen(params.sessionId));
      return { status: params.refresh === true ? await tracker.refresh() : tracker.status() };
    },
    "pullRequest.watch": async (params) => {
      const tracker = trackerOf(await requireOpen(params.sessionId));
      tracker.watch(holder, params.watching);
      return { status: tracker.status() };
    },
    "pullRequest.failedLog": async (params) => {
      const tracker = trackerOf(await requireOpen(params.sessionId));
      return { log: await tracker.failedLog(params.checkId) };
    },
  };
}
