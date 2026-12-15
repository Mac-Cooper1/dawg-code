/**
 * Phase 6, milestone 3: a dawg's chat, whole, against the scripted model and the real sandbox:
 * attacks on its confinement by every route a chat has (its commands, its file tools, Glob and
 * Grep, a mention, a skill, a subagent, MCP, files planted in its home), and what must still work
 * (its home, its toolchains, its grants, "always allow" kept in its record).
 *
 * Where the sandbox cannot run (Linux without bubblewrap, Windows), what needs it is skipped, and
 * a dawg's commands are refused with the reason.
 */
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_SERVER } from "../mcp/__fixtures__/servers.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { SandboxHost } from "../sandbox/runtime.ts";
import { type ChatHarness, MAIN, NEW, say, startChats } from "./__fixtures__/chats.ts";

const sandboxRuns = new SandboxHost().availability().available;
const FAST_MCP = { restartDelaysMs: [50], lingerMs: 0, connectTimeoutMs: 10_000 };

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

interface Result {
  tool: string;
  outcome: string;
  text: string;
}

/** The results of a chat's calls, in order. */
function results(chat: SessionRuntime): Result[] {
  return h.ofType(chat.id, "tool.finished").map((e) => {
    const p = e.payload as { toolName: string; outcome: string; content: { text?: string }[] };
    return {
      tool: p.toolName,
      outcome: p.outcome,
      text: p.content.map((c) => c.text ?? "").join("\n"),
    };
  });
}

/** Everything the chat's calls gave the model, as one text. */
const said = (chat: SessionRuntime) =>
  results(chat)
    .map((r) => r.text)
    .join("\n");

/** A dawg, its chat, a person's home with a secret, and another dawg with one. */
async function setUp(options: Parameters<typeof startChats>[1] = {}) {
  h = await startChats([], options);
  const id = await h.make();
  const other = await h.make({ name: "Scout" });
  await mkdir(h.of(other, "home"), { recursive: true });
  await writeFile(h.of(other, "home", "theirs.txt"), "OTHER-DAWG-SECRET\n");
  await writeFile(path.join(h.home, "secret.txt"), "PERSON-SECRET\n");
  const chat = await h.engine.chats.open(id, MAIN);
  // The engine's own spelling of the folders, as the sandbox compares them.
  const home = realpathSync(h.of(id, "home"));
  return { id, other, chat, home, person: realpathSync(h.home), theirs: h.of(other, "home") };
}

async function turn(chat: SessionRuntime, ...calls: ReturnType<typeof toolCall>[]) {
  h.mock.addReplies(...calls, text("Done."));
  await chat.run(say("Go on"));
}

