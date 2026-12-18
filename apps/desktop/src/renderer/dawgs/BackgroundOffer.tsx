/**
 * Phase 6, milestone 16, the approved design's `jobask` state: the first time a job is approved, an
 * offer to turn on "Keep dawgs working after dawg-code quits" and "Open dawg-code when you log in",
 * both off until then. Made once: `offerBackgroundWork` shows it only while the desktop setting
 * `awayOfferMade` is false, and sets it as it does. With both on already there is nothing to
 * offer. Both switches are in Settings → Dawgs too.
 *
 * Milestone 15's approval of a job calls `actions.offerBackgroundWork(dawgId)` when the two meet;
 * until then the offer shows above that dawg's chat.
 */
import { useState } from "react";
import { AWAY_WORDS } from "../../shared/away-words.ts";
import { run } from "../app/run.ts";
import page from "../settings/GeneralPage.module.css";
import { useActions, useAppStore } from "../state/store.ts";
import { Button } from "../ui/index.ts";
import styles from "./Away.module.css";
import { AwaySwitch } from "./AwaySwitch.tsx";

export interface BackgroundOfferProps {
  keepWorking: boolean;
  openAtLogin: boolean;
  onKeepWorking(on: boolean): void;
  onOpenAtLogin(on: boolean): void;
  onDone(): void;
}

export function BackgroundOffer(props: BackgroundOfferProps) {
  // As they were when it was made: turning one on here does not change what it says.
  const [off] = useState(!props.keepWorking && !props.openAtLogin);
  return (
    <section className={styles.offer} aria-label={AWAY_WORDS.offerLabel}>
      <p>
        <b>{AWAY_WORDS.offerTitle}</b> {AWAY_WORDS.offerText(off)}
      </p>
      <div className={page.switches}>
        <AwaySwitch
          title={AWAY_WORDS.keepTitle}
          text={AWAY_WORDS.offerKeepText}
          checked={props.keepWorking}
          onCheckedChange={props.onKeepWorking}
        />
        <AwaySwitch
          title={AWAY_WORDS.loginTitle}
          text={AWAY_WORDS.offerLoginText}
          checked={props.openAtLogin}
          onCheckedChange={props.onOpenAtLogin}
        />
      </div>
      <div className={styles.offerActions}>
        <Button size="sm" onClick={props.onDone}>
          {AWAY_WORDS.offerDone}
        </Button>
        <span>{AWAY_WORDS.offerHint}</span>
      </div>
    </section>
  );
}

/** The offer, where the dawg whose job was approved is shown, until Done. */
export function BackgroundOfferContainer(props: { dawgId: string }) {
  const offered = useAppStore((state) => state.awayOffer === props.dawgId);
  const keepWorking = useAppStore((state) => state.settings.keepDawgsWorking);
  const openAtLogin = useAppStore((state) => state.settings.openAtLogin);
  const actions = useActions();
  if (!offered) return null;
  return (
    <BackgroundOffer
      keepWorking={keepWorking}
      openAtLogin={openAtLogin}
      onKeepWorking={(on) => run(actions.setAwaySettings({ keepDawgsWorking: on }))}
      onOpenAtLogin={(on) => run(actions.setAwaySettings({ openAtLogin: on }))}
      onDone={() => actions.endBackgroundOffer()}
    />
  );
}
