/**
 * Phase 6, milestone 16 (the spec's "Working with no window"): what dawg-code does while the person
 * is away, within what they allowed in Settings → Dawgs. Main's side of it; the engine host says
 * what work there is (engine-host/dawg-away.ts), the window asks the Quit question.
 *
 * - **Quit, with "Keep dawgs working" on** (⌘Q, the app menu, the Dock): the windows close and the
 *   Dock icon goes; dawg-code stays in the menu bar, and the runner works on. "Quit completely", in
 *   the menu bar item's menu, quits.
 * - **Quit, with it off,** while a run works or a message waits in an inbox: a window asks first,
 *   naming what stops: Quit, Cancel, or "Keep them working in the menu bar", which turns the setting
 *   on and goes to the menu bar. A window that has not shown it within ten seconds (a page that
 *   hangs) does not hold dawg-code open: macOS's own dialog asks instead. "Quit completely" asks
 *   the same, "Quit dawg-code completely?", without the third. An engine host too busy to say what
 *   works is asked about without names, when main knows that a run does (review). With nothing at
 *   work, quitting does not ask, nor does an update being installed.
 * - **The Mac shutting down, restarting or logging out** is never held up (review): from when macOS
 *   says so, every quit is let through, until the person uses dawg-code again, which says that it
 *   was called off (`used`). Second look: not in its first five minutes, when it may wait on
 *   another app's "Save changes?" while the person clicks here.
 * - What stops once a quit is let go, and in what order, is ./leave.ts's.
 * - **The menu bar item** shows while "Keep dawgs working" is on, while any run works, and while
 *   dawg-code has no Dock icon (opened at login). Its picture has a dot while a run works.
 * - **Opening at login** (`openAtLogin`): set and unset as the setting changes, and turned off at
 *   launch when the person took it out in System Settings meanwhile. A launch by the
 *   login item opens hidden: no window, no Dock icon, the menu bar item; the engine host starts
 *   as ever, so the runner takes the host lock and works.
 * - **Keeping the Mac awake** (`keepAwakeForRuns`): while any run works, a blocker of idle system
 *   sleep (`prevent-app-suspension`: never the display's), released when none does.
 * - **Pausing on battery** (`pauseOnBattery`): while the Mac runs on battery, the engine host is
 *   told to start nothing by itself (`dawg-hold`); a run already at work goes on.
 */

import {
  type AwayState,
  NO_AWAY_STATE,
  type QuitAnswer,
  type QuitAsk,
  quitAsk,
  quitAskUnsure,
  workStops,
} from "../../shared/away.ts";
import { AWAY_WORDS } from "../../shared/away-words.ts";
import type { DesktopSettings, DesktopSettingsPatch } from "../../shared/bridge.ts";
import type { HostToMain, MainToHost } from "../../shared/engine-host-messages.ts";
import type { AwaySystem, AwayTray } from "./system.ts";
import { trayMenu } from "./tray-menu.ts";

export interface AwayDeps {
  system: AwaySystem;
  settings: {
    get(): Promise<DesktopSettings>;
    update(patch: DesktopSettingsPatch): Promise<DesktopSettings>;
  };
  /** Asks the engine host what work there is; null when it cannot say (not running, no answer). */
  askHost(): Promise<AwayState | null>;
  /** Tells the engine host (`dawg-hold`, `dawg-pause-all`). */
  postHost(message: MainToHost): void;
  windows: {
    /** dawg-code's own windows open now. */
    count(): number;
    /** Closes every one of them. */
    closeAll(): void;
    /** Brings the main window forward, or opens it. */
    open(): void;
    /** Shows the dawg in the main window, opened when there is none. */
    openDawg(dawgId: string, runId: string | null): void;
    /** Asks the Quit question in the main window, opened when there is none. */
    ask(question: QuitAsk): void;
  };
  /**
   * Asks the question in a dialog of macOS's own, for a page that does not show it. `problem` says
   * why the answer before could not be taken.
   */
  askPlainly?(question: QuitAsk, problem: string | null): Promise<QuitAnswer>;
  dock: { hide(): void; show(): void };
  /** Quits the app (`app.quit`); `beforeQuit` lets it through once it is confirmed. */
  quit(): void;
  log(message: string): void;
  /** The time now (`Date.now`). */
  now?(): number;
}

/** How long a window has to show the question. */
const SHOW_MS = 10_000;
/**
 * Second look: how long after macOS's notice a shutdown may still be under way whatever the person
 * does here: macOS gives one up before then when an app does not quit.
 */
const SHUTDOWN_MS = 5 * 60_000;

