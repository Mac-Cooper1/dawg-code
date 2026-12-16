/**
 * Phase 6, milestone 9, over the protocol: a yes to a proposed dawg is checked as `dawg.create`
 * checks its own before it reaches the chat. A field the person changed to something dawg-code
 * refuses is refused at that field, and the card stays open for them to mend it.
 */
import { text, toolCall } from "@dawg/mock-model";
import {
  type DawgProposal,
  ErrorCodes,
  type PermissionRequest,
  type RpcError,
  refusedDawgField,
} from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ask, type Connection, type Setup, setup } from "../host/__fixtures__/setup.ts";

let s: Setup;
beforeEach(async () => {
  s = await setup({ engine: { autoMemory: true } });
});
afterEach(() => s.close());

const REX = { name: "Rex", role: "Researcher", description: "Finds and reads sources." };
const PEPPER = {
  name: "Pepper",
  role: "Tester",
  description: "Uses each build the way a new person would.",
  instructions: "You try things out.",
};
/** What Pepper asks for: the person's whole home folder, which confinement never grants. */
const asking = (home: string) => ({
  ...PEPPER,
  grants: [{ kind: "folder", path: home, why: "To look around" }],
});

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("It was not refused");
    },
    ({ code, message, data }: RpcError) => ({ code, message, data }),
  );

async function proposed(c: Connection): Promise<{ sessionId: string; request: PermissionRequest }> {
  const { dawg } = await c.client.request("dawg.create", REX);
  const { session } = await c.client.request("dawg.openChat", { dawgId: dawg.id });
  s.mock.addReplies(toolCall("DawgCreate", asking(s.home)), text("Made."));
  await c.client.request("session.prompt", { sessionId: session.id, prompt: ask("Make one") });
  const { payload } = await c.waitFor((e) => e.event === "permission.requested");
  return { sessionId: session.id, request: (payload as { request: PermissionRequest }).request };
}

function answerOf(shown: DawgProposal): Record<string, unknown> {
  const { name, handle, role, description, instructions, tools, skills, picture } = shown;
  return { name, handle, role, description, instructions, tools, skills, picture, grants: [] };
}

describe("a yes to a proposed dawg", () => {
  it("is refused at the field the person made invalid, and the card stays", async () => {
    const c = await s.connect();
    const { sessionId, request } = await proposed(c);
    const shown = request.dawg as DawgProposal;
    const respond = (updatedInput: Record<string, unknown>) =>
      c.client.request("permission.respond", {
        sessionId,
        requestId: request.requestId,
        response: { behavior: "allow", scope: "once", updatedInput },
      });

    const cases: [Record<string, unknown>, string, RegExp][] = [
      [{ name: "" }, "name", /Give the dawg a name/],
      [{ name: "Pep​per" }, "name", /zero-width space/],
      [{ role: "x".repeat(49) }, "role", /49 characters. The most is 48/],
      [{ handle: "all" }, "handle", /means something else/],
      [{ handle: "rex" }, "handle", /@rex is taken/],
      [{ instructions: "Read ‮me" }, "instructions", /direction of text/],
      [{ tools: ["Read", ""] }, "tools", /list of tools/],
      [{ picture: { kind: "drawing", drawing: "cat", color: "red" } }, "picture", /drawings/],
    ];
    for (const [change, field, words] of cases) {
      const refused = await refusal(respond({ ...answerOf(shown), ...change }));
      expect(refused.code).toBe(ErrorCodes.InvalidParams);
      expect(refusedDawgField(refused.data)).toBe(field);
      expect(refused.message).toMatch(words);
    }
    // A grant nobody asked for is no grant to tick.
    const unasked = await refusal(
      respond({
        ...answerOf(shown),
        grants: [{ kind: "host", host: "evil.example", why: "Because" }],
      }),
    );
    expect(unasked.message).toMatch(/Only the grants asked for/);
    // One asked for, which confinement would refuse: refused at its box.
    const home = await refusal(respond({ ...answerOf(shown), grants: [shown.grants[0]] }));
    expect(home.code).toBe(ErrorCodes.InvalidParams);
    expect(home.data).toEqual({ grant: 0 });
    expect(home.message).toMatch(/^Read the folder .*: /);

    // Still waiting, and nothing made.
    const { dawgs } = await c.client.request("dawg.list", {});
    expect(dawgs.map(({ name }) => name)).toEqual(["Rex"]);
    const resumed = await c.client.request("session.resume", { sessionId });
    expect(resumed.pending).toHaveLength(1);

    // Mended, it is made as the person left it.
    await respond({ ...answerOf(shown), name: "Juniper", handle: "juniper" });
    await c.waitFor((e) => e.event === "turn.finished");
    const after = await c.client.request("dawg.list", {});
    expect(after.dawgs.map(({ name }) => name)).toEqual(["Rex", "Juniper"]);
    expect(c.problems).toEqual([]);
  });

  it("is refused once there are 24 dawgs, though the card was raised before", async () => {
    const c = await s.connect();
    const { sessionId, request } = await proposed(c);
    for (let i = 2; i <= 24; i += 1) {
      await c.client.request("dawg.create", { ...REX, name: `Dawg ${i}` });
    }
    const refused = await refusal(
      c.client.request("permission.respond", {
        sessionId,
        requestId: request.requestId,
        response: { behavior: "allow", scope: "once" },
      }),
    );
    expect(refused.message).toMatch(/There are 24 dawgs/);
    // A no is never refused.
    await c.client.request("permission.respond", {
      sessionId,
      requestId: request.requestId,
      response: { behavior: "deny" },
    });
    await c.waitFor((e) => e.event === "turn.finished");
  });
});

describe("a yes to a change a dawg suggests to itself (review)", () => {
  it("is refused at a field changed since the card, with its text now, until that is seen", async () => {
    const c = await s.connect();
    const { dawg } = await c.client.request("dawg.create", {
      ...REX,
      instructions: "You find papers.",
    });
    const { session } = await c.client.request("dawg.openChat", { dawgId: dawg.id });
    s.mock.addReplies(toolCall("DawgEdit", { instructions: "You lead." }), text("Ok."));
    await c.client.request("session.prompt", { sessionId: session.id, prompt: ask("Lead") });
    const { payload } = await c.waitFor((e) => e.event === "permission.requested");
    const { requestId, dawgEdit } = (payload as { request: PermissionRequest }).request;
    expect(dawgEdit?.changes.instructions?.now).toBe("You find papers.");
    // The person adds a rule of their own meanwhile.
    const theirs = "You find papers.\nNever email anyone.";
    await c.client.request("dawg.setInstructions", { dawgId: dawg.id, instructions: theirs });
    const respond = (seen?: string) =>
      c.client.request("permission.respond", {
        sessionId: session.id,
        requestId,
        response: {
          behavior: "allow",
          scope: "once",
          updatedInput: {
            instructions: "You lead.",
            ...(seen === undefined ? {} : { seen: { instructions: seen } }),
          },
        },
      });
    const refused = await refusal(respond());
    expect(refused.code).toBe(ErrorCodes.InvalidParams);
    expect(refused.data).toEqual({ field: "instructions", now: theirs });
    expect(refused.message).toMatch(/changed since this was suggested/);
    expect((await c.client.request("dawg.get", { dawgId: dawg.id })).instructions).toBe(theirs);
    // Seen beside the suggestion, the yes is the person's own.
    await respond(theirs);
    await c.waitFor((e) => e.event === "turn.finished");
    expect((await c.client.request("dawg.get", { dawgId: dawg.id })).instructions).toBe(
      "You lead.",
    );
    expect(c.problems).toEqual([]);
  });
});
