/**
 * Round 8: Settings → Permissions → Auto mode's rules, what `dawg auto-mode config` prints in a
 * terminal (code.claude.com/docs/en/auto-mode-config, "Inspect the defaults and your effective
 * config"): the four lists auto mode's safety check judges by, each rule marked as dawg's default
 * or as one of the person's own with its file, where `"$defaults"` stands, the problems in the
 * person's files, and a project's files whose `autoMode` was not used. "dawg's defaults" shows
 * the built-in rules alone, as `dawg auto-mode defaults` does.
 *
 * Read-only: the rules are edited in the files, as Claude Code's docs have it, so "Open settings
 * file" opens the person's own. "Review my rules" sends their own entries to the model once, as
 * `dawg auto-mode critique` does, only when they click it. Text from settings files and the
 * model's review are shown as plain text, control and direction-changing characters written out.
 * Read again whenever the page reads the settings files again (on focus and after a change).
 *
 * Round 9: it says which model checks calls (the helper model while it is on, else each session's
 * own) and what `CLAUDE_CODE_AUTO_MODE_MODEL` asks for, which is mapped, not obeyed; and a review
 * can be stopped with Cancel, which ends the side request.
 */
import type { AutoModeEffectiveList } from "@dawg/protocol";
import { useEffect, useId, useRef, useState } from "react";
import type { HelperInfo } from "../../shared/bridge.ts";
import { shortenPath } from "../lib/format.ts";
import type {
  AutoModeInspection,
  AutoModeReview,
  AutoModeRulesFailure,
} from "../state/auto-mode-rules.ts";
import { Button, Icon, Tag } from "../ui/index.ts";
import own from "./AutoModeRules.module.css";
import styles from "./PermissionsPage.module.css";
import { visibleRuleText } from "./visible-text.ts";

type ListName = keyof AutoModeInspection["lists"];
const LIST_NAMES: readonly ListName[] = ["allow", "soft_deny", "hard_deny", "environment"];

const LIST_INFO: Record<ListName, { title: string; hint: string }> = {
  allow: { title: "Allow", hint: "Work the check may let run without asking." },
  soft_deny: {
    title: "Soft deny",
    hint: "Asks unless your message asked for exactly that action.",
  },
  hard_deny: { title: "Hard deny", hint: "Always asks, even when you asked for it." },
  environment: {
    title: "Environment",
    hint: "What the check is told about your setup, such as the hosts you trust.",
  },
};

export interface AutoModeRulesProps {
  /** The project whose sessions' rules to show, or null for only the person's files. */
  projectDir: string | null;
  homeDir: string;
  /** Changes whenever the page read the settings files again: the rules are read again too. */
  refreshKey: unknown;
  inspect(projectDir: string | null): Promise<AutoModeInspection | AutoModeRulesFailure>;
  /** "Review my rules"; left out, there is no button. Aborting `signal` stops the review. */
  critique?: (signal?: AbortSignal) => Promise<AutoModeReview | AutoModeRulesFailure>;
  /**
   * Round 9: the helper model as Settings → Models shows it (null for none), to say which model
   * checks calls. Left out, the page says what the check uses without naming it.
   */
  helper?: HelperInfo | null;
  /** "Open settings file": the person's `~/.dawg/settings.json`. */
  onOpenSettings?: () => void;
}

function failed<T extends object>(value: T | AutoModeRulesFailure): value is AutoModeRulesFailure {
  return "error" in value;
}

function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

