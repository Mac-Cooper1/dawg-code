/**
 * Round 7: what a `Workflow` call would run, on its permission card (`PermissionRequest.workflow`):
 * the workflow's name and description, where its script comes from, its phases, the input it is
 * given, the run it resumes, and the whole script behind "View script", read-only, so the person
 * can read what runs before saying yes.
 *
 * Review (round 7): control and direction-changing characters are shown as `\u{202e}` and the
 * like, as the CLI shows them, so nothing in the script can hide or reorder what the person reads.
 */
import type { WorkflowPlan, WorkflowSource } from "@dawg/protocol";
import { useId, useState } from "react";
import { displayPath } from "../lib/format.ts";
import type { TranscriptEnv } from "../transcript/env.ts";
import styles from "./WorkflowPlan.module.css";

/**
 * Text with its control characters (but tabs and line breaks) and its bidirectional controls
 * written out as `\u{…}`, so what is shown is what runs.
 */
export function visibleText(text: string): string {
  return text.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: these are what it finds
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    (c) => `\\u{${c.codePointAt(0)?.toString(16)}}`,
  );
}

/** A whole script, line by line: Windows line endings read as line breaks, anything else shown. */
function visibleScript(script: string): string {
  return script.split(/\r?\n/).map(visibleText).join("\n");
}

/**
 * Where the script comes from, in words. F4 review, finding 3: a plugin's workflow has the source
 * "user" (the person installed it), so it is named by its plugin, never as the person's own.
 */
export function sourceText(source: WorkflowSource, plugin?: string): string {
  if (plugin !== undefined) return `From the plugin ${visibleText(plugin)}`;
  switch (source) {
    case "inline":
      return "Written by dawg for this task";
    case "project":
      return "Saved in this project";
    case "user":
      return "One of your saved workflows";
    case "file":
      return "A script file";
  }
}

export function WorkflowPlanView({ plan, env }: { plan: WorkflowPlan; env: TranscriptEnv }) {
  const [showScript, setShowScript] = useState(false);
  const scriptId = useId();
  const phasesId = useId();
  const path =
    plan.path === null ? null : visibleText(displayPath(plan.path, env.cwd, env.homeDir));
  const lines = plan.script.split("\n").length;
  return (
    <div className={styles.plan}>
      <p className={styles.name}>
        <span className="vh">Workflow </span>
        {visibleText(plan.name)}
      </p>
      {plan.description.trim() !== "" && (
        <p className={styles.description}>{visibleText(plan.description)}</p>
      )}
      <p className={styles.meta}>
        {sourceText(plan.source, plan.plugin)}
        {path !== null && (
          <>
            {": "}
            <span className={styles.path} title={plan.path ?? undefined}>
              {path}
            </span>
          </>
        )}
      </p>
      {plan.resumeFrom !== null && (
        <p className={styles.meta}>
          Resumes {plan.resumeFrom}: agents that finished there return their results again.
        </p>
      )}
      {plan.phases.length > 0 ? (
        <>
          <p id={phasesId} className={styles.label}>
            Phases
          </p>
          <ol className={styles.phases} aria-labelledby={phasesId}>
            {plan.phases.map((phase, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: titles may repeat; the order is the plan's
              <li key={index}>
                <span className={styles.phaseTitle}>{visibleText(phase.title)}</span>
                {phase.description !== null && phase.description.trim() !== "" && (
                  <span className={styles.phaseDescription}>
                    {" "}
                    · {visibleText(phase.description)}
                  </span>
                )}
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p className={styles.meta}>The script lists no phases.</p>
      )}
      {plan.args !== null && (
        <>
          <p className={styles.label}>Input</p>
          <pre className={styles.args}>{visibleText(plan.args)}</pre>
        </>
      )}
      <div>
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={showScript}
          aria-controls={showScript ? scriptId : undefined}
          onClick={() => setShowScript((shown) => !shown)}
        >
          {showScript ? "Hide script" : "View script"}
          <span className={styles.count}>
            {" "}
            · {lines === 1 ? "1 line" : `${lines.toLocaleString("en-GB")} lines`}
          </span>
        </button>
      </div>
      {showScript && (
        // A labelled region, so a screen reader names the scrolling script when it gets focus.
        <section
          id={scriptId}
          className={styles.script}
          aria-label={`Script of ${visibleText(plan.name)}`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the script scrolls; keyboard users need to reach it
          tabIndex={0}
        >
          <pre className={styles.code}>{visibleScript(plan.script)}</pre>
        </section>
      )}
    </div>
  );
}
