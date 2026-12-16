/** What the tests of group chats share (Phase 6, milestone 7). */
import type { ScriptReply } from "@dawg/mock-model";
import type { DawgGroupEnd, MessageDawg, SubagentInfo } from "@dawg/protocol";
import type { GroupChat } from "../group-chat.ts";
import type { ChatHarness } from "./chats.ts";
import { type Body, systemOf } from "./chats.ts";
import { makeTeam } from "./handoffs.ts";

export const say = (text: string) => ({ content: [{ type: "text" as const, text }] });

/** A connection's mark, as the host has one. */
export const HOLDER = Symbol("test connection");

/** Rex the lead, Scout and Biscuit, in a group chat called Release. */
export async function makeGroup(
  h: ChatHarness,
  options: { limits?: { rounds?: number; turns?: number }; answers?: "lead" | "everyone" } = {},
) {
  const team = await makeTeam(h);
  const group = await h.engine.groups.create({
    name: "Release",
    members: [team.rex, team.scout, team.biscuit],
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.answers === undefined ? {} : { answers: options.answers }),
  });
  const chat = await h.engine.groups.open(group.id, HOLDER, {});
  return { ...team, group, chat };
}

/** A lane of scripted replies for one dawg's sessions, by its handle. */
export function lane(h: ChatHarness, handle: string, ...replies: ScriptReply[]) {
  h.mock.addLane(handle, { match: { system: `(@${handle}). Your role` }, replies });
}

/** Sends the person's message, and waits for the rounds after it to end. */
export async function talk(h: ChatHarness, chat: GroupChat, text: string) {
  const { turnId } = await chat.prompt(say(text));
  return ended(h, chat, turnId);
}

/** Continue, and waits for the rounds to end. */
export async function goOn(h: ChatHarness, chat: GroupChat) {
  const { turnId } = await chat.continue();
  return ended(h, chat, turnId);
}

/** How the rounds of a turn ended. */
export async function ended(h: ChatHarness, chat: GroupChat, turnId: string): Promise<DawgGroupEnd> {
  const event = await h.waitFor(
    (e) =>
      e.event === "turn.finished" && e.payload.sessionId === chat.id && e.payload.turnId === turnId,
    20_000,
  );
  return event.payload.group as DawgGroupEnd;
}

/**
 * The group chat is at rest: its `session.status` "idle" after its last turn has come, which the
 * engine sends as the turn's last step. Resolves with the names of its events after that turn's end.
 */
export async function settled(h: ChatHarness, chat: GroupChat): Promise<string[]> {
  await h.waitFor(
    (e) =>
      e.event === "session.status" && e.payload.sessionId === chat.id && e.payload.status === "idle",
  );
  const names = h.names(chat.id);
  return names.slice(names.lastIndexOf("turn.finished") + 1);
}

/** The messages that joined the group chat, by who said them. */
export function messages(h: ChatHarness, chat: GroupChat): { by: string; text: string }[] {
  const by = new Map<string, MessageDawg>();
  const out: { by: string; text: string }[] = [];
  for (const event of h.events) {
    if (event.payload.sessionId !== chat.id) continue;
    if (event.event === "message.started") {
      by.set(String(event.payload.messageId), event.payload.dawg as MessageDawg);
    }
    if (event.event === "message.finished") {
      const dawg = by.get(String(event.payload.messageId));
      out.push({ by: dawg?.handle ?? "?", text: String(event.payload.text) });
    }
  }
  return out;
}

/** Each member's turn, as it ended. */
export function turns(h: ChatHarness, chat: GroupChat): SubagentInfo[] {
  const latest = new Map<string, SubagentInfo>();
  for (const event of h.ofType(chat.id, "subagent.updated")) {
    const info = (event.payload as unknown as { agent: SubagentInfo }).agent;
    latest.set(info.agentId, info);
  }
  const number = (info: SubagentInfo) => Number(info.agentId.replace("member-", ""));
  return [...latest.values()].sort((a, b) => number(a) - number(b));
}

/** Who spoke, and how: "rex", "scout (pass)", "rex (closing)". */
export function spoke(h: ChatHarness, chat: GroupChat): string[] {
  return turns(h, chat).map((info) => {
    const member = info.member;
    const marks = [
      ...(member?.closing === true ? ["closing"] : []),
      ...(member?.passed == null ? [] : [member.passed]),
      ...(info.status === "completed" ? [] : [info.status]),
    ];
    return `${member?.handle}${marks.length === 0 ? "" : ` (${marks.join(", ")})`}`;
  });
}

/** The requests a dawg's member session sent, by its handle. */
export function requestsOf(h: ChatHarness, handle: string): Body[] {
  return h.mock.chatRequests
    .map((r) => r.body as unknown as Body)
    .filter((body) => new RegExp(`You are [^\\n]+ \\(@${handle}\\)`).test(systemOf(body)));
}

/** What the model was given after its start, as text. */
export function toldIn(body: Body | undefined): string {
  return JSON.stringify(body?.messages.slice(1) ?? []);
}
