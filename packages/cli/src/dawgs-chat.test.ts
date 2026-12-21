/**
 * Phase 6, milestone 2: `dawg dawgs chat`, through the real command against the scripted model: who
 * the person talks with, the same main chat the next time, what the dawg learned in the next chat,
 * and no way around its role from `--resume` or `--continue`.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DawgStore, SandboxHost } from "@dawg/engine";
import { type ScriptReply, text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { closeTerminals, terminal } from "./__fixtures__/terminal.ts";
import { EXIT } from "./exit-codes.ts";

const sandboxRuns = new SandboxHost().availability().available;

let h: Harness;
afterEach(async () => {
  await closeTerminals();
  await h?.close();
});

const REX = { name: "Rex", role: "Researcher", description: "Finds and reads sources." };
/** Titles have a lane of their own. */
const script = (...replies: ScriptReply[]) => ({
  replies,
  lanes: { title: { match: { hasTools: false }, replies: Array(6).fill(text("Batteries")) } },
});

async function start(...replies: ScriptReply[]) {
  h = await startHarness({ script: script(...replies), mock: { contextWindow: 100_000 } });
  const { record } = await new DawgStore({ dataRoot: h.dawgHome }).create(REX);
  const folder = path.join(h.dawgHome, "dawgs", record.id);
  const chat = (args: string[], stdin = "") =>
    h.run(["dawgs", "chat", ...args, "--endpoint", h.mock.baseUrl], { stdin });
  const chats = async () =>
    (await readdir(path.join(folder, "chats"))).filter((name) => name.endsWith(".jsonl"));
  return { id: record.id, folder, chat, chats };
}

const main = () => h.mock.chatRequests.filter((request) => request.lane === "main");
/** The system message of the main conversation's request `n`, from 0; -1 is the last. */
const system = (n: number) =>
  JSON.stringify(h.mock.messages(h.mock.chatRequests.indexOf(main().at(n) as never))[0]);

