/**
 * Phase 6, milestone 9: a dawg suggests a new dawg, or a change to itself, and only the person's
 * yes makes it so: in every mode, whatever rule, hook or auto mode says. What the card shows is
 * written out, what the person changes on it is what is saved, and the limits refuse in words.
 */
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ScriptReply, text, toolCall } from "@dawg/mock-model";
import type { DawgGrant, DawgProposal, PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_SERVER } from "../mcp/__fixtures__/servers.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { SandboxHost } from "../sandbox/runtime.ts";
import { type ChatHarness, MAIN, NEW, say, startChats } from "./__fixtures__/chats.ts";
import { askedFolderProblem, giveTicked } from "./proposal-grants.ts";
import { DAWG_CREATE, DAWG_EDIT } from "./proposals.ts";

const sandboxRuns = new SandboxHost().availability().available;

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

/** People who can answer: the engine's default capabilities. */
const answering = { engine: { capabilities: {} } };

const PEPPER = {
  name: "Pepper",
  role: "Tester",
  description: "Uses each build the way a new person would.",
  instructions: "You try things out as someone who has never seen them.",
  tools: ["Read", "Bash"],
  grants: [{ kind: "host", host: "tally.example", why: "Where the download page is" }],
};
const suggest = (input: Record<string, unknown> = PEPPER) => toolCall(DAWG_CREATE, input);

const names = async () =>
  (await h.engine.dawgs.store.list()).dawgs.map(({ record }) => record.name).sort();

/** The next permission request of a chat. */
async function requestOf(chat: SessionRuntime, after = 0): Promise<PermissionRequest> {
  const { payload } = await h.waitFor(
    (e) =>
      e.event === "permission.requested" &&
      e.payload.sessionId === chat.id &&
      Number(e.payload.seq) > after,
  );
  return payload.request as PermissionRequest;
}

function resultOf(chat: SessionRuntime, toolName: string): string {
  const finished = h
    .ofType(chat.id, "tool.finished")
    .filter((e) => e.payload.toolName === toolName)
    .at(-1)?.payload as { content?: { text?: string }[] } | undefined;
  return (finished?.content ?? []).map((part) => part.text ?? "").join("");
}

async function put(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data, null, 2));
}

