/**
 * Phase 6, milestone 6: what a handoff's row shows, worked out from the transcript's items alone.
 * A `DawgSend` call is a handoff: one dawg hands part of the work to a teammate and waits for its
 * answer. Calls side by side make one block under one line: "Rex handed work to Scout and
 * Biscuit", with a line from Rex's picture to each teammate. Pure, so the rules are tested without
 * rendering.
 */
import { type DawgLabel, type SubagentInfo, visibleText } from "@dawg/protocol";
import type { PermissionItem, ToolCallItem, TranscriptItem } from "../state/types.ts";

/** The tool a dawg hands work to a teammate with (engine dawgs/team.ts). */
export const HANDOFF_TOOL = "DawgSend";

/** Whether a tool item is drawn as a handoff's row. */
export function isHandoffCall(item: ToolCallItem): boolean {
  return item.agent?.dawg !== undefined || item.toolName === HANDOFF_TOOL;
}

/**
 * Whether a handoff that never started (refused before anything was handed over: no grant, a
 * limit, a paused teammate) is drawn as the plain tool call it was, with its refusal.
 */
export function handoffNeverStarted(item: ToolCallItem): boolean {
  return item.agent === undefined && item.state !== "running";
}

/** Where a row stands in its block: its header goes on the first, its line runs on to the next. */
export interface HandoffPlace {
  first: boolean;
  last: boolean;
  /** The dawg that handed the work over, once the engine has said; null before. */
  from: DawgLabel | null;
  /** Every teammate of the block, in the order of the calls. */
  names: readonly string[];
  /**
   * Milestone 14: every row of the block was handed over without waiting, so its head says so.
   * Absent: they wait.
   */
  noWait?: boolean;
}

export type HandoffPlaces = ReadonlyMap<string, HandoffPlace>;

/** The teammate's name: as the engine gave it, or the handle the call named. */
export function teammateName(item: ToolCallItem): string {
  const named = item.agent?.dawg?.name;
  if (named !== undefined) return named;
  const to = item.input.to;
  return typeof to === "string" && to.trim() !== "" ? to.trim().replace(/^@?/, "@") : "a teammate";
}

/** What was asked: as the engine kept it, or the call's message. */
export function askedOf(item: ToolCallItem): string {
  const asked = item.agent?.dawg?.asked;
  // Review: what hides or reorders text is written out, the call's own words included.
  if (asked !== undefined) return visibleText(asked);
  const message = item.input.message;
  return typeof message === "string" ? visibleText(message.trim()) : "";
}

function hidden(item: ToolCallItem, permissions: ReadonlyMap<string, PermissionItem>): boolean {
  if (item.permissionRequestId === null) return false;
  const permission = permissions.get(item.permissionRequestId);
  if (permission === undefined) return false;
  if (permission.state === "pending") return true;
  return permission.state === "answered" && permission.response?.behavior === "deny";
}

/**
 * Each drawn handoff row's place: rows next to each other in one turn make one block. Whatever
 * else is drawn between two (a card, a line of text) starts a new block.
 */
export function handoffPlaces(
  items: readonly TranscriptItem[],
  permissions: ReadonlyMap<string, PermissionItem>,
): Map<string, HandoffPlace> {
  const blocks: ToolCallItem[][] = [];
  let current: ToolCallItem[] | null = null;
  for (const item of items) {
    if (item.kind === "tool" && hidden(item, permissions)) continue;
    const row = item.kind === "tool" && isHandoffCall(item) && !handoffNeverStarted(item);
    if (!row) {
      current = null;
      continue;
    }
    if (current !== null && current[0]?.turnId === item.turnId) current.push(item);
    else {
      current = [item];
      blocks.push(current);
    }
  }
  const places = new Map<string, HandoffPlace>();
  for (const block of blocks) {
    const names = block.map(teammateName);
    const from = block.find((item) => item.agent?.dawg !== undefined)?.agent?.dawg?.from ?? null;
    const noWait = block.every(handedWithoutWaiting);
    block.forEach((item, index) => {
      places.set(item.id, {
        first: index === 0,
        last: index === block.length - 1,
        from,
        names,
        ...(noWait ? { noWait } : {}),
      });
    });
  }
  return places;
}

/**
 * Milestone 14: a handoff that did not wait: the engine's row says so (a background one, with its
 * run's id), or the call asked for it before the engine said anything.
 */
export function handedWithoutWaiting(item: ToolCallItem): boolean {
  const agent = item.agent;
  if (agent !== undefined) return agent.background && agent.dawg?.runId !== undefined;
  return item.input.wait === false;
}

/** Milestone 14: a handoff that did not wait whose run is still in the teammate's inbox. */
export function inInbox(item: ToolCallItem): boolean {
  return handedWithoutWaiting(item) && item.agent?.status === "queued";
}

/** A row's state in a word, for its mark and its accessible name. */
export type HandoffPhase = "starting" | "waiting" | "working" | "done" | "failed" | "stopped";

export function handoffPhase(agent: SubagentInfo | undefined): HandoffPhase {
  switch (agent?.status) {
    case undefined:
      return "starting";
    case "queued":
      return "waiting";
    case "running":
      return "working";
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
  }
}

/** Answers longer than this are clamped, with "Show the whole answer". */
export const LONG_ANSWER = 360;

export function isLongAnswer(text: string): boolean {
  return text.length > LONG_ANSWER || text.split("\n").length > 5;
}
