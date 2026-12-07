/**
 * Round 6: a turn the engine started by itself, drawn so nobody mistakes it for something the
 * person typed. A scheduled prompt or a loop's run is the prompt under a line that says which
 * schedule sent it; a monitor's turn is the lines it printed, in a quiet block.
 */
import type { TurnOrigin } from "@dawg/protocol";
import { memo } from "react";
import type { UserMessageItem } from "../state/types.ts";
import { Icon } from "../ui/index.ts";
import styles from "./OriginMessage.module.css";

/** "Scheduled", "Loop" or "Self-paced loop". */
function scheduleLabel(origin: Extract<TurnOrigin, { kind: "schedule" }>): string {
  if (origin.loop === "fixed") return "Loop";
  if (origin.loop === "self-paced") return "Self-paced loop";
  return "Scheduled prompt";
}

/**
 * The lines a monitor printed, out of the text the model was given (engine/src/tools/monitor:
 * dawg's own line, then the lines in a fence, then why it ended); other text as it is.
 */
export function monitorLines(text: string): string {
  const quoted =
    /^Monitor .*? printed [\d,]+ lines?, quoted here as printed:\n(`{3,})text\n([\s\S]*?)\n\1(?:\n([\s\S]*))?$/.exec(
      text,
    );
  if (quoted === null) return text;
  const [, , lines = "", ended] = quoted;
  return ended === undefined ? lines : `${lines}\n${ended}`;
}

function linesText(count: number): string {
  if (count === 0) return "ended";
  return count === 1 ? "1 new line" : `${count.toLocaleString("en-US")} new lines`;
}

export const OriginMessage = memo(function OriginMessage({
  item,
  origin,
}: {
  item: UserMessageItem;
  origin: TurnOrigin;
}) {
  if (origin.kind === "monitor") {
    const heading = `Monitor · ${origin.description} · ${linesText(origin.lines)}`;
    return (
      <section className={styles.monitor} aria-label={heading}>
        <p className={styles.header}>
          <Icon name="terminal" size={12} />
          <span>{heading}</span>
        </p>
        <pre
          className={styles.lines}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the lines scroll; keyboard users need to reach them
          tabIndex={0}
        >
          {monitorLines(item.text)}
        </pre>
      </section>
    );
  }
  const label = scheduleLabel(origin);
  return (
    <article
      className={styles.scheduled}
      aria-label={`${label}, ${origin.humanSchedule}`}
      data-loop={origin.loop ?? "none"}
    >
      <p className={styles.header}>
        <Icon name="clock" size={12} />
        <span>
          {label} · {origin.humanSchedule}
        </span>
        <span className={styles.id}>{origin.scheduleId}</span>
      </p>
      {item.text !== "" && <p className={styles.text}>{item.text}</p>}
    </article>
  );
});