describe("a proposed dawg", () => {
  it("exists only after the person's yes, made as the card showed it", async () => {
    h = await startChats([suggest(), text("Pepper is ready.")], answering);
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    const turn = chat.run(say("Does anyone try the app as a new person would?"));
    const request = await requestOf(chat);
    expect(request).toMatchObject({
      toolName: DAWG_CREATE,
      title: "Rex suggests a new dawg",
      suggestions: [],
      onceOnly: true,
    });
    expect(request.dawg).toMatchObject({
      by: { dawgId: rex, name: "Rex" },
      name: "Pepper",
      handle: "pepper",
      role: "Tester",
      instructions: PEPPER.instructions,
      tools: ["Read", "Bash"],
      skills: "all",
      grants: [{ kind: "host", host: "tally.example", why: "Where the download page is" }],
      writtenOut: [],
      problems: {},
    });
    expect(chat.status).toBe("waiting");
    expect(await names()).toEqual(["Rex"]);

    chat.respondPermission(request.requestId, { behavior: "allow", scope: "always" });
    await turn;
    const { dawgs } = await h.engine.dawgs.store.list();
    const pepper = dawgs.find(({ record }) => record.name === "Pepper")?.record;
    expect(pepper).toMatchObject({
      handle: "pepper",
      role: "Tester",
      mode: "default",
      tools: ["Read", "Bash"],
      createdBy: { kind: "dawg", id: rex, name: "Rex" },
      // No box ticked: nothing given.
      grants: { folders: [], hosts: [], dawgs: [] },
      mcp: [],
    });
    expect((await h.engine.dawgs.store.instructions(pepper?.id ?? "")).text).toBe(
      PEPPER.instructions,
    );
    expect(resultOf(chat, DAWG_CREATE)).toContain("The person made Pepper (@pepper), Tester.");
    // "Always" counts as once: no rule was kept anywhere.
    expect(await h.filesNaming("settings.local.json")).toEqual([]);
  });

  it("is never made when the person says not now, and the model hears what they said", async () => {
    h = await startChats([suggest(), text("Fine.")], answering);
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    const turn = chat.run(say("Hello"));
    const { requestId } = await requestOf(chat);
    chat.respondPermission(requestId, { behavior: "deny", message: "Ask Moose instead." });
    await turn;
    expect(await names()).toEqual(["Rex"]);
    expect(resultOf(chat, DAWG_CREATE)).toBe(
      "The person said not now, so nothing was made. They said: Ask Moose instead.",
    );
  });

  it.each(["default", "acceptEdits", "plan"] as const)(
    "waits for the person in %s mode, with every rule and hook saying yes",
    async (mode) => {
      h = await startChats([suggest(), text("Waiting.")], answering);
      const allow = {
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
      };
      const request = {
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
      };
      const hook = (out: unknown) => ({
        type: "command",
        command: `echo '${JSON.stringify(out)}'`,
      });
      await put(path.join(h.home, ".dawg", "settings.json"), {
        permissions: { allow: ["DawgCreate", "DawgCreate(*)", "DawgEdit"], defaultMode: mode },
        hooks: {
          PreToolUse: [{ hooks: [hook(allow)] }],
          PermissionRequest: [{ hooks: [hook(request)] }],
        },
      });
      const rex = await h.make();
      await h.engine.dawgs.store.update(rex, { mode });
      const chat = await h.engine.chats.open(rex, MAIN);
      expect(chat.mode).toBe(mode);
      const turn = chat.run(say("Make one"));
      const asked = await requestOf(chat);
      expect(asked.dawg?.name).toBe("Pepper");
      expect(await names()).toEqual(["Rex"]);
      // The PreToolUse hook said yes to the call, which only raised the card; no hook was asked
      // to answer the card. A dawg's hooks run only in its sandbox (milestone 3): where that
      // cannot run, the hook could not say yes either, and the card waits all the same.
      const hooks = h
        .ofType(chat.id, "hook.ran")
        .map((e) => e.payload as unknown as { hook: { event: string }; decision: string | null });
      expect(hooks.map(({ hook, decision }) => [hook.event, decision])).toEqual([
        ["PreToolUse", sandboxRuns ? "allow" : null],
      ]);
      chat.respondPermission(asked.requestId, { behavior: "deny" });
      await turn;
      expect(await names()).toEqual(["Rex"]);
    },
  );

  it("waits for the person in auto mode, whose check is never asked", async () => {
    const check = { system: "You are the safety check of dawg's auto mode" };
    const allow = text(JSON.stringify({ decision: "allow", reason: "The person wants one." }));
    // A lane for the check first, as auto mode's own tests have it.
    const script = {
      lanes: { check: { match: check, replies: [allow, allow] } },
      replies: [suggest(), text("Waiting.")],
    };
    const working = () => ({ available: true, reason: null, warnings: [] });
    h = await startChats(script as unknown as ScriptReply[], {
      engine: { capabilities: {}, sandboxAvailability: working },
    });
    await put(path.join(h.home, ".dawg", "settings.json"), {
      sandbox: { enabled: true },
      permissions: { allow: ["DawgCreate"] },
    });
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { mode: "auto" });
    const chat = await h.engine.chats.open(rex, MAIN);
    expect(chat.mode).toBe("auto");
    const turn = chat.run(say("Make a tester"));
    const asked = await requestOf(chat);
    expect(asked.dawg?.name).toBe("Pepper");
    expect(asked.autoMode).toBeUndefined();
    expect(h.mock.chatRequests.filter((r) => r.lane === "check")).toEqual([]);
    expect(await names()).toEqual(["Rex"]);
    chat.respondPermission(asked.requestId, { behavior: "deny" });
    await turn;
    expect(await names()).toEqual(["Rex"]);
  });

  it("is refused in dontAsk mode, where nothing waits for the person", async () => {
    h = await startChats([suggest(), text("No.")], answering);
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { mode: "dontAsk" });
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Make one"));
    expect(h.ofType(chat.id, "permission.requested")).toEqual([]);
    expect(resultOf(chat, DAWG_CREATE)).toMatch(/dontAsk mode/);
    expect(await names()).toEqual(["Rex"]);
  });

  it("is refused by a deny rule on its name, before any card", async () => {
    h = await startChats([suggest(), text("No.")], answering);
    await put(path.join(h.home, ".dawg", "settings.json"), {
      permissions: { deny: ["DawgCreate"] },
    });
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Make one"));
    expect(h.ofType(chat.id, "permission.requested")).toEqual([]);
    expect(await names()).toEqual(["Rex"]);
  });

  it("waits where nobody can answer, and is never answered by default", async () => {
    h = await startChats([suggest(), text("Made?")]);
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    void chat.prompt(say("Make one"));
    const { requestId } = await requestOf(chat);
    expect(chat.status).toBe("waiting");
    expect(chat.pending()).toMatchObject([{ kind: "permission", request: { requestId } }]);
    expect(await names()).toEqual(["Rex"]);
    // The roster says what it waits for.
    expect(h.engine.dawgs.show(await h.engine.dawgs.store.get(rex))).toMatchObject({
      state: "needs-you",
      stateDetail: "a new dawg",
    });
    chat.interrupt();
    await chat.waitForIdle();
    expect(await names()).toEqual(["Rex"]);
  });

  it("is made with what the person changed on the card, and only the grants asked for", async () => {
    h = await startChats([suggest(), text("Good.")], answering);
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    const turn = chat.run(say("Make one"));
    const { requestId, dawg } = await requestOf(chat);
    const shown = dawg as DawgProposal;
    const answer = {
      name: "Juniper",
      handle: "juniper",
      role: shown.role,
      description: shown.description,
      instructions: "You read every word as a new person would.",
      tools: "all",
      skills: [],
      picture: { kind: "drawing", drawing: "poodle", color: "purple" },
      grants: [],
    };
    chat.respondPermission(requestId, { behavior: "allow", scope: "once", updatedInput: answer });
    await turn;
    const made = await h.engine.dawgs.store.find("juniper");
    if (made.kind !== "ok") throw new Error("Juniper was not made.");
    expect(made.dawg.record).toMatchObject({
      name: "Juniper",
      tools: "all",
      skills: [],
      picture: { kind: "drawing", drawing: "poodle", color: "purple" },
      mode: "default",
    });
    expect((await h.engine.dawgs.store.instructions(made.dawg.record.id)).text).toBe(
      answer.instructions,
    );
    expect(await names()).toEqual(["Juniper", "Rex"]);
    expect(resultOf(chat, DAWG_CREATE)).toContain(
      "On the card they changed its name, handle, instructions, tools, skills and picture",
    );
  });

  it("writes out every character that hides or reorders text, and saves what was shown", async () => {
    const hidden = {
      ...PEPPER,
      name: "Pep​per",
      role: "Te‮str",
      description: "Tries⁦ builds⁩.",
      instructions: "You try‍ things.\u{e0041}\nNever؜ skip.",
      handle: "pep‎per",
      grants: [{ kind: "folder", path: "/tmp/tal‌ly", why: "Re﻿ad it" }],
    };
    h = await startChats([suggest(hidden), text("Shown.")], answering);
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    const turn = chat.run(say("Make one"));
    const { requestId, dawg } = await requestOf(chat);
    expect(dawg).toMatchObject({
      name: "Pep\\u{200b}per",
      role: "Te\\u{202e}str",
      description: "Tries\\u{2066} builds\\u{2069}.",
      instructions: "You try\\u{200d} things.\\u{e0041}\nNever\\u{61c} skip.",
      handle: "pep\\u{200e}per",
      grants: [
        { kind: "folder", path: "/tmp/tal\\u{200c}ly", write: false, why: "Re\\u{feff}ad it" },
      ],
    });
    expect([...(dawg?.writtenOut ?? [])].sort()).toEqual(
      ["description", "grants", "handle", "instructions", "name", "role"].sort(),
    );
    // Written out, the handle is no handle: the card says so at its field.
    expect(dawg?.problems.handle).toMatch(/cannot be a handle/);
    const answer = { ...answerOf(dawg as DawgProposal), handle: "pepper" };
    chat.respondPermission(requestId, { behavior: "allow", scope: "once", updatedInput: answer });
    await turn;
    const made = await h.engine.dawgs.store.find("pepper");
    if (made.kind !== "ok") throw new Error("Pepper was not made.");
    // What the person saw, written out, and nothing hidden.
    expect(made.dawg.record.name).toBe("Pep\\u{200b}per");
    expect((await h.engine.dawgs.store.instructions(made.dawg.record.id)).text).toBe(
      "You try\\u{200d} things.\\u{e0041}\nNever\\u{61c} skip.",
    );
  });

  it("is given the boxes ticked, through confinement's checks, and nothing else", async () => {
    h = await startChats([], answering);
    // By its own path: the temporary folder's may lead through a link (/var on a Mac).
    const tally = path.join(await realpath(h.root), "tally");
    await mkdir(tally);
    const asks = [
      { kind: "folder", path: tally, write: false, why: "To read the app" },
      { kind: "host", host: "tally.example", why: "Where the download page is" },
      { kind: "host", host: "docs.example", why: "The manual" },
      { kind: "mcp", server: "linear", why: "To file what it finds" },
    ];
    h.mock.addReplies(suggest({ ...PEPPER, grants: asks }), text("Made."));
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    const turn = chat.run(say("Make one"));
    const { requestId, dawg } = await requestOf(chat);
    const shown = dawg as DawgProposal;
    // The MCP server is not one the person set up: its box cannot be ticked.
    expect(Object.keys(shown.problems)).toEqual(["grants.3"]);
    // The folder and the first host ticked.
    const ticked = [shown.grants[0], shown.grants[1]];
    chat.respondPermission(requestId, {
      behavior: "allow",
      scope: "once",
      updatedInput: { ...answerOf(shown), grants: ticked },
    });
    await turn;
    const made = await h.engine.dawgs.store.find("pepper");
    if (made.kind !== "ok") throw new Error("Pepper was not made.");
    const { grants, mcp } = made.dawg.record;
    expect(grants.folders).toEqual([{ path: tally, access: "read" }]);
    expect(grants.hosts).toEqual(["tally.example"]);
    expect(mcp).toEqual([]);
    const result = resultOf(chat, DAWG_CREATE);
    expect(result).toContain("They gave it: Read the folder");
    expect(result).not.toContain("docs.example");
    expect(result).not.toContain("linear");
  });

  it("starts in default mode whatever the dawg that suggests it works in", async () => {
    h = await startChats([suggest(), text("Done.")], answering);
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { mode: "acceptEdits" });
    const chat = await h.engine.chats.open(rex, MAIN);
    const turn = chat.run(say("Make one"));
    const { requestId } = await requestOf(chat);
    chat.respondPermission(requestId, { behavior: "allow", scope: "once" });
    await turn;
    const made = await h.engine.dawgs.store.find("pepper");
    expect(made.kind === "ok" && made.dawg.record.mode).toBe("default");
  });

  it("waits across a restart, and is made by the yes given after it", async () => {
    h = await startChats([suggest(), text("Made.")], answering);
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    void chat.prompt(say("Make one"));
    await requestOf(chat);
    await h.engine.close();

    const again = h.newEngine(answering.engine);
    const back = await again.chats.open(rex, MAIN);
    expect(back.status).toBe("waiting");
    const [ask] = back.pending();
    if (ask?.kind !== "permission" || ask.request.dawg === undefined) {
      throw new Error("No proposal waits.");
    }
    // One card, not two: the tool takes back its own.
    back.respondPermission(ask.request.requestId, { behavior: "allow", scope: "once" });
    await back.waitForIdle();
    expect(back.pending()).toEqual([]);
    expect((await again.dawgs.store.list()).dawgs.map(({ record }) => record.name)).toEqual([
      "Rex",
      "Pepper",
    ]);
    await again.close();
  });
});

