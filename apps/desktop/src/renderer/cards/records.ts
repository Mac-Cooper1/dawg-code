/**
 * The one-line records an answered (or no longer needed) decision card leaves in the transcript:
 * "You allowed this once", "You answered: Evenly, with the bill". Pure, so the wording is tested
 * on its own.
 */
import type { PermissionResponse, QuestionAnswer } from "@dawg/protocol";
import { HANDOFF_WORDS } from "../dawgs/handoff-words.ts";
import { MODE_INFO } from "../lib/modes.ts";
import type { ElicitationItem, PermissionItem, PlanItem, QuestionItem } from "../state/types.ts";

export const CANCELLED_RECORD = "No answer needed: the turn ended";

/** Rules an "always" answer saved: the edited ones it carried, or the request's suggestions. */
export function savedRules(item: PermissionItem): string[] {
  const response = item.response;
  if (response?.behavior === "allow" && response.rules !== undefined) return response.rules;
  return item.request.suggestions;
}

export function permissionRecord(item: PermissionItem): string {
  if (item.state === "cancelled") return CANCELLED_RECORD;
  const response: PermissionResponse | null = item.response;
  if (response === null) return "Answered";
  // Phase 6, milestone 6: the first handoff to a teammate, in the mockup's words.
  const ask = item.request.dawgGrant;
  if (ask !== undefined) {
    if (response.behavior === "deny") return HANDOFF_WORDS.saidNo(response.message?.trim() ?? "");
    return response.scope === "always"
      ? HANDOFF_WORDS.fromNow(ask.from.name, ask.to.name)
      : HANDOFF_WORDS.once(ask.from.name, ask.to.name);
  }
  if (response.behavior === "deny") {
    return response.message ? `You denied it · note sent: “${response.message}”` : "You denied it";
  }
  if (response.scope === "once") return "You allowed this once";
  const rules = savedRules(item);
  if (rules.length === 0) return "You allowed it for this session";
  return `You allowed it always · ${rules.length === 1 ? "rule" : "rules"} saved: ${rules.join(", ")}`;
}

function answerText(answer: QuestionAnswer): string {
  const parts = [...answer.selected];
  if (answer.text) parts.push(`“${answer.text}”`);
  return parts.join(" · ");
}

export function questionRecord(item: QuestionItem): string {
  if (item.state === "cancelled") return CANCELLED_RECORD;
  const response = item.response;
  if (response === null) return "Answered";
  if (response.outcome === "dismissed") return "You dismissed the question";
  const answers = response.answers.map(answerText).filter((text) => text !== "");
  return answers.length > 0 ? `You answered: ${answers.join("; ")}` : "You answered";
}

/** What became of an MCP server's request for input. */
export function elicitationRecord(item: ElicitationItem): string {
  if (item.state === "cancelled") return "No answer needed: the request ended";
  const action = item.response?.action;
  if (action === undefined) return "Answered";
  if (action === "decline") return `You declined ${item.server}’s request`;
  if (action === "cancel") return "Cancelled";
  // Round 4: a page the server waits on is done once the person or the server says so.
  if (item.mode === "url" && item.completion === true) {
    return `Done on the page ${item.server} asked for`;
  }
  return item.mode === "url"
    ? `You opened the page ${item.server} asked for`
    : `You sent ${item.server} the form`;
}

export function planRecord(item: PlanItem): string {
  if (item.state === "cancelled") return CANCELLED_RECORD;
  const response = item.response;
  if (response === null) return "Answered";
  if (response.decision === "reject") return "You asked for changes · still planning";
  if (response.mode) return `You approved the plan · mode is now ${MODE_INFO[response.mode].label}`;
  if (item.modeBeforePlan)
    return `You approved the plan · back to ${MODE_INFO[item.modeBeforePlan].label}`;
  return "You approved the plan";
}