export function AutoModeRules(props: AutoModeRulesProps) {
  const { inspect, projectDir, refreshKey } = props;
  const headingId = useId();
  const [shown, setShown] = useState<{
    projectDir: string | null;
    result: AutoModeInspection | AutoModeRulesFailure;
  } | null>(null);
  const [view, setView] = useState<"effective" | "defaults">("effective");
  const reads = useRef(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey says the files were read again
  useEffect(() => {
    const seq = ++reads.current;
    void inspect(projectDir).then((result) => {
      if (reads.current === seq) setShown({ projectDir, result });
    });
  }, [inspect, projectDir, refreshKey]);

  const result = shown?.projectDir === projectDir ? shown.result : null;

  return (
    <section className={styles.scope} aria-labelledby={headingId}>
      <div className={styles.scopeHeader}>
        <h2 id={headingId} className={styles.h2}>
          Auto mode’s rules
        </h2>
        <Tag tone="amber">Experimental</Tag>
      </div>
      <p className={styles.scopeLead}>
        What auto mode’s safety check judges each action by: dawg’s defaults and the entries in the
        autoMode section of your own settings files. Edit them in those files; a project’s files
        cannot change them.
      </p>
      {result === null ? (
        <p className={styles.muted} aria-live="polite">
          Reading auto mode’s rules…
        </p>
      ) : failed(result) ? (
        <p className={own.error} role="alert">
          <Icon name="alert" size={14} />
          Could not read auto mode’s rules: {result.error}
        </p>
      ) : (
        <div className={styles.card}>
          <Sources result={result} homeDir={props.homeDir} />
          <CheckModel helper={props.helper} asked={result.model ?? null} homeDir={props.homeDir} />
          <div className={own.actions}>
            <fieldset className={own.views} aria-label="Rules to show">
              <Button
                size="sm"
                variant={view === "effective" ? "default" : "ghost"}
                aria-pressed={view === "effective"}
                onClick={() => setView("effective")}
              >
                In use
              </Button>
              <Button
                size="sm"
                variant={view === "defaults" ? "default" : "ghost"}
                aria-pressed={view === "defaults"}
                onClick={() => setView("defaults")}
              >
                dawg’s defaults
              </Button>
            </fieldset>
            {props.onOpenSettings && (
              <Button size="sm" icon="external" onClick={props.onOpenSettings}>
                Open settings file
              </Button>
            )}
          </div>
          <p className={styles.muted}>
            {view === "effective"
              ? "The lists in use, as dawg auto-mode config prints them."
              : 'dawg’s built-in rules alone, as dawg auto-mode defaults prints them. Add "$defaults" to one of your lists to keep these in it.'}
          </p>
          <div className={styles.lists}>
            {LIST_NAMES.map((name) =>
              view === "effective" ? (
                <EffectiveList
                  key={name}
                  name={name}
                  list={result.lists[name]}
                  homeDir={props.homeDir}
                />
              ) : (
                <DefaultList key={name} name={name} rules={result.defaults[name]} />
              ),
            )}
          </div>
          {props.critique && <Review critique={props.critique} />}
        </div>
      )}
    </section>
  );
}

/** Which files set what, their problems, a project's unused settings, and the switches. */
function Sources(props: { result: AutoModeInspection; homeDir: string }) {
  const { result, homeDir } = props;
  return (
    <div className={own.sources}>
      {result.disabled && (
        <p className={own.warning}>
          <Icon name="alert" size={14} />
          Auto mode is turned off by permissions.disableAutoMode, so no session uses these rules
          now.
        </p>
      )}
      {result.classifyAllShell && (
        <p className={styles.fileNote}>
          classifyAllShell is on: in auto mode every shell command goes to the check, whatever your
          allow rules say.
        </p>
      )}
      <ul className={own.files} aria-label="Your settings files">
        {result.files.map((file) => (
          <li key={file.path} className={own.file}>
            <span className={own.fileLine}>
              <code className={styles.path}>
                {visibleRuleText(shortenPath(file.path, homeDir))}
              </code>
              {file.origin === "claude" && <Tag>Claude Code’s file</Tag>}
              <span className={styles.muted}>
                {!file.exists
                  ? "Not there."
                  : file.sets === null
                    ? "No autoMode section."
                    : file.sets.length === 0
                      ? "An autoMode section with nothing in it."
                      : `Sets ${file.sets.join(", ")}.`}
              </span>
            </span>
            {file.problems.length > 0 && (
              <ul className={styles.problems} aria-label="Problems">
                {file.problems.map((problem) => (
                  <li key={problem} className={styles.problem}>
                    <Icon name="alert" size={12} />
                    <span>{visibleRuleText(problem)}</span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
      {result.ignored.length > 0 && (
        <ul className={styles.problems} aria-label="Not used">
          {result.ignored.map((file) => (
            <li key={file.path} className={styles.problem}>
              <Icon name="alert" size={12} />
              <span>
                Not used: <code>{visibleRuleText(shortenPath(file.path, homeDir))}</code> has
                autoMode, but a project’s files cannot change what auto mode allows.
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Round 9: the helper answers side requests while it is on and downloaded (Settings → Models). */
function helperChecks(helper: HelperInfo): boolean {
  return (
    helper.enabled &&
    (helper.state === "ready" || helper.state === "starting" || helper.state === "running")
  );
}

/** Round 9: which model checks calls, and what CLAUDE_CODE_AUTO_MODE_MODEL comes to. */
function CheckModel(props: {
  helper: HelperInfo | null | undefined;
  asked: AutoModeInspection["model"] | null;
  homeDir: string;
}) {
  const { helper, asked } = props;
  const who =
    helper === undefined
      ? "The check runs on the helper model while it is on, else on each session’s own model."
      : helper !== null && helperChecks(helper)
        ? `The check runs on the helper model, ${visibleRuleText(helper.displayName)}; when it cannot answer, on the session’s own model.`
        : "The check runs on each session’s own model: the helper model is not in use.";
  return (
    <div className={own.model}>
      <p className={styles.fileNote} data-check-model="">
        {who}
      </p>
      {asked != null && (
        <p className={styles.fileNote}>
          <code>CLAUDE_CODE_AUTO_MODE_MODEL</code> asks for “{visibleRuleText(asked.asked)}”
          {asked.from === null
            ? " in dawg’s environment"
            : asked.from === "<command line>"
              ? " on the command line"
              : ` in ${visibleRuleText(shortenPath(asked.from, props.homeDir))}`}
          . Model names are mapped, not obeyed, so the check runs on the model above.
        </p>
      )}
    </div>
  );
}

function ListHeader(props: { name: ListName; count: number; headingId: string; note: string }) {
  const info = LIST_INFO[props.name];
  return (
    <div className={styles.listHeader}>
      <h3 id={props.headingId} className={styles.h3}>
        {info.title}
        <span className={styles.count}>{props.count}</span>
      </h3>
      <code className={own.key}>{props.name}</code>
      <span className={styles.muted}>
        {info.hint} {props.note}
      </span>
    </div>
  );
}

function defaultsNote(list: AutoModeEffectiveList): string {
  switch (list.defaults) {
    case "kept":
      return "dawg’s defaults: none of your files sets it.";
    case "spliced":
      return 'Your entries, with dawg’s defaults where you wrote "$defaults".';
    case "replaced":
      return 'Your entries replace dawg’s defaults: there is no "$defaults" in it.';
  }
}

function EffectiveList(props: { name: ListName; list: AutoModeEffectiveList; homeDir: string }) {
  const headingId = useId();
  const { list } = props;
  const total = list.rules.length + list.omitted;
  return (
    <div className={`${styles.list} ${own.list}`} data-auto-list={props.name}>
      <ListHeader name={props.name} count={total} headingId={headingId} note={defaultsNote(list)} />
      {list.rules.length === 0 ? (
        <p className={styles.none}>No rules.</p>
      ) : (
        <ol className={own.rules} aria-labelledby={headingId}>
          {list.rules.map((rule, index) => (
            // Rules can repeat, so the place in the list is part of the key.
            // biome-ignore lint/suspicious/noArrayIndexKey: the list is shown as it is, never reordered
            <li key={`${index}:${rule.text}`} className={own.rule}>
              <span className={own.ruleText}>
                {visibleRuleText(rule.text)}
                {rule.cut && (
                  <span className={styles.muted}> (cut here; the rest is in the file)</span>
                )}
              </span>
              {rule.from === "default" ? (
                <Tag>dawg’s default</Tag>
              ) : (
                <Tag tone="accent">
                  Yours
                  {rule.path === null
                    ? ""
                    : `, ${visibleRuleText(shortenPath(rule.path, props.homeDir))}`}
                </Tag>
              )}
            </li>
          ))}
        </ol>
      )}
      {list.omitted > 0 && (
        <p className={styles.none}>
          {count(list.omitted, "more rule is", "more rules are")} in use but not shown here.
        </p>
      )}
    </div>
  );
}

function DefaultList(props: { name: ListName; rules: readonly string[] }) {
  const headingId = useId();
  return (
    <div className={`${styles.list} ${own.list}`} data-auto-list={props.name}>
      <ListHeader name={props.name} count={props.rules.length} headingId={headingId} note="" />
      {props.rules.length === 0 ? (
        <p className={styles.none}>No rules.</p>
      ) : (
        <ol className={own.rules} aria-labelledby={headingId}>
          {props.rules.map((rule) => (
            <li key={rule} className={own.rule}>
              <span className={own.ruleText}>{visibleRuleText(rule)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

type ReviewState =
  | { kind: "idle" }
  | { kind: "asking" }
  | { kind: "stopped" }
  | { kind: "done"; result: AutoModeReview | AutoModeRulesFailure };

/**
 * "Review my rules": nothing is sent until the person clicks. Round 9: Cancel stops it, which ends
 * the side request; so does leaving the page.
 */
function Review(props: {
  critique: (signal?: AbortSignal) => Promise<AutoModeReview | AutoModeRulesFailure>;
}) {
  const [state, setState] = useState<ReviewState>({ kind: "idle" });
  const headingId = useId();
  const mounted = useRef(true);
  const running = useRef<AbortController | null>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Leaving the page stops a review nobody will read.
      running.current?.abort();
      running.current = null;
    };
  }, []);

  const ask = () => {
    if (state.kind === "asking") return;
    const controller = new AbortController();
    running.current = controller;
    setState({ kind: "asking" });
    void props.critique(controller.signal).then((result) => {
      if (!mounted.current || running.current !== controller) return;
      running.current = null;
      // Cancel goes away with the answer: focus that was on it moves to the review button.
      if (document.activeElement === cancelButton.current) reviewButton.current?.focus();
      setState({ kind: "done", result });
    });
  };

  const cancel = () => {
    const controller = running.current;
    if (controller === null) return;
    running.current = null;
    controller.abort();
    reviewButton.current?.focus();
    setState({ kind: "stopped" });
  };

  return (
    <div className={`${styles.list} ${own.review}`}>
      <div className={styles.listHeader}>
        <h3 id={headingId} className={styles.h3}>
          Review
        </h3>
        <span className={styles.muted}>
          Sends the entries you wrote, not dawg’s defaults or a project’s, to the helper model (or
          the model when there is none) once, and shows what it says about ones that are ambiguous,
          redundant or likely to misfire.
        </span>
      </div>
      <div className={own.reviewButtons}>
        {/* Not disabled while asking, so it keeps keyboard focus; a second press does nothing. */}
        <Button ref={reviewButton} size="sm" aria-disabled={state.kind === "asking"} onClick={ask}>
          {state.kind === "done" ? "Review again" : "Review my rules"}
        </Button>
        {state.kind === "asking" && (
          <Button ref={cancelButton} size="sm" variant="ghost" onClick={cancel}>
            Cancel
          </Button>
        )}
      </div>
      <section aria-live="polite" aria-labelledby={headingId}>
        {state.kind === "asking" && <p className={styles.muted}>Asking the model…</p>}
        {state.kind === "stopped" && (
          <p className={styles.muted}>Review stopped. Nothing more is sent.</p>
        )}
        {state.kind === "done" && <ReviewResult result={state.result} />}
      </section>
    </div>
  );
}

function ReviewResult(props: { result: AutoModeReview | AutoModeRulesFailure }) {
  const { result } = props;
  if (failed(result)) {
    return (
      <p className={own.error}>
        <Icon name="alert" size={14} />
        Could not review the rules: {result.error}
      </p>
    );
  }
  if (result.kind === "failed") {
    return (
      <p className={own.error}>
        <Icon name="alert" size={14} />
        {visibleRuleText(result.reason)}
      </p>
    );
  }
  const notes = result.notes.map((note) => (
    <p key={note} className={styles.fileNote}>
      {visibleRuleText(note)}
    </p>
  ));
  if (result.kind === "nothing") {
    return (
      <>
        <p className={styles.fileNote}>
          {notes.length === 0
            ? "You have no entries of your own to review, so auto mode uses dawg’s defaults. Nothing was sent."
            : "You have no entries of your own to review, so nothing was sent."}
        </p>
        {notes}
      </>
    );
  }
  return (
    <>
      <p className={styles.muted}>
        {visibleRuleText(result.model)} reviewed {count(result.sent, "entry", "entries")}.
        {result.cut > 0 &&
          ` ${count(result.cut, "entry was", "entries were")} too long to send whole: only the start of each went.`}
        {result.leftOut > 0 &&
          ` ${count(result.leftOut, "entry was", "entries were")} past the review’s limit and not sent.`}
        {result.truncated && " The review was cut short."}
      </p>
      <pre className={own.reviewText}>{visibleRuleText(result.text)}</pre>
      {notes}
    </>
  );
}
