/**
 * Settings → Dawgs (Phase 6, milestone 6): how far a handoff goes. One step: a teammate does the
 * work it was handed itself. Up to four: it may hand part of it on, each new pair needing the
 * person's yes the first time. And, in plain words, what a dawg's sandbox is and is not.
 *
 * The page grows with later milestones (a group chat's limits, budgets, work with no window).
 */
import { DAWG_CHAIN_LIMITS } from "@dawg/protocol";
import { RadioGroup } from "radix-ui";
import { useEffect, useId, useState } from "react";
import { HANDOFF_WORDS } from "../dawgs/handoff-words.ts";
import type { DawgSettingsActions } from "../state/dawg-settings.ts";
import styles from "./Settings.module.css";

const HOPS = Array.from({ length: DAWG_CHAIN_LIMITS.maxHops }, (_, index) => index + 1);

export interface DawgsPageProps {
  actions: DawgSettingsActions;
}

export function DawgsPage({ actions }: DawgsPageProps) {
  const headingId = useId();
  const textId = useId();
  const [hops, setHops] = useState<number | null>(null);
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

  return (
    <>
      <h1 className={styles.h1}>{HANDOFF_WORDS.settingsTitle}</h1>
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
      {problem !== null && (
        <p className={styles.note} role="alert">
          {problem}
        </p>
      )}
      <h2 className={styles.h2}>{HANDOFF_WORDS.fenceHeading}</h2>
      <p className={styles.lead}>{HANDOFF_WORDS.fence}</p>
    </>
  );
}