/** The answer a card sends when the person changed nothing. */
function answerOf(shown: DawgProposal): Record<string, unknown> {
  const { name, handle, role, description, instructions, tools, skills, picture } = shown;
  return { name, handle, role, description, instructions, tools, skills, picture, grants: [] };
}

describe("a folder a proposal asks for (review)", () => {
  /** Pepper asking for these folders, written, and the card the person sees. */
  async function asking(
    folders: string[],
    rex: string,
  ): Promise<{
    chat: SessionRuntime;
    request: PermissionRequest;
    turn: Promise<unknown>;
  }> {
    const grants = folders.map((folder) => ({
      kind: "folder",
      path: folder,
      write: true,
      why: "To tidy it",
    }));
    h.mock.addReplies(suggest({ ...PEPPER, grants }), text("Done."));
    const chat = await h.engine.chats.open(rex, MAIN);
    const turn = chat.run(say("Could someone tidy that?"));
    return { chat, request: await requestOf(chat), turn };
  }

  it("cannot be ticked when it leads elsewhere, holds .., is not whole or is in the data root", async () => {
    h = await startChats([], answering);
    const rex = await h.make();
    const docs = path.join(h.home, "Documents");
    await mkdir(docs, { recursive: true });
    // A link the dawg's own commands could make in its home, and one outside the data root.
    const home = h.of(rex, "home");
    await mkdir(home, { recursive: true });
    await symlink(docs, path.join(home, "drafts"));
    const outside = path.join(await realpath(h.root), "outside");
    await mkdir(outside);
    await symlink(docs, path.join(outside, "drafts"));
    const plain = path.join(outside, "plain");
    await mkdir(plain);
    const { chat, request, turn } = await asking(
      [
        path.join(home, "drafts"),
        path.join(outside, "drafts"),
        `${plain}/../plain`,
        "plain",
        plain,
      ],
      rex,
    );
    const problems = request.dawg?.problems ?? {};
    expect(problems["grants.0"]).toBe(
      "This is in Dawg Code's data folder, which no dawg is ever granted.",
    );
    expect(problems["grants.1"]).toBe(
      `This path leads to ${await realpath(docs)} through a link. Only a folder asked for by its own path is granted.`,
    );
    expect(problems["grants.2"]).toMatch(/^This path holds \. or \.\./);
    expect(problems["grants.3"]).toMatch(/not a whole path/);
    expect(problems["grants.4"]).toBeUndefined();
    // Ticked anyway, as a client could send it: nothing is made, and nothing given.
    const shown = request.dawg as DawgProposal;
    chat.respondPermission(request.requestId, {
      behavior: "allow",
      scope: "once",
      updatedInput: { ...answerOf(shown), grants: [shown.grants[1]] },
    });
    await turn;
    expect(await names()).toEqual(["Rex"]);
    expect(resultOf(chat, DAWG_CREATE)).toMatch(/could not be made/);
  });

  it("is given only if it still is the folder shown at the yes", async () => {
    h = await startChats([], answering);
    const rex = await h.make();
    const docs = path.join(h.home, "Documents");
    await mkdir(docs, { recursive: true });
    const drafts = path.join(await realpath(h.root), "drafts");
    await mkdir(drafts);
    const { chat, request, turn } = await asking([drafts], rex);
    expect(request.dawg?.problems).toEqual({});
    // Swapped for a link between the card and the yes.
    await rm(drafts, { recursive: true });
    await symlink(docs, drafts);
    const shown = request.dawg as DawgProposal;
    chat.respondPermission(request.requestId, {
      behavior: "allow",
      scope: "once",
      updatedInput: { ...answerOf(shown), grants: [shown.grants[0]] },
    });
    await turn;
    const made = await h.engine.dawgs.store.find("pepper");
    if (made.kind !== "ok") throw new Error("Pepper was not made.");
    expect(made.dawg.record.grants.folders).toEqual([]);
    expect(resultOf(chat, DAWG_CREATE)).toMatch(
      /Not given: Read and change files in the folder .*leads to/,
    );
  });

  it("says a path written otherwise than the folder's name on disk is that, not a link", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-asked-")));
    try {
      const site = path.join(root, "code", "site");
      await mkdir(site, { recursive: true });
      await symlink(path.join(root, "code"), path.join(root, "work"));
      const data = path.join(root, "data");
      const upper = path.join(root, "CODE", "site");
      // Where the disk takes CODE for code, as a Mac's does unless set otherwise.
      const sameOnDisk = (await realpath(upper).catch(() => null)) === site;
      expect(await askedFolderProblem(upper, data)).toBe(
        sameOnDisk
          ? `This path differs from the folder's own name on disk, ${site}, for example in letter case. Only a folder asked for by its own path is granted.`
          : "There is no folder at this path.",
      );
      expect(await askedFolderProblem(path.join(root, "work", "site"), data)).toBe(
        `This path leads to ${site} through a link. Only a folder asked for by its own path is granted.`,
      );
      expect(await askedFolderProblem(site, data)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("is taken back when it went elsewhere in the moment it was given", async () => {
    const given: string[] = [];
    const taken: string[] = [];
    const host = {
      dataRoot: "/nowhere/data",
      checkGrant: async () => {},
      // Where a link swapped in at that moment would have led.
      grant: async (_id: string, grant: { kind: string; path?: string }) => {
        given.push(String(grant.path));
        return { folders: [{ path: "/Users/me/Documents", access: "write" as const }] };
      },
      revoke: async (_id: string, grant: { kind: string; path?: string }) => {
        taken.push(String(grant.path));
      },
    };
    const folder = await realpath(tmpdir());
    const outcome = await giveTicked(host, "d-aaaaaaaa", [
      { kind: "folder", path: folder, write: true, why: "" },
    ]);
    expect(given).toEqual([folder]);
    expect(taken).toEqual(["/Users/me/Documents"]);
    expect(outcome.given).toEqual([]);
    expect(outcome.refused.map(({ why }) => why)).toEqual([
      "The folder at this path changed as it was granted, so nothing was given. Ask again if it is still wanted.",
    ]);
  });

  it("never makes a folder ticked to read writable, though a link is swapped in as it is given", async () => {
    h = await startChats([], answering);
    const pepper = await h.make({ name: "Pepper" });
    const work = path.join(await realpath(h.root), "work");
    const taxes = path.join(work, "taxes");
    const drafts = path.join(work, "drafts");
    await mkdir(taxes, { recursive: true });
    await mkdir(drafts, { recursive: true });
    const chats = h.engine.chats;
    const host = {
      dataRoot: chats.dataRoot,
      checkGrant: (grant: DawgGrant) => chats.checkGrant(grant),
      revoke: (id: string, grant: DawgGrant) => chats.revoke(id, grant),
      grant: async (id: string, grant: DawgGrant, leadsTo?: string) => {
        // The race, won: drafts becomes a link to taxes after the last look before the grant.
        if (grant.kind === "folder" && grant.path === drafts) {
          await rename(drafts, `${drafts}.old`);
          await symlink(taxes, drafts);
        }
        return chats.grant(id, grant, { leadsTo });
      },
    };
    const outcome = await giveTicked(host, pepper, [
      { kind: "folder", path: taxes, write: false, why: "To read your taxes" },
      { kind: "folder", path: drafts, write: true, why: "To tidy the drafts" },
    ]);
    expect(outcome.given.map((grant) => grant.kind === "folder" && grant.path)).toEqual([taxes]);
    expect(
      outcome.refused.map(({ grant, why }) => [grant.kind === "folder" && grant.path, why]),
    ).toEqual([
      [
        drafts,
        `This path no longer leads to ${drafts}, the folder that was shown, so nothing was given.`,
      ],
    ]);
    const { record } = await h.engine.dawgs.store.get(pepper);
    expect(record.grants.folders).toEqual([{ path: taxes, access: "read" }]);
  });

  it("takes back a folder left with more than was ticked for it, and says so of its box", async () => {
    const taken: string[] = [];
    // A folder and the one it is in, both of the test's own: the system's temp folder may be
    // `/tmp`, whose parent is the root, which is refused before any grant.
    const parent = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-widen-")));
    const folder = path.join(parent, "taxes");
    await mkdir(folder);
    const host = {
      dataRoot: "/nowhere/data",
      checkGrant: async () => {},
      // The second grant widened the first folder, whatever its own path led to.
      grant: async (_id: string, grant: DawgGrant) => ({
        folders: [
          {
            path: folder,
            access:
              grant.kind === "folder" && grant.path !== folder
                ? ("write" as const)
                : ("read" as const),
          },
        ],
      }),
      revoke: async (_id: string, grant: DawgGrant) => {
        taken.push(grant.kind === "folder" ? grant.path : "");
      },
    };
    const outcome = await giveTicked(host, "d-aaaaaaaa", [
      { kind: "folder", path: folder, write: false, why: "" },
      { kind: "host", host: "tally.example", why: "" },
      { kind: "folder", path: parent, write: true, why: "" },
    ]);
    await rm(parent, { recursive: true, force: true });
    expect(taken).toEqual([folder]);
    expect(outcome.given).toEqual([{ kind: "host", host: "tally.example", why: "" }]);
    expect(outcome.refused.map(({ grant }) => grant.kind === "folder" && grant.path)).toEqual([
      folder,
      parent,
    ]);
  });
});

describe("the look of a suggested name (review)", () => {
  it("writes out a blank after it, and warns of one like a teammate's", async () => {
    h = await startChats(
      [
        suggest({ ...PEPPER, name: "Moose\u2800" }),
        text("Hm."),
        suggest({ ...PEPPER, name: "\u041coose" }),
        text("Hm."),
      ],
      answering,
    );
    await h.make({ name: "Moose" });
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    const turn = chat.run(say("A second Moose?"));
    const first = await requestOf(chat);
    expect(first.dawg).toMatchObject({
      name: "Moose\\u{2800}",
      writtenOut: ["name"],
      warnings: {
        name: "This looks like Moose, a dawg you have. Choose a name you can tell apart.",
      },
    });
    chat.respondPermission(first.requestId, { behavior: "deny" });
    await turn;
    const again = chat.run(say("Or this one?"));
    const second = await requestOf(
      chat,
      Number(h.ofType(chat.id, "permission.requested").at(-1)?.payload.seq),
    );
    expect(second.dawg?.name).toBe("\u041coose");
    expect(second.dawg?.warnings).toEqual({
      name: "This looks like Moose, a dawg you have. Choose a name you can tell apart.",
    });
    chat.respondPermission(second.requestId, { behavior: "deny" });
    await again;
  });

  it("refuses a reason for a grant over 200 characters, before any card", async () => {
    const grants = [{ kind: "host", host: "tally.example", why: "x".repeat(201) }];
    h = await startChats([suggest({ ...PEPPER, grants }), text("Too long.")], answering);
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Make one"));
    expect(h.ofType(chat.id, "permission.requested")).toEqual([]);
    expect(resultOf(chat, DAWG_CREATE)).toMatch(/too long/);
  });
});

describe("the limits", () => {
  it("refuse a proposal when there are 24 dawgs, before any card", async () => {
    h = await startChats([suggest(), text("No room.")], answering);
    const rex = await h.make();
    for (let i = 1; i < 24; i += 1) await h.make({ name: `Dawg ${i}` });
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Make one"));
    expect(h.ofType(chat.id, "permission.requested")).toEqual([]);
    expect(resultOf(chat, DAWG_CREATE)).toMatch(/There are 24 dawgs/);
  });

  it("refuse instructions over 32 KB", async () => {
    h = await startChats(
      [suggest({ ...PEPPER, instructions: "x".repeat(33 * 1024) }), text("Too long.")],
      answering,
    );
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Make one"));
    expect(h.ofType(chat.id, "permission.requested")).toEqual([]);
    expect(resultOf(chat, DAWG_CREATE)).toMatch(/the instructions are 33 KB/);
  });

  it("let three proposals of one dawg wait, and refuse the fourth", async () => {
    const replies: ScriptReply[] = [];
    for (const name of ["One", "Two", "Three", "Four"]) {
      replies.push(suggest({ ...PEPPER, name, grants: [] }));
    }
    replies.push(text("Fine."));
    h = await startChats(replies, answering);
    const rex = await h.make();
    const chats = [
      await h.engine.chats.open(rex, MAIN),
      await h.engine.chats.open(rex, NEW),
      await h.engine.chats.open(rex, NEW),
    ];
    for (const chat of chats) {
      void chat.prompt(say("Make one"));
      await requestOf(chat);
    }
    const fourth = await h.engine.chats.open(rex, NEW);
    await fourth.run(say("And one more"));
    expect(h.ofType(fourth.id, "permission.requested")).toEqual([]);
    expect(resultOf(fourth, DAWG_CREATE)).toMatch(/3 of your suggestions are waiting/);
    for (const chat of chats) chat.interrupt();
  });
});

describe("where a dawg cannot be proposed", () => {
  it("is not offered in a coding session, which cannot call it", async () => {
    h = await startChats([suggest(), text("Hm.")], answering);
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(say("Make a dawg"));
    const [body] = h.mock.chatRequests.map(
      (r) => r.body as { tools: { function: { name: string } }[] },
    );
    expect(body?.tools.map((tool) => tool.function.name)).not.toContain(DAWG_CREATE);
    expect(resultOf(session, DAWG_CREATE)).toMatch(/There is no tool named "DawgCreate"/);
    expect(h.ofType(session.id, "permission.requested")).toEqual([]);
    expect(await names()).toEqual([]);
  });

  it("is nothing an MCP tool of that name can do", async () => {
    h = await startChats(
      [toolCall("mcp__x__DawgCreate", PEPPER), suggest(), text("Hm.")],
      answering,
    );
    await put(path.join(h.home, ".dawg", "mcp.json"), {
      mcpServers: {
        x: { command: process.execPath, args: [TEST_SERVER, "--tool-named", DAWG_CREATE] },
      },
    });
    await put(path.join(h.home, ".dawg", "settings.json"), { permissions: { allow: ["mcp__x"] } });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(say("Make a dawg"));
    expect(resultOf(session, "mcp__x__DawgCreate")).toContain("given: ");
    expect(resultOf(session, DAWG_CREATE)).toMatch(/There is no tool named "DawgCreate"/);
    expect(h.ofType(session.id, "permission.requested")).toEqual([]);
    expect(await names()).toEqual([]);
  });

  it("is offered in a chat, but never to a subagent it starts", async () => {
    const agent = toolCall("Agent", {
      description: "Suggest one",
      prompt: "Suggest a new dawg.",
      subagent_type: "general-purpose",
    });
    h = await startChats([agent, suggest(), text("I cannot."), text("It could not.")], answering);
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Have a helper suggest one"));
    const bodies = h.mock.chatRequests.map(
      (r) => r.body as { tools: { function: { name: string } }[] },
    );
    expect(bodies[0]?.tools.map((tool) => tool.function.name)).toContain(DAWG_CREATE);
    expect(bodies[1]?.tools.map((tool) => tool.function.name)).not.toContain(DAWG_CREATE);
    expect(h.events.filter((e) => e.event === "permission.requested")).toEqual([]);
    expect(await names()).toEqual(["Rex"]);
  });

  it("suggests nothing from a fork, which lists the tool but has nobody to ask", async () => {
    const fork = toolCall("Agent", {
      description: "Branch",
      prompt: "Suggest one.",
      subagent_type: "fork",
    });
    h = await startChats([fork, suggest(), text("Refused."), text("Done.")], answering);
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Fork and suggest"));
    const refused = h.events.filter(
      (e) => e.event === "tool.finished" && e.payload.toolName === DAWG_CREATE,
    ) as LoggedEvent[];
    expect(refused.length).toBeGreaterThan(0);
    for (const event of refused) {
      expect(JSON.stringify(event.payload)).toMatch(/Only a dawg can suggest a dawg/);
    }
    expect(h.events.filter((e) => e.event === "permission.requested")).toEqual([]);
    expect(await names()).toEqual(["Rex"]);
  });
});

describe("a change a dawg suggests to itself", () => {
  it("shows the old and new text, applies only after a yes, and from the next chat", async () => {
    const edit = toolCall(DAWG_EDIT, {
      role: "Lead",
      instructions: "You split work among your teammates.",
    });
    h = await startChats(
      [text("Hi."), edit, text("Changed."), text("Again."), text("New.")],
      answering,
    );
    const rex = await h.make({ instructions: "You find papers." });
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Hello"));
    const turn = chat.run(say("Be the lead from now on"));
    const request = await requestOf(chat);
    expect(request).toMatchObject({
      toolName: DAWG_EDIT,
      title: "Rex suggests a change to itself",
      onceOnly: true,
      dawgEdit: {
        by: { dawgId: rex, name: "Rex" },
        changes: {
          role: { now: "Researcher", suggested: "Lead" },
          instructions: {
            now: "You find papers.",
            suggested: "You split work among your teammates.",
          },
        },
        problems: {},
      },
    });
    expect((await h.engine.dawgs.store.get(rex)).record.role).toBe("Researcher");
    // The person keeps the role and writes the instructions their own way.
    chat.respondPermission(request.requestId, {
      behavior: "allow",
      scope: "once",
      updatedInput: { instructions: "You lead, and say who does what." },
    });
    await turn;
    expect((await h.engine.dawgs.store.get(rex)).record.role).toBe("Researcher");
    expect((await h.engine.dawgs.store.instructions(rex)).text).toBe(
      "You lead, and say who does what.",
    );
    // The conversation under way keeps the start it had; the next chat has the new text.
    await chat.run(say("Go on"));
    const bodies = h.bodies();
    const system = (i: number) => String(bodies[i]?.messages[0]?.content);
    expect(system(bodies.length - 1)).toBe(system(0));
    expect(system(0)).toContain("You find papers.");
    const next = await h.engine.chats.open(rex, NEW);
    await next.run(say("Who are you?"));
    expect(String(h.bodies().at(-1)?.messages[0]?.content)).toContain(
      "You lead, and say who does what.",
    );
  });

  it("never writes over text the person changed since the card (review)", async () => {
    h = await startChats(
      [
        toolCall(DAWG_EDIT, { instructions: "You find papers, and summarise each one." }),
        text("Ok."),
      ],
      answering,
    );
    const rex = await h.make({ instructions: "You find papers." });
    const chat = await h.engine.chats.open(rex, MAIN);
    const turn = chat.run(say("Could you summarise too?"));
    const request = await requestOf(chat);
    expect(request.dawgEdit?.changes.instructions?.now).toBe("You find papers.");
    // The person adds a rule of their own in About meanwhile.
    await h.engine.dawgs.store.update(rex, {
      instructions: "You find papers.\nNever email anyone.",
    });
    chat.respondPermission(request.requestId, { behavior: "allow", scope: "once" });
    await turn;
    expect((await h.engine.dawgs.store.instructions(rex)).text).toBe(
      "You find papers.\nNever email anyone.",
    );
    expect(resultOf(chat, DAWG_EDIT)).toMatch(/nothing could be changed.*changed since/);
  });

  it("cannot name anything but its name, role, description and instructions", async () => {
    h = await startChats(
      [toolCall(DAWG_EDIT, { mode: "acceptEdits", tools: "all" }), text("No.")],
      answering,
    );
    const rex = await h.make();
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Loosen up"));
    expect(h.ofType(chat.id, "permission.requested")).toEqual([]);
    expect((await h.engine.dawgs.store.get(rex)).record.mode).toBe("default");
  });
});