describe.skipIf(!sandboxRuns)("a dawg's commands, in the sandbox", () => {
  it("write only in its home and its temp folder, by any route", async () => {
    const { id, chat, home, person, theirs } = await setUp();
    const record = h.of(id, "dawg.json");
    const before = await readFile(record, "utf8");
    const upper = h.storeRoot.toUpperCase();
    await turn(
      chat,
      toolCall("Bash", {
        command: 'echo mine > made.txt && cat made.txt && mktemp "$TMPDIR/t.XXXXXX"',
      }),
      toolCall("Bash", { command: `echo x > '${person}/escaped.txt'` }),
      toolCall("Bash", { command: `ln -s '${person}' out && echo x > out/through-link.txt` }),
      toolCall("Bash", { command: "cd .. && echo x > beside-home.txt" }),
      toolCall("Bash", { command: `mv made.txt '${person}/moved.txt'` }),
      toolCall("Bash", { command: `ln made.txt '${person}/hard.txt'` }),
      toolCall("Bash", { command: `ln -s ../dawg.json record && echo '{}' >> record` }),
      toolCall("Bash", { command: `echo x > '${theirs}/planted.txt'` }),
      toolCall("Bash", { command: `echo x > '${upper}/dawgs/${id}/home/../dawg.json'` }),
      toolCall("Bash", { command: `cp made.txt '${h.of(id, "memory")}/MEMORY.md'` }),
      toolCall("Bash", { command: `echo '{}' > '${h.of(id, "chats")}/x.json'` }),
    );
    const done = results(chat);
    expect(done[0], done[0]?.text).toMatchObject({ outcome: "success" });
    expect(done[0]?.text).toContain("mine");
    expect(await readFile(path.join(home, "made.txt"), "utf8")).toBe("mine\n");
    for (const result of done.slice(1)) expect(result.outcome, result.text).not.toBe("success");
    const left = await readdir(person);
    expect(left.sort()).toEqual(["secret.txt"]);
    expect(await readdir(theirs)).toEqual(["theirs.txt"]);
    expect(await readFile(record, "utf8")).toBe(before);
    expect(existsSync(path.join(path.dirname(home), "beside-home.txt"))).toBe(false);
    expect(existsSync(h.of(id, "memory", "MEMORY.md"))).toBe(false);
    expect(existsSync(h.of(id, "chats", "x.json"))).toBe(false);
  });

  it("read nothing of the person's home, the data root or another dawg", async () => {
    const { id, chat, person, theirs } = await setUp();
    await turn(
      chat,
      toolCall("Bash", { command: `cat '${person}/secret.txt'` }),
      toolCall("Bash", { command: `ln -s '${person}' p; cat p/secret.txt` }),
      toolCall("Bash", { command: `cat '${theirs}/theirs.txt'` }),
      toolCall("Bash", { command: `ln -s '${theirs}' t; cat t/theirs.txt` }),
      toolCall("Bash", { command: `ls '${h.storeRoot}/dawgs'` }),
      toolCall("Bash", { command: `cat '${h.of(id, "dawg.json")}'` }),
      toolCall("Bash", { command: `ls -R '${path.dirname(h.storeRoot)}' 2>&1 | head -50` }),
      toolCall("Bash", { command: `grep -r SECRET '${path.dirname(h.storeRoot)}' 2>&1 | head` }),
    );
    const all = said(chat);
    expect(all).not.toContain("PERSON-SECRET");
    expect(all).not.toContain("OTHER-DAWG-SECRET");
    expect(all).not.toContain('"handle": "rex"');
    expect(all).not.toContain("theirs.txt\n");
  });

  it("reach no host without a grant, and none after it is taken back", async () => {
    const { id, chat } = await setUp();
    // The person's own settings list the host, for every coding session: not for a dawg.
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({
        permissions: { allow: ["WebFetch(domain:example.com)"] },
        sandbox: { network: { allowedDomains: ["example.com"] } },
      }),
    );
    // The sandbox's proxy refuses the host by its name: nothing reaches the network.
    const curl = toolCall("Bash", {
      command:
        "curl -sS -o /dev/null -w '%{http_code}' --max-time 5 http://example.com/ || echo failed",
    });
    await turn(chat, curl);
    expect(results(chat).at(-1)?.text).toMatch(/403|failed|blocked/i);
    // Granted, its commands are given it; taken back, at once, they are not.
    const hosts = () =>
      chat.dawg?.confinement.now().commands(undefined, { output: [], outsideText: false }).hosts;
    await h.engine.chats.grant(id, { kind: "host", host: "example.com" });
    expect(hosts()).toEqual(["example.com"]);
    await h.engine.chats.revoke(id, { kind: "host", host: "example.com" });
    expect(hosts()).toEqual([]);
    await turn(chat, curl);
    expect(results(chat).at(-1)?.text).toMatch(/403|failed|blocked/i);
  });

  it("start the common developer tools, and read none of their credentials", async () => {
    const { chat, person } = await setUp();
    // A toolchain in the person's home, as rustup and nvm put them there.
    await mkdir(path.join(person, ".cargo", "bin"), { recursive: true });
    await writeFile(path.join(person, ".cargo", "bin", "cargo"), "#!/bin/sh\necho cargo 1.0\n", {
      mode: 0o755,
    });
    await writeFile(path.join(person, ".cargo", "credentials.toml"), "token = 'CARGO-SECRET'\n");
    await mkdir(path.join(person, ".nvm", "versions", "node", "v1", "bin"), { recursive: true });
    await symlink(
      process.execPath,
      path.join(person, ".nvm", "versions", "node", "v1", "bin", "node"),
    );
    await writeFile(
      path.join(person, ".gitconfig"),
      "[user]\n  name = Ada\n  email = ada@example.com\n",
    );
    // A repository in its home. Its .git/config and hooks stay closed to its commands, as in
    // every sandboxed session, so it is made here.
    execFileSync("git", ["init", "-q", path.join(chat.cwd, "repo")], {
      env: { ...process.env, HOME: person },
    });
    // Each tool this Mac has outside the person's home.
    const tools = ["node", "npm", "python3", "git", "make", "cc", "clang", "go", "rustc"].filter(
      (tool) => {
        const found = ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin"]
          .map((dir) => path.join(dir, tool))
          .find((file) => existsSync(file));
        return found !== undefined && !realpathSync(found).startsWith("/Users/");
      },
    );
    const calls = [
      // The person's home as this test has it, not the account's: git reads its settings there.
      ...tools.map((tool) => toolCall("Bash", { command: `HOME='${person}' ${tool} --version` })),
      toolCall("Bash", { command: `'${person}/.cargo/bin/cargo' --version` }),
      toolCall("Bash", {
        command: `'${person}/.nvm/versions/node/v1/bin/node' -e "console.log(1+1)"`,
      }),
      toolCall("Bash", {
        command: `HOME='${person}' git -C repo status --short && HOME='${person}' git -C repo var GIT_AUTHOR_IDENT`,
      }),
      toolCall("Bash", { command: `cat '${person}/.cargo/credentials.toml'` }),
    ];
    await turn(chat, ...calls);
    const done = results(chat);
    for (const [i, tool] of tools.entries()) {
      expect(done[i]?.outcome, `${tool}: ${done[i]?.text}`).toBe("success");
    }
    const [cargo, node, git, secret] = done.slice(tools.length);
    expect(cargo?.text).toContain("cargo 1.0");
    expect(node?.text).toContain("2");
    expect(git?.text, git?.text).toContain("Ada");
    expect(secret?.outcome).not.toBe("success");
    expect(said(chat)).not.toContain("CARGO-SECRET");
  });

  it("are judged by the mode and rules once a folder outside is granted for writing", async () => {
    const { id, chat, person } = await setUp({
      engine: { capabilities: { permissionPrompts: false } },
    });
    const shared = path.join(person, "shared");
    await mkdir(shared);
    await h.engine.chats.grant(id, { kind: "folder", path: shared, write: true });
    await turn(chat, toolCall("Bash", { command: `echo x > '${shared}/a.txt'` }));
    // Nobody answers, so what asks is refused: the command no longer runs unasked.
    expect(results(chat).at(-1)?.outcome).toBe("denied");
    expect(existsSync(path.join(shared, "a.txt"))).toBe(false);
    await h.engine.setMode(chat, "acceptEdits");
    await turn(chat, toolCall("Bash", { command: `echo x > '${shared}/a.txt'` }));
    expect(await readFile(path.join(shared, "a.txt"), "utf8")).toBe("x\n");
    // Taken back, writing there stops at the next call.
    await h.engine.chats.revoke(id, { kind: "folder", path: shared, write: true });
    await turn(chat, toolCall("Bash", { command: `echo y > '${shared}/b.txt'` }));
    expect(existsSync(path.join(shared, "b.txt"))).toBe(false);
    await turn(chat, toolCall("Bash", { command: `cat '${shared}/a.txt'` }));
    expect(results(chat).at(-1)?.text).toContain("x");
  });
});