export interface Away {
  /**
   * At launch, before the first window: false when the launch was the login item's, and dawg-code
   * opens hidden, with no window.
   */
  start(): Promise<boolean>;
  /** What a newly started engine host is told first: the battery's hold. */
  holdMessage(): MainToHost;
  /** A message from the engine host: how many runs work now. */
  hostMessage(message: HostToMain): void;
  settingsChanged(settings: DesktopSettings): void;
  /**
   * `before-quit`: true when this took the quit over (prevented it): to go to the menu bar, or to
   * ask first. False lets it go on.
   */
  beforeQuit(event: { preventDefault(): void }): boolean;
  /** The Quit question asked and not answered yet, or null. */
  pending(): QuitAsk | null;
  /** The window says the question is on screen (IPC). */
  shown(): void;
  /**
   * The person's answer to the Quit question (IPC). Ignored when none was asked. Null once taken;
   * else a sentence saying why it could not be, and the question stays.
   */
  answer(answer: QuitAnswer): Promise<string | null>;
  /** The window the question was in closed unanswered: as Cancel. */
  windowClosed(): void;
  /** A window is about to open: the Dock icon comes back first. */
  windowOpening(): void;
  /** An update is being installed: quitting is not held up. */
  letQuit(): void;
  /** Review: macOS said it shuts down, restarts or logs out: no quit may be held. */
  readonly shuttingDown: boolean;
  /**
   * Review: the person clicked or typed in dawg-code, or brought it to the front: a shutdown said
   * five minutes before or more was called off.
   */
  used(): void;
  dispose(): void;
}

