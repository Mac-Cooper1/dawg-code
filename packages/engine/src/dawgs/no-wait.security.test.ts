/**
 * Phase 6, milestone 14, for the reviewer: no handoff that does not wait starts a run without the
 * person's grant, in any mode, with every allow rule set, from a chat, a run, a group chat's member
 * or a Workflow inside a dawg's chat. What is refused leaves nothing in the teammate's inbox.
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text } from "@dawg/mock-model";
import type { Dawg, PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { LoggedEvent } from "../runtime/event-log.ts";
import { type ChatHarness, MAIN, say } from "./__fixtures__/chats.ts";
import { lane, makeGroup, talk } from "./__fixtures__/groups.ts";
import { laneFor, makeTeam, resultIn } from "./__fixtures__/handoffs.ts";
import { activityOf, reportOf, startRuns } from "./__fixtures__/runs.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const later = (to: string, message: string, id = `later-${to}`) => ({
  toolCalls: [{ id, name: "DawgSend", arguments: { to, message, wait: false } }],
});

/** Every allow there is, the person's and the dawg's own: none of it counts for the card. */
async function allowEverything(dawgId: string): Promise<void> {
  await mkdir(path.join(h.home, ".dawg"), { recursive: true });
  const allow = ["DawgSend", "DawgSend(*)", "DawgList", "Workflow", "Agent", "Bash(*)"];
  await writeFile(
    path.join(h.home, ".dawg", "settings.json"),
    JSON.stringify({ permissions: { allow, defaultMode: "acceptEdits" } }),
  );
  await h.engine.dawgs.store.confine(dawgId, (record) => ({
    rules: { ...record.rules, allow },
  }));
}

/** Nothing was left for the teammate, and nothing of it ran. */
async function nothingFor(dawgId: string): Promise<void> {
  const inbox = await readdir(h.of(dawgId, "inbox")).catch(() => [] as string[]);
  expect(inbox.filter((name) => name.endsWith(".json"))).toEqual([]);
  expect(await activityOf(h, dawgId)).toEqual([]);
  expect(await readdir(h.of(dawgId)).catch(() => [])).not.toContain("runs");
}

/** The first-handoff cards raised in a session. */
function cardsIn(sessionId: string): PermissionRequest[] {
  return h
    .ofType(sessionId, "permission.requested")
    .map((e) => (e.payload as unknown as { request: PermissionRequest }).request)
    .filter((request) => request.dawgGrant !== undefined);
}

/** Answers the person's way: no to each first-handoff card raised in a session. */
function refuseCards(sessionId: string, respond: (id: string) => void): () => void {
  const seen = new Set<string>();
  const timer = setInterval(() => {
    for (const card of cardsIn(sessionId)) {
      if (seen.has(card.requestId)) continue;
      seen.add(card.requestId);
      respond(card.requestId);
    }
  }, 5);
  return () => clearInterval(timer);
}

describe("from a chat", () => {
  const modes: Dawg["mode"][] = ["default", "acceptEdits", "auto", "dontAsk", "plan"];
  it.each(modes)(
    "in %s mode, with every allow rule, nothing is left without the grant",
    async (mode) => {
      h = await startRuns({ share: true });
      const { rex, scout } = await makeTeam(h);
      await allowEverything(rex);
      await h.engine.dawgs.store.update(rex, { mode });
      laneFor(h, "scout", "scout", text("Should never run."));
      laneFor(h, "rex", "rex", later("scout", "Do it."), text("Done here."));
      const chat = await h.engine.chats.open(rex, MAIN);
      const stop = refuseCards(chat.id, (id) =>
        chat.respondPermission(id, { behavior: "deny", message: "No." }),
      );
      try {
        await chat.run(say("Go."));
      } finally {
        stop();
      }
      // A mode that asks somebody raises the card, which only the person answers.
      const cards = cardsIn(chat.id);
      if (mode === "dontAsk" || mode === "plan") expect(cards).toEqual([]);
      else expect(cards).toHaveLength(1);
      expect(resultIn(h, chat.id, "later-scout")).not.toContain("Handed to");
      await nothingFor(scout);
      expect((await h.engine.dawgs.store.get(rex)).record.grants.dawgs).toEqual([]);
    },
  );
});

describe("from a run nobody watches", () => {
  it("raises the card in the run, and leaves nothing when nobody answers", async () => {
    h = await startRuns({ share: true, waitMs: 300 });
    const { rex, scout } = await makeTeam(h);
    await allowEverything(rex);
    laneFor(h, "rex", "rex", later("scout", "Do it."), text("Could not hand it over."));
    laneFor(h, "scout", "scout", text("Should never run."));
    const sent = await h.engine.runner.send(rex, "Have Scout do it.");
    const line = await reportOf(h, rex, sent.runId);
    const runId = line.sessionId as string;
    expect(cardsIn(runId)).toHaveLength(1);
    expect(resultIn(h, runId, "later-scout")).toContain("Nobody answered");
    await nothingFor(scout);
  });
});

describe("from a group chat's member", () => {
  it("raises the card in the group chat, and leaves nothing when the person says no", async () => {
    h = await startRuns({ share: true });
    const { chat, rex, scout } = await makeGroup(h);
    await allowEverything(rex);
    lane(h, "rex", later("scout", "Do it."), text("Rex done."));
    lane(h, "scout", text("Should never run."));
    const stop = refuseCards(chat.id, (id) =>
      chat.respondPermission(id, { behavior: "deny", message: "No." }),
    );
    try {
      await talk(h, chat, "Rex, hand Scout the work.");
    } finally {
      stop();
    }
    const [card] = cardsIn(chat.id);
    expect(card?.askedBy).toMatchObject({ id: rex });
    expect(card?.dawgGrant?.to).toMatchObject({ id: scout });
    await nothingFor(scout);
  });
});

describe("from a Workflow inside a dawg's chat", () => {
  it("is under the dawg's grants: the card comes first, and a no starts nothing", async () => {
    h = await startRuns({ share: true });
    const { rex, scout } = await makeTeam(h);
    await allowEverything(rex);
    const script = `export const meta = { name: 'ask-scout', description: 'Hands a step to Scout.' }
return await agent('Find the date.', { dawg: 'scout', label: 'Scout finds it' })`;
    laneFor(
      h,
      "rex",
      "rex",
      { toolCalls: [{ id: "wf", name: "Workflow", arguments: { script } }] },
      text("Started."),
      text("The workflow ended."),
    );
    laneFor(h, "scout", "scout", text("Should never run."));
    const chat = await h.engine.chats.open(rex, MAIN);
    // The person allows the workflow itself, and says no to Scout's step.
    const stop = refuseCards(chat.id, (id) =>
      chat.respondPermission(id, { behavior: "deny", message: "Not Scout." }),
    );
    const plans = chat.subscribe((event: LoggedEvent) => {
      if (event.event !== "permission.requested") return;
      const request = (event.payload as unknown as { request: PermissionRequest }).request;
      if (request.toolName === "Workflow") {
        setImmediate(() =>
          chat.respondPermission(request.requestId, { behavior: "allow", scope: "once" }),
        );
      }
    });
    try {
      await chat.run(say("Run it."));
      await h.waitFor(
        (e) =>
          e.event === "workflow.updated" &&
          e.payload.sessionId === chat.id &&
          ["failed", "completed"].includes(String((e.payload.run as { status: string }).status)),
        20_000,
      );
    } finally {
      stop();
      plans();
    }
    const [card] = cardsIn(chat.id);
    expect(card?.dawgGrant).toMatchObject({ from: { id: rex }, to: { id: scout } });
    await nothingFor(scout);
  });
});
