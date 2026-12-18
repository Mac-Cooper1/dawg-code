/**
 * Phase 6, milestone 16, the approved design's Settings → Dawgs, "Working while you are away": four
 * switches, kept where the app keeps its own settings, so they survive a restart. Off at first:
 * keeping dawgs working after Quit, opening at login, keeping the Mac awake. On: pausing on battery.
 *
 * Below them, why nothing starts by itself when that is so: the Mac runs on battery, something
 * that is no lock is in the host lock's place, or another process (a terminal's `dawg dawgs host`, another dawg-code) runs the dawgs' work, named and
 * written out. Read from `dawg.settings` (`host`), again every five seconds while it shows.
 */
import type { DawgHost } from "@dawg/protocol";
import { visibleLine } from "@dawg/protocol";
import { useEffect, useState } from "react";
import { AWAY_WORDS } from "../../shared/away-words.ts";
import type { DesktopSettingsPatch } from "../../shared/bridge.ts";
import { run } from "../app/run.ts";
import { AwaySwitch } from "../dawgs/AwaySwitch.tsx";
import type { DawgSettingsActions } from "../state/dawg-settings.ts";
import { useActions, useAppStore } from "../state/store.ts";
import page from "./GeneralPage.module.css";
import styles from "./Settings.module.css";

export type AwaySettingsPatch = Pick<
  DesktopSettingsPatch,
  "keepDawgsWorking" | "openAtLogin" | "keepAwakeForRuns" | "pauseOnBattery"
>;

export interface BackgroundWorkProps {
  keepDawgsWorking: boolean;
  openAtLogin: boolean;
  keepAwakeForRuns: boolean;
  pauseOnBattery: boolean;
  /** Which process runs the dawgs' work, from the engine; null until read, or from an older one. */
  host: DawgHost | null;
  onChange(patch: AwaySettingsPatch): void;
}

/** When another process took the host lock, as a person reads it: "14:02", or the date too. */
function sinceInWords(since: string): string {
  const time = new Date(since);
  if (Number.isNaN(time.getTime())) return visibleLine(since, 40);
  const today = new Date().toDateString() === time.toDateString();
  return time.toLocaleString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    ...(today ? {} : { day: "numeric", month: "long" }),
  });
}

export function BackgroundWork(props: BackgroundWorkProps) {
  const { host } = props;
  const holder = host?.here === false ? host.holder : null;
  return (
    <>
      <h2 className={styles.h2}>{AWAY_WORDS.awayHeading}</h2>
      <div className={page.switches} style={{ marginTop: 12 }}>
        <AwaySwitch
          title={AWAY_WORDS.keepTitle}
          text={AWAY_WORDS.keepText}
          checked={props.keepDawgsWorking}
          onCheckedChange={(on) => props.onChange({ keepDawgsWorking: on })}
        />
        <AwaySwitch
          title={AWAY_WORDS.loginTitle}
          text={AWAY_WORDS.loginText}
          checked={props.openAtLogin}
          onCheckedChange={(on) => props.onChange({ openAtLogin: on })}
        />
        <AwaySwitch
          title={AWAY_WORDS.awakeTitle}
          text={AWAY_WORDS.awakeText}
          checked={props.keepAwakeForRuns}
          onCheckedChange={(on) => props.onChange({ keepAwakeForRuns: on })}
        />
        <AwaySwitch
          title={AWAY_WORDS.batteryTitle}
          text={AWAY_WORDS.batteryText}
          checked={props.pauseOnBattery}
          onCheckedChange={(on) => props.onChange({ pauseOnBattery: on })}
        />
      </div>
      {host?.onBattery === true && (
        <p className={styles.note} role="status">
          {AWAY_WORDS.onBattery}
        </p>
      )}
      {host?.problem != null && (
        <p className={styles.note} role="alert">
          {visibleLine(host.problem, 5000)}
        </p>
      )}
      {holder !== null && (
        <p className={styles.note} role="status">
          {AWAY_WORDS.hostElsewhere(
            AWAY_WORDS.hostWho(holder.by),
            holder.pid,
            visibleLine(holder.host, 80),
            sinceInWords(holder.since),
            visibleLine(holder.lock, 4096),
          )}
        </p>
      )}
      <p className={styles.note}>{AWAY_WORDS.sleepNote}</p>
    </>
  );
}

/** How often the host is read again while the page shows. */
const HOST_LOOK_MS = 5000;

/** The section with the store's settings, and the host as the engine says it. */
export function BackgroundWorkContainer(props: { read: DawgSettingsActions["readDawgSettings"] }) {
  const keepDawgsWorking = useAppStore((state) => state.settings.keepDawgsWorking);
  const openAtLogin = useAppStore((state) => state.settings.openAtLogin);
  const keepAwakeForRuns = useAppStore((state) => state.settings.keepAwakeForRuns);
  const pauseOnBattery = useAppStore((state) => state.settings.pauseOnBattery);
  const actions = useActions();
  const [host, setHost] = useState<DawgHost | null>(null);
  const { read } = props;
  useEffect(() => {
    let live = true;
    const look = () =>
      void read().then((answer) => {
        if (live && !("error" in answer)) setHost(answer.host ?? null);
      });
    look();
    const timer = setInterval(look, HOST_LOOK_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [read]);
  return (
    <BackgroundWork
      keepDawgsWorking={keepDawgsWorking}
      openAtLogin={openAtLogin}
      keepAwakeForRuns={keepAwakeForRuns}
      pauseOnBattery={pauseOnBattery}
      host={host}
      onChange={(patch) => run(actions.setAwaySettings(patch))}
    />
  );
}
