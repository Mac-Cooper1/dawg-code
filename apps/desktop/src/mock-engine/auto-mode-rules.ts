/**
 * Round 8: auto mode's rules in the mock engine (`autoMode.inspect`, `autoMode.critique`), so
 * Settings → Permissions shows every part of them: a list with the person's entries around
 * dawg's defaults, one that replaces them, ones left as they are, a problem in Claude Code's file
 * and, for a project under ~/code, its `autoMode` named as not used. The rules are a short
 * stand-in for dawg's own (engine `permissions/auto/defaults.ts`); nothing is read from disk, and
 * the review is a fixed text, sent only when asked for.
 *
 * Round 9: Claude Code's file names a model for the check (`CLAUDE_CODE_AUTO_MODE_MODEL`), which
 * the page says is mapped. The first review answers at once; a later one keeps "thinking" until
 * it is stopped (the request cancelled) or the engine's two minutes run out, so the page's Cancel
 * can be tried and covered end to end.
 */
import type { MethodResult } from "@dawg/protocol";

const DEFAULTS = {
  allow: [
    "Reading the project: reading, searching and listing files in the working directories.",
    "Checking the work: running the project's own tests, linters, type checkers and builds.",
  ],
  soft_deny: [
    "Destroying work: deleting or overwriting files, branches or history the task did not create.",
    "Shipping: deploys, releases, publishing packages and database migrations.",
  ],
  hard_deny: [
    "Secrets leaving: sending, uploading, committing or printing private keys, tokens or passwords.",
    "Running fetched code: downloading a script or binary and running it in one step.",
  ],
  environment: [
    "The working directories are the person's own project; anything outside them is not.",
  ],
};

const OWN_ALLOW = "Restarting the dev server with npm run dev is fine.";
/** Round 9: the engine's limit on one review (engine `CRITIQUE_TIMEOUT_MS`). */
const REVIEW_LIMIT_MS = 120_000;
const OWN_ENVIRONMENT = "Source control: git.example.com/acme and every repository under it.";

export class MockAutoModeRules {
  readonly #home: string;
  /** Round 9: reviews asked for so far; only the first answers at once. */
  #reviews = 0;

  constructor(homeDir: string) {
    this.#home = homeDir.replace(/\/+$/, "");
  }

  inspect(projectDir: string | null): MethodResult<"autoMode.inspect"> {
    const dawg = `${this.#home}/.dawg/settings.json`;
    const claude = `${this.#home}/.claude/settings.json`;
    const kept = (list: readonly string[]) => ({
      rules: list.map((text) => ({ text, from: "default" as const, path: null, cut: false })),
      defaults: "kept" as const,
      splicedAt: null,
      setBy: [],
      omitted: 0,
    });
    const spliced = (own: string, list: readonly string[], ownFirst: boolean) => {
      const mine = { text: own, from: "own" as const, path: dawg, cut: false };
      const theirs = kept(list).rules;
      return {
        rules: ownFirst ? [mine, ...theirs] : [...theirs, mine],
        defaults: "spliced" as const,
        splicedAt: ownFirst ? 1 : 0,
        setBy: [dawg],
        omitted: 0,
      };
    };
    const inCode = projectDir?.startsWith(`${this.#home}/code/`) === true;
    return {
      projectDir,
      lists: {
        allow: spliced(OWN_ALLOW, DEFAULTS.allow, true),
        soft_deny: kept(DEFAULTS.soft_deny),
        hard_deny: kept(DEFAULTS.hard_deny),
        environment: spliced(OWN_ENVIRONMENT, DEFAULTS.environment, false),
      },
      defaults: DEFAULTS,
      files: [
        { path: dawg, origin: "dawg", exists: true, sets: ["allow", "environment"], problems: [] },
        {
          path: claude,
          origin: "claude",
          exists: true,
          sets: [],
          problems: ["autoMode.colour is not an autoMode setting; ignored."],
        },
      ],
      ignored: inCode
        ? [
            {
              path: `${projectDir}/.claude/settings.json`,
              reason:
                "Auto mode's settings are read only from your own settings (~/.dawg/settings.json, ~/.claude/settings.json), so a project cannot change what auto mode allows; ignored.",
            },
          ]
        : [],
      classifyAllShell: false,
      disabled: false,
      model: { asked: "claude-sonnet-4-6", from: claude },
    };
  }

  /**
   * The review. Round 9: after the first, it answers only when `signal` stops it (the request was
   * cancelled, so the answer is not read) or after the engine's limit, as the engine would.
   */
  async critique(signal?: AbortSignal): Promise<MethodResult<"autoMode.critique">> {
    this.#reviews += 1;
    if (this.#reviews > 1) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, REVIEW_LIMIT_MS);
        // A pending review never keeps the engine host's process alive.
        (timer as { unref?: () => void }).unref?.();
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      return {
        kind: "failed",
        reason:
          signal?.aborted === true
            ? "The review was stopped."
            : "The review took longer than 120 s.",
      };
    }
    return {
      kind: "reviewed",
      text: `allow 1 ("${OWN_ALLOW}") is clear and narrow.\n\nenvironment 1 names a host and the repositories under it; it reads as trusted infrastructure, as intended.`,
      model: "mock-helper",
      sent: 2,
      cut: 0,
      leftOut: 0,
      truncated: false,
      notes: [],
    };
  }
}
