/**
 * The protocol's methods about dawgs, for the host (../host/host.ts; Phase 6, milestone 1).
 * Watching belongs to the connection: one that never called `dawg.watch` is sent nothing about
 * dawgs, and one that closes stops its watch with it.
 */
import type { DawgRunBudgets, Handlers, MethodResult, RosterEvent } from "@dawg/protocol";
import type { DawgChats } from "./chats.ts";
import type { DawgRecord } from "./record.ts";
import type { DawgRoster } from "./roster.ts";
import type { StoredSettings } from "./shared-settings.ts";
import { exportDawg, importPreview } from "./transfer.ts";
import { STARTING_ROLES } from "./words.ts";

/** One connection's watch. */
export class RosterChannel {
  readonly #roster: DawgRoster;
  readonly #send: (event: RosterEvent) => void;
  /** Answers to `dawg.watch` not sent yet, and the events that came after their lists. */
  #answering = 0;
  #held: RosterEvent[] = [];
  #stop: (() => void) | null = null;
  #closed = false;

  constructor(roster: DawgRoster, send: (event: RosterEvent) => void) {
    this.#roster = roster;
    this.#send = send;
  }

  readonly #listener = (event: RosterEvent): void => {
    if (this.#closed) return;
    if (this.#answering > 0) this.#held.push(event);
    else this.#send(event);
  };

  /** The list, for the answer to `dawg.watch`. Events go out only once that has been sent. */
  async watch(): Promise<MethodResult<"dawg.watch">> {
    const { answer, stop } = await this.#roster.watch(this.#listener, () => {
      this.#answering += 1;
    });
    this.#stop = stop;
    if (this.#closed) stop();
    // The server sends the answer as soon as this resolves, before any timer or input.
    setImmediate(() => {
      this.#answering -= 1;
      if (this.#answering > 0) return;
      for (const event of this.#held.splice(0)) this.#listener(event);
    });
    return answer;
  }

  close(): void {
    this.#closed = true;
    this.#held = [];
    this.#stop?.();
  }
}

type DawgHandlers = Pick<
  Handlers,
  | "dawg.list"
  | "dawg.watch"
  | "dawg.get"
  | "dawg.create"
  | "dawg.update"
  | "dawg.setInstructions"
  | "dawg.delete"
  | "dawg.startingRoles"
  | "dawg.settings"
  | "dawg.setSettings"
  | "dawg.setPicture"
  | "dawg.picture"
  | "dawg.memory"
  | "dawg.memory.read"
  | "dawg.memory.write"
  | "dawg.memory.undo"
  | "dawg.about"
  | "dawg.setAbout"
  | "dawg.grant"
  | "dawg.revoke"
  | "dawg.export"
  | "dawg.importPreview"
>;

/** Milestone 12: the limits on a dawg's runs that it sets itself; the others are the defaults. */
function ownBudgets(record: DawgRecord): DawgRunBudgets {
  const { minutesPerRun, tokensPerRun, minutesPerDay, runsPerDay, homeBytes, askWaitMinutes } =
    record.budgets;
  const own = { minutesPerRun, tokensPerRun, minutesPerDay, runsPerDay, homeBytes, askWaitMinutes };
  return Object.fromEntries(Object.entries(own).filter(([, value]) => value !== undefined));
}

function settingsResult({ settings, problem }: StoredSettings): MethodResult<"dawg.settings"> {
  return { settings, problem };
}

export function dawgHandlers(
  roster: DawgRoster,
  channel: RosterChannel,
  /** Milestone 2: the dawgs' chats, which a changed mode reaches and a deletion closes. */
  chats: DawgChats,
  /** Milestone 7: the group chats, which a deleted dawg leaves. */
  groups?: { forget(dawgId: string): Promise<void> },
): DawgHandlers {
  const { store } = roster;
  return {
    "dawg.list": () => roster.list(),
    "dawg.watch": () => channel.watch(),
    "dawg.get": async ({ dawgId }) => {
      const stored = await store.get(dawgId);
      const dawg = roster.show(stored);
      const { text, problem } = await store.instructions(dawgId);
      // Milestone 3: and what it may touch beside its own folder.
      const grants = await chats.grants(dawgId);
      // Milestone 12: and the limits on its runs it has of its own.
      const budgets = ownBudgets(stored.record);
      return { dawg, instructions: text, instructionsProblem: problem, grants, budgets };
    },
    "dawg.create": async (params) => {
      const dawg = roster.show(await store.create(params));
      await roster.changed();
      return { dawg };
    },
    "dawg.update": async ({ dawgId, ...edit }) => {
      const dawg = roster.show(await store.update(dawgId, edit));
      if (edit.mode !== undefined) chats.modeChanged(dawgId, dawg.mode);
      await roster.changed();
      return { dawg };
    },
    "dawg.setInstructions": async ({ dawgId, instructions }) => {
      const dawg = roster.show(await store.setInstructions(dawgId, instructions));
      await roster.changed();
      return { dawg };
    },
    "dawg.delete": async ({ dawgId, forGood }) => {
      try {
        await chats.delete(dawgId, { forGood: forGood === true });
        // Milestone 7: its messages stay in its group chats, under its name; it is no member.
        await groups?.forget(dawgId).catch(() => {});
      } finally {
        // Some of its files may be left, and it is off the list all the same.
        await roster.changed();
      }
      return {};
    },
    "dawg.startingRoles": () => ({ roles: [...STARTING_ROLES] }),
    // Milestone 4: the roster's order, and pictures the person chose.
    "dawg.settings": async () => settingsResult(await store.settings()),
    "dawg.setSettings": async (change) => settingsResult(await store.setSettings(change)),
    "dawg.setPicture": async ({ dawgId, image }) => {
      const dawg = roster.show(await store.setPicture(dawgId, Buffer.from(image, "base64")));
      await roster.changed();
      return { dawg };
    },
    "dawg.picture": async ({ dawgId }) => ({
      image: (await store.picture(dawgId))?.toString("base64") ?? null,
    }),
    // Milestone 5: memory in the tab (./memory-book.ts).
    "dawg.memory": ({ dawgId }) => chats.memory.view(dawgId),
    "dawg.memory.read": ({ dawgId, page }) => chats.memory.read(dawgId, page),
    "dawg.memory.write": ({ dawgId, name, text, version }) =>
      chats.memory.write(dawgId, name, text, version),
    "dawg.memory.undo": ({ dawgId, changeId, undone }) =>
      chats.memory.undo(dawgId, changeId, undone),
    "dawg.about": () => chats.memory.about(),
    "dawg.setAbout": ({ text, version }) => chats.memory.setAbout(text, version),
    // Milestone 3: only the person gives a grant, or takes one back (./grants.ts).
    "dawg.grant": async ({ dawgId, grant }) => ({ grants: await chats.grant(dawgId, grant) }),
    "dawg.revoke": async ({ dawgId, grant }) => ({ grants: await chats.revoke(dawgId, grant) }),
    // Milestone 9: a dawg as files, and back through the card; the yes is `dawg.create`.
    "dawg.export": async ({ dawgId, folder }) => ({
      folder: await exportDawg(store, dawgId, folder),
    }),
    "dawg.importPreview": async ({ folder }) => ({ proposal: await importPreview(store, folder) }),
  };
}
