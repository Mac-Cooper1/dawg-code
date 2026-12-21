/**
 * Phase 6, milestone 13 (the spec's "Reporting back"): the engine host watches the dawgs itself,
 * window or none, and tells main what the person should hear: a run that finished, failed or
 * needs them, and how many dawgs need them, for the Dock badge. Main decides whether to show it
 * (notifications off, the dawg muted, a window focused) and how a click opens it.
 *
 * It watches as a window does: a protocol connection of its own (`dawg.watch`), so the mock engine
 * and the real one are watched alike, and it sees exactly what a window would. What the list holds
 * when it starts is where it starts from: none of it is told.
 *
 * What it says is dawg-code's words around the dawg's name (shared/dawg-notices.ts), never a
 * prompt, a report's text or a roster line, which may come from what a model read.
 */
import {
  createClient,
  createMemoryTransportPair,
  type Dawg,
  type DawgGroup,
  type DawgRunInfo,
  type RosterEvent,
  type Transport,
} from "@dawg/protocol";
import { DAWG_NOTICE_WORDS, type DawgNotice, DawgNoticeSchema } from "../shared/dawg-notices.ts";
import type { HostToMain } from "../shared/engine-host-messages.ts";

export interface DawgAttentionOptions {
  /** Serves the protocol on one more transport: the engine host's own connection. */
  connect(transport: Transport): void;
  send(message: HostToMain): void;
  log(message: string): void;
}

export interface DawgAttention {
  /** Watching has begun (the list is in), or could not. */
  readonly ready: Promise<void>;
  close(): void;
}

/**
 * What a run was, by where it came from: never what it was asked. Milestone 15: a job's run by its
 * job's name, as the person approved it ("Rex finished: Weekly dependency check").
 */
export function runWhat(run: Pick<DawgRunInfo, "run">): string {
  const { cause, from, job } = run.run;
  if (from !== null) return DAWG_NOTICE_WORDS.handedOver(from.name);
  if (job !== undefined) return DAWG_NOTICE_WORDS.jobNamed(job.name);
  if (cause === "job") return DAWG_NOTICE_WORDS.job;
  if (cause === "trigger") return DAWG_NOTICE_WORDS.trigger;
  return DAWG_NOTICE_WORDS.sent;
}

/**
 * The notice for a run that just ended, or null for one the person ended themselves (stopped by
 * them, or by "Pause all"), or read already.
 */
export function noticeOfEnd(name: string, run: DawgRunInfo): DawgNotice | null {
  const report = run.report;
  if (run.status !== "ended" || report === null || run.read === true) return null;
  const base = { dawgId: run.dawgId, runId: run.runId };
  switch (report.outcome) {
    case "finished":
      return {
        ...base,
        reason: "finished",
        title: DAWG_NOTICE_WORDS.finished(name, runWhat(run)),
        body: DAWG_NOTICE_WORDS.report,
      };
    case "needs-you":
      return {
        ...base,
        reason: "needs-you",
        title: DAWG_NOTICE_WORDS.needsYou(name),
        body: DAWG_NOTICE_WORDS.leftSomething(name),
      };
    case "limit":
      return {
        ...base,
        reason: "needs-you",
        title: DAWG_NOTICE_WORDS.needsYou(name),
        body: DAWG_NOTICE_WORDS.atLimit(name),
      };
    case "failed":
      return {
        ...base,
        reason: "failed",
        title: DAWG_NOTICE_WORDS.failed(name),
        body: DAWG_NOTICE_WORDS.why,
      };
    default:
      return null;
  }
}

/** The notice for a dawg that came to need the person: at a run that waits, or in a chat. */
export function noticeOfNeed(dawg: Pick<Dawg, "id" | "name">, waiting: string | null): DawgNotice {
  return {
    dawgId: dawg.id,
    runId: waiting,
    reason: "needs-you",
    title: DAWG_NOTICE_WORDS.needsYou(dawg.name),
    body:
      waiting === null
        ? DAWG_NOTICE_WORDS.chatWaits(dawg.name)
        : DAWG_NOTICE_WORDS.waits(dawg.name),
  };
}

/** Review: runs whose status is kept, at most; more than any dawg-code has at work or in reports. */
export const KEPT_STATUSES = 2000;