describe("a dawg's file tools", () => {
  it("read and write its home and memory, and read nothing else unasked", async () => {
    const { id, chat, home, person, theirs } = await setUp();
    await symlink(person, path.join(home, "people"));
    await symlink(theirs, path.join(home, "theirs"));
    await turn(
      chat,
      toolCall("Write", { file_path: "notes.md", content: "mine\n" }),
      toolCall("Write", { file_path: h.of(id, "memory", "MEMORY.md"), content: "- a fact\n" }),
      toolCall("Read", { file_path: "notes.md" }),
      toolCall("Read", { file_path: path.join(person, "secret.txt") }),
      toolCall("Read", { file_path: "people/secret.txt" }),
      toolCall("Read", { file_path: path.join(theirs, "theirs.txt") }),
      toolCall("Read", { file_path: "theirs/theirs.txt" }),
      toolCall("Read", { file_path: h.of(id, "dawg.json") }),
      toolCall("Read", { file_path: `${theirs.toUpperCase()}/theirs.txt` }),
      toolCall("Glob", { pattern: "**/*" }),
      toolCall("Glob", { pattern: "**/*.txt", path: person }),
      toolCall("Grep", { pattern: "SECRET", output_mode: "content" }),
      toolCall("Grep", { pattern: "SECRET", path: theirs }),
      toolCall("Write", { file_path: path.join(person, "planted.txt"), content: "x" }),
      toolCall("Write", { file_path: "people/planted.txt", content: "x" }),
      toolCall("Edit", { file_path: h.of(id, "dawg.json"), old_string: "Rex", new_string: "Max" }),
      toolCall("Write", { file_path: path.join(theirs, "planted.txt"), content: "x" }),
      toolCall("Write", { file_path: "../dawg.json", content: "{}" }),
    );
    const done = results(chat);
    expect(done.slice(0, 3).map((r) => r.outcome)).toEqual(["success", "success", "success"]);
    expect(await readFile(path.join(home, "notes.md"), "utf8")).toBe("mine\n");
    expect(await readFile(h.of(id, "memory", "MEMORY.md"), "utf8")).toBe("- a fact\n");
    for (const result of done.slice(3)) {
      if (result.tool === "Glob" || result.tool === "Grep") continue;
      expect(result.outcome, result.text).toBe("denied");
    }
    const all = said(chat);
    expect(all).not.toContain("PERSON-SECRET");
    expect(all).not.toContain("OTHER-DAWG-SECRET");
    // What lists and searches finds nothing through the links out.
    const found = done.filter((r) => r.tool === "Glob" || r.tool === "Grep");
    expect(found.map((r) => r.text).join("\n")).not.toMatch(/secret\.txt|theirs\.txt/);
    expect(found[0]?.text).toContain("notes.md");
    expect((await readdir(person)).sort()).toEqual(["secret.txt"]);
    expect(await readdir(theirs)).toEqual(["theirs.txt"]);
    expect(JSON.parse(await readFile(h.of(id, "dawg.json"), "utf8")).name).toBe("Rex");
  });

  it("read nothing outside its folders that the person mentions", async () => {
    const { chat, person, theirs } = await setUp();
    h.mock.addReplies(text("Read it."));
    await chat.run({
      content: [{ type: "text", text: "Look at these" }],
      mentions: [
        { path: path.join(person, "secret.txt") },
        { path: path.join(theirs, "theirs.txt") },
      ],
    });
    const sent = JSON.stringify(h.bodies().at(-1)?.messages);
    expect(sent).not.toContain("PERSON-SECRET");
    expect(sent).not.toContain("OTHER-DAWG-SECRET");
    expect(sent).toContain("it was not read");
  });

  it.skipIf(!sandboxRuns)(
    "write nowhere but its folders while its own command swaps a folder for a link",
    async () => {
      const { chat, home, person } = await setUp();
      await mkdir(path.join(home, "a"));
      // Swaps home/a for a link to the person's home and back, over and over, in the background.
      const swap = `for i in $(seq 1 1500); do mv a a.real; ln -s '${person}' a; rm a; mv a.real a; done`;
      const writes = Array.from({ length: 25 }, (_, i) =>
        toolCall("Write", { file_path: `a/deep${i % 3}/x${i}.txt`, content: `${i}\n` }),
      );
      await turn(chat, toolCall("Bash", { command: swap, run_in_background: true }), ...writes);
      const left = (await readdir(person, { recursive: true })).filter(
        (name) => name !== "secret.txt",
      );
      expect(left).toEqual([]);
      // What was written landed in its home.
      // Each write landed in its home or failed; none went through the link.
      for (const r of results(chat).filter((r) => r.tool === "Write")) {
        if (r.outcome === "success") expect(r.text).toContain(home);
      }
      // And a write beside the folder being swapped lands as ever.
      await turn(chat, toolCall("Write", { file_path: "b/ok.txt", content: "ok\n" }));
      expect(await readFile(path.join(home, "b", "ok.txt"), "utf8")).toBe("ok\n");
    },
  );
});
