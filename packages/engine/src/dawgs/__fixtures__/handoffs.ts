/** What the tests of handoffs share (Phase 6, milestone 6): a team, grants, and what to look at. */
import { readFile, writeFile } from "node:fs/promises";
import type { ScriptReply } from "@dawg/mock-model";
import type { PermissionRequest, SubagentInfo } from "@dawg/protocol";
import type { LoggedEvent } from "../../runtime/event-log.ts";
import { type Body, type ChatHarness, systemOf } from "./chats.ts";

/** The requests whose system message is this dawg's own. */
export function bodiesOf(h: ChatHarness, handle: string): Body[] {
  return h.mock.chatRequests
    .map((r) => r.body as unknown as Body)
    .filter((body) => new RegExp(`You are [^\\n]+ \\(@${handle}\\)`).test(systemOf(body)));
}

/** The handoffs a session lists, as they are now, in the order the calls were made. */
export function handoffsIn(h: ChatHarness, sessionId: string): SubagentInfo[] {
  const latest = new Map<string, SubagentInfo>();
  for (const event of h.ofType(sessionId, "subagent.updated")) {
    const info = (event.payload as unknown as { agent: SubagentInfo }).agent;
    if (info.dawg !== undefined) latest.set(info.agentId, info);
  }
  const number = (info: SubagentInfo) => Number(info.agentId.replace("handoff-", ""));
  return [...latest.values()].sort((a, b) => number(a) - number(b));
}

/** A call's result, as the model was given it. */
export function resultIn(h: ChatHarness, sessionId: string, callId?: string): string {
  const finished = h
    .ofType(sessionId, "tool.finished")
    .filter((e) => callId === undefined || e.payload.toolCallId === callId);
  const content = (finished[0]?.payload as { content?: { text?: string }[] } | undefined)?.content;
  return (content ?? []).map((part) => part.text ?? "").join("\n");
}

/** Rex the lead, Scout and Biscuit, each with instructions of its own. */
export async function makeTeam(h: ChatHarness) {
  const rex = await h.make({ name: "Rex", role: "Lead", description: "Splits the work." });
  const scout = await h.make({ name: "Scout", role: "Researcher", description: "Finds things." });
  const biscuit = await h.make({ name: "Biscuit", role: "Writer", description: "Writes things." });
  await h.engine.dawgs.store.setInstructions(rex, "Rex's own rule: always sign as R.");
  await h.engine.dawgs.store.setInstructions(scout, "Scout's own rule: cite every source.");
  await h.engine.dawgs.store.setInstructions(biscuit, "Biscuit's own rule: past tense only.");
  return { rex, scout, biscuit };
}

/** Lets one dawg hand work to others, as the person would. */
export async function grantHandoffs(h: ChatHarness, from: string, ...to: string[]) {
  await h.engine.dawgs.store.confine(from, (record) => ({
    grants: { ...record.grants, dawgs: to },
  }));
}

/** Changes a field of a record that no method of the store's changes, as a person might. */
export async function setRecord(h: ChatHarness, id: string, change: Record<string, unknown>) {
  const file = h.of(id, "dawg.json");
  const record = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...record, ...change }, null, 2));
}

/** The `skip`-th permission request raised in a session, as it was raised. */
export async function askedIn(
  h: ChatHarness,
  sessionId: string,
  skip = 0,
): Promise<PermissionRequest> {
  const raised = (e: LoggedEvent) =>
    e.event === "permission.requested" && e.payload.sessionId === sessionId;
  const event = await h.waitFor((e) => raised(e) && h.events.filter(raised).indexOf(e) === skip);
  return (event.payload as unknown as { request: PermissionRequest }).request;
}

/** A lane of scripted replies for one dawg's sessions, by its handle. */
export function laneFor(h: ChatHarness, name: string, handle: string, ...replies: ScriptReply[]) {
  h.mock.addLane(name, { match: { system: `(@${handle}). Your role` }, replies });
}
