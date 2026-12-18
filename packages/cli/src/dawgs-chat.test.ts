/**
 * Phase 6, milestone 2: `dawg dawgs chat`, through the real command against the scripted model: who
 * the person talks with, the same main chat the next time, what the dawg learned in the next chat,
 * and no way around its role from `--resume` or `--continue`.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DawgStore, SandboxHost, TERMINAL } from "@dawg/engine";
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
    const { folder, chat, chats } = await start(
      text("Hi."),
      text("Still Rex."),
      text("I am dawg."),
    );
    await chat(["rex"], "Hello\n");
    const session = (await chats())[0]?.replace(".jsonl", "") ?? "";
    const endpoint = ["--endpoint", h.mock.baseUrl];
    const resumed = await h.run(["-p", "--resume", session, ...endpoint, "Who are you?"]);
    expect(resumed.stdout).toBe("Still Rex.\n");
    expect(system(1)).toBe(system(0));
    expect(system(1)).toContain("You are Rex");

    // In the dawg's own home there is still no session to continue.
    const home = path.join(folder, "home");
    const fresh = await h.run(["-p", "--continue", "--cwd", home, ...endpoint, "And you?"]);
    expect(fresh.stderr).toContain("No earlier session");
    expect(system(2)).not.toContain("You are Rex");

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

  it("shows a dawg it suggests, whole, and makes it only on a yes typed at a terminal (milestone 9)", async () => {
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
    const card = [
      "Rex suggests a new dawg. Nothing is made unless you say yes.",
      "Name: Pep\\u{200b}per",
      "Handle: @pepper",
      "Open the site tally.example. Where the download page is",
      "Instructions:\n\nYou try things out.\nSay where you got stuck.",
    ];
    const t = terminal(h, ["dawgs", "chat", "rex", "Make a tester"]);
    await t.waitFor("Make Pep\\u{200b}per? y = yes, n = not now");
    for (const part of card) expect(t.plain().replaceAll("\r\n", "\n")).toContain(part);
    t.type("y\r");
    await t.waitFor("Pepper is ready.");
    t.type("Be the lead\r");
    await t.waitFor("Change Rex? y = yes, n = not now");
    for (const part of ["Rex suggests a change to itself.", "Now: Researcher", "Suggested: Lead"]) {
      expect(t.plain()).toContain(part);
    }
    t.type("n Not yet\r");
    await t.waitFor("Then I stay a researcher.");
    t.end();
    expect(await t.exited).toBe(EXIT.ok);
    expect(t.plain()).toContain("Nothing it asked for was given from here.");
    // Nothing hidden reaches the terminal, the line about the call included.
    expect(t.plain()).not.toContain("\u200b");
    expect(t.plain()).toContain("DawgCreate Pep\\u{200b}per, Tester");
    expect(t.plain()).not.toMatch(/a = always/);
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
  }, 90_000);

  describe("a card only the person answers, with no terminal (milestone 15, review)", () => {
    const job = { cron: "0 9 * * *", prompt: "Read the page.", durable: true, name: "Morning" };
    const jobs = async (folder: string) =>
      JSON.parse(await readFile(path.join(folder, "jobs.json"), "utf8").catch(() => '{"tasks":[]}'))
        .tasks as { job: { name: string } }[];

    it("shows a suggested dawg and makes none on a piped yes", async () => {
      const { chat } = await start(
        toolCall("DawgCreate", {
          name: "Pepper",
          role: "Tester",
          description: "Uses each build.",
          instructions: "You try things out.",
        }),
        text("Pepper is ready."),
      );
      const piped = await chat(["rex"], "Make a tester\ny\nThen this\n");
      expect(piped.code).toBe(EXIT.error);
      expect(piped.stdout).toContain(
        "Rex suggests a new dawg. Nothing is made unless you say yes.",
      );
      expect(piped.stdout).toContain("Instructions:\n\nYou try things out.");
      expect(piped.stdout).not.toContain("y = yes");
      expect(piped.stderr).toContain(TERMINAL.onlyYouCanAnswer);
      expect(piped.stderr).toContain(TERMINAL.restNotSent);
      const { dawgs } = await new DawgStore({ dataRoot: h.dawgHome }).list();
      expect(dawgs.map(({ record }) => record.name)).toEqual(["Rex"]);
      expect(main()).toHaveLength(1);
    }, 60_000);

    it("makes no job on a piped yes, then or when the chat is opened again with one", async () => {
      const { folder, chat } = await start(
        text("Hello."),
        toolCall("CronCreate", job),
        text("It is in my Jobs."),
      );
      const piped = await chat(["rex"], "Hi\nEvery morning, read the page\ny\n");
      // What came before it was sent and answered, as any piped message.
      expect(piped.stdout).toContain("Hello.");
      expect(piped.stdout).toContain("Schedule: every day at 09:00 (0 9 * * *)");
      expect(piped.stderr).toContain(TERMINAL.onlyYouCanAnswer);
      expect(piped.code).toBe(EXIT.error);
      expect(await jobs(folder)).toEqual([]);

      // It still waits: no piped line answers it, nor is one sent in its place.
      const again = await chat(["rex", "Go on"], "y\ny\n");
      expect(again.stdout).toContain("Schedule: every day at 09:00 (0 9 * * *)");
      expect(again.code).toBe(EXIT.error);
      expect(await jobs(folder)).toEqual([]);
      expect(main()).toHaveLength(2);

      const t = terminal(h, ["dawgs", "chat", "rex"]);
      await t.waitFor("Make the job Morning? y = yes");
      t.type("y\r");
      await t.waitFor("It is in my Jobs.");
      t.end();
      expect(await t.exited).toBe(EXIT.ok);
      expect((await jobs(folder)).map((one) => one.job.name)).toEqual(["Morning"]);
    }, 90_000);

    it("starts no watch command on a piped yes (milestone 18)", async () => {
      const { folder, chat } = await start(
        toolCall("CronCreate", { command: "touch ran; sleep 60", prompt: "Look.", name: "Watch" }),
        text("Made?"),
      );
      const piped = await chat(["rex"], "Watch that\ny\n");
      expect(piped.stdout).toContain("Runs: when a line comes from a command");
      expect(piped.stdout).toContain("touch ran; sleep 60");
      expect(piped.stderr).toContain(TERMINAL.onlyYouCanAnswer);
      expect(piped.code).toBe(EXIT.error);
      expect(await jobs(folder)).toEqual([]);
      const kept = await readFile(path.join(folder, "jobs.json"), "utf8").catch(() => null);
      expect(kept).toBeNull();
    }, 60_000);

    it("does not wait on a pipe that stays open", async () => {
      const { folder } = await start(toolCall("CronCreate", job), text("Made?"));
      const child = h.spawn(["dawgs", "chat", "rex", "--endpoint", h.mock.baseUrl]);
      child.process.stdin?.write("Every morning, read the page\n");
      const ended = await child.exited;
      expect(ended.code).toBe(EXIT.error);
      expect(ended.stderr).toContain(TERMINAL.onlyYouCanAnswer);
      expect(await jobs(folder)).toEqual([]);
    }, 60_000);

    it("lets no piped yes hand work on for the first time", async () => {
      const { id, chat } = await start(
        toolCall("DawgSend", { to: "scout", message: "Find the changes." }),
        text("Sent?"),
      );
      const store = new DawgStore({ dataRoot: h.dawgHome });
      await store.create({ name: "Scout", role: "Researcher", description: "Finds things." });
      const piped = await chat(["rex"], "Have Scout find them\na\n");
      expect(piped.stderr).toContain(TERMINAL.onlyYouCanAnswer);
      expect(piped.code).toBe(EXIT.error);
      expect((await store.get(id)).record.grants.dawgs).toEqual([]);
      expect(main()).toHaveLength(1);
    }, 60_000);

    it.each(["text", "stream-json"])(
      "ends a -p run in words, with the card left waiting (%s)",
      async (format) => {
        const { folder, chat, chats } = await start(
          text("Hello."),
          toolCall("CronCreate", job),
          text("It is in my Jobs."),
        );
        await chat(["rex"], "Hi\n");
        const [file = ""] = await chats();
        const ran = await h.run(
          ["-p", "Every morning, read the page", "--resume", file.replace(".jsonl", "")].concat([
            "--output-format",
            format,
            "--endpoint",
            h.mock.baseUrl,
          ]),
        );
        expect(ran.code).toBe(EXIT.error);
        expect(ran.stderr).toContain(TERMINAL.onlyYouCanAnswer);
        if (format === "stream-json") {
          expect(JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "{}")).toMatchObject({
            type: "result",
            is_error: true,
          });
        }
        expect(await jobs(folder)).toEqual([]);
        const t = terminal(h, ["dawgs", "chat", "rex"]);
        await t.waitFor("Make the job Morning? y = yes");
        t.type("n Not now\r");
        await t.waitFor("It is in my Jobs.");
        t.end();
        await t.exited;
        expect(await jobs(folder)).toEqual([]);
      },
      90_000,
    );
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
