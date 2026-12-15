/**
 * URL mode's completion (round 4), in whole sessions against the scripted model: a tool call the
 * server refuses with -32042 (URLElicitationRequiredError) shows the page it names as a URL card
 * that stays after it is opened; the server's `notifications/elicitation/complete` (or the person)
 * says it is done, and the call is made again, once. Against a streamable HTTP server on node:http
 * (__fixtures__/url-server.ts), whose page plays the browser's part through `fetch`, and the stdio
 * forms server for a completion during a call (__fixtures__/elicit-server.ts).
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { createPromptAssembler } from "../prompt/assembler.ts";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import { fromServer } from "./__fixtures__/as-data.ts";
import { startUrlTestServer, type UrlTestServer } from "./__fixtures__/url-server.ts";
import { nobodyNote, stillRequiredNote, unfinishedNote, unusableNote } from "./elicitation.ts";

const FORMS = fileURLToPath(new URL("./__fixtures__/elicit-server.ts", import.meta.url));
const FAST = { restartDelaysMs: [50], lingerMs: 0, connectTimeoutMs: 10_000 };

let h: Harness | null = null;
let server: UrlTestServer | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
  await server?.close();
  server = null;
});

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value, null, 2));
}

/** The pages server (and the forms server) as the person's own, allowed by rule. */
async function pages(harness: Harness): Promise<UrlTestServer> {
  server = await startUrlTestServer();
  await writeJson(path.join(harness.home, ".dawg", "mcp.json"), {
    mcpServers: {
      pages: { type: "http", url: server.url },
      forms: { command: process.execPath, args: [FORMS] },
    },
  });
  await writeJson(path.join(harness.home, ".dawg", "settings.json"), {
    permissions: { allow: ["mcp__pages", "mcp__forms"] },
  });
  return server;
}

const prompt = (words: string) => ({ content: [{ type: "text" as const, text: words }] });

function resultText(harness: Harness, sessionId: string, index = -1): string {
  const payload = harness.ofType(sessionId, "tool.finished").at(index)?.payload as
    | { content?: { type: string; text?: string }[] }
    | undefined;
  // Phase 6, milestone 3: what the server said, as data.
  return fromServer((payload?.content ?? []).map((p) => p.text ?? "").join("\n"));
}

const asked = (sessionId: string) => (e: LoggedEvent) =>
  e.event === "elicitation.requested" && e.payload.sessionId === sessionId;

