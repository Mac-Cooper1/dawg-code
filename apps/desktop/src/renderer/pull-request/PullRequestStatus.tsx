/**
 * A session's pull request and CI checks, for a session's header (Phase 5 spec, "PR and CI",
 * round 6). Self-contained: give it a session; it reads the store, watches while the window is
 * focused and the element is on screen, and offers a failing check's log to the agent. The title
 * bar mounts it once; a split view mounts one per side.
 *
 * The button reads, quietly: "#12 · 1 failing · approved". Its popover lists the checks, with
 * "Send log to agent" on a failing GitHub Actions job (the log goes into the composer as an
 * attachment the person sends), "Open on GitHub" and "Refresh". When gh is missing, signed out,
 * or the branch has no pull request, it says so in one line, with the fix where there is one.
 * Nothing is pushed, merged, re-run or commented: the engine only reads (engine/src/pull-request).
 *
 * Round 8: a GitLab merge request reads "!12 · 1 failing · mergeable", with "Open on GitLab";
 * a failed job, or one still running ("Send log so far"), offers its log the same way.
 */
import type { PullRequestCheck, PullRequestProblem, SessionId } from "@dawg/protocol";
import { Popover } from "radix-ui";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import menu from "../app/menu.module.css";
import { run } from "../app/run.ts";
import { formatRelativeTime } from "../lib/format.ts";
import {
  type CheckCounts,
  checksInWords,
  describePullRequest,
  type PullRequestView,
  pullRequestRef,
  pullRequestView,
  reviewOf,
} from "../state/pull-requests.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { findMessageField } from "../ui/focus.ts";
import { Button, Icon, type IconName, Spinner } from "../ui/index.ts";
import styles from "./PullRequestStatus.module.css";

