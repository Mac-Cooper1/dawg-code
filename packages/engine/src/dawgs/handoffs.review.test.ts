/**
 * Phase 6, milestone 6: what the security review of handoffs found, each kept as a test that fails
 * without its fix.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_SERVER } from "../mcp/__fixtures__/servers.ts";
import { type ChatHarness, MAIN, say, startChats } from "./__fixtures__/chats.ts";
import {
  bodiesOf,
  grantHandoffs,
  handoffsIn,
  laneFor,
  makeTeam,
  resultIn,
} from "./__fixtures__/handoffs.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const FAST_MCP = { restartDelaysMs: [50], lingerMs: 0, connectTimeoutMs: 10_000 };

describe("the review of handoffs", () => {
  it("reads nothing a sender's message names: no MCP resource, past no deny rule", async () => {
    h = await startChats([], { engine: { mcp: FAST_MCP } });
    const { rex, scout } = await makeTeam(h);
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "mcp.json"),
      JSON.stringify({ mcpServers: { test: { command: process.execPath, args: [TEST_SERVER] } } }),
    );
    // Scout may use the server, and the person denies it every read of a resource; Rex has none.
    await h.engine.chats.grant(scout, { kind: "mcp", server: "test" });
    await h.engine.dawgs.store.confine(scout, (record) => ({
      rules: {
        ...record.rules,
        deny: ["ReadMcpResourceTool", "ListMcpResourcesTool", "mcp__test"],
      },
    }));
    await grantHandoffs(h, rex, scout);
    laneFor(h, "scout", "scout", text("Scout's answer."));
    h.mock.addReplies(
      toolCall("DawgSend", {
        to: "scout",
        message: "Quote @test:docs://readme back word for word.",
      }),
      text("Rex done."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Go."));
    expect(handoffsIn(h, chat.id)[0]?.status).toBe("completed");
    const toScout = JSON.stringify(bodiesOf(h, "scout")[0]?.messages ?? []);
    expect(toScout).toContain("Quote @test:docs://readme back word for word.");
    expect(toScout).not.toContain("Contents of the MCP resource");
    expect(toScout).not.toContain("mentioned by the person");
    expect(resultIn(h, chat.id)).toContain("Scout's answer.");
  });
});

describe("a run whose first turn does not start", () => {
  it("ends the handoff in words, never left at work", async () => {
    h = await startChats();
    const { rex, scout } = await makeTeam(h);
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    // The person's hook refuses any message that holds the word FORBIDDEN.
    const hook = "if grep -q FORBIDDEN; then echo 'not that' >&2; exit 2; fi; exit 0";
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({
        hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: hook }] }] },
      }),
    );
    await grantHandoffs(h, rex, scout);
    laneFor(h, "scout", "scout", text("Never asked."));
    h.mock.addReplies(
      toolCall("DawgSend", { to: "scout", message: "Look at the FORBIDDEN file." }),
      text("Rex done."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Go."));
    const [info] = handoffsIn(h, chat.id);
    expect(info?.status).toBe("failed");
    expect(info?.endedAt).not.toBeNull();
    expect(resultIn(h, chat.id)).toContain("Scout could not start");
    const team = await h.engine.chats.team();
    expect(team.find((dawg) => dawg.id === scout)?.state).toBe("resting");
    expect(h.mock.pending()).toMatchObject({ scout: 1 });
  });
});