/** The client's event stream is open, so a completion reaches it. */
async function listening(s: UrlTestServer): Promise<void> {
  await expect.poll(() => s.streams(), { timeout: 10_000 }).toBeGreaterThan(0);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a call the server refuses until a page is finished (-32042)", () => {
  it("shows the page, keeps the card after it opens, and calls again when the server says done", async () => {
    h = await startHarness({
      script: [toolCall("mcp__pages__files", {}, { id: "call_files" }), text("Done.")],
      engine: { mcp: FAST },
    });
    const pagesServer = await pages(h);
    const s = await h.engine.createSession({ cwd: h.project });
    const done = s.run(prompt("List my files"));
    const request = (await h.waitFor(asked(s.id), 15_000)).payload as Record<string, unknown>;
    expect(request).toMatchObject({
      server: "pages",
      mode: "url",
      url: `${pagesServer.base}/connect?id=files-1`,
      message: "Connect your files account to go on.",
      fields: [],
      toolCallId: "call_files",
      completion: true,
      serverCompletes: true,
    });
    expect(s.pending()).toEqual([
      expect.objectContaining({ kind: "elicitation", completion: true }),
    ]);
    await listening(pagesServer);
    // A completion for an id nobody waits on changes nothing.
    pagesServer.complete("nobody-waits");
    await sleep(200);
    expect(s.pending()).toHaveLength(1);

    // The person finishes on the page: the server says so, and the card closes by itself.
    const page = await fetch(String(request.url));
    expect(await page.text()).toBe("Done. You can close this tab.\n");
    await done;
    expect(h.ofType(s.id, "request.resolved").at(-1)?.payload).toMatchObject({
      kind: "elicitation",
      requestId: request.requestId,
      outcome: "answered",
      response: { action: "accept", content: null },
    });
    expect(resultText(h, s.id)).toBe("3 files: a.txt, b.txt, c.txt");
    expect(pagesServer.calls).toEqual([
      { tool: "files", outcome: "refused" },
      { tool: "files", outcome: "answered" },
    ]);
    expect(s.pending()).toEqual([]);
  });

  it("calls again when the person says they are done, and gives up when they decline", async () => {
    h = await startHarness({
      script: [toolCall("mcp__pages__files"), toolCall("mcp__pages__files"), text("Done.")],
      engine: { mcp: FAST },
    });
    const pagesServer = await pages(h);
    const s = await h.engine.createSession({ cwd: h.project });
    const done = s.run(prompt("List my files"));

    const first = (await h.waitFor(asked(s.id), 15_000)).payload as Record<string, unknown>;
    s.respondElicitation(String(first.requestId), { action: "decline" });
    await h.waitFor(
      (e) => e.event === "elicitation.requested" && e.payload.requestId !== first.requestId,
      15_000,
    );
    const second = h.ofType(s.id, "elicitation.requested").at(-1)?.payload as Record<
      string,
      unknown
    >;
    // Finished on the page without the server saying so: the person says they are done.
    await fetch(`${pagesServer.base}/connect?id=files-1&quiet=1`);
    s.respondElicitation(String(second.requestId), { action: "accept" });
    await done;
    const refused = resultText(h, s.id, 0);
    expect(refused).toContain("Error: the MCP server pages said:");
    expect(refused).toContain(unfinishedNote("pages"));
    expect(resultText(h, s.id, 1)).toBe("3 files: a.txt, b.txt, c.txt");
    expect(pagesServer.calls.map((c) => c.outcome)).toEqual(["refused", "refused", "answered"]);
  });

  it("says when the server cannot say the page is done: it named no elicitationId", async () => {
    h = await startHarness({
      script: [toolCall("mcp__pages__no_id"), text("Done.")],
      engine: { mcp: FAST },
    });
    const pagesServer = await pages(h);
    const s = await h.engine.createSession({ cwd: h.project });
    const done = s.run(prompt("Finish it"));
    const request = (await h.waitFor(asked(s.id), 15_000)).payload as Record<string, unknown>;
    expect(request).toMatchObject({
      mode: "url",
      url: `${pagesServer.base}/connect?id=noid-1`,
      completion: true,
      serverCompletes: false,
    });
    await fetch(String(request.url));
    s.respondElicitation(String(request.requestId), { action: "accept" });
    await done;
    expect(resultText(h, s.id)).toBe("no id: done");
  });

  it("calls again only once", async () => {
    h = await startHarness({
      script: [toolCall("mcp__pages__always_required"), text("Done.")],
      engine: { mcp: FAST },
    });
    const pagesServer = await pages(h);
    const s = await h.engine.createSession({ cwd: h.project });
    const done = s.run(prompt("Try"));
    const request = (await h.waitFor(asked(s.id), 15_000)).payload as Record<string, unknown>;
    s.respondElicitation(String(request.requestId), { action: "accept" });
    await done;
    expect(pagesServer.calls.map((c) => c.outcome)).toEqual(["refused", "refused"]);
    expect(h.ofType(s.id, "elicitation.requested")).toHaveLength(1);
    expect(resultText(h, s.id)).toContain(stillRequiredNote("pages"));
  });

  it("shows several pages one after another, and skips one the server says is done first", async () => {
    h = await startHarness({
      script: [toolCall("mcp__pages__two_pages"), text("Done.")],
      engine: { mcp: FAST },
    });
    const pagesServer = await pages(h);
    const s = await h.engine.createSession({ cwd: h.project });
    const done = s.run(prompt("Both"));
    const request = (await h.waitFor(asked(s.id), 15_000)).payload as Record<string, unknown>;
    expect(request.url).toBe(`${pagesServer.base}/connect?id=pages-a`);
    await listening(pagesServer);
    // The second page is finished while the first card shows: its card never needs to.
    await fetch(`${pagesServer.base}/connect?id=pages-b`);
    await fetch(String(request.url));
    await done;
    expect(h.ofType(s.id, "elicitation.requested")).toHaveLength(1);
    expect(resultText(h, s.id)).toBe("both pages done");
  });

  it("declines a page that is not a web address, and when nobody can answer", async () => {
    h = await startHarness({
      script: [toolCall("mcp__pages__bad_page"), text("Done.")],
      engine: { mcp: FAST },
    });
    await pages(h);
    const s = await h.engine.createSession({ cwd: h.project });
    await s.run(prompt("Open it"));
    expect(h.ofType(s.id, "elicitation.requested")).toEqual([]);
    expect(resultText(h, s.id)).toContain(
      unusableNote("pages", "dawg opens only web addresses, and this one starts with file:"),
    );
    await h.close();
    await server?.close();

    h = await startHarness({
      script: [toolCall("mcp__pages__files"), text("Done.")],
      engine: { mcp: FAST, capabilities: { elicitation: false } },
    });
    const pagesServer = await pages(h);
    const quiet = await h.engine.createSession({ cwd: h.project });
    await quiet.run(prompt("List my files"));
    expect(h.ofType(quiet.id, "elicitation.requested")).toEqual([]);
    expect(resultText(h, quiet.id)).toContain(nobodyNote("pages"));
    expect(pagesServer.calls.map((c) => c.outcome)).toEqual(["refused"]);
  });

  it("cancels the card when the turn is interrupted", async () => {
    h = await startHarness({
      script: [toolCall("mcp__pages__files"), text("never")],
      engine: { mcp: FAST },
    });
    const pagesServer = await pages(h);
    const s = await h.engine.createSession({ cwd: h.project });
    const done = s.run(prompt("List my files"));
    await h.waitFor(asked(s.id), 15_000);
    expect(s.interrupt()).toBe(true);
    expect((await done)?.stopReason).toBe("interrupted");
    expect(h.ofType(s.id, "request.resolved").at(-1)?.payload).toMatchObject({
      kind: "elicitation",
      outcome: "cancelled",
    });
    // A completion after the card is gone is ignored.
    await listening(pagesServer);
    await fetch(`${pagesServer.base}/connect?id=files-1`);
    await sleep(100);
    expect(pagesServer.calls).toEqual([{ tool: "files", outcome: "refused" }]);
  });
});

