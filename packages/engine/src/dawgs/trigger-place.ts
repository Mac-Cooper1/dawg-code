/**
 * What a dawg's triggers may watch and run now (Phase 6, milestone 18), asked with no session of the
 * dawg open: its confinement as its record says (./confinement.ts), the person's settings as a
 * dawg's session reads them (./settings.ts), and from the two the same sandbox its commands run in
 * and the same judgement of a call its sessions get. Nothing here decides for itself.
 *
 * - **A folder** is watched only while the dawg may read it: its home, a folder granted for reading
 *   or writing that still works, or one inside either. A file its Read tool would be refused is
 *   left out of what is told.
 * - **A command** is judged as the Monitor tool is: the same subject, by the same engine, with the
 *   same rules. A deny rule stops it. So does what only the person answers every time (`dawg dawgs`
 *   with anything that changes a dawg). Whatever else would ask was asked, once, on the card that
 *   showed this exact command; it runs in the sandbox or not at all.
 * - A snapshot, made again when the record or the settings change (./triggers.ts). `key` is what a
 *   running command was started with: when it differs, the command is stopped and started again.
 */
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import type { DawgTrigger } from "@dawg/protocol";
import type { PermissionState } from "../contracts/permissions.ts";
import { onlyThePerson } from "../permissions/dawgs.ts";
import { confinedReadOf, readDeniedBy } from "../permissions/decide.ts";
import { isWithin } from "../permissions/paths.ts";
import { displayPath } from "../permissions/wording.ts";
import type { EngineContext } from "../runtime/context.ts";
import { type ConfinedCommands, SessionSandbox } from "../sandbox/session.ts";
import type { StoredTriggerEvent } from "../schedule/durable-trigger.ts";
import { Confinement } from "./confinement.ts";
import { isItself } from "./folders.ts";
import type { DawgRecord } from "./record.ts";
import { loadDawgSettings } from "./settings.ts";
import { TRIGGERS } from "./words.ts";

/** What of the engine a dawg's triggers work with. */
export type TriggerEngine = Pick<
  EngineContext,
  "storeRoot" | "homeDir" | "settingsFlags" | "sandbox" | "permissions" | "pullRequests"
>;

