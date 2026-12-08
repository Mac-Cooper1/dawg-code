/**
 * Auto mode in the transcript (Phase 5, round 7): a mark in the header of a call its safety check
 * let run, the check's reason in the card's body, and a line on a permission card the check sent
 * to the person. The check's words come from the model: shown as plain text, never as markup.
 */
import type { AutoModeCheck } from "@dawg/protocol";
import { Icon } from "../ui/index.ts";
import styles from "./Sandbox.module.css";

/** The mark's words, which the card's accessible name includes. */
export const AUTO_MODE_MARK = "allowed by auto mode";

/** A tool card's header mark, for a call auto mode's check let run. */
export function AutoModeMark({ check }: { check: AutoModeCheck }) {
  if (check.decision !== "allow") return null;
  return (
    <span className={`${styles.mark} ${styles.inside}`} title={check.reason} data-auto-mode="allow">
      <Icon name="shield" size={12} className={styles.icon} />
      {AUTO_MODE_MARK}
    </span>
  );
}

/** In a tool card's body: why auto mode's check let the call run. */
export function AutoModeDetails({ check }: { check: AutoModeCheck }) {
  if (check.decision !== "allow") return null;
  return (
    <p className={`${styles.details} ${styles.inside}`}>
      Allowed by auto mode’s safety check: {check.reason}
    </p>
  );
}

/** On a permission card: auto mode's check sent this call to the person. */
export function AutoModePermissionLine({ check }: { check: AutoModeCheck | undefined }) {
  if (check === undefined || check.decision !== "ask") return null;
  return (
    <p className={`${styles.line} ${styles.outsideText}`} data-auto-mode="ask">
      <Icon name="shield" size={12} className={styles.icon} />
      {check.answered
        ? "Auto mode’s safety check left this one to you."
        : "Auto mode’s safety check gave no answer, so this one is yours."}
    </p>
  );
}