describe("a completion during a call's request for a page", () => {
  it("closes the card, so the person need not say anything", async () => {
    h = await startHarness({
      script: [toolCall("mcp__forms__sign_in_done", { ms: 300 }), text("Done.")],
      engine: { mcp: FAST },
    });
    await pages(h);
    const s = await h.engine.createSession({ cwd: h.project });
    const done = s.run(prompt("Sign in"));
    const request = (await h.waitFor(asked(s.id), 15_000)).payload as Record<string, unknown>;
    expect(request).toMatchObject({ mode: "url", url: "https://example.com/connect?session=done" });
    // Opening the page answers this one, as before; here the person never answers.
    expect(request.completion).toBeUndefined();
    await done;
    expect(h.ofType(s.id, "request.resolved").at(-1)?.payload).toMatchObject({
      requestId: request.requestId,
      outcome: "answered",
      response: { action: "accept", content: null },
    });
    expect(resultText(h, s.id)).toBe("sign in: accept");
  });
});

describe("a subagent's call refused until a page is finished", () => {
  it("is shown in the parent, labelled with the agent, and the agent's call goes on", async () => {
    h = await startHarness({
      script: {
        replies: [],
        lanes: {
          files: {
            match: { system: "You are the files agent" },
            replies: [
              toolCall("mcp__pages__files", {}, { id: "call_agent_files" }),
              text("files done"),
            ],
          },
          after: { match: { bodyIncludes: "files done" }, replies: [text("All done.")] },
          parent: {
            match: { lastUser: "List them" },
            replies: [
              toolCall("Agent", {
                description: "List files",
                prompt: "List the files.",
                subagent_type: "files",
                // Custom agents start in the background unless asked to wait (round 4).
                run_in_background: false,
              }),
              text("Started it."),
            ],
          },
        },
      },
      mock: { contextWindow: 200_000 },
      engine: {
        mcp: FAST,
        subagents: true,
        assembler: createPromptAssembler(),
        capabilities: { permissionPrompts: false },
      },
    });
    const pagesServer = await pages(h);
    await mkdir(path.join(h.home, ".dawg", "agents"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "agents", "files.md"),
      "---\nname: files\ndescription: Lists files\n---\nYou list files.\n",
    );
    const parent = await h.engine.createSession({ cwd: h.project });
    const done = parent.run(prompt("List them"));
    const request = (await h.waitFor(asked(parent.id), 20_000)).payload as Record<string, unknown>;
    const agent = request.agent as { agentType: string; sessionId: string };
    expect(agent).toMatchObject({ agentType: "files", description: "List files" });
    expect(request).toMatchObject({ completion: true, toolCallId: "call_agent_files" });
    expect(h.events.filter((e) => e.event === "elicitation.requested")).toHaveLength(1);
    await listening(pagesServer);
    await fetch(String(request.url));
    await done;
    expect(resultText(h, agent.sessionId)).toBe("3 files: a.txt, b.txt, c.txt");
  });
});
