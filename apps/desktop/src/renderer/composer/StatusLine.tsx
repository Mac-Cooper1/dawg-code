/**
 * The status line under the composer (Phase 5, Part B): what the `statusLine` command printed
 * last, with its colours mapped to the theme, a line per printed line. A line wider than the
 * composer is cut with an ellipsis; the whole of it stays in the page, so VoiceOver reads all of
 * it and a pointer shows it. When the command cannot run (it waits for approval, it failed, it
 * took too long) a muted sentence says why instead.
 *
 * It updates quietly: no live region, since a status line can change every few seconds.
 */
import type { StatusLine } from "@dawg/protocol";
import { memo } from "react";
import { AnsiText } from "../transcript/AnsiText.tsx";
import { stripAnsi } from "../transcript/ansi.ts";
import styles from "./StatusLine.module.css";

export const StatusLineBar = memo(function StatusLineBar(props: { statusLine: StatusLine }) {
  const { statusLine } = props;
  const lines = statusLine.lines.filter((line) => stripAnsi(line).trim() !== "");
  if (lines.length === 0 && statusLine.problem === null) return null;
  const padding = Math.max(0, Math.min(statusLine.padding, 8));
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is for form controls; these are lines of text
    <div
      className={styles.statusLine}
      role="group"
      aria-label="Status line"
      style={padding > 0 ? { paddingInline: `${padding}ch` } : undefined}
    >
      {lines.map((line, index) => (
        // Lines are positional: the command prints them in order every time.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <div key={index} className={styles.line} title={stripAnsi(line)}>
          <AnsiText text={line} />
        </div>
      ))}
      {statusLine.problem !== null && (
        <div className={`${styles.line} ${styles.problem}`} title={statusLine.problem}>
          {statusLine.problem}
        </div>
      )}
    </div>
  );
});
