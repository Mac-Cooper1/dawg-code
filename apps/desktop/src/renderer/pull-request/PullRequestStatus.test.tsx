/**
 * The header's pull request (PullRequestStatus.tsx) and the composer's attached logs
 * (CheckLogAttachments.tsx), in both themes: what each state shows, the popover's controls, and
 * watching only while the window has focus.
 */
import type { PullRequestStatus as Status } from "@dawg/protocol";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestStore, renderWithStore } from "../app/testing.tsx";
import { sessionView } from "../code/testing.tsx";
import type { CheckLogAttachment } from "../state/pull-requests.ts";
import type { ConnectionState } from "../state/types.ts";
import { THEMES } from "../test/render.tsx";
import { CHECK_LOG_NOTE, CheckLogAttachments } from "./CheckLogAttachments.tsx";
import { PullRequestStatus } from "./PullRequestStatus.tsx";

const ID = "s1";
const READY: ConnectionState = { phase: "ready", engine: { name: "mock", version: "1" } };

const STATUS: Status = {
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
      {
        id: "check:1",
        name: "lint",
        workflow: "CI",
        status: "passing",
        url: null,
        logAvailable: false,
      },
    ],
  },
  problem: null,
  checkedAt: Date.now(),
  checking: false,
};

/** Round 8: a GitLab merge request, found with glab. */
const MR_STATUS: Status = {
  branch: "fix-ledger",
  repo: { host: "gitlab.com", owner: "group/sub", name: "ledger" },
  pullRequest: {
    number: 7,
    title: "Fix the ledger",
    url: "https://gitlab.com/group/sub/ledger/-/merge_requests/7",
    state: "open",
    reviewDecision: null,
    headBranch: "fix-ledger",
    baseBranch: "main",
    kind: "mr",
    mergeable: true,
    checks: [
      {
        id: "check:test",
        name: "test",
        workflow: "test",
        status: "failing",
        url: "https://gitlab.com/group/sub/ledger/-/jobs/12",
        logAvailable: true,
      },
      {
        id: "check:lint",
        name: "lint",
        workflow: "test",
        status: "pending",
        url: "https://gitlab.com/group/sub/ledger/-/jobs/13",
        logAvailable: true,
        logPartial: true,
      },
      {
        id: "check:build",
        name: "build",
        workflow: "build",
        status: "passing",
        url: null,
        logAvailable: false,
      },
    ],
  },
  problem: null,
  checkedAt: Date.now(),
  checking: false,
  kind: "mr",
};