describe("dawg dawgs chat", () => {
  it("talks in the main chat, and goes on with it the next time", async () => {
    const { folder, chat, chats } = await start(text("Hello Ada."), text("You said hello."));
    const first = await chat(["rex"], "Hello\n");
    expect(first.code).toBe(EXIT.ok);
    expect(first.stdout).toContain("Hello Ada.");
    expect(first.stderr).toContain("Your main chat with Rex (@rex), Researcher.");
    expect(first.stderr).toContain("Mode: default.");

    const again = await chat(["@rex", "What", "did I say?"]);
    expect(again.stdout).toContain("You said hello.");
    const messages = JSON.stringify(main()[1]?.body);
    expect(messages).toContain("Hello Ada.");
    expect(messages).toContain("What did I say?");
    expect(await chats()).toHaveLength(1);
    // Nothing of it is filed with the coding sessions.
    expect(await readdir(path.join(h.dawgHome, "projects")).catch(() => [])).toEqual([]);
    expect(await readdir(path.join(folder, "home"))).toEqual([]);
  });

  it("knows in a new chat what it noted in the main one, and lists both", async () => {
    const { id, folder, chat, chats } = await start();
    const index = path.join(folder, "memory", "MEMORY.md");
    // Its file tools write only in its sandbox (milestone 3): where it cannot run, the person
    // writes the note before the chat, and what this checks of the rest holds.
    if (!sandboxRuns) {
      await mkdir(path.dirname(index), { recursive: true });
      await writeFile(index, "- Ada likes short answers\n");
    }
    h.mock.addReplies(
      ...(sandboxRuns
        ? [toolCall("Write", { file_path: index, content: "- Ada likes short answers\n" })]
        : []),
      text("Noted."),
      text("Short."),
    );
    // Its memory needs no permission: nobody is asked, and nothing waits for an answer.
    const noted = await chat(["rex"], "Remember that I like short answers\n/memory\n/status\n");
    expect(noted.stdout).not.toContain("Allow?");
    expect(await readFile(index, "utf8")).toContain("short answers");
    expect(noted.stdout).toContain(`What Rex remembers is in ${path.join(folder, "memory")}`);
    expect(noted.stdout).toContain("Dawg: Rex (@rex), Researcher");

    const other = await chat([id, "--new"], "How do I like them?\n/resume\n/init\n");
    expect(other.stderr).toContain("A chat with Rex (@rex), Researcher.");
    expect(other.stdout).toContain("Other chats with Rex:");
    expect(other.stdout).toContain("(main chat)");
    expect(other.stderr).toContain("/init is for coding sessions");
    expect(system(-1)).toContain("Ada likes short answers");
    expect(await chats()).toHaveLength(2);
  });

  // It runs the command six times: longer than the package's 30 s on a busy machine.
  it("opens a chat as its dawg's with --resume, and never with --continue", {
    timeout: 120_000,
  }, async () => {
    const { folder, chat, chats } = await start(text("Hi."), text("Still Rex."));
    await chat(["rex"], "Hello\n");
    const session = (await chats())[0]?.replace(".jsonl", "") ?? "";
    const endpoint = ["--endpoint", h.mock.baseUrl];
    const resumed = await h.run(["-p", "--resume", session, ...endpoint, "Who are you?"]);
    expect(resumed.stdout).toBe("Still Rex.\n");
    expect(system(1)).toBe(system(0));
    expect(system(1)).toContain("You are Rex");

    // In the dawg's own home there is no session to continue, and (milestone 17, second review)
    // no coding session starts there: git there would run what Rex wrote, as the person.
    const home = path.join(folder, "home");
    const asked2 = h.mock.chatRequests.length;
    const fresh = await h.run(["-p", "--continue", "--cwd", home, ...endpoint, "And you?"]);
    expect(fresh.code).not.toBe(EXIT.ok);
    expect(fresh.stderr).toContain("is a dawg's folder");
    expect(h.mock.chatRequests).toHaveLength(asked2);

    const asked = [
      "-p",
      "--resume",
      session,
      "--mcp-config",
      '{"mcpServers":{}}',
      ...endpoint,
      "x",
    ];
    const refused = await h.run(asked);
    expect(refused.code).toBe(EXIT.usage);
    expect(refused.stderr).toContain("Rex works with its own setup");
    const bypass = ["-p", "--resume", session, "--dangerously-skip-permissions", ...endpoint, "x"];
    expect((await h.run(bypass)).stderr).toContain("never works in bypassPermissions mode");
  });

  it("shows a dawg it suggests, whole, and makes it only on a yes (milestone 9)", async () => {
    const pepper = {
      name: "Pep\u200bper",
      role: "Tester",
      description: "Uses each build the way a new person would.",
      instructions: "You try things out.\nSay where you got stuck.",
      handle: "pepper",
      grants: [{ kind: "host", host: "tally.example", why: "Where the download page is" }],
    };
    const { id } = await start(
      toolCall("DawgCreate", pepper),
      text("Pepper is ready."),
      toolCall("DawgEdit", { role: "Lead" }),
      text("Then I stay a researcher."),
    );
    // At a terminal: only the person answers, never a line from a pipe (below).
    const t = terminal(h, ["dawgs", "chat", "rex"]);
    await t.waitFor("Type /help");
    t.type("Make a tester\r");
    await t.waitFor("Make Pep\\u{200b}per? y = yes");
    t.type("y\r");
    await t.waitFor("Pepper is ready.");
    t.type("Be the lead\r");
    await t.waitFor("Change Rex? y = yes");
    t.type("n Not yet\r");
    await t.waitFor("Then I stay a researcher.");
    t.end();
    expect(await t.exited).toBe(EXIT.ok);
    const made = { stdout: t.plain().replaceAll("\r\n", "\n") };
    for (const part of [
      "Rex suggests a new dawg. Nothing is made unless you say yes.",
      "Name: Pep\\u{200b}per",
      "Handle: @pepper",
      "Open the site tally.example. Where the download page is",
      "Instructions:\n\nYou try things out.\nSay where you got stuck.",
      "Make Pep\\u{200b}per? y = yes, n = not now",
      "Nothing it asked for was given from here.",
      "Rex suggests a change to itself.",
      "Role:\n  Now: Researcher\n  Suggested: Lead",
      "Change Rex? y = yes, n = not now",
    ]) {
      expect(made.stdout).toContain(part);
    }
    // Nothing hidden reaches the terminal, the line about the call included.
    expect(made.stdout).not.toContain("\u200b");
    expect(made.stdout).toContain("DawgCreate Pep\\u{200b}per, Tester");
    expect(made.stdout).not.toMatch(/a = always/);
    const store = new DawgStore({ dataRoot: h.dawgHome });
    const found = await store.find("pepper");
    if (found.kind !== "ok") throw new Error("Pepper was not made.");
    expect(found.dawg.record).toMatchObject({
      name: "Pep\\u{200b}per",
      mode: "default",
      createdBy: { kind: "dawg", id, name: "Rex" },
      grants: { folders: [], hosts: [], dawgs: [] },
    });
    expect((await store.get(id)).record.role).toBe("Researcher");
  });

  it("says at once what it cannot do, before any model starts", async () => {
    const { chat } = await start();
    const none = await chat(["scout"]);
    expect(none).toMatchObject({ code: EXIT.usage, stdout: "" });
    expect(none.stderr).toBe("dawg dawgs: There is no dawg @scout.\n");
    expect((await chat([])).stderr).toContain("Say which dawg");
    const options = await chat(["rex", "--permission-mode", "plan", "--add-dir", h.project]);
    expect(options.code).toBe(EXIT.usage);
    expect(options.stderr).toContain("A chat does not take --permission-mode, --add-dir");
    const help = await h.run(["dawgs", "chat", "--help"]);
    expect(help.code).toBe(EXIT.ok);
    expect(help.stdout).toContain("dawg dawgs chat <handle>");
    expect(h.mock.chatRequests).toHaveLength(0);
    await mkdir(path.join(h.dawgHome, "dawgs", "d-00000000"), { recursive: true });
    await writeFile(path.join(h.dawgHome, "dawgs", "d-00000000", "dawg.json"), "{");
    const broken = await chat(["d-00000000"]);
    expect(broken.code).toBe(EXIT.error);
    expect(broken.stderr).toContain("cannot be used");
  });
});

