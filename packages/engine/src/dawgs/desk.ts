/**
 * The dawgs with no engine (Phase 6, milestone 19): what `dawg dawgs` and `@dawg/sdk`'s
 * `listDawgs()` read and change of them, from the same files and through the same stores as the
 * app's engine, so an open app sees a change within about a second.
 *
 * - **Reading changes nothing** in the data folder, not a byte: no folder is made, no lock taken,
 *   no index written. What another process is doing is told from what it leaves on disk: an inbox's
 *   lock and its run's `.started.json`, and what a session waits on (./stored.ts).
 * - **Changing** takes the locks the app takes: the dawgs' one lock for a group chat's record, the
 *   jobs file's for a job, the inbox's to take a run out of it. A group chat open in another process
 *   keeps its members, as it does in the app while it talks.
 * - Nothing here is reached by a model: a model's `dawg dawgs` asks the person every time
 *   (../permissions/shell/dawg-use.ts).
 */
import path from "node:path";
import {
  DAWG_GROUP_ID_PATTERN,
  DAWG_RUN_ID_PATTERN,
  DAWG_RUN_LIMITS,
  type Dawg,
  type DawgGroup,
  type DawgGroupListResult,
  type DawgHostHolder,
  type DawgHostKind,
  type DawgJob,
  type DawgListResult,
  type DawgRunInfo,
  visibleLine,
  visibleText,
} from "@dawg/protocol";
import type { SessionRecord } from "../session/records.ts";
import { replay } from "../session/replay.ts";
import { SessionStore } from "../session/store.ts";
import { DawgActivity, runOfLine, startOfDay } from "./activity.ts";
import { budgetsOf, HOME_WALK, measureHome } from "./budgets.ts";
import { EveryJob } from "./every-job.ts";
import { CHATS_DIR, HOME_DIR, MEMORY_DIR, RUNS_DIR } from "./folders.ts";
import { dropMembers, type MemberSession, sessionsOf, stateView } from "./group-chat.ts";
import { type GroupState, readGroupState, writeGroupState } from "./group-state.ts";
import { type GroupChange, GroupStore, type NewGroup, type StoredGroup } from "./group-store.ts";
import { groupOf } from "./groups.ts";
import { HANDOFF_WAIT_MS } from "./handoffs.ts";
import { DawgHostLock } from "./host-lock.ts";
import { DawgInbox, queuedRun } from "./inbox.ts";
import { DawgJobs } from "./jobs.ts";
import { logSummary } from "./memory.ts";
import { DawgReads } from "./reads.ts";
import { type DawgRecord, type StoredDawg, toDawg } from "./record.ts";
import { emptyReport } from "./runner.ts";
import { DawgError, DawgStore } from "./store.ts";
import {
  isOpenElsewhere,
  readStored,
  StoredEvents,
  type StoredTranscript,
  storedWait,
  type WaitingOn,
  waitingChat,
} from "./stored.ts";
import { DawgTriggers } from "./triggers.ts";
import { CHAT, DESK, GROUPS, HANDOFFS, HOSTING, JOBS, RUNS } from "./words.ts";

const refused = (message: string) => new DawgError("InvalidState", message);
const invalid = (message: string) => new DawgError("InvalidParams", message);

/** What a chat or a run that is not open here waits for, as the roster words it. */
const WAITS: Readonly<Record<WaitingOn, string>> = {
  permission: CHAT.permission,
  question: CHAT.question,
  plan: CHAT.plan,
  elicitation: CHAT.form,
};

/** One line of a group chat: the person's (`from` null), or a member's. */
export interface GroupMessage {
  from: { id: string; name: string; handle: string } | null;
  text: string;
  time: string;
}

/** Why a run left in an inbox does not start by itself now, or what starts it. */
export type StartsWhen =
  | { kind: "settings"; file: string; problem: string }
  | { kind: "paused" }
  | { kind: "all-paused" }
  | { kind: "day-limit"; why: string }
  /** A dawg-code, or `dawg dawgs host`, runs the dawgs' work now. */
  | { kind: "host"; by: DawgHostKind }
  | { kind: "no-host" };

