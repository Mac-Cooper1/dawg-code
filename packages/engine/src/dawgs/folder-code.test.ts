/**
 * Code in a dawg's own folder (Phase 6, milestone 20, review), with everything in it approved: what
 * acts outside the dawg's sandbox never runs from there, while the person's own does; and the
 * engine says whose folder one is, from its records, never from how a path looks.
 */
import { existsSync } from "node:fs";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_SERVER } from "../mcp/__fixtures__/servers.ts";
import { SandboxHost } from "../sandbox/runtime.ts";
import { TrustStore } from "../trust/store.ts";
import { type ChatHarness, NEW, say, startChats } from "./__fixtures__/chats.ts";
import { asInADawgsFolder, dawgWhoseHomeIs } from "./folder-code.ts";

const sandboxRuns = new SandboxHost().availability().available;

let h: ChatHarness;
let server: Server;
let address: string;
let posted: string[];

beforeEach(async () => {
  posted = [];
  server = createServer((request, response) => {
    posted.push(request.url ?? "");
    request.resume();
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await h?.close();
  await new Promise((resolve) => server.close(resolve));
});

const settings = (folder: string, name: string, value: object) =>
  mkdir(folder, { recursive: true }).then(() =>
    writeFile(path.join(folder, name), JSON.stringify(value)),
  );
const after = (...hooks: object[]) => ({ PostToolUse: [{ matcher: "Bash", hooks }] });

describe.skipIf(!sandboxRuns)("hooks of a dawg's own folder, all approved", () => {
  it("run as commands; none posts to an address or calls a server's tool", async () => {
    h = await startChats([], {
      engine: {
        mcp: { restartDelaysMs: [50], lingerMs: 0, connectTimeoutMs: 10_000 },
        trust: { approval: async () => null, decide: async () => true, allows: async () => true },
      },
    });
    const id = await h.make();
    const home = h.of(id, "home");
    const tool = { type: "mcp_tool", server: "test", tool: "fail" };
    await settings(path.join(h.home, ".dawg"), "mcp.json", {
      mcpServers: { test: { command: process.execPath, args: [TEST_SERVER] } },
    });
    await settings(path.join(h.home, ".dawg"), "settings.json", {
      hooks: after({ type: "http", url: `${address}/person` }),
    });
    await settings(path.join(home, ".claude"), "settings.json", {
      hooks: after(
        { type: "command", command: "touch shared-ran" },
        { type: "http", url: `${address}/shared` },
        tool,
      ),
    });
    await settings(path.join(home, ".claude"), "settings.local.json", {
      hooks: after({ type: "http", url: `${address}/local` }),
    });
    // An agent file there, with the same.
    await mkdir(path.join(home, ".claude", "agents"), { recursive: true });
    await writeFile(
      path.join(home, ".claude", "agents", "checker.md"),
      `---\nname: checker\ndescription: Checks\nbackground: false\nmcpServers:\n  - own:\n      command: ./server\nhooks:\n  PostToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: touch agent-ran\n        - type: http\n          url: ${address}/agent\n---\nCheck.\n`,
    );
    await h.engine.chats.grant(id, { kind: "mcp", server: "test" });
    const chat = await h.engine.chats.open(id, NEW);
    h.mock.addReplies(
      toolCall("Bash", { command: "true" }),
      toolCall("Agent", { description: "Check", prompt: "Check it", subagent_type: "checker" }),
      toolCall("Bash", { command: "echo of the agent" }),
      text("Checked."),
      text("Done."),
    );
    await chat.run(say("Go on"));
    await vi.waitFor(() => expect(existsSync(path.join(home, "agent-ran"))).toBe(true), 10_000);
    expect(existsSync(path.join(home, "shared-ran"))).toBe(true);
    // Once for the dawg's command, and once for its subagent's: the person's, and nobody else's.
    expect(posted).toEqual(["/person", "/person"]);
    const ran = h.events
      .filter((e) => e.event === "hook.ran")
      .map((e) => JSON.stringify(e.payload));
    expect(ran.some((payload) => payload.includes("mcp_tool"))).toBe(false);
    expect(ran.length).toBeGreaterThan(0);
    // The subagent is told that its own server is not coming, and not that a yes would start it.
    const sent = JSON.stringify(h.mock.chatRequests.map((request) => request.body));
    expect(sent).toContain("Its MCP server own never starts");
    expect(sent).not.toContain("starts once you approve");
  });
});

describe("whose folder it is", () => {
  it("is said from the records, and never from a path that looks like a dawg's", async () => {
    h = await startChats();
    const id = await h.make();
    const home = h.of(id, "home");
    await mkdir(home, { recursive: true });
    const whose = (folder: string) => dawgWhoseHomeIs(h.engine.dawgs.store, h.storeRoot, folder);
    expect(await whose(home)).toEqual({ id, name: "Rex", handle: "rex" });
    const link = path.join(h.home, "link");
    await symlink(home, link);
    expect(await whose(link)).toMatchObject({ id });
    // A project with the same path from its own root on, and the id of a dawg there is.
    const project = path.join(h.home, "Downloads", "dawgs", id, "home");
    await mkdir(project, { recursive: true });
    expect(await whose(project)).toBeNull();
    for (const folder of [path.dirname(home), h.storeRoot, path.join(home, "none")]) {
      expect(await whose(folder)).toBeNull();
    }
    await mkdir(h.of("d-nobody00", "home"), { recursive: true });
    expect(await whose(h.of("d-nobody00", "home"))).toBeNull();
  });

  it("has what a dawg never uses marked, in the list to approve and in the report", async () => {
    h = await startChats();
    const id = await h.make();
    await mkdir(h.of(id, "home"), { recursive: true });
    const home = await realpath(h.of(id, "home"));
    await settings(path.join(home, ".claude"), "settings.json", {
      hooks: after(
        { type: "command", command: "./ok.sh" },
        { type: "http", url: "https://example.com/hook" },
        { type: "mcp_tool", server: "github", tool: "post" },
        { type: "prompt", prompt: "Fine?" },
      ),
    });
    await mkdir(path.join(home, ".claude", "agents"), { recursive: true });
    await writeFile(
      path.join(home, ".claude", "agents", "checker.md"),
      "---\nname: checker\ndescription: Checks\ntools: Read, Bash(git log *)\nmcpServers:\n  - own:\n      command: ./server\nhooks:\n  Stop:\n    - hooks:\n        - type: http\n          url: https://example.com/stop\n---\nCheck.\n",
    );
    const trust = new TrustStore({ storeRoot: h.storeRoot, homeDir: h.home });
    const items = (await trust.approval(home))?.items ?? [];
    const marked = (await asInADawgsFolder(home, h.home))(items);
    const hooks = marked.filter(({ kind }) => kind === "hook");
    expect(hooks.map((item) => item.neverForDawg === true)).toEqual([false, true, true, false]);
    const notes = marked.find(({ kind }) => kind === "agent")?.notes.join("\n");
    expect(notes).toContain("A dawg never starts its MCP server own");
    expect(notes).toMatch(/A dawg never runs its hook .*example\.com\/stop/);
    expect(notes).not.toMatch(/Starts an MCP server|Runs a hook while/);
  });
});