export function watchDawgs(options: DawgAttentionOptions): DawgAttention {
  const [clientEnd, engineEnd] = createMemoryTransportPair();
  options.connect(engineEnd);
  const client = createClient(clientEnd, { timeoutMs: 0 });
  /** Each dawg as last told: its name and whether it needs the person. */
  const dawgs = new Map<string, { name: string; needs: boolean }>();
  /**
   * Each run's status as last told, the latest `KEPT_STATUSES` of them (review: not for ever), and
   * the run of each dawg that waits on the person.
   */
  const statuses = new Map<string, DawgRunInfo["status"]>();
  const keep = (runId: string, status: DawgRunInfo["status"]) => {
    statuses.delete(runId);
    statuses.set(runId, status);
    for (const oldest of statuses.keys()) {
      if (statuses.size <= KEPT_STATUSES) break;
      statuses.delete(oldest);
    }
  };
  const waiting = new Map<string, string>();
  /**
   * Merge with group chats: each group chat that waits on the person, with the dawg whose ask it
   * is when one is, so the badge counts as the Dawgs switch does (renderer/state/dawgs.ts).
   */
  const groups = new Map<string, { asking: string | null }>();
  const keepGroup = (group: DawgGroup) => {
    if (group.state === "needs-you") groups.set(group.id, { asking: group.asking?.id ?? null });
    else groups.delete(group.id);
  };
  let started = false;
  let closed = false;
  let told = -1;
  /** Events that came before the list was in. */
  const early: RosterEvent[] = [];

  const tellCount = () => {
    const needing = new Set([...dawgs].flatMap(([id, { needs }]) => (needs ? [id] : [])));
    // A dawg's ask in a group chat is one need, counted once.
    const asked = [...groups.values()].filter(
      ({ asking }) => asking === null || !needing.has(asking),
    );
    const count = Math.min(needing.size + asked.length, 9999);
    if (count === told || closed) return;
    told = count;
    options.send({ type: "dawg-attention", count });
  };
  const notify = (notice: DawgNotice | null) => {
    if (notice === null || closed) return;
    // Review: checked as main will check it, so none is dropped there without a word.
    if (!DawgNoticeSchema.safeParse(notice).success) {
      options.log(`A notification for ${notice.dawgId} was not sent: it is not one main takes.`);
      return;
    }
    options.send({ type: "dawg-notice", ...notice });
  };

  const heard = (event: RosterEvent) => {
    if (!started) {
      early.push(event);
      return;
    }
    if (event.event === "dawg.removed") {
      dawgs.delete(event.payload.dawgId);
      waiting.delete(event.payload.dawgId);
      tellCount();
      return;
    }
    if (event.event === "dawg.group.removed") {
      groups.delete(event.payload.groupId);
      tellCount();
      return;
    }
    if (event.event === "dawg.group.updated") {
      const { group } = event.payload;
      if (group === null) groups.delete(event.payload.groupId);
      else keepGroup(group);
      tellCount();
      return;
    }
    if (event.event === "dawg.run.updated") {
      const { run } = event.payload;
      const before = statuses.get(run.runId);
      keep(run.runId, run.status);
      if (run.status === "waiting") waiting.set(run.dawgId, run.runId);
      else if (waiting.get(run.dawgId) === run.runId) waiting.delete(run.dawgId);
      // Told once, as it ends: a mark of it read later says nothing.
      if (run.status === "ended" && before !== "ended") {
        const name = dawgs.get(run.dawgId)?.name;
        if (name !== undefined) notify(noticeOfEnd(name, run));
      }
      return;
    }
    if (event.event !== "dawg.updated") return;
    const { dawg } = event.payload;
    if (dawg === null) {
      dawgs.delete(event.payload.dawgId);
      tellCount();
      return;
    }
    const before = dawgs.get(dawg.id);
    const needs = dawg.state === "needs-you";
    dawgs.set(dawg.id, { name: dawg.name, needs });
    // Into "Needs you": told once, until it has needed nothing again.
    if (needs && before !== undefined && !before.needs) {
      notify(noticeOfNeed(dawg, waiting.get(dawg.id) ?? null));
    }
    tellCount();
  };
  client.onEvent((event) => heard(event as RosterEvent));

  const ready = (async () => {
    await client.initialize({
      client: { name: "dawg-code engine host", version: "0" },
      capabilities: {},
    });
    const list = await client.request("dawg.watch", {});
    for (const dawg of list.dawgs) {
      dawgs.set(dawg.id, { name: dawg.name, needs: dawg.state === "needs-you" });
    }
    for (const group of list.groups?.groups ?? []) keepGroup(group);
    started = true;
    tellCount();
    // What came after the list: what is older than it was in it already.
    for (const event of early.splice(0)) {
      const seq = event.payload.seq;
      const dawgId = "dawgId" in event.payload ? event.payload.dawgId : null;
      if (dawgId !== null && seq <= (list.lastSeqs[dawgId] ?? 0)) continue;
      const groupId = "groupId" in event.payload ? event.payload.groupId : null;
      if (groupId !== null && seq <= (list.groupLastSeqs?.[groupId] ?? 0)) continue;
      heard(event);
    }
  })().catch((error: unknown) => {
    if (!closed) {
      options.log(
        `The dawgs could not be watched for notifications: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  return {
    ready,
    close() {
      closed = true;
      client.close();
    },
  };
}
