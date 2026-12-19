/**
 * Phase 6, milestone 16: what dawg-code asks of macOS to work while the person is away: the menu
 * bar item (Electron `Tray`), opening at login, holding the Mac from idle sleep, and the power
 * source. Behind one seam, so the controller (./away.ts) is tested without Electron.
 *
 * **Stubbed in every test.** A copy started by a test (a test variable set, or launched with a
 * debugger, as Playwright launches it: the rule updates/support.ts has) shows no menu bar item,
 * sets no login item, holds no power assertion and reads the power from nothing: `stubSystem`
 * records what was asked instead, on `globalThis.__dawgAway`, for the end-to-end tests to read and
 * drive. A copy that is not packaged never sets a login item either: it would be Electron's.
 */
import type { MenuItemConstructorOptions } from "electron";
import { AUTOMATION_SWITCHES, TEST_VARIABLES } from "../updates/support.ts";
import { type TrayBitmap, trayBitmap } from "./tray-icon.ts";

/** One line of the menu bar item's menu. */
export interface TrayItem {
  label: string;
  /** A second line under the label (macOS 14.4 and later). */
  sublabel?: string;
  /** A heading or "Nobody is working": shown, never chosen. */
  enabled?: boolean;
  separator?: boolean;
  click?: () => void;
}

export interface AwayTray {
  /** The picture with the dot while a run works, or without. */
  setBusy(busy: boolean): void;
  /** The person clicked the item (either button). */
  onClick(listener: () => void): void;
  /** Shows this menu from the item. */
  popUp(items: readonly TrayItem[]): void;
  destroy(): void;
}

export interface AwaySystem {
  /** Whether this is a stand-in (`stubSystem`). */
  readonly stubbed: boolean;
  createTray(tooltip: string): AwayTray;
  loginItem: {
    set(open: boolean): void;
    /**
     * Whether macOS has it now, one it waits to approve included; null when this copy has none to
     * ask about. The person may have taken it out in System Settings.
     */
    isSet(): boolean | null;
    /** This launch was the login item's: dawg-code opens hidden. */
    openedAtLogin(): boolean;
  };
  sleepBlocker: {
    /** Holds the Mac from idle sleep (never the display); answers what `stop` takes. */
    start(): number;
    stop(id: number): void;
  };
  power: {
    onBattery(): boolean;
    /** Called when the Mac goes on battery or back on AC. */
    onChange(listener: () => void): void;
  };
  /** The Mac is shutting down, restarting or logging out: quitting must not be held up. */
  onShutdown(listener: () => void): void;
}

/** Whether a test started this copy: what updates/support.ts calls "test". */
export function startedByTest(input: {
  env: Readonly<Record<string, string | undefined>>;
  hasSwitch(name: string): boolean;
}): boolean {
  return (
    AUTOMATION_SWITCHES.some((name) => input.hasSwitch(name)) ||
    TEST_VARIABLES.some((name) => (input.env[name] ?? "") !== "")
  );
}

/** What Electron gives `electronSystem`: injected, so this file loads without Electron. */
export interface ElectronParts {
  createTray(image: unknown): {
    setToolTip(text: string): void;
    setImage(image: unknown): void;
    on(event: "click" | "right-click", listener: () => void): void;
    popUpContextMenu(menu: unknown): void;
    destroy(): void;
  };
  /** Builds the template image: one bitmap per scale, marked as a template. */
  image(bitmaps: readonly TrayBitmap[]): unknown;
  buildMenu(template: MenuItemConstructorOptions[]): unknown;
  setLoginItem(open: boolean): void;
  /** Electron's `getLoginItemSettings`. */
  loginItem(): { wasOpenedAtLogin: boolean; status: string };
  isPackaged: boolean;
  /** Electron's `powerSaveBlocker`. */
  blocker: {
    start(type: "prevent-app-suspension" | "prevent-display-sleep"): number;
    stop(id: number): unknown;
  };
  onBattery(): boolean;
  onPower(event: "on-battery" | "on-ac" | "shutdown", listener: () => void): void;
  log(message: string): void;
}

/** The menu's lines as Electron builds them. */
export function menuTemplate(items: readonly TrayItem[]): MenuItemConstructorOptions[] {
  return items.map((item) =>
    item.separator === true
      ? { type: "separator" }
      : {
          label: item.label,
          ...(item.sublabel === undefined ? {} : { sublabel: item.sublabel }),
          enabled: item.enabled ?? true,
          ...(item.click === undefined ? {} : { click: item.click }),
        },
  );
}