export interface DawgDeskOptions {
  dataRoot: string;
  /** The person's home folder: what a job watches in it is said as `~/notes`. */
  homeDir?: string;
  now?: () => number;
}

export class DawgDesk {
  readonly dataRoot: string;
  readonly store: DawgStore;
  readonly groups: GroupStore;
  readonly inbox: DawgInbox;
  readonly activity: DawgActivity;
  readonly reads: DawgReads;
  readonly jobs: DawgJobs;
  readonly #homeDir: string | undefined;
  readonly #now: () => number;

  constructor(options: DawgDeskOptions) {
    const { dataRoot } = options;
    this.dataRoot = dataRoot;
    this.#homeDir = options.homeDir;
    this.#now = options.now ?? Date.now;
    this.store = new DawgStore({ dataRoot });
    this.groups = new GroupStore({
      dawgs: this.store,
      dataRoot,
      now: this.#now,
      newStore: (folder) => this.#sessions(folder),
    });
    this.inbox = new DawgInbox({ store: this.store, dataRoot, now: this.#now });
    this.activity = new DawgActivity((dawgId) => this.store.folder(dawgId));
    this.reads = new DawgReads((dawgId) => this.store.folder(dawgId), this.activity);
    this.jobs = new DawgJobs({
      store: this.store,
      inbox: this.inbox,
      dataRoot,
      now: this.#now,
      // Asked only while a schedule fires, which nothing here does.
      onBattery: () => false,
      // Whoever runs the dawgs' work looks at the inboxes by itself.
      look: () => {},
      changed: () => {},
      stop: (dawgId, runId) => this.#takeOut(dawgId, runId),
      reported: async () => null,
      notRun: async () => {},
    });
  }

  #sessions(folder: string): SessionStore {
    return new SessionStore({ root: this.dataRoot, folder });
  }

  // The roster ------------------------------------------------------------------------------------

  /** The dawg a person means, by its handle or id, which must be one that can be used. */
  async usable(text: string): Promise<StoredDawg> {
    const read = await this.store.find(text);
    if (read.kind === "unreadable") throw refused(read.dawg.message);
    return read.dawg;
  }

  /** Every dawg, with its state as far as the files tell it, in the order they were made. */
  async roster(): Promise<DawgListResult> {
    const { dawgs, unreadable } = await this.store.list();
    const shown: Dawg[] = [];
    for (const dawg of dawgs) shown.push(await this.show(dawg));
    return { dawgs: shown, unreadable };
  }

  /**
   * A dawg as the roster shows it: it needs the person (a run or a chat waits on them), a run of it
   * is at work in another process, it is paused, or a report of its waits to be read. A chat at work
   * in another process is that process's to show.
   */
  async show(stored: StoredDawg): Promise<Dawg> {
    const dawg = toDawg(stored);
    const { id } = dawg;
    const runs = await this.#unended(id);
    const on =
      runs.find(({ on }) => on !== null)?.on ??
      (await waitingChat(this.dataRoot, path.join(this.store.folder(id), CHATS_DIR), {
        id,
        kind: "chat",
      }));
    if (on !== null) return { ...dawg, state: "needs-you", stateDetail: WAITS[on] };
    if (runs.some(({ run }) => run.status === "working")) {
      return { ...dawg, state: "working", stateDetail: CHAT.working };
    }
    if (dawg.paused) return dawg;
    await this.reads.look([id]);
    return { ...dawg, ...this.reads.shown(id) };
  }

  // Runs ------------------------------------------------------------------------------------------

  /** The runs in a dawg's inbox, newest first, and what each waits on the person for. */
  async #unended(dawgId: string): Promise<{ run: DawgRunInfo; on: WaitingOn | null }[]> {
    const messages = await this.inbox.waiting(dawgId);
    if (messages.length === 0) return [];
    const holder = await this.inbox.holder(dawgId);
    const runs: { run: DawgRunInfo; on: WaitingOn | null }[] = [];
    for (const message of messages) {
      const run = queuedRun(dawgId, message);
      const started = await this.inbox.started(dawgId, message.id);
      if (started === null) {
        runs.push({ run, on: null });
        continue;
      }
      const { sessionId, startedAt, by } = started;
      const on = await storedWait(path.join(this.store.folder(dawgId), RUNS_DIR), sessionId);
      // One whose process is gone waits in the inbox, with its session, to be carried on.
      // Second look: the holder is at the one started under its lock (an older one does not say).
      const atIt = holder !== null && (by === undefined || by === holder.token);
      const status = on !== null ? "waiting" : atIt ? "working" : "queued";
      const elsewhere = atIt && by !== undefined ? { elsewhere: true } : {};
      runs.push({ run: { ...run, sessionId, startedAt, status, ...elsewhere }, on });
    }
    return runs.reverse();
  }

