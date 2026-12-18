/**
 * Phase 6, milestone 13: the first message of a run sent from elsewhere (`dawg.send`: the command
 * line, a program, a coding session), which nobody typed in a chat. Drawn where the person's would
 * be, plainly not theirs: a dashed bubble that says where it came from.
 */
import { visibleText } from "@dawg/protocol";
import { memo } from "react";
import { jobName } from "../dawgs/job-schedule.ts";
import { JOB_WORDS } from "../dawgs/job-words.ts";
import { REPORT_WORDS } from "../dawgs/report-words.ts";
import { withInlineCode } from "../markdown/index.ts";
import type { UserMessageItem } from "../state/types.ts";
import { Icon } from "../ui/index.ts";
import styles from "./SentMessage.module.css";

export const SentMessage = memo(function SentMessage({ item }: { item: UserMessageItem }) {
  // Milestone 15: a job's prompt, under the job's name.
  const job = item.sentJob;
  return (
    <article
      className={styles.message}
      aria-label={
        job === undefined ? REPORT_WORDS.sentFirstBy(item.sentFrom ?? "send") : JOB_WORDS.jobFirst
      }
    >
      <p className={styles.header}>
        <Icon
          name={item.sentFrom === "send" || item.sentFrom === undefined ? "send" : "clock"}
          size={12}
        />
        <span>
          {job === undefined
            ? REPORT_WORDS.sentBy(item.sentFrom ?? "send")
            : JOB_WORDS.fromJob(jobName(job.name), visibleText(job.schedule))}
        </span>
      </p>
      {item.happened !== undefined && (
        // Milestone 18: what started it, as it came: names and lines, nobody's words.
        <section className={styles.happened} aria-label={JOB_WORDS.happened}>
          <h4 className={styles.happenedHead}>{JOB_WORDS.happened}</h4>
          {item.happened.more !== null && (
            <p className={styles.happenedMore}>{JOB_WORDS.happenedMore(item.happened.more)}</p>
          )}
          {item.happened.lines !== "" && <pre>{visibleText(item.happened.lines)}</pre>}
        </section>
      )}
      {item.text !== "" && <p className={styles.text}>{withInlineCode(visibleText(item.text))}</p>}
    </article>
  );
});
