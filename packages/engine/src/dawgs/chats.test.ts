/**
 * Phase 6, milestone 2: a chat with a dawg, whole, against the scripted model: it keeps its home
 * and its memory, comes back after a restart with the same bytes, and carries what it learned to
 * the next chat and to no other dawg.
 */
import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { type ScriptReply, text, toolCall } from "@dawg/mock-model";
import type { PermissionMode } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createCompactor, createTokenEstimator } from "../context/index.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import {
  type Harness,
  type HarnessOptions,
  startHarness,
} from "../runtime/__fixtures__/harness.ts";
import type { Engine } from "../runtime/engine.ts";
import type { EngineOptions } from "../runtime/types.ts";
import { DAWG_CORE } from "./core.ts";

let h: Harness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const say = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const REX = { name: "Rex", role: "Researcher", description: "Finds and reads sources." };
const MAIN = { kind: "main" } as const;

/** As the command line builds an engine: the real prompt and compaction. */
const real = (): Partial<EngineOptions> => {
  const estimator = createTokenEstimator();
  return {
    assembler: createPromptAssembler(),
    estimator,
    compactor: createCompactor({ estimator }),
    autoMemory: true,
    subagents: true,
    capabilities: { permissionPrompts: false },
  };
};

async function start(
  script: ScriptReply[] = [],
  options: Omit<HarnessOptions, "script"> = {},
): Promise<Harness> {
  h = await startHarness({
    ...options,
    mock: { contextWindow: 100_000, ...options.mock },
    script,
    engine: { ...real(), ...options.engine },
  });
  return h;
}

interface Body {
  messages: { role: string; content: unknown }[];
  tools: unknown[];
}
const bodies = () =>
  h.mock.chatRequests.filter((r) => r.lane === "main").map((r) => r.body as unknown as Body);
const start_ = (body: Body | undefined) => JSON.stringify([body?.messages[0], body?.tools]);
const system = (body: Body | undefined) => String(body?.messages[0]?.content);
const make = async (name = "Rex", engine: Engine = h.engine) =>
  (await engine.dawgs.store.create({ ...REX, name })).record.id;
const inDawg = (id: string, ...rest: string[]) => path.join(h.storeRoot, "dawgs", id, ...rest);

describe("a chat with a dawg", () => {
  it("keeps its home and memory, and is back after a restart with the same bytes", async () => {
    await start();
    const id = await make();
    await h.engine.dawgs.store.setInstructions(id, "Answer in French.");
    await writeFile(path.join(h.storeRoot, "dawgs", "ABOUT.md"), "I am Ada. I hate jargon.\n");
    const chat = await h.engine.chats.open(id, MAIN);
    const index = inDawg(id, "memory", "MEMORY.md");
    h.mock.addReplies(
      toolCall("Write", { file_path: "notes.md", content: "Batteries.\n" }),
      toolCall("Write", { file_path: index, content: "- Ada likes short answers\n" }),
      toolCall("Read", { file_path: index }),
      text("Noted."),
      text("Encore."),
    );
    await h.engine.dawgs.store.update(id, { mode: "acceptEdits" });
    await chat.run(say("Remember that I like short answers"));
    expect(await readFile(inDawg(id, "home", "notes.md"), "utf8")).toBe("Batteries.\n");
    expect(await readFile(index, "utf8")).toContain("short answers");
    await chat.run(say("Go on"));

    const first = bodies()[0];
    expect(system(first).startsWith(DAWG_CORE)).toBe(true);
    for (const own of ["You are Rex (@rex)", "Answer in French.", "I am Ada.", chat.cwd]) {
      expect(system(first)).toContain(own);
    }
    const before = JSON.stringify(chat.requestMessages());
    await h.engine.close();

    const again = h.newEngine();
    // Meanwhile the person changed what the prompt is made from.
    await again.dawgs.store.setInstructions(id, "Answer in German.");
    await again.dawgs.store.update(id, { tools: ["Read", "Write", "Edit"], role: "Writer" });
    const back = await again.chats.open(id, MAIN);
    expect(back.id).toBe(chat.id);
    expect(back.summary()).toMatchObject({ dawg: { id, main: true }, cwd: inDawg(id, "home") });
    expect(JSON.stringify(back.requestMessages())).toBe(before);
    h.mock.addReplies(text("Bonjour."));
    await back.run(say("Are you there?"));
    const all = bodies();
    expect(all).toHaveLength(6);
    for (const body of all) expect(start_(body)).toBe(start_(first));
    // Each request goes on from the one before, across the restart too.
    for (let i = 1; i < all.length; i += 1) {
      const earlier = all[i - 1]?.messages ?? [];
      expect(JSON.stringify(all[i]?.messages.slice(0, earlier.length))).toBe(
        JSON.stringify(earlier),
      );
    }
    // Its own writing was no news to it.
    expect(JSON.stringify(all.at(-1)?.messages)).not.toContain("changed outside");
    h.mock.assertDone();
  });

  it("carries a fact to the next chat, and to no other dawg", async () => {
    await start();
    const rex = await make("Rex");
    const scout = await make("Scout");
    const main = await h.engine.chats.open(rex, MAIN);
    const index = inDawg(rex, "memory", "MEMORY.md");
    h.mock.addReplies(
      toolCall("Write", { file_path: index, content: "- The launch is on 3 May\n" }),
      text("Noted."),
      text("3 May."),
      text("I do not know."),
      text("Yes."),
    );
    await main.run(say("The launch is on 3 May"));
    const next = await h.engine.chats.open(rex, { kind: "new" });
    expect(next.id).not.toBe(main.id);
    await next.run(say("When is it?"));
    const other = await h.engine.chats.open(scout, MAIN);
    await other.run(say("When is it?"));
    const [first, , inNext, inOther] = bodies();
    expect(system(first)).toContain("you have noted nothing yet");
    expect(system(inNext)).toContain("The launch is on 3 May");
    expect(system(inOther)).not.toContain("3 May");

    // A chat that is open already hears that its memory changed, once, and its start stays.
    await writeFile(index, "- The launch is on 4 May\n");
    h.mock.addReplies(text("Right."));
    await main.run(say("Any news?"));
    await main.run(say("And now?"));
    const last = JSON.stringify(bodies().at(-1)?.messages);
    expect(last.match(/changed outside this conversation/g)).toHaveLength(1);
    expect(start_(bodies().at(-1))).toBe(start_(first));
  });

  it("shares the start of its prompt with every dawg that has its tools", async () => {
    await start([text("Hi."), text("Hi."), text("Hi.")]);
    const rex = await make("Rex");
    const scout = await make("Scout");
    await h.engine.dawgs.store.setInstructions(scout, "Be quick.");
    const alone = (
      await h.engine.dawgs.store.create({ ...REX, name: "Max", tools: ["Read", "Grep"] })
    ).record.id;
    for (const id of [rex, scout, alone]) {
      await (await h.engine.chats.open(id, MAIN)).run(say("Hello"));
    }
    const [one, two, three] = bodies();
    expect(JSON.stringify(one?.tools)).toBe(JSON.stringify(two?.tools));
    const own = (body: Body | undefined) => system(body).indexOf("# Who you are");
    expect(own(one)).toBeGreaterThan(DAWG_CORE.length);
    expect(system(one).slice(0, own(one))).toBe(system(two).slice(0, own(two)));
    expect(three?.tools.map((t) => (t as { function: { name: string } }).function.name)).toEqual([
      "Read",
      "Write",
      "Edit",
      "Grep",
    ]);
  });
});