let focused = true;
beforeEach(() => {
  focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function setup(theme: "dark" | "light", status: Status | null) {
  const test = createTestStore(() => ({
    connection: READY,
    sessions: { [ID]: { ...sessionView(ID, "/Users/me/tally"), pullRequest: status } },
  }));
  renderWithStore(
    <>
      <PullRequestStatus sessionId={ID} />
      <textarea aria-label="Message to dawg" />
    </>,
    { theme, store: test.store },
  );
  return test;
}

describe.each(THEMES)("PullRequestStatus (%s)", (theme) => {
  it("shows the number, the worst check news and the review, named in one sentence", () => {
    setup(theme, STATUS);
    const button = screen.getByRole("button", {
      name: "Pull request #12, open, checks 1 failing, approved",
    });
    expect(button).toHaveTextContent("#12");
    expect(button).toHaveTextContent("1 failing");
    expect(button).toHaveTextContent("approved");
  });

  it("lists the checks, and puts a failing job's log in the composer", async () => {
    const test = setup(theme, STATUS);
    await userEvent.click(screen.getByRole("button", { name: /^Pull request #12/ }));
    const dialog = screen.getByRole("dialog", { name: /Fix the split/ });
    const checks = within(dialog).getByRole("list", { name: "Checks" });
    expect(within(checks).getAllByRole("listitem")).toHaveLength(2);
    expect(within(checks).getByText("failing:")).toBeInTheDocument();
    // Only the failing GitHub Actions job offers its log.
    const send = within(dialog).getAllByRole("button", { name: /^Send log to agent/ });
    expect(send).toHaveLength(1);
    await userEvent.click(send[0] as HTMLElement);
    expect(test.actions.attachCheckLog).toHaveBeenCalledWith(ID, "job:456");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // The person reads the message there, and sends it.
    expect(screen.getByRole("textbox", { name: "Message to dawg" })).toHaveFocus();
  });

  it("says why a log could not be fetched, where the person is looking", async () => {
    const test = setup(theme, STATUS);
    test.actions.attachCheckLog.mockResolvedValueOnce({ error: "gh is not signed in." });
    await userEvent.click(screen.getByRole("button", { name: /^Pull request #12/ }));
    await userEvent.click(screen.getByRole("button", { name: "Send log to agent: test" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("gh is not signed in.");
  });

  it("opens the pull request on GitHub and refreshes on demand", async () => {
    const test = setup(theme, STATUS);
    await userEvent.click(screen.getByRole("button", { name: /^Pull request #12/ }));
    await userEvent.click(screen.getByRole("button", { name: "Open on GitHub" }));
    expect(test.actions.openExternal).toHaveBeenCalledWith("https://github.com/me/tally/pull/12");
    await userEvent.click(screen.getByRole("button", { name: /^Pull request #12/ }));
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(test.actions.refreshPullRequest).toHaveBeenCalledWith(ID);
  });

  it("says a problem quietly in one line, with the fix in its popover", async () => {
    setup(theme, {
      ...STATUS,
      pullRequest: null,
      problem: {
        kind: "signed-out",
        message: "gh is not signed in to github.com, so pull request status cannot be shown.",
        fix: "Run gh auth login in a terminal, then refresh.",
      },
    });
    const button = screen.getByRole("button", {
      name: /^Pull request status: gh is not signed in/,
    });
    expect(button).toHaveTextContent("gh signed out");
    expect(button).toHaveAttribute("data-quiet", "true");
    await userEvent.click(button);
    expect(screen.getByText("Run gh auth login in a terminal, then refresh.")).toBeInTheDocument();
  });

  it("says when the branch has no pull request, and nothing outside a repository", () => {
    setup(theme, { ...STATUS, pullRequest: null });
    expect(screen.getByRole("button", { name: "No pull request for fix-split" })).toBeVisible();
  });

  it("shows nothing outside a repository or before the first answer", () => {
    setup(theme, {
      ...STATUS,
      branch: null,
      repo: null,
      pullRequest: null,
      problem: { kind: "not-a-repository", message: "Not a repository.", fix: null },
    });
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows a GitLab merge request as !7, mergeable, with Open on GitLab (round 8)", async () => {
    const test = setup(theme, MR_STATUS);
    const button = screen.getByRole("button", {
      name: "Merge request !7, open, checks 1 failing, 1 pending, mergeable",
    });
    expect(button).toHaveTextContent("!7");
    expect(button).toHaveTextContent("1 failing");
    expect(button).toHaveTextContent("mergeable");
    await userEvent.click(button);
    const dialog = screen.getByRole("dialog", { name: /Fix the ledger/ });
    expect(within(dialog).getByRole("heading")).toHaveTextContent("!7 Fix the ledger");
    expect(dialog).toHaveTextContent("open · mergeable · fix-ledger → main");
    // A failed job offers its log; a running one, what it printed so far.
    await userEvent.click(within(dialog).getByRole("button", { name: "Send log to agent: test" }));
    expect(test.actions.attachCheckLog).toHaveBeenLastCalledWith(ID, "check:test");
    await userEvent.click(screen.getByRole("button", { name: /^Merge request !7/ }));
    const again = screen.getByRole("dialog", { name: /Fix the ledger/ });
    const soFar = within(again).getByRole("button", { name: "Send log so far to agent: lint" });
    expect(soFar).toHaveTextContent("Send log so far");
    await userEvent.click(soFar);
    expect(test.actions.attachCheckLog).toHaveBeenLastCalledWith(ID, "check:lint");
    await userEvent.click(screen.getByRole("button", { name: /^Merge request !7/ }));
    await userEvent.click(screen.getByRole("button", { name: "Open on GitLab" }));
    expect(test.actions.openExternal).toHaveBeenCalledWith(
      "https://gitlab.com/group/sub/ledger/-/merge_requests/7",
    );
  });

  it("says glab's problems and a missing merge request in GitLab's words (round 8)", async () => {
    setup(theme, {
      ...MR_STATUS,
      pullRequest: null,
      problem: {
        kind: "gh-missing",
        message: "The GitLab CLI (glab) is not installed, so merge request status cannot be shown.",
        fix: "Install it with Homebrew (brew install glab), then run glab auth login.",
      },
    });
    const button = screen.getByRole("button", {
      name: /^Merge request status: The GitLab CLI \(glab\) is not installed/,
    });
    expect(button).toHaveTextContent("glab not installed");
  });

  it("says when the branch has no merge request (round 8)", () => {
    setup(theme, { ...MR_STATUS, pullRequest: null });
    expect(screen.getByRole("button", { name: "No merge request for fix-ledger" })).toBeVisible();
  });

  it("shows a merge request's approvals, and the jobs of a downstream pipeline (round 9)", async () => {
    const pullRequest = MR_STATUS.pullRequest;
    if (pullRequest === null) throw new Error("no merge request");
    setup(theme, {
      ...MR_STATUS,
      pullRequest: {
        ...pullRequest,
        mergeable: false,
        reviewDecision: "review-required",
        checks: [
          ...pullRequest.checks,
          {
            id: "check:trigger",
            name: "deploy-child",
            workflow: "deploy",
            status: "failing",
            url: "https://gitlab.com/group/sub/ledger/-/pipelines/901",
            logAvailable: false,
          },
          {
            id: "check:child",
            name: "smoke",
            workflow: "deploy-child › test",
            status: "failing",
            url: "https://gitlab.com/group/sub/ledger/-/jobs/31",
            logAvailable: true,
          },
        ],
      },
    });
    const button = screen.getByRole("button", {
      name: "Merge request !7, open, checks 3 failing, 1 pending, review required",
    });
    expect(button).toHaveTextContent("review required");
    await userEvent.click(button);
    const dialog = screen.getByRole("dialog", { name: /Fix the ledger/ });
    expect(dialog).toHaveTextContent("open · review required · fix-ledger → main");
    const checks = within(dialog).getByRole("list", { name: "Checks" });
    expect(within(checks).getAllByRole("listitem")).toHaveLength(5);
    expect(checks).toHaveTextContent("smoke · deploy-child › test");
    // The trigger job has no log of its own; the child pipeline's failed job has.
    expect(
      within(dialog).queryByRole("button", { name: "Send log to agent: deploy-child" }),
    ).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Send log to agent: smoke" })).toBeVisible();
  });

  it("shows nothing while the lookups are off (round 9)", () => {
    setup(theme, { ...STATUS, pullRequest: null, disabled: true });
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    setup(theme, { ...MR_STATUS, pullRequest: null, disabled: true });
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("watches while the window has focus, and stops when it loses it", async () => {
    const test = setup(theme, null);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(test.actions.watchPullRequest).toHaveBeenLastCalledWith(ID, true);
    focused = false;
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(test.actions.watchPullRequest).toHaveBeenLastCalledWith(ID, false);
    focused = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(test.actions.watchPullRequest).toHaveBeenLastCalledWith(ID, true);
  });
});

describe.each(THEMES)("CheckLogAttachments (%s)", (theme) => {
  const log: CheckLogAttachment = {
    id: "l1",
    checkId: "job:456",
    checkName: "test",
    workflow: "CI",
    number: 12,
    url: null,
    text: "boom",
    lines: 1500,
    omittedLines: 200,
  };

  it("names each log and its length, and removes one", async () => {
    const test = createTestStore();
    renderWithStore(<CheckLogAttachments sessionId={ID} logs={[log]} />, {
      theme,
      store: test.store,
    });
    const list = screen.getByRole("list", { name: "Attached CI logs" });
    expect(list).toHaveTextContent("CI log · test (CI) on pull request #12");
    expect(list).toHaveTextContent("last 1500 of 1700+ lines");
    await userEvent.click(
      screen.getByRole("button", { name: "Remove the CI log of test (CI) on pull request #12" }),
    );
    expect(test.actions.removeCheckLog).toHaveBeenCalledWith(ID, "l1");
  });

  it("names a GitLab job's log by its merge request (round 8)", () => {
    const test = createTestStore();
    renderWithStore(
      <CheckLogAttachments
        sessionId={ID}
        logs={[{ ...log, workflow: "test", number: 7, kind: "mr", partial: true }]}
      />,
      { theme, store: test.store },
    );
    expect(screen.getByRole("list", { name: "Attached CI logs" })).toHaveTextContent(
      "CI log · test (test) on merge request !7",
    );
  });

  // Round 6 review: not every kind of key is known, so the person can read the log first.
  it("opens the log to read before sending, saying what was taken out", async () => {
    const test = createTestStore();
    renderWithStore(<CheckLogAttachments sessionId={ID} logs={[log]} />, {
      theme,
      store: test.store,
    });
    expect(screen.getByText(CHECK_LOG_NOTE)).toBeInTheDocument();
    const show = screen.getByRole("button", {
      name: "Show the CI log of test (CI) on pull request #12",
    });
    expect(show).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(show);
    const preview = screen.getByRole("region", { name: "CI log of test (CI) on pull request #12" });
    expect(preview).toHaveTextContent("boom");
    expect(preview).toHaveTextContent(CHECK_LOG_NOTE);
    await userEvent.click(
      screen.getByRole("button", { name: "Hide the CI log of test (CI) on pull request #12" }),
    );
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
  });
});