/** Where a path really is, its names in the case the disk has them, as grants are kept. */
export function realOrNull(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

export class TriggerPlace {
  readonly record: DawgRecord;
  readonly confinement: Confinement;
  /** The dawg's sandbox, as its sessions have it. */
  readonly sandbox: SessionSandbox;
  /** What changes when anything does that a running command was started with. */
  readonly key: string;
  readonly #engine: TriggerEngine;
  readonly #state: PermissionState;
  /** The person's own settings cannot be read, so their deny rules are not known. */
  readonly #unread: string | null;

  private constructor(
    record: DawgRecord,
    confinement: Confinement,
    engine: TriggerEngine,
    loaded: Awaited<ReturnType<typeof loadDawgSettings>>,
  ) {
    const { settings } = loaded;
    this.record = record;
    this.confinement = confinement;
    this.#engine = engine;
    const rules = confinement.rules(settings.permissions);
    const broken = settings.problems.find((problem) => problem.key === null);
    this.#unread = broken === undefined ? null : broken.path;
    // Text from outside is all a trigger is about, and nothing of a session's is readable here.
    const part = { output: [], outsideText: true };
    const commands = (): ConfinedCommands => confinement.commands(settings.sandbox, part);
    this.sandbox = new SessionSandbox({
      host: engine.sandbox,
      settings: () => settings.sandbox,
      rules: () => rules,
      homeDir: engine.homeDir,
      dataRoot: engine.storeRoot,
      confined: commands,
    });
    this.#state = {
      mode: "default",
      rules,
      cwd: confinement.home,
      workingDirectories: [confinement.home, ...confinement.writeFolders],
      homeDir: engine.homeDir,
      ownDirectories: isItself(engine.storeRoot, confinement.home) ? [confinement.home] : [],
      dataRoot: engine.storeRoot,
      memoryDirectories: confinement.memory === null ? [] : [confinement.memory],
      confinement: confinement.permission(part),
    };
    // Of the rules, a confined command's sandbox takes only what they deny.
    this.key = JSON.stringify([commands(), rules.deny]);
  }

  static async of(record: DawgRecord, engine: TriggerEngine): Promise<TriggerPlace> {
    const places = { dataRoot: engine.storeRoot, homeDir: engine.homeDir };
    const confinement = Confinement.of(record, places);
    const loaded = await loadDawgSettings({
      cwd: confinement.home,
      home: confinement.home,
      homeDir: engine.homeDir,
      ...(engine.settingsFlags === undefined ? {} : { flags: engine.settingsFlags }),
      name: record.name,
    });
    return new TriggerPlace(record, confinement, engine, loaded);
  }

  // Folders -------------------------------------------------------------------------------------

  /** A folder of an event as it is on this Mac now. */
  folderPath(event: Extract<StoredTriggerEvent, { kind: "folder" }>): string {
    return event.own ? path.join(this.confinement.home, event.path) : event.path;
  }

  /**
   * A folder a dawg named, as a trigger keeps it: by its real path, in its home or in a folder it
   * may read. Or why it cannot be watched, for the dawg.
   */
  async folderEvent(
    given: string,
  ): Promise<{ event: Extract<StoredTriggerEvent, { kind: "folder" }> } | { refused: string }> {
    const text = given.trim();
    if (text === "") return { refused: TRIGGERS.noFolder };
    // "~" is the person's home, as they write it; the card shows where it leads.
    const named =
      text === "~" || text.startsWith("~/")
        ? path.join(this.#engine.homeDir, text.slice(1))
        : path.resolve(this.confinement.home, text);
    const real = realOrNull(named);
    if (real === null || !lstatSync(real, { throwIfNoEntry: false })?.isDirectory()) {
      return { refused: TRIGGERS.folderMissing(named) };
    }
    const home = realOrNull(this.confinement.home);
    if (home !== null && isItself(this.#engine.storeRoot, this.confinement.home)) {
      if (isWithin(real, home)) {
        const event = { kind: "folder", own: true, path: path.relative(home, real) } as const;
        return this.#denied(real) ? { refused: TRIGGERS.folderDenied(real) } : { event };
      }
    }
    if (!this.#granted(real)) return { refused: TRIGGERS.folderNotGranted(real) };
    if (this.#denied(real)) return { refused: TRIGGERS.folderDenied(real) };
    return { event: { kind: "folder", own: false, path: real } };
  }

  /**
   * Why a folder is not watched now, for the person: the dawg may no longer read it (`taken`), or it
   * is not there as it was. Null while it is watched.
   */
  folderProblem(
    event: Extract<StoredTriggerEvent, { kind: "folder" }>,
  ): { why: string; taken: boolean } | null {
    const folder = this.folderPath(event);
    const shown = this.shownFolder(event);
    const { name } = this.record;
    if (this.#unread !== null) return { why: TRIGGERS.settingsUnread(this.#unread), taken: false };
    if (event.own) {
      if (!isItself(this.#engine.storeRoot, folder)) {
        return { why: TRIGGERS.folderGone(shown), taken: false };
      }
    } else {
      // Taken back by the person, which is not the same as a folder that is gone for a while (a disk
      // unplugged) while the grant stands.
      const given = this.record.grants.folders.some((grant) => isWithin(folder, grant.path));
      if (!given) return { why: TRIGGERS.folderTaken(name, shown), taken: true };
      if (realOrNull(folder) !== folder || !this.#granted(folder)) {
        return { why: TRIGGERS.folderGone(shown), taken: false };
      }
    }
    if (this.#denied(folder)) return { why: TRIGGERS.folderTaken(name, shown), taken: true };
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
      return { why: TRIGGERS.folderGone(shown), taken: false };
    }
    return null;
  }

  /** A folder as a person reads it: "~/notes", "its own folder", "reports in its own folder". */
  shownFolder(event: Extract<StoredTriggerEvent, { kind: "folder" }>): string {
    if (event.own) return TRIGGERS.ownFolder(event.path);
    const home = realOrNull(this.#engine.homeDir) ?? this.#engine.homeDir;
    return displayPath(event.path, { homeDir: home });
  }

  /** Whether the dawg's own work may change files there: its home, or a folder granted for writing. */
  writesIn(event: Extract<StoredTriggerEvent, { kind: "folder" }>): boolean {
    if (event.own) return true;
    const { writeFolders } = this.confinement;
    // A folder inside the one it watches counts too.
    return writeFolders.some(
      (folder) => isWithin(event.path, folder) || isWithin(folder, event.path),
    );
  }

  /** Whether the dawg's Read tool would be refused a file: its name is then not told either. */
  hides(file: string): boolean {
    return this.#denied(file) || confinedReadOf(file, this.#state) !== null;
  }

  #denied(file: string): boolean {
    return readDeniedBy(file, this.#state) !== null;
  }

  #granted(folder: string): boolean {
    return this.confinement.readFolders.some((granted) => isWithin(folder, granted));
  }

  // Commands ------------------------------------------------------------------------------------

  /**
   * Why a watch command does not run, whatever the person's yes: a deny rule covers it, it changes
   * a dawg, or the person's settings cannot be read, so what they deny is not known. Null when the
   * yes on its card lets it run. `forDawg`: in words for the dawg that asks, not the person.
   */
  commandProblem(command: string, forDawg = false): string | null {
    if (this.#unread !== null) return TRIGGERS.settingsUnread(this.#unread);
    const decision = this.#engine.permissions.decide(
      {
        toolName: "Monitor",
        subject: {
          kind: "command",
          command,
          cwd: this.confinement.home,
          sandbox: { run: "inside", autoAllow: this.confinement.commandsHeld },
        },
      },
      this.#state,
    );
    if (decision.behavior === "deny") {
      return forDawg ? TRIGGERS.commandDeniedAsked : TRIGGERS.commandDenied;
    }
    if (decision.behavior === "ask" && onlyThePerson(decision.reason)) {
      return TRIGGERS.commandChangesDawgs;
    }
    return null;
  }

  /** Why its commands cannot be sandboxed here now, or null. */
  sandboxProblem(): string | null {
    const availability = this.sandbox.host.availability();
    if (availability.available) return null;
    return TRIGGERS.noSandbox(availability.reason ?? "The sandbox cannot run here.");
  }

  /** An event as the protocol gives it: everything written out in full. */
  shown(event: StoredTriggerEvent): DawgTrigger {
    return event.kind === "folder"
      ? { kind: "folder", path: this.folderPath(event), own: event.own }
      : event;
  }
}
