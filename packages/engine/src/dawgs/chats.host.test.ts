/**
 * Phase 6, milestone 2: chats over the protocol, against a real engine: two windows in one chat,
 * the mode of one reaching the other, `/clear`, `/resume` and what a chat does without, the list
 * that shows them, and the dawg's deletion reaching every window.
 */
import { text } from "@dawg/mock-model";
import { ErrorCodes, type RpcError } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ask, type Setup, setup } from "../host/__fixtures__/setup.ts";

let s: Setup;
beforeEach(async () => {
  s = await setup({ engine: { autoMemory: true } });
});
afterEach(() => s.close());

const REX = { name: "Rex", role: "Researcher", description: "Finds and reads sources." };
const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("It was not refused");
    },
    ({ code, message }: RpcError) => ({ code, message }),
  );

describe("dawg.openChat and dawg.chats", () => {
  it("put two windows in one chat, with one mode", async () => {
    const one = await s.connect();
    const two = await s.connect();
    const { dawg } = await one.client.request("dawg.create", REX);
    expect(await one.client.request("dawg.chats", { dawgId: dawg.id })).toEqual({ chats: [] });
    const main = await one.client.request("dawg.openChat", { dawgId: dawg.id });
    const sessionId = main.session.id;
    expect(main.session.dawg).toEqual({ id: dawg.id, main: true });
    expect((await two.client.request("session.resume", { sessionId })).session).toEqual(
      main.session,
    );
    s.mock.addReplies(text("Hello."));
    const { turnId } = await one.client.request("session.prompt", { sessionId, prompt: ask("Hi") });
    await two.waitFor((e) => e.event === "turn.finished" && e.payload.turnId === turnId);

    const mode = await two.client.request("session.setMode", { sessionId, mode: "acceptEdits" });
    expect(mode).toEqual({ mode: "acceptEdits" });
    const changed = await one.waitFor((e) => e.event === "session.updated");
    expect(changed.payload).toMatchObject({ mode: "acceptEdits" });
    expect((await one.client.request("dawg.get", { dawgId: dawg.id })).dawg.mode).toBe(
      "acceptEdits",
    );
    const { chats } = await two.client.request("dawg.chats", { dawgId: dawg.id });
    expect(chats).toMatchObject([{ id: sessionId, title: "Hi", mode: "acceptEdits" }]);
    expect((await one.client.request("session.list", { includeArchived: true })).sessions).toEqual(
      [],
    );
    for (const { problems } of [one, two]) expect(problems).toEqual([]);
  });

  it("have a session's commands, less those that are a project's", async () => {
    const { client } = await s.connect();
    const { dawg } = await client.request("dawg.create", REX);
    const main = await client.request("dawg.openChat", { dawgId: dawg.id });
    const names = main.commands.map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(["clear", "compact", "memory", "resume", "mode"]));
    for (const name of ["init", "output-style", "statusline"]) expect(names).not.toContain(name);
    // No word of them calls the dawg one. `/agents` and `/workflows` are about its helpers.
    for (const { name, description } of main.commands) {
      if (name === "agents" || name === "workflows") continue;
      expect(description, name).not.toMatch(/\bagents?\b|\bbots?\b/i);
    }
    const run = (sessionId: string, name: string, args = "") =>
      client.request("session.command", { sessionId, name, args });
    const refused = await refusal(run(main.session.id, "init"));
    expect(refused).toMatchObject({
      code: ErrorCodes.InvalidParams,
      message: expect.stringContaining("/init is for coding sessions"),
    });

    const cleared = await run(main.session.id, "clear", "First things");
    const next = cleared.openedSession?.session;
    expect(next?.dawg).toEqual({ id: dawg.id, main: true });
    const listed = await run(next?.id ?? "", "resume");
    expect(listed.output).toContain("Other chats with Rex:");
    const back = await run(next?.id ?? "", "resume", "first");
    expect(back.openedSession?.session).toMatchObject({
      id: main.session.id,
      dawg: { id: dawg.id, main: false },
    });
    const none = await refusal(run(main.session.id, "resume", "batteries"));
    expect(none.message).toContain("Rex has no chat batteries");
    const { output } = await run(main.session.id, "memory");
    expect(output).toContain("MEMORY.md");
    expect(output).toContain("INSTRUCTIONS.md");
    expect((await refusal(run(main.session.id, "memory", "import"))).message).toContain(
      "coding sessions",
    );
  });

  it("refuse what cannot be, in words", async () => {
    const { client } = await s.connect();
    const { dawg } = await client.request("dawg.create", REX);
    const { session } = await client.request("dawg.openChat", { dawgId: dawg.id });
    const sessionId = session.id;
    expect(
      await refusal(client.request("session.setMode", { sessionId, mode: "bypassPermissions" })),
    ).toEqual({
      code: ErrorCodes.InvalidState,
      message: "Rex never works in bypassPermissions mode.",
    });
    const chat = { kind: "saved" as const, sessionId: "none" };
    expect(await refusal(client.request("dawg.openChat", { dawgId: dawg.id, chat }))).toEqual({
      code: ErrorCodes.SessionNotFound,
      message: "Rex has no chat none.",
    });
    // Milestone 19: /add-dir says how to give the folder, not that it is none.
    const folder = { sessionId, name: "add-dir", args: "/" };
    expect((await refusal(client.request("session.command", folder))).message).toBe(
      "A dawg gets a folder only as a grant, which you give with: dawg dawgs grant rex --folder <path> [--write]",
    );
    const gone = await refusal(client.request("dawg.chats", { dawgId: "d-00000000" }));
    expect(gone.message).toBe("There is no dawg with the id d-00000000.");
  });

  it("end with their dawg, in every window", async () => {
    const one = await s.connect();
    const two = await s.connect();
    const { dawg } = await one.client.request("dawg.create", REX);
    const { session } = await one.client.request("dawg.openChat", { dawgId: dawg.id });
    await two.client.request("session.resume", { sessionId: session.id });
    await two.client.request("dawg.delete", { dawgId: dawg.id });
    for (const { names, client } of [one, two]) {
      expect(names(session.id).at(-1)).toBe("session.deleted");
      const error = await refusal(client.request("session.resume", { sessionId: session.id }));
      expect(error.code).toBe(ErrorCodes.SessionNotFound);
    }
    expect((await one.client.request("dawg.list", {})).dawgs).toEqual([]);
  });
});