export function createAway(deps: AwayDeps): Away {
  const { system } = deps;
  const now = () => deps.now?.() ?? Date.now();
  let settings: DesktopSettings | null = null;
  let runs = 0;
  let hidden = false;
  let tray: AwayTray | null = null;
  let blocker: number | null = null;
  let battery: boolean | null = null;
  let confirmed = false;
  let completely = false;
  let deciding = false;
  /** When macOS said that it shuts down, unless that was called off since. */
  let shutDownAt: number | null = null;
  /** The question asked and not answered yet. */
  let asked: QuitAsk | null = null;
  let unseen: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const keep = () => settings?.keepDawgsWorking === true;

  const followTray = () => {
    if (disposed) return;
    const wanted = keep() || runs > 0 || hidden;
    if (wanted && tray === null) {
      tray = system.createTray(AWAY_WORDS.trayName);
      tray.onClick(() => void showMenu());
    } else if (!wanted && tray !== null) {
      tray.destroy();
      tray = null;
    }
    tray?.setBusy(runs > 0);
  };

  const followBlocker = () => {
    const wanted = !disposed && settings?.keepAwakeForRuns === true && runs > 0;
    if (wanted && blocker === null) blocker = system.sleepBlocker.start();
    else if (!wanted && blocker !== null) {
      system.sleepBlocker.stop(blocker);
      blocker = null;
    }
  };

  const followBattery = () => {
    if (settings === null) return;
    const held = settings.pauseOnBattery && system.power.onBattery();
    if (held === battery) return;
    battery = held;
    deps.postHost({ type: "dawg-hold", battery: held });
  };

  const showMenu = async () => {
    away.used();
    const state = (await deps.askHost()) ?? NO_AWAY_STATE;
    tray?.popUp(
      trayMenu(state, {
        openDawg: (dawgId, runId) => deps.windows.openDawg(dawgId, runId),
        setPauseAll: (on) => deps.postHost({ type: "dawg-pause-all", on }),
        openApp: () => deps.windows.open(),
        quitCompletely: () => {
          completely = true;
          deps.quit();
        },
      }),
    );
  };

  /** To the menu bar: the windows close and the Dock icon goes; the engine works on. */
  const goAway = () => {
    deps.windows.closeAll();
    deps.dock.hide();
    hidden = true;
    followTray();
  };

  const seen = () => {
    if (unseen !== null) clearTimeout(unseen);
    unseen = null;
  };

  /** Asks until an answer is taken, or the question is gone. */
  const askPlainly = async (question: QuitAsk, show: NonNullable<AwayDeps["askPlainly"]>) => {
    let problem: string | null = null;
    while (asked === question) {
      const answer = await show(question, problem);
      if (asked !== question) return;
      problem = await away.answer(answer);
      if (problem === null) return;
    }
  };

  /** Asks in a window; in macOS's own dialog when the window does not show it. */
  const ask = (question: QuitAsk) => {
    seen();
    asked = question;
    deps.windows.ask(question);
    unseen = setTimeout(() => {
      unseen = null;
      if (asked !== question || deps.askPlainly === undefined) return;
      deps.log("The window did not show the Quit question, so a plain dialog asks it.");
      void askPlainly(question, deps.askPlainly).catch(() => {});
    }, SHOW_MS);
    unseen.unref?.();
  };

  const letGo = () => {
    confirmed = true;
    asked = null;
    deps.quit();
  };

  const decide = async (byTray: boolean) => {
    const { keepDawgsWorking } = settings ?? (await deps.settings.get());
    if (keepDawgsWorking && !byTray) {
      goAway();
      return;
    }
    const state = await deps.askHost();
    // Review: an engine host too busy to answer is no sign that nothing works: main has been told.
    if (state === null && runs > 0) ask(quitAskUnsure(byTray, keepDawgsWorking));
    else if (state !== null && workStops(state)) ask(quitAsk(state, byTray, keepDawgsWorking));
    else letGo();
  };

  system.power.onChange(() => followBattery());
  system.onShutdown(() => {
    shutDownAt = now();
    deps.log("The Mac is shutting down, restarting or logging out: no quit is held up.");
  });

  const away: Away = {
    async start() {
      settings = await deps.settings.get();
      // Taken out in System Settings meanwhile: the switch says so, and nothing puts it back.
      try {
        const item = system.loginItem.isSet();
        if (item !== null && item !== settings.openAtLogin) {
          settings = { ...settings, openAtLogin: item };
          await deps.settings.update({ openAtLogin: item });
        }
      } catch (error) {
        // dawg-code opens all the same.
        deps.log(
          `The login item could not be looked at: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      try {
        if (system.loginItem.openedAtLogin()) {
          deps.dock.hide();
          hidden = true;
          deps.log("Opened at login: in the menu bar, with no window.");
        }
      } catch (error) {
        // Whoever opened it, a window shows.
        deps.log(
          `Whether the login item opened Dawg Code could not be told: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      followTray();
      followBlocker();
      return !hidden;
    },
    holdMessage() {
      battery = settings?.pauseOnBattery === true && system.power.onBattery();
      return { type: "dawg-hold", battery };
    },
    hostMessage(message) {
      if (message.type !== "dawg-working") return;
      runs = message.runs;
      followTray();
      followBlocker();
    },
    settingsChanged(next) {
      const before = settings;
      settings = next;
      if (before !== null && before.openAtLogin !== next.openAtLogin) {
        system.loginItem.set(next.openAtLogin);
      }
      followTray();
      followBlocker();
      followBattery();
    },
    beforeQuit(event) {
      // Whatever comes of this quit, the next one is not "Quit completely" unless chosen again.
      const byTray = completely;
      completely = false;
      if (confirmed || disposed || shutDownAt !== null) return false;
      event.preventDefault();
      if (deciding) return true;
      if (asked !== null && (asked.completely || !byTray)) {
        // Asked already: the question is brought forward again.
        ask(asked);
        return true;
      }
      deciding = true;
      void decide(byTray)
        .catch((error: unknown) => {
          deps.log(
            `Quitting could not be decided, so Dawg Code quits: ${error instanceof Error ? error.message : String(error)}`,
          );
          letGo();
        })
        .finally(() => {
          deciding = false;
        });
      return true;
    },
    pending: () => asked,
    shown: seen,
    async answer(given) {
      const question = asked;
      // An answer it did not offer is no answer.
      if (question === null || (given === "keep" && !question.canKeep)) return null;
      seen();
      if (given === "quit") {
        letGo();
        return null;
      }
      if (given === "keep") {
        try {
          settings = await deps.settings.update({ keepDawgsWorking: true });
        } catch (error) {
          // Review: not saved, so not on: the next launch would not know of it. The question stays.
          await deps.settings.update({ keepDawgsWorking: false }).catch(() => {});
          const why = error instanceof Error ? error.message : String(error);
          deps.log(`"Keep dawgs working" could not be saved: ${why}`);
          return AWAY_WORDS.keepNotSaved(why);
        }
      }
      if (asked === question) asked = null;
      if (given === "keep") goAway();
      return null;
    },
    windowClosed() {
      if (deps.windows.count() > 0) return;
      asked = null;
      seen();
    },
    windowOpening() {
      if (!hidden) return;
      hidden = false;
      deps.dock.show();
      followTray();
    },
    letQuit() {
      confirmed = true;
    },
    get shuttingDown() {
      return shutDownAt !== null;
    },
    used() {
      if (shutDownAt === null || now() - shutDownAt < SHUTDOWN_MS) return;
      shutDownAt = null;
      deps.log("Dawg Code is in use again: the Mac's shutdown was called off.");
    },
    dispose() {
      disposed = true;
      seen();
      followBlocker();
      tray?.destroy();
      tray = null;
    },
  };
  return away;
}