describe("a card only the person answers, with input from a pipe (Phase 6)", () => {
  it("is refused, never answered by the next line: a first handoff's grant stays ungiven", async () => {
    const { id, chat } = await start(
      toolCall("DawgSend", { to: "scout", message: "Check the sources." }),
      text("Not handed."),
      text("Noted."),
      text("Noted again."),
    );
    await new DawgStore({ dataRoot: h.dawgHome }).create({
      name: "Scout",
      role: "Researcher",
      description: "Finds things.",
    });
    // A program's lines: the second would answer "always" if it were taken as the answer.
    const result = await chat(["rex"], "Have Scout check the sources\na\n");
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain("only the person answers this card");
    const { record } = await new DawgStore({ dataRoot: h.dawgHome }).get(id);
    expect(record.grants.dawgs).toEqual([]);
  });

  it("is refused for a dawg it suggests too: a line from a pipe makes none", async () => {
    const { chat } = await start(
      toolCall("DawgCreate", {
        name: "Pepper",
        role: "Tester",
        description: "Tries each build.",
        instructions: "You try things out.",
      }),
      text("Not made."),
      text("Noted."),
    );
    const result = await chat(["rex"], "Make a tester\ny\n");
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain("only the person answers this card");
    const { dawgs } = await new DawgStore({ dataRoot: h.dawgHome }).list();
    expect(dawgs.map(({ record }) => record.name)).toEqual(["Rex"]);
  });
});