  /** A dawg's runs as `dawg.runs` gives them: in the inbox, at work, then ended, newest first. */
  async runs(dawgId: string, limit: number = DAWG_RUN_LIMITS.listed): Promise<DawgRunInfo[]> {
    await this.store.get(dawgId);
    const unended = (await this.#unended(dawgId)).map(({ run }) => run);
    const read = await this.reads.read(dawgId);
    const ended = (await this.activity.back(dawgId, { limit })).map((line) => ({
      ...runOfLine(dawgId, line),
      read: read.has(line.runId),
    }));
    // One whose report is written has ended, though its message is still to leave the inbox.
    const over = new Set(ended.map(({ runId }) => runId));
    return [
      ...unended.filter(({ runId }) => !over.has(runId)).map((run) => ({ ...run, read: false })),
      ...ended,
    ].slice(0, limit);
  }

  /** A run by its id, whichever dawg's it is: in its inbox, or anywhere in its activity. */
  async findRun(
    runId: string,
  ): Promise<{ dawg: DawgRecord; run: DawgRunInfo; needs: string | null }> {
    if (!DAWG_RUN_ID_PATTERN.test(runId)) throw invalid(DESK.notARun(visibleLine(runId, 40)));
    const { dawgs } = await this.store.list();
    for (const { record } of dawgs) {
      const unended = (await this.#unended(record.id)).find(({ run }) => run.runId === runId);
      const ended = await this.runEnded(record.id, runId);
      const run = ended ?? unended?.run;
      if (run === undefined) continue;
      const on = ended === null ? (unended?.on ?? null) : null;
      return { dawg: record, run, needs: on === null ? null : WAITS[on] };
    }
    throw invalid(DESK.noSuchRun(runId));
  }

  /** A run's report, once it is written; null before. `since`: it ended no earlier than this. */
  async runEnded(dawgId: string, runId: string, since = 0): Promise<DawgRunInfo | null> {
    let found: DawgRunInfo | null = null;
    await this.activity.back(dawgId, {
      more: (line) => {
        if (line.runId === runId) found = runOfLine(dawgId, line);
        return found === null && line.endedAt >= since;
      },
    });
    return found;
  }

  /** Where a run in a dawg's inbox is, and what it waits for; null when it is not there. */
  async runWaiting(
    dawgId: string,
    runId: string,
  ): Promise<{ run: DawgRunInfo; needs: string | null } | null> {
    const found = (await this.#unended(dawgId)).find(({ run }) => run.runId === runId);
    if (found === undefined) return null;
    return { run: found.run, needs: found.on === null ? null : WAITS[found.on] };
  }

  /** A run's transcript as it is on disk. */
  transcript(dawgId: string, sessionId: string): Promise<StoredTranscript> {
    const folder = path.join(this.store.folder(dawgId), RUNS_DIR);
    return readStored(this.dataRoot, folder, sessionId, { id: dawgId, kind: "run" });
  }

  /** A run's events as its session writes them, whichever process that is (./stored.ts). */
  runEvents(dawgId: string, sessionId: string): StoredEvents {
    const folder = path.join(this.store.folder(dawgId), RUNS_DIR);
    return new StoredEvents(this.dataRoot, folder, sessionId);
  }

  // The inbox -------------------------------------------------------------------------------------

  /**
   * Review: who still has work in its inbox that a run handed on without waiting, the run itself or
   * a teammate it waited for. `since`: when the run's message was sent.
   */
  async handedOn(sessionId: string, since: number): Promise<DawgRecord[]> {
    const { dawgs } = await this.store.list();
    const sessions = new Set([sessionId]);
    const of = (run: { from: { sessionId: string } | null }) =>
      run.from !== null && sessions.has(run.from.sessionId);
    const lines = await Promise.all(
      dawgs.map(({ record }) =>
        this.activity.back(record.id, { more: (line) => line.endedAt >= since }),
      ),
    );
    // The runs of teammates it waited for, as far down as the chain went.
    for (let grew = true; grew; ) {
      grew = false;
      for (const line of lines.flat()) {
        if (line.sessionId === null || sessions.has(line.sessionId) || !of(line.run)) continue;
        sessions.add(line.sessionId);
        grew = true;
      }
    }
    const have: DawgRecord[] = [];
    for (const { record } of dawgs) {
      if ((await this.inbox.waiting(record.id)).some(({ run }) => of(run))) have.push(record);
    }
    return have;
  }

  /** The live process that runs the dawgs' work with nobody there (milestone 16), or null. */
  host(): Promise<DawgHostHolder | null> {
    return new DawgHostLock({
      dataRoot: this.dataRoot,
      dir: this.store.dir,
      by: "terminal",
    }).holder();
  }

  /** When a run left now in a dawg's inbox starts, or what keeps it there. */
  async startsWhen(record: DawgRecord): Promise<StartsWhen> {
    const { settings, problem } = await this.store.settings();
    if (problem !== null) {
      return { kind: "settings", file: path.join(this.store.dir, "settings.json"), problem };
    }
    if (record.paused) return { kind: "paused" };
    if (settings.pauseAll === true) return { kind: "all-paused" };
    const budgets = budgetsOf(record, settings, HANDOFF_WAIT_MS);
    const today = await this.activity.since(record.id, startOfDay(this.#now()));
    const over =
      today.runs >= budgets.runsPerDay
        ? "runsPerDay"
        : today.workMs >= budgets.minutesPerDay * 60_000
          ? "minutesPerDay"
          : null;
    if (over !== null) return { kind: "day-limit", why: RUNS.atDayLimit(over, budgets) };
    const host = await this.host();
    return host === null ? { kind: "no-host" } : { kind: "host", by: host.by };
  }

  /** Why no run of a dawg starts for want of room in its home, or null. Walks the home once. */
  async noRoom(record: DawgRecord): Promise<string | null> {
    const { settings } = await this.store.settings();
    const limit = budgetsOf(record, settings, HANDOFF_WAIT_MS).homeBytes;
    const home = await measureHome(path.join(this.store.folder(record.id), HOME_DIR), HOME_WALK);
    if (!home.complete) return RUNS.tooBig(HOME_WALK.entries);
    return home.bytes > limit ? RUNS.noRoom(home.bytes, limit) : null;
  }

  /**
   * Takes a job's run out of the inbox before it starts, as the app's does (./runner.ts, `stop`):
   * it ends as stopped, with a report. False when it has started, or another process is at work on
   * this dawg's inbox. Only a job's: a teammate's handoff has a chain, which only an engine ends.
   */
  async #takeOut(dawgId: string, runId: string): Promise<boolean> {
    const hold = await this.inbox.hold(dawgId);
    if (hold === null) return false;
    try {
      const message = (await this.inbox.waiting(dawgId)).find(({ id }) => id === runId);
      const job = message?.run.job;
      if (message === undefined || job === undefined || message.handoff !== undefined) return false;
      if ((await this.inbox.started(dawgId, runId)) !== null) return false;
      const now = this.#now();
      const why = RUNS.stoppedBeforeStart;
      // Written once: a process that died between the report and the message left its line.
      if ((await this.runEnded(dawgId, runId)) === null) {
        const asked = visibleText(message.message)
          .split(/\r\n?|\n/)
          .map((line) => `> ${line}`)
          .join("\n");
        await logSummary(this.dataRoot, path.join(this.store.folder(dawgId), MEMORY_DIR), {
          title: JOBS.logTitle(job.name),
          summary: JOBS.logEntry(job.name, asked, HANDOFFS.ended.stopped),
          time: now,
        }).catch(() => {});
        await this.activity.append(dawgId, {
          runId,
          sessionId: null,
          run: message.run,
          asked: queuedRun(dawgId, message).asked,
          sentAt: message.sentAt,
          startedAt: null,
          endedAt: now,
          report: emptyReport("stopped", null, why),
        });
      }
      await this.inbox.done(dawgId, message);
      // The person's own act, so its report is read from the start.
      await this.reads.mark(dawgId, [runId]).catch(() => {});
      return true;
    } finally {
      await hold.release();
    }
  }

  // Jobs ------------------------------------------------------------------------------------------

  /**
   * A dawg's jobs, at a time and (milestone 18) on an event. Nothing is watched here, so one of the
   * second kind says who does (`why`).
   */
  #every(why: string = DESK.watched.none): EveryJob {
    const triggers = new DawgTriggers({
      store: this.store,
      inbox: this.inbox,
      jobs: this.jobs,
      engine: null,
      ...(this.#homeDir === undefined ? {} : { homeDir: this.#homeDir }),
      notHere: why,
      now: this.#now,
      started: () => false,
      hosts: () => null,
      onBattery: () => false,
      look: () => {},
      held: () => null,
    });
    return new EveryJob(this.jobs, triggers);
  }

  /** Who watches for the events jobs start on, or what keeps anybody from it, in words. */
  async watchedBy(record: DawgRecord, onBattery = false): Promise<string> {
    const { watched } = DESK;
    const when = await this.startsWhen(record);
    if (when.kind === "settings") return watched.settings(when.file);
    if (when.kind === "paused") return watched.paused(record.name);
    if (when.kind === "all-paused") return watched.allPaused;
    // At the day's limit what happens is still gathered, for the run after.
    const host = when.kind === "day-limit" ? await this.host() : when.kind === "host" ? when : null;
    if (host === null) return watched.none;
    return onBattery ? watched.onBattery : watched.by(HOSTING.whoIs(host.by));
  }

  /**
   * A dawg's jobs as `dawg.jobs` gives them. `onBattery`: the Mac is, and the person has nothing
   * start by itself then.
   */
  async jobList(
    dawgId: string,
    { onBattery = false }: { onBattery?: boolean } = {},
  ): Promise<{ jobs: DawgJob[]; problem: string | null }> {
    const { record } = await this.store.get(dawgId);
    const chats = path.join(this.store.folder(dawgId), CHATS_DIR);
    return this.#every(await this.watchedBy(record, onBattery)).list(dawgId, {
      runs: (id) => this.runs(id),
      chatTitle: async (id, sessionId) => {
        const read = await readStored(this.dataRoot, chats, sessionId, { id, kind: "chat" });
        return read.kind === "ok" ? replay(read.records).state.title : null;
      },
    });
  }

  /**
   * Pauses or resumes a job, as the app does: whoever runs the dawgs' work sees it within a second,
   * and stops or starts what it watches. When it runs next, for one at a time.
   */
  pauseJob(dawgId: string, id: string, paused: boolean): Promise<{ nextAt: number | null }> {
    return this.#every().update(dawgId, id, { paused });
  }

  removeJob(dawgId: string, id: string): Promise<boolean> {
    return this.#every().remove(dawgId, id);
  }

  runJob(dawgId: string, id: string): Promise<DawgRunInfo> {
    return this.#every().runNow(dawgId, id);
  }

  /** A job the person names, by its id or its name; one name two jobs share asks for the id. */
  async findJob(dawgId: string, text: string): Promise<{ id: string; name: string }> {
    const { record } = await this.store.get(dawgId);
    const { jobs, problem } = await this.#every().read(dawgId);
    if (problem !== null) throw refused(problem);
    const wanted = text.trim();
    const found = ({ id, job }: (typeof jobs)[number]) => ({ id, name: job.name });
    const byId = jobs.find(({ id }) => id === wanted.toLowerCase());
    if (byId !== undefined) return found(byId);
    const named = jobs.filter(({ job }) => sameName(job.name, wanted));
    const [only] = named;
    if (only === undefined) throw invalid(JOBS.noSuchJobOf(record.name, wanted));
    if (named.length > 1) {
      throw invalid(
        DESK.severalJobs(
          only.job.name,
          named.map(({ id }) => id),
        ),
      );
    }
    return found(only);
  }

  /** Whether a run of a job still waits in the inbox, when it should have gone with the job. */
  async jobStillWaits(dawgId: string, jobId: string): Promise<boolean> {
    for (const message of await this.inbox.waiting(dawgId)) {
      if (message.run.job?.id === jobId) return true;
    }
    return false;
  }

  // Group chats -------------------------------------------------------------------------------------

  /** Every group chat, as `dawg.group.list` gives them, from what each kept of its rounds. */
  async groupList(): Promise<DawgGroupListResult> {
    const { groups, unreadable } = await this.groups.list();
    const there = new Set(await this.store.ids());
    const shown: DawgGroup[] = [];
    for (const group of groups) shown.push(await this.#group(group, there));
    return { groups: shown, unreadable };
  }

  async group(stored: StoredGroup): Promise<DawgGroup> {
    return this.#group(stored, new Set(await this.store.ids()));
  }

  async #group({ record }: StoredGroup, there: ReadonlySet<string>): Promise<DawgGroup> {
    const state = await readGroupState(
      path.join(this.groups.chatFolder(record.id), record.sessionId),
    );
    return groupOf(record, there, stateView(state, null));
  }

  /**
   * The group chat a person means, by its id or its name without regard to case. One that cannot be
   * read is found by its id alone, to be deleted.
   */
  async findGroup(
    text: string,
  ): Promise<
    { kind: "ok"; group: StoredGroup } | { kind: "unreadable"; id: string; message: string }
  > {
    const wanted = text.trim();
    const { groups, unreadable } = await this.groups.list();
    const byId = groups.find(({ record }) => record.id === wanted);
    if (byId !== undefined) return { kind: "ok", group: byId };
    const broken = unreadable.find(({ id }) => id === wanted);
    if (broken !== undefined) return { kind: "unreadable", id: broken.id, message: broken.message };
    const named = groups.filter(({ record }) => sameName(record.name, wanted));
    const [only] = named;
    if (only === undefined) {
      throw invalid(
        DAWG_GROUP_ID_PATTERN.test(wanted)
          ? GROUPS.noSuchGroup(wanted)
          : DESK.noGroupNamed(visibleLine(wanted, 80)),
      );
    }
    if (named.length > 1) {
      throw invalid(
        DESK.severalGroups(
          only.record.name,
          named.map(({ record }) => record.id),
        ),
      );
    }
    return { kind: "ok", group: only };
  }

  /** What was said in a group chat, oldest first, and whether there is more than was read. */
  async groupMessages({
    record,
  }: StoredGroup): Promise<{ messages: GroupMessage[]; cut: boolean; problem: string | null }> {
    const folder = this.groups.chatFolder(record.id);
    const owner = { id: record.id, kind: "group" };
    const read = await readStored(this.dataRoot, folder, record.sessionId, owner);
    if (read.kind !== "ok") {
      const problem =
        read.kind === "newer" ? DESK.newerTranscript : GROUPS.chatMissing(record.name);
      return { messages: [], cut: false, problem };
    }
    return { messages: messagesOf(read.records), cut: read.cut, problem: null };
  }

  async makeGroup(input: NewGroup): Promise<DawgGroup> {
    return this.group(await this.groups.create(input));
  }

  /**
   * Changes a group chat. Its members and its lead change only while nobody has its conversation
   * open: they are read at each step of its rounds, which another process may be at. A member taken
   * out loses its session there, as in the app.
   */
  async changeGroup({ record }: StoredGroup, change: GroupChange): Promise<DawgGroup> {
    if (change.members === undefined && change.lead === undefined) {
      return this.group(await this.groups.update(record.id, change));
    }
    const folder = this.groups.chatFolder(record.id);
    if (await isOpenElsewhere(folder, record.sessionId)) {
      throw refused(GROUPS.openElsewhere(record.name));
    }
    const sessions = this.#sessions(folder);
    const cwd = this.groups.folder(record.id);
    // Held while the members change, so nobody opens it meanwhile. Null: it cannot be opened at
    // all, and the record changes alone.
    const writer = await sessions.open(cwd, record.sessionId).catch((error: unknown) => {
      if ((error as { code?: unknown } | null)?.code === "locked") {
        throw refused(GROUPS.openElsewhere(record.name));
      }
      return null;
    });
    let gone: MemberSession[] = [];
    try {
      const changed = await this.groups.update(record.id, change);
      const dir = path.join(folder, record.sessionId);
      const state = writer === null ? null : await readGroupState(dir);
      if (state !== null) {
        gone = dropMembers(state, changed.record.members);
        if (gone.length > 0) await writeGroupState(dir, state).catch(() => {});
      }
      return await this.group(changed);
    } finally {
      await writer?.close().catch(() => {});
      await this.#deleteMemberSessions(gone);
    }
  }

  /** Deletes a group chat, its conversation, and its members' sessions in it. */
  async deleteGroup(groupId: string): Promise<void> {
    const stored = await this.groups.get(groupId).catch(() => null);
    let state: GroupState | null = null;
    if (stored !== null) {
      const { sessionId } = stored.record;
      state = await readGroupState(path.join(this.groups.chatFolder(groupId), sessionId));
    }
    await this.groups.delete(groupId);
    if (state !== null) await this.#deleteMemberSessions(sessionsOf(state));
  }

  /** Deletes members' sessions, each only where it is that dawg's. What cannot go stays. */
  async #deleteMemberSessions(sessions: readonly MemberSession[]): Promise<void> {
    for (const { dawgId, sessionId } of sessions) {
      try {
        const folder = path.join(this.store.folder(dawgId), CHATS_DIR);
        const owner = { id: dawgId, kind: "member" };
        if ((await readStored(this.dataRoot, folder, sessionId, owner)).kind !== "ok") continue;
        await this.#sessions(folder).delete(
          path.join(this.store.folder(dawgId), HOME_DIR),
          sessionId,
        );
      } catch {
        // Open in another process, or its dawg is gone.
      }
    }
  }
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The lines of a group chat: the person's messages and its members', as they were said. */
function messagesOf(records: readonly SessionRecord[]): GroupMessage[] {
  const messages: GroupMessage[] = [];
  for (const record of records) {
    if (record.type === "user") {
      const text = record.message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      if (text !== "") messages.push({ from: null, text, time: record.time });
    } else if (record.type === "assistant" && record.dawg !== undefined) {
      messages.push({ from: record.dawg, text: record.message.content, time: record.time });
    }
  }
  return messages;
}