/** The window has focus and is not hidden (minimised, or another Space). */
function windowShown(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

/** True while the window is shown (`windowShown`), following focus and visibility. */
function useWindowShown(): boolean {
  const [shown, setShown] = useState(windowShown);
  useEffect(() => {
    const update = () => setShown(windowShown());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return shown;
}

/** Watches the session's pull request while it is shown and open in the engine. */
function useWatch(sessionId: SessionId): void {
  const actions = useActions();
  const shown = useWindowShown();
  const open = useAppStore((state) => {
    const session = state.sessions[sessionId];
    return state.connection.phase === "ready" && session?.open === true;
  });
  useEffect(() => {
    if (!shown || !open) return;
    actions.watchPullRequest(sessionId, true);
    return () => actions.watchPullRequest(sessionId, false);
  }, [actions, sessionId, shown, open]);
}

const PROBLEM_LINES: Record<PullRequestProblem["kind"], string> = {
  "gh-missing": "gh not installed",
  "signed-out": "gh signed out",
  "not-a-repository": "Not a repository",
  "no-github-remote": "No GitHub remote",
  "no-branch": "No branch",
  failed: "PR status unavailable",
};

/** Round 8: the same lines when the repository is on GitLab, about glab. */
const MR_PROBLEM_LINES: Record<PullRequestProblem["kind"], string> = {
  "gh-missing": "glab not installed",
  "signed-out": "glab signed out",
  "not-a-repository": "Not a repository",
  "no-github-remote": "No GitLab remote",
  "no-branch": "No branch",
  failed: "MR status unavailable",
};

const CHECK_ICONS: Record<PullRequestCheck["status"], IconName> = {
  failing: "close",
  pending: "clock",
  passing: "check",
  skipped: "more",
  cancelled: "stop",
};

const CHECK_WORDS: Record<PullRequestCheck["status"], string> = {
  failing: "failing",
  pending: "pending",
  passing: "passing",
  skipped: "skipped",
  cancelled: "cancelled",
};

/** The checks' summary in the button: the worst news first. */
function ChecksSummary({ counts }: { counts: CheckCounts }) {
  if (counts.failing > 0) {
    return (
      <span className={styles.failing}>
        <Icon name="close" size={12} strokeWidth={2} />
        {`${counts.failing} failing`}
      </span>
    );
  }
  if (counts.pending > 0) {
    return (
      <span className={styles.pending}>
        <Icon name="clock" size={12} />
        {`${counts.pending} pending`}
      </span>
    );
  }
  if (counts.passing > 0) {
    return (
      <span className={styles.passing}>
        <Icon name="check" size={12} strokeWidth={2} />
        passing
      </span>
    );
  }
  return null;
}

function checkedLine(checkedAt: number | null, now: number): string | null {
  if (checkedAt === null) return null;
  const when = formatRelativeTime(checkedAt, now);
  return when === "now" ? "Checked just now" : `Checked ${when} ago`;
}

export function PullRequestStatus({ sessionId }: { sessionId: SessionId }) {
  useWatch(sessionId);
  // The status as stored (a stable reference), made into the view here.
  const status = useAppStore((state) => state.sessions[sessionId]?.pullRequest ?? null);
  const view = useMemo(() => pullRequestView(status), [status]);
  if (view.kind === "hidden") {
    return view.checking ? (
      <span className={styles.quiet}>
        <Spinner size={11} label="Looking up the pull request" />
      </span>
    ) : null;
  }
  return <PullRequestButton sessionId={sessionId} view={view} />;
}

function PullRequestButton({
  sessionId,
  view,
}: {
  sessionId: SessionId;
  view: Exclude<PullRequestView, { kind: "hidden" }>;
}) {
  const [open, setOpen] = useState(false);
  /** Set when the popover closes because a log went into the composer, which takes focus. */
  const toComposer = useRef(false);
  const headingId = useId();
  let face: ReactNode;
  let name: string;
  let quiet = true;
  switch (view.kind) {
    case "problem":
      face = (
        <>
          <Icon name="alert" size={12} />
          {(view.mr ? MR_PROBLEM_LINES : PROBLEM_LINES)[view.problem.kind]}
        </>
      );
      name = `${view.mr ? "Merge request" : "Pull request"} status: ${view.problem.message}`;
      break;
    case "none":
      face = (
        <>
          <Icon name="branch" size={12} />
          {view.mr ? "No merge request" : "No pull request"}
        </>
      );
      name = `No ${view.mr ? "merge request" : "pull request"} for ${view.branch}`;
      break;
    case "pull-request": {
      const pr = view.pullRequest;
      const review = reviewOf(pr);
      quiet = false;
      face = (
        <>
          <Icon name="branch" size={12} />
          <span className={styles.number}>{pullRequestRef(pr)}</span>
          {pr.state !== "open" && <span className={styles.state}>{pr.state}</span>}
          <ChecksSummary counts={view.checks} />
          {review !== null && pr.state === "open" && (
            <span className={styles.review}>{review}</span>
          )}
        </>
      );
      name = describePullRequest(pr, view.checks);
      break;
    }
  }
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={styles.button}
          data-quiet={quiet ? "true" : undefined}
          aria-label={name}
          title={view.kind === "problem" ? view.problem.message : undefined}
        >
          {face}
          {view.checking && <Spinner size={10} />}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className={`${menu.content} ${styles.popover}`}
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={12}
          aria-labelledby={headingId}
          onCloseAutoFocus={(event) => {
            if (!toComposer.current) return;
            toComposer.current = false;
            // The person reads the message, changes it if they like, and sends it.
            const field = findMessageField();
            if (field === null) return;
            event.preventDefault();
            field.focus();
          }}
        >
          <Details
            sessionId={sessionId}
            view={view}
            headingId={headingId}
            onClose={() => setOpen(false)}
            onAttached={() => {
              toComposer.current = true;
              setOpen(false);
            }}
          />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function Details({
  sessionId,
  view,
  headingId,
  onClose,
  onAttached,
}: {
  sessionId: SessionId;
  view: Exclude<PullRequestView, { kind: "hidden" }>;
  headingId: string;
  onClose(): void;
  /** A log went into the composer: close, and move focus there. */
  onAttached(): void;
}) {
  const actions = useActions();
  const [fetching, setFetching] = useState<string | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const checked = checkedLine(view.checkedAt, Date.now());
  const sendLog = async (check: PullRequestCheck) => {
    setFetching(check.id);
    setLogError(null);
    const result = await actions.attachCheckLog(sessionId, check.id);
    setFetching(null);
    if (result !== true) {
      setLogError(result.error);
      return;
    }
    onAttached();
  };
  const footer = (
    <div className={styles.footer}>
      {checked !== null && <span className={styles.checked}>{checked}</span>}
      <span className={styles.grow} />
      {view.kind === "pull-request" && view.pullRequest.url !== "" && (
        <Button
          size="sm"
          variant="ghost"
          icon="external"
          onClick={() => {
            onClose();
            run(actions.openExternal(view.pullRequest.url));
          }}
        >
          {view.pullRequest.kind === "mr" ? "Open on GitLab" : "Open on GitHub"}
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        disabled={view.checking}
        onClick={() => run(actions.refreshPullRequest(sessionId))}
      >
        {view.checking ? "Checking…" : "Refresh"}
      </Button>
    </div>
  );

  if (view.kind === "problem") {
    return (
      <>
        <p id={headingId} className={styles.message}>
          {view.problem.message}
        </p>
        {view.problem.fix !== null && <p className={styles.fix}>{view.problem.fix}</p>}
        {footer}
      </>
    );
  }
  if (view.kind === "none") {
    return (
      <>
        <p id={headingId} className={styles.message}>
          {`No ${view.mr ? "merge request" : "pull request"} is open for ${view.branch}.`}
        </p>
        {footer}
      </>
    );
  }
  const pr = view.pullRequest;
  const review = reviewOf(pr);
  return (
    <>
      <div className={styles.heading}>
        <h2 id={headingId} className={styles.title}>
          <span className={styles.number}>{pullRequestRef(pr)}</span> {pr.title}
        </h2>
        <p className={styles.meta}>
          {[
            pr.state,
            review,
            pr.headBranch !== "" && pr.baseBranch !== ""
              ? `${pr.headBranch} → ${pr.baseBranch}`
              : null,
          ]
            .filter((part): part is string => part !== null && part !== "")
            .join(" · ")}
        </p>
      </div>
      <div className={menu.label}>{`Checks · ${checksInWords(view.checks)}`}</div>
      {pr.checks.length > 0 && (
        <ul className={styles.checks} aria-label="Checks">
          {pr.checks.map((check) => (
            <li key={check.id} className={styles.check} data-status={check.status}>
              <span className={styles.checkIcon}>
                <Icon name={CHECK_ICONS[check.status]} size={12} strokeWidth={2} />
              </span>
              <span className={styles.checkName}>
                <span className={styles.visuallyHidden}>{`${CHECK_WORDS[check.status]}: `}</span>
                {check.name}
                {check.workflow !== null && (
                  <span className={styles.workflow}>{` · ${check.workflow}`}</span>
                )}
              </span>
              {check.logAvailable && (
                <Button
                  size="sm"
                  variant={fetching === check.id ? "ghost" : "default"}
                  disabled={fetching !== null}
                  aria-label={`${check.logPartial === true ? "Send log so far to agent" : "Send log to agent"}: ${check.name}`}
                  title={
                    check.logPartial === true
                      ? "The job is still running: what it printed so far"
                      : undefined
                  }
                  onClick={() => run(sendLog(check))}
                >
                  {fetching === check.id ? <Spinner size={11} /> : null}
                  {check.logPartial === true ? "Send log so far" : "Send log to agent"}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {logError !== null && (
        <p className={styles.error} role="alert">
          {logError}
        </p>
      )}
      {footer}
    </>
  );
}
