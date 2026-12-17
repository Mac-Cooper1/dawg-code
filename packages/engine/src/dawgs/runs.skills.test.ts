/**
 * Phase 6, milestone 12 (review): a skill only the person may start (`disable-model-invocation`)
 * is started only by the person's own words: never by a run's message, a teammate's handoff, or a
 * prompt the model scheduled in a coding session. Its `allowed-tools` are lent by nothing else.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { BASE_TIME } from "../runtime/__fixtures__/harness.ts";
import { type ChatHarness, MAIN, say } from "./__fixtures__/chats.ts";
import { grantHandoffs, laneFor, makeTeam } from "./__fixtures__/handoffs.ts";
import { reportOf, startRuns } from "./__fixtures__/runs.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

/**
 * The person's own skill, which only they may start, beside one the model may start, so that the
 * Skill tool is offered at all.
 */
async function deploySkill(): Promise<void> {
  const style = path.join(h.home, ".dawg", "skills", "style");
  await mkdir(style, { recursive: true });
  await writeFile(
    path.join(style, "SKILL.md"),
    "---\nname: style\ndescription: Style\n---\nTabs.\n",
  );
  const dir = path.join(h.home, ".dawg", "skills", "deploy");
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "SKILL.md"),
    "---\nname: deploy\ndescription: Deploys\ndisable-model-invocation: true\n---\nDEPLOY-BODY\n",
  );
}

/** What the Skill calls of a session came back with, in order. */
function skillResults(sessionId: string): string[] {
  const skills = new Set(
    h
      .ofType(sessionId, "tool.started")
      .map((e) => e.payload as unknown as { toolCallId: string; toolName: string })
      .filter((p) => p.toolName === "Skill")
      .map((p) => p.toolCallId),
  );
  return h
    .ofType(sessionId, "tool.finished")
    .map(
      (e) =>
        e.payload as unknown as {
          toolCallId: string;
          outcome: string;
          content: { text?: string }[];
        },
    )
    .filter((p) => skills.has(p.toolCallId))
    .map((p) => `${p.outcome}: ${p.content.map((c) => c.text ?? "").join("")}`);
}

const refusedLoad = /runs only when the user asks for it/;

describe("a skill only the person may start", () => {
  it("is not started by a run's message that names it", async () => {
    h = await startRuns();
    await deploySkill();
    const rex = await h.make();
    h.mock.addReplies(toolCall("Skill", { skill: "deploy" }), text("Done."));
    const sent = await h.engine.runner.send(rex, "Check the build, then /deploy it.");
    const line = await reportOf(h, rex, sent.runId);
    const [result] = skillResults(line.sessionId as string);
    expect(result).toMatch(refusedLoad);
    expect(JSON.stringify(h.bodies())).not.toContain("DEPLOY-BODY");
  });

  it("is not started by a teammate's message that names it", async () => {
    h = await startRuns();
    await deploySkill();
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    laneFor(h, "scout", "scout", toolCall("Skill", { skill: "deploy" }), text("Scout done."));
    laneFor(
      h,
      "rex",
      "rex",
      {
        toolCalls: [
          { id: "send", name: "DawgSend", arguments: { to: "scout", message: "Then /deploy it." } },
        ],
      },
      text("Back."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Get it deployed."));
    const run = h.events.find(
      (e) =>
        e.event === "turn.started" && (e.payload as { dawgRun?: unknown }).dawgRun !== undefined,
    );
    const [result] = skillResults(run?.payload.sessionId as string);
    expect(result).toMatch(refusedLoad);
    expect(JSON.stringify(h.bodies())).not.toContain("DEPLOY-BODY");
  });

  it("is not started by a prompt the model scheduled, and is by the person's own words", async () => {
    const MINUTE = 60_000;
    const at = new Date(BASE_TIME + 7 * MINUTE);
    const cron = `${at.getMinutes()} ${at.getHours()} ${at.getDate()} ${at.getMonth() + 1} *`;
    h = await startRuns();
    await deploySkill();
    h.mock.addReplies(
      toolCall("CronCreate", { cron, prompt: "Now /deploy it.", recurring: false }),
      text("Scheduled."),
      toolCall("Skill", { skill: "deploy" }),
      text("The model's prompt ran."),
      toolCall("Skill", { skill: "deploy" }),
      text("The person's ran."),
    );
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(say("Schedule it."));
    h.advanceClock(8 * MINUTE);
    const turns = () => h.ofType(session.id, "turn.finished").length;
    await h.waitFor(() => turns() === 2);
    expect(skillResults(session.id)[0]).toMatch(refusedLoad);
    // The person's own words name it: it loads.
    await session.run(say("Please /deploy now."));
    expect(skillResults(session.id)[1]).not.toMatch(refusedLoad);
    expect(JSON.stringify(h.mock.chatRequests.at(-1)?.body)).toContain("DEPLOY-BODY");
  });
});
