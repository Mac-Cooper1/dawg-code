/**
 * A run nobody watches (Phase 6, milestone 12): a session of a dawg that the engine's runner holds
 * itself (./runner.ts), started by a message from elsewhere. It is a run as a handoff's is
 * (./handoffs.ts, `DawgRunLink`), with one difference: nobody started its chain, so it is the first
 * of it, and its asks are raised in it, where they wait for the person.
 *
 * - **Its words are not the person's.** Its prompt is a sender's, after dawg-code's note saying so:
 *   nothing it mentions is read, it holds no keyword, and its turn begins holding text from outside
 *   (milestone 6's rules for a handoff's run). Auto mode's check is given no message of the
 *   person's for it: nobody typed one.
 * - **Asks wait.** A permission request, an MCP server's request for input, and the first-handoff
 *   card are raised in the run's own transcript and wait up to the dawg's wait limit; then each is
 *   refused with dawg-code's note that nobody answered, and the run goes on. Its teammates' asks,
 *   when it hands work on, are raised here too, under their names.
 * - **It may hand work on** as a chat may: one hop, under its dawg's grants.
 * - **Paused** (review): while its dawg is paused, or "Pause all" is on, only its ask stays open.
 *   An answer carries it on, as the person's own act; a wait that runs out ends its turn there.
 * - **A teammate's handoff that did not wait** (milestone 14) is such a run too, in the chain it
 *   was handed over in: as deep in it, with its dawgs, its count and its limits, so it may hand
 *   on exactly as far as a handoff that waited could.
 */
import type {
  DawgLabel,
  DawgRun,
  ElicitationResponse,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
  SubagentLabel,
} from "@dawg/protocol";
import type { ElicitationRequest } from "../contracts/tools.ts";
import type { AskTarget, Chain, DawgRunLink } from "./handoffs.ts";

/** What the runner gives a run's session (`RuntimeInit.unattended`). */
export interface UnattendedRun {
  /** Why it started and who sent it: `turn.started.dawgRun`. */
  readonly run: DawgRun;
  /** What its first turn is told before the message. */
  readonly note: string;
  /** The dawg whose run it is. */
  readonly label: DawgLabel;
  /** What it was asked, cut as a field carries it. */
  readonly asked: string;
  /** The longest one of its asks waits for the person. */
  readonly waitMs: number;
  /** How far the chain it starts reaches, and how many handoffs it may make. */
  readonly hops: number;
  readonly most: number;
  /**
   * Milestone 14: a teammate's handoff that did not wait is in that chain, not the first of its
   * own: how deep, the dawgs in it so far (its own included), and the handoffs made in it.
   */
  readonly chain?: { depth: number; dawgs: readonly string[]; handoffs: number; id?: string };
  /**
   * Milestone 14: that chain itself, when this engine made it: its dawgs and its count are shared,
   * so the sender's handoffs and the run's never make more than the chain may together.
   */
  readonly live?: Chain;
  /**
   * Review: asked when one of its waits on the person runs out. True: its dawg is paused, so the
   * run does no more and its turn ends there; false: it goes on without the answer.
   */
  readonly stopWhenPaused?: () => boolean;
  /**
   * Milestone 15: a job's run works in the mode the job was approved in, or its dawg's mode when
   * that is stricter (../schedule/durable.ts, `stricterMode`), whatever the dawg's mode becomes
   * meanwhile. Absent for any other run.
   */
  readonly mode?: PermissionMode;
}

/** What the run's own session lends the chain it starts: its own place to ask. */
export interface OwnAsks {
  readonly sessionId: string;
  canAsk(): boolean;
  raise(request: PermissionRequest, signal: AbortSignal): Promise<PermissionResponse>;
  elicit(
    request: ElicitationRequest,
    signal: AbortSignal,
    label: SubagentLabel | null,
  ): Promise<ElicitationResponse>;
  mode(): PermissionMode;
}

/** The run's link: the first of its own chain, whose asks it raises itself. */
export function ownRunLink(run: UnattendedRun, own: OwnAsks): DawgRunLink {
  const target: AskTarget = {
    sessionId: own.sessionId,
    canAsk: () => own.canAsk(),
    // Its own asks, and its helpers', are its own: only a teammate's says who asks.
    ask: (request, signal) => {
      const { askedBy, ...rest } = request;
      return own.raise(askedBy?.id === run.label.id ? rest : request, signal);
    },
    elicit: (request, signal, label) =>
      own.elicit(request, signal, label.sessionId === own.sessionId ? null : label),
    mode: () => own.mode(),
    // Nobody typed anything to it: auto mode's check has no words of the person's to read.
    personEvents: () => [],
  };
  const handed = run.chain;
  const live = run.live;
  const chain: Chain =
    live === undefined
      ? {
          target,
          dawgs: new Set([...(handed?.dawgs ?? []), run.label.id]),
          handoffs: handed?.handoffs ?? 0,
          hops: run.hops,
          most: run.most,
          ...(handed?.id === undefined ? {} : { id: handed.id }),
        }
      : {
          // Its own place to ask; the chain's dawgs and count are the sender's own.
          target,
          get dawgs() {
            return live.dawgs;
          },
          get handoffs() {
            return live.handoffs;
          },
          set handoffs(count: number) {
            live.handoffs = count;
          },
          get id() {
            return live.id;
          },
          set id(id: string | undefined) {
            live.id = id;
          },
          hops: run.hops,
          most: run.most,
        };
  return {
    chain,
    depth: handed?.depth ?? 0,
    run: run.run,
    note: run.note,
    label: run.label,
    asked: run.asked,
    waitMs: run.waitMs,
    unattended: true,
  };
}

/** Whether a run's link is one the runner holds, with nobody there. */
export function isUnattended(link: DawgRunLink | null): boolean {
  return link?.unattended === true;
}