export function electronSystem(parts: ElectronParts): AwaySystem {
  const picture = (busy: boolean) => parts.image([trayBitmap(1, busy), trayBitmap(2, busy)]);
  return {
    stubbed: false,
    createTray(tooltip) {
      const tray = parts.createTray(picture(false));
      tray.setToolTip(tooltip);
      let busyNow = false;
      return {
        setBusy(busy) {
          if (busy === busyNow) return;
          busyNow = busy;
          tray.setImage(picture(busy));
        },
        onClick(listener) {
          tray.on("click", listener);
          tray.on("right-click", listener);
        },
        popUp(items) {
          tray.popUpContextMenu(parts.buildMenu(menuTemplate(items)));
        },
        destroy() {
          tray.destroy();
        },
      };
    },
    loginItem: {
      set(open) {
        // A copy run from a checkout is Electron itself: it never becomes a login item.
        if (!parts.isPackaged) {
          parts.log(
            `Not ${open ? "setting" : "removing"} a login item: this copy is not packaged.`,
          );
          return;
        }
        parts.setLoginItem(open);
      },
      isSet() {
        if (!parts.isPackaged) return null;
        const { status } = parts.loginItem();
        return status === "enabled" || status === "requires-approval";
      },
      openedAtLogin: () => parts.isPackaged && parts.loginItem().wasOpenedAtLogin,
    },
    sleepBlocker: {
      // Keeps the system active and lets the screen turn off (Electron's documentation); the display's
      // blocker ("prevent-display-sleep") is never used.
      start: () => parts.blocker.start("prevent-app-suspension"),
      stop: (id) => {
        parts.blocker.stop(id);
      },
    },
    power: {
      onBattery: parts.onBattery,
      onChange(listener) {
        parts.onPower("on-battery", listener);
        parts.onPower("on-ac", listener);
      },
    },
    onShutdown: (listener) => parts.onPower("shutdown", listener),
  };
}

/** What the stand-in records, and how a test drives it (`globalThis.__dawgAway`). */
export interface AwayStubs {
  tray: {
    shown: boolean;
    busy: boolean;
    /** The menu last shown, as labels: "-" for a line between groups. */
    menu: string[] | null;
    /** The person clicks the item; resolves once its menu shows. */
    click(): Promise<string[]>;
    /** The person chooses a line of the menu showing. False when it has none such. */
    choose(label: string): boolean;
  };
  loginItem: { open: boolean; sets: boolean[]; known: boolean | null };
  sleepBlocker: { held: boolean; starts: number; stops: number };
  power: { onBattery: boolean; set(onBattery: boolean): void };
  /** For a test: this launch counts as the login item's. */
  openedAtLogin: boolean;
  /** Lets the next quit through unasked: a test's own teardown quits with dawgs at work. */
  letQuit(): void;
  /** The Mac says that it shuts down, restarts or logs out. */
  shutDown(): void;
}

/** The stand-in a test gets. */
export function stubSystem(
  stubs: Partial<Pick<AwayStubs, "openedAtLogin" | "letQuit">> & { loginItem?: boolean } = {},
): AwaySystem & { stubs: AwayStubs; shutDown(): void } {
  const shutdownListeners: (() => void)[] = [];
  const clicks: (() => void)[] = [];
  const powerListeners: (() => void)[] = [];
  let items: readonly TrayItem[] = [];
  let shown: ((menu: string[]) => void) | null = null;
  let nextBlocker = 1;
  const record: AwayStubs = {
    tray: {
      shown: false,
      busy: false,
      menu: null,
      click: () =>
        new Promise((resolve) => {
          shown = resolve;
          for (const listener of clicks) listener();
        }),
      choose(label) {
        const item = items.find((one) => one.separator !== true && one.label === label);
        if (item === undefined || item.enabled === false || item.click === undefined) return false;
        item.click();
        return true;
      },
    },
    loginItem: { open: false, sets: [], known: stubs.loginItem ?? null },
    sleepBlocker: { held: false, starts: 0, stops: 0 },
    power: {
      onBattery: false,
      set(onBattery) {
        record.power.onBattery = onBattery;
        for (const listener of powerListeners) listener();
      },
    },
    openedAtLogin: stubs.openedAtLogin ?? false,
    letQuit: stubs.letQuit ?? (() => {}),
    shutDown() {
      for (const listener of shutdownListeners) listener();
    },
  };
  return {
    stubbed: true,
    stubs: record,
    createTray() {
      record.tray.shown = true;
      return {
        setBusy(busy) {
          record.tray.busy = busy;
        },
        onClick(listener) {
          clicks.push(listener);
        },
        popUp(menu) {
          items = menu;
          record.tray.menu = menu.map((item) => (item.separator === true ? "-" : item.label));
          shown?.(record.tray.menu);
          shown = null;
        },
        destroy() {
          record.tray.shown = false;
          record.tray.menu = null;
          clicks.length = 0;
        },
      };
    },
    loginItem: {
      set(open) {
        record.loginItem.open = open;
        record.loginItem.sets.push(open);
      },
      isSet: () => record.loginItem.known,
      openedAtLogin: () => record.openedAtLogin,
    },
    sleepBlocker: {
      start() {
        record.sleepBlocker.held = true;
        record.sleepBlocker.starts += 1;
        return nextBlocker++;
      },
      stop() {
        record.sleepBlocker.held = false;
        record.sleepBlocker.stops += 1;
      },
    },
    power: {
      onBattery: () => record.power.onBattery,
      onChange(listener) {
        powerListeners.push(listener);
      },
    },
    onShutdown(listener) {
      shutdownListeners.push(listener);
    },
    shutDown: record.shutDown,
  };
}
