/**
 * Settings → Dawgs (Phase 6, milestone 6): how far a handoff goes. One step: a teammate does the
 * work it was handed itself. Up to four: it may hand part of it on, each new pair needing the
 * person's yes the first time. And, in plain words, what a dawg's sandbox is and is not.
 *
 * Milestone 13, from the approved design: "Pause all" first, then the default limits on runs (a
 * dawg's own, in its About, come first). Milestone 16: work after Quit, at login, in sleep and on
 * battery (`away`), between the hops and the sandbox's line.
 */
import { DAWG_CHAIN_LIMITS, type DawgRunBudget, type DawgRunBudgets } from "@dawg/protocol";
import { RadioGroup, Switch } from "radix-ui";
import { type ReactNode, useEffect, useId, useState } from "react";
import { HANDOFF_WORDS } from "../dawgs/handoff-words.ts";
import { LimitRows, withDefaults } from "../dawgs/Limits.tsx";
import { REPORT_WORDS } from "../dawgs/report-words.ts";
import type { ActivityActions } from "../state/dawg-activity.ts";
import type { DawgSettingsActions } from "../state/dawg-settings.ts";
import page from "./GeneralPage.module.css";
import styles from "./Settings.module.css";

const HOPS = Array.from({ length: DAWG_CHAIN_LIMITS.maxHops }, (_, index) => index + 1);

export interface DawgsPageProps {
  actions: DawgSettingsActions & Pick<ActivityActions, "setPauseAll">;
  /** Milestone 16: "Working while you are away" (BackgroundWork.tsx), after the hops. */
  away?: ReactNode;
}

export function DawgsPage({ actions, away }: DawgsPageProps) {
  const headingId = useId();
  const textId = useId();
  const pauseId = useId();
  const pauseTitleId = useId();
  const pauseTextId = useId();
  const [hops, setHops] = useState<number | null>(null);
  const [pauseAll, setPauseAll] = useState<boolean | null>(null);
  const [budgets, setBudgets] = useState<DawgRunBudgets | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    void actions.readDawgSettings().then((read) => {
      if (!live) return;
      if ("error" in read) {
        setProblem(read.error);
        setHops(DAWG_CHAIN_LIMITS.hops);
        return;
      }
      setHops(read.settings.hopsPerChain ?? DAWG_CHAIN_LIMITS.hops);
      setPauseAll(read.settings.pauseAll === true);
      setBudgets(read.settings.budgets ?? {});
      setProblem(read.problem);
    });
    return () => {
      live = false;
    };
  }, [actions]);

  const choose = async (value: string) => {
    const next = Number(value);
    if (!Number.isInteger(next) || next === hops || saving) return;
    const before = hops;
    setHops(next);
    setSaving(true);
    const saved = await actions.setDawgHops(next);
    setSaving(false);
    if ("error" in saved) {
      setHops(before);
      setProblem(HANDOFF_WORDS.hopsProblem(saved.error));
      return;
    }
    setHops(saved.settings.hopsPerChain ?? next);
    setProblem(saved.problem);
  };

  const pause = async (on: boolean) => {
    setPauseAll(on);
    const refused = await actions.setPauseAll(on);
    if (refused !== null) {
      setPauseAll(!on);
      setProblem(refused);
    }
  };

  /** One default limit changed: the defaults are sent whole, as the engine takes them. */
  const saveLimit = async (key: DawgRunBudget, value: number | null): Promise<string | null> => {
    const next: DawgRunBudgets = { ...budgets };
    if (value === null) delete next[key];
    else next[key] = value;
    const saved = await actions.setDawgDefaults(next);
    if ("error" in saved) return saved.error;
    setBudgets(saved.settings.budgets ?? next);
    return null;
  };

  return (
    <>
      <h1 className={styles.h1}>{HANDOFF_WORDS.settingsTitle}</h1>
      <p className={styles.lead}>{REPORT_WORDS.settingsLead}</p>

      <h2 className={styles.h2}>{REPORT_WORDS.pauseHeading}</h2>
      {/* Review: settings that cannot be read hold every run back; said where Pause all is. */}
      {problem !== null && (
        <p className={styles.note} role="alert">
          {problem}
        </p>
      )}
      {pauseAll !== null && (
        <div className={page.switches}>
          <div className={page.switchRow}>
            <label htmlFor={pauseId} className={page.switchText}>
              <span id={pauseTitleId} className={page.switchTitle}>
                {REPORT_WORDS.pauseTitle}
              </span>
              <span id={pauseTextId} className={page.switchDescription}>
                {REPORT_WORDS.pauseText}
              </span>
            </label>
            <Switch.Root
              id={pauseId}
              className={page.switch}
              checked={pauseAll}
              onCheckedChange={(on) => void pause(on)}
              aria-labelledby={pauseTitleId}
              aria-describedby={pauseTextId}
            >
              <Switch.Thumb className={page.thumb} />
            </Switch.Root>
          </div>
        </div>
      )}

      <h2 className={styles.h2}>{REPORT_WORDS.limitsHeading}</h2>
      <p className={styles.lead}>{REPORT_WORDS.limitsText}</p>
      {budgets !== null && (
        <div style={{ marginTop: 12 }}>
          <LimitRows idPrefix="set" values={withDefaults(budgets)} onSave={saveLimit} />
        </div>
      )}
      <p className={styles.note}>{REPORT_WORDS.limitsNote}</p>

      <h2 id={headingId} className={styles.h2}>
        {HANDOFF_WORDS.hopsHeading}
      </h2>
      <p id={textId} className={styles.lead}>
        {HANDOFF_WORDS.hopsText}
      </p>
      {hops === null ? (
        <p className={styles.muted}>{HANDOFF_WORDS.loading}</p>
      ) : (
        <RadioGroup.Root
          className={styles.options}
          style={{ marginTop: 12 }}
          value={String(hops)}
          aria-label={HANDOFF_WORDS.hopsLabel}
          aria-describedby={textId}
          disabled={saving}
          onValueChange={(value) => void choose(value)}
        >
          {HOPS.map((count) => (
            <RadioGroup.Item
              key={count}
              value={String(count)}
              className={styles.option}
              data-hops={count}
            >
              <span className={styles.radio} aria-hidden="true" />
              <span className={styles.optionText}>
                <span className={styles.optionTitle}>{HANDOFF_WORDS.hops(count)}</span>
              </span>
            </RadioGroup.Item>
          ))}
        </RadioGroup.Root>
      )}
      {away}
      <h2 className={styles.h2}>{HANDOFF_WORDS.fenceHeading}</h2>
      <p className={styles.lead}>{HANDOFF_WORDS.fence}</p>
    </>
  );
}
