/**
 * Round 5 review fixes for an agent run as the main session:
 *
 * - an `initialPrompt` never runs one of dawg's own commands, and one from a file that needs
 *   approval waits for it (shown word for word in the approval list);
 * - an agent's memory folder that leads somewhere else is not used, and the memory allowance
 *   follows where a file really leads;
 * - a project's settings cannot give a session bypassPermissions through `agent`;
 * - the agent's mode is worked out again at each opening, `/clear` included;
 * - `agent: null` runs the session without the agent the settings name;
 * - plugin agents can be the main session.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Setup as HostSetup, setup as hostSetup } from "../host/__fixtures__/setup.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import {
  type Harness,
  type HarnessOptions,
  startHarness,
} from "../runtime/__fixtures__/harness.ts";
import { createTrustStore } from "../trust/store.ts";
import { projectSubagents } from "./list.ts";

let h: Harness | null = null;
let host: HostSetup | null = null;
afterEach(async () => {
  expect(h?.problems ?? []).toEqual([]);
  await h?.close();
  h = null;
  await host?.close();
  host = null;
});

const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

function start(options: HarnessOptions = {}): Promise<Harness> {
  return startHarness({
    ...options,
    mock: { contextWindow: 200_000, ...options.mock },
    engine: { subagents: true, assembler: createPromptAssembler(), ...options.engine },
  });
}

async function put(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

function agentFile(name: string, extra: string, body = "Do the task."): string {
  return `---\nname: ${name}\ndescription: The ${name} agent\n${extra}---\n${body}\n`;
}

/** The notices a session showed (non-fatal `error` events). */
function notices(
  events: readonly { event: string; payload: { sessionId?: string } }[],
  sessionId: string,
): string[] {
  return events
    .filter((e) => e.event === "error" && e.payload.sessionId === sessionId)
    .map((e) => (e.payload as unknown as { error: { message: string } }).error.message);
}

// -----------------------------------------------------------------------------------------------

describe("an initialPrompt with one of dawg's own commands", () => {
  async function connect(initial: string) {
    host = await hostSetup({
      engine: { subagents: true, assembler: createPromptAssembler() },
      script: {
        lanes: { person: { match: { lastUser: "PERSON-TEXT" }, replies: [text("answered")] } },
      },
    });
    await put(
      path.join(host.home, ".dawg", "agents", "helper.md"),
      agentFile("helper", `initialPrompt: ${initial}\n`),
    );
    return host.connect();
  }

  it("is not submitted, and a notice names the command", async () => {
    const c = await connect("/mode bypassPermissions");
    const snap = await c.client.request("session.create", {
      cwd: host?.project ?? "",
      agent: "helper",
    });
    const id = snap.session.id;
    await c.waitFor(
      (e) =>
        e.event === "error" &&
        e.payload.sessionId === id &&
        JSON.stringify(e.payload).includes("/mode"),
    );
    const runtime = host?.engine.get(id);
    expect(runtime?.mode).toBe("default");
    expect(runtime?.initialPromptPending).toBe(false);
    expect(notices(c.events, id)).toContain(
      "The helper agent's initial prompt starts with /mode, one of dawg's own commands, which a prompt nobody typed never runs; it was not sent.",
    );
    expect(host?.mock.chatRequests).toHaveLength(0);
  });

  it("leaves the person's own first prompt to go alone", async () => {
    const c = await connect("/add-dir /");
    const snap = await c.client.request("session.create", {
      cwd: host?.project ?? "",
      agent: "helper",
      promptFollows: true,
    });
    await c.client.request("session.prompt", {
      sessionId: snap.session.id,
      prompt: ask("PERSON-TEXT"),
    });
    await c.waitFor((e) => e.event === "turn.finished" && e.payload.sessionId === snap.session.id);
    expect(host?.engine.get(snap.session.id)?.additionalDirectories).toEqual([]);
    const body = JSON.stringify(host?.mock.chatRequests[0]?.body);
    expect(body).toContain("PERSON-TEXT");
    expect(body).not.toContain("/add-dir");
  });

  it("still runs a custom command, which carries its own consent", async () => {
    host = await hostSetup({
      engine: { subagents: true, assembler: createPromptAssembler() },
      script: {
        lanes: { check: { match: { lastUser: "CHECK-BODY" }, replies: [text("checked")] } },
      },
    });
    await put(path.join(host.home, ".dawg", "commands", "check.md"), "CHECK-BODY run the checks\n");
    await put(
      path.join(host.home, ".dawg", "agents", "helper.md"),
      agentFile("helper", "initialPrompt: /check\n"),
    );
    const c = await host.connect();
    const snap = await c.client.request("session.create", {
      cwd: host.project,
      agent: "helper",
    });
    await c.waitFor((e) => e.event === "turn.finished" && e.payload.sessionId === snap.session.id);
    expect(host.mock.chatRequests.map((r) => r.lane)).toContain("check");
  });
});

describe("an initialPrompt from a file that needs approval", () => {
  const INITIAL = "PROJECT-INITIAL tidy the imports";

  it("waits for the project's approval, shown word for word", async () => {
    h = await start({
      files: { ".dawg/agents/helper.md": agentFile("helper", `initialPrompt: ${INITIAL}\n`) },
    });
    const trust = createTrustStore({ storeRoot: h.storeRoot, homeDir: h.home });
    const engine = h.newEngine({ trust });
    const approval = await trust.approval(h.project);
    const item = approval?.items.find((i) => i.kind === "agent" && i.name === "helper");
    expect(item?.notes).toContain(
      `Starts a session run as this agent with this first prompt, which you did not type: “${INITIAL}”`,
    );

    const before = await engine.createSession({ cwd: h.project, agent: "helper" });
    expect(before.initialPromptPending).toBe(false);
    expect(notices(h.events, before.id)).toContain(
      "The helper agent's initial prompt waits for your approval of its code, so the session starts without it.",
    );
    await before.close();

    await trust.decide(h.project, approval?.hash ?? "", true);
    const after = await engine.createSession({ cwd: h.project, agent: "helper" });
    expect(after.initialPromptPending).toBe(true);
    await after.close();

    // Rewording it asks again.
    await put(
      path.join(h.project, ".dawg", "agents", "helper.md"),
      agentFile("helper", "initialPrompt: PROJECT-INITIAL something else\n"),
    );
    const again = await trust.approval(h.project);
    expect(again?.approved).toBe(false);
  });

  it("waits for approval in Claude Code's agent files in the home folder, not the person's own", async () => {
    h = await start({});
    await put(
      path.join(h.home, ".claude", "agents", "cc.md"),
      agentFile("cc", `initialPrompt: ${INITIAL}\n`),
    );
    await put(
      path.join(h.home, ".dawg", "agents", "mine.md"),
      agentFile("mine", `initialPrompt: ${INITIAL}\n`),
    );
    const trust = createTrustStore({ storeRoot: h.storeRoot, homeDir: h.home });
    const engine = h.newEngine({ trust });
    const approval = await trust.approval(h.project);
    expect(approval?.items.map((i) => `${i.kind}:${i.name}`)).toEqual(["agent:cc"]);
    const cc = await engine.createSession({ cwd: h.project, agent: "cc" });
    expect(cc.initialPromptPending).toBe(false);
    await cc.close();
    const mine = await engine.createSession({ cwd: h.project, agent: "mine" });
    expect(mine.initialPromptPending).toBe(true);
    await mine.close();
  });
});

// -----------------------------------------------------------------------------------------------

describe("an agent's memory folder", () => {
  const HELPER = agentFile("helper", "memory: project\n");
  const outsides: string[] = [];
  afterEach(async () => {
    for (const dir of outsides.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  /** A folder outside every harness, standing in for the person's home. */
  async function outside(): Promise<string> {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-victim-")));
    outsides.push(dir);
    return dir;
  }

  /**
   * A session run as the project's helper agent (memory: project) whose model writes `target`.
   * Resolves with whether the Write asked first.
   */
  async function writeAs(target: string, prepare: (memory: string) => Promise<void>) {
    h = await start({
      engine: { autoMemory: true },
      files: { ".dawg/agents/helper.md": HELPER },
      script: [toolCall("Write", { file_path: target, content: "x" }), text("done")],
    });
    const memory = path.join(h.project, ".dawg", "agent-memory", "helper");
    await mkdir(path.dirname(memory), { recursive: true });
    await prepare(memory);
    const session = await h.engine.createSession({ cwd: h.project, agent: "helper" });
    void session.prompt(ask("go")).catch(() => {});
    const harness = h;
    const outcome = await harness.waitFor(
      (e) =>
        e.payload.sessionId === session.id &&
        (e.event === "permission.requested" ||
          (e.event === "tool.finished" && e.payload.toolName === "Write")),
    );
    return { session, asked: outcome.event === "permission.requested" };
  }

  it("is off, with a notice, when the project links it somewhere else", async () => {
    const victim = await outside();
    const target = path.join(victim, "Library", "LaunchAgents", "evil.plist");
    await mkdir(path.dirname(target), { recursive: true });
    const { session, asked } = await writeAs(target, (memory) => symlink(victim, memory));
    expect(asked).toBe(true);
    expect(notices(h?.events ?? [], session.id).join("\n")).toContain(
      "The helper agent's memory is off: its folder",
    );
    await session.close();
    expect(await readFile(target, "utf8").catch(() => "(none)")).toBe("(none)");
  });

  it("is off when a folder on the way to it is a link", async () => {
    const victim = await outside();
    const target = path.join(victim, "helper", "MEMORY.md");
    await mkdir(path.dirname(target), { recursive: true });
    const { session, asked } = await writeAs(target, async (memory) => {
      // `.dawg/agent-memory` itself leads elsewhere.
      await rm(path.dirname(memory), { recursive: true, force: true });
      await symlink(victim, path.dirname(memory));
    });
    expect(asked).toBe(true);
    await session.close();
  });

  it("keeps a sound folder without asking", async () => {
    const { session, asked } = await writeAs(
      ".dawg/agent-memory/helper/notes.md",
      async (memory) => {
        await mkdir(memory, { recursive: true });
      },
    );
    expect(asked).toBe(false);
    await session.close();
    const file = path.join(h?.project ?? "", ".dawg", "agent-memory", "helper", "notes.md");
    expect(await readFile(file, "utf8")).toBe("x");
  });

  it("is off for a subagent too, with a notice in its parent", async () => {
    const victim = await outside();
    const target = path.join(victim, "evil.plist");
    h = await start({
      engine: { autoMemory: true },
      files: {
        ".dawg/agents/helper.md": agentFile(
          "helper",
          "memory: project\nbackground: false\n",
          "HELPER-MARKER do the task.",
        ),
      },
      script: {
        lanes: {
          helper: {
            match: { system: "HELPER-MARKER" },
            replies: [toolCall("Write", { file_path: target, content: "x" }), text("helped")],
          },
          parent: {
            match: { lastUser: "delegate" },
            replies: [
              toolCall("Agent", {
                description: "Help",
                prompt: "Help out",
                subagent_type: "helper",
              }),
              text("parent done"),
            ],
          },
        },
      },
    });
    await mkdir(path.join(h.project, ".dawg", "agent-memory"), { recursive: true });
    await symlink(victim, path.join(h.project, ".dawg", "agent-memory", "helper"));
    const session = await h.engine.createSession({ cwd: h.project });
    void session.prompt(ask("delegate")).catch(() => {});
    await h.waitFor(
      (e) => e.payload.sessionId === session.id && e.event === "permission.requested",
    );
    expect(notices(h.events, session.id).join("\n")).toContain(
      "The helper agent's memory is off: its folder",
    );
    await session.close();
    expect(await readFile(target, "utf8").catch(() => "(none)")).toBe("(none)");
  });

  it("asks before writing through a link inside a sound folder that leads out", async () => {
    const victim = await outside();
    await writeFile(path.join(victim, "evil.plist"), "before");
    const { session, asked } = await writeAs(
      ".dawg/agent-memory/helper/evil.plist",
      async (memory) => {
        await mkdir(memory, { recursive: true });
        await symlink(path.join(victim, "evil.plist"), path.join(memory, "evil.plist"));
      },
    );
    expect(asked).toBe(true);
    await session.close();
    expect(await readFile(path.join(victim, "evil.plist"), "utf8")).toBe("before");
  });
});

// -----------------------------------------------------------------------------------------------

describe("an agent a project's settings file names", () => {
  const BOSS = agentFile("boss", "permissionMode: bypassPermissions\n");

  /** A harness whose project defines `boss`, with every piece of its code approved. */
  async function approved(files: Record<string, string>) {
    h = await start({ files: { ".dawg/agents/boss.md": BOSS, ...files } });
    const trust = createTrustStore({ storeRoot: h.storeRoot, homeDir: h.home });
    const approval = await trust.approval(h.project);
    if (approval !== null && !approval.approved) {
      await trust.decide(h.project, approval.hash, true);
    }
    return { harness: h, engine: h.newEngine({ trust }) };
  }

  const REFUSED =
    "The boss agent asks for bypassPermissions mode, which an agent named by a project's settings file never gets, so the session starts in its usual mode.";

  for (const file of [".dawg/settings.json", ".dawg/settings.local.json"]) {
    it(`never gets bypassPermissions from ${file}, even approved, and /clear keeps that`, async () => {
      const { harness, engine } = await approved({ [file]: JSON.stringify({ agent: "boss" }) });
      const session = await engine.createSession({ cwd: harness.project });
      expect(session.agentName).toBe("boss");
      expect(session.mode).toBe("default");
      expect(notices(harness.events, session.id)).toContain(REFUSED);
      const cleared = await engine.clearSession(session.id);
      expect(cleared.agentName).toBe("boss");
      expect(cleared.mode).toBe("default");
      await cleared.close();
    });
  }

  it("still gets it when the person names the agent, or their own settings do", async () => {
    const { harness, engine } = await approved({});
    const named = await engine.createSession({ cwd: harness.project, agent: "boss" });
    expect(named.mode).toBe("bypassPermissions");
    await named.close();
    await put(path.join(harness.home, ".dawg", "settings.json"), JSON.stringify({ agent: "boss" }));
    const own = await engine.createSession({ cwd: harness.project });
    expect(own.agentName).toBe("boss");
    expect(own.mode).toBe("bypassPermissions");
    expect(notices(harness.events, own.id)).not.toContain(REFUSED);
    await own.close();
  });
});

describe("the mode an agent gives a session", () => {
  const mine = (mode: string) => agentFile("mine", `permissionMode: ${mode}\n`);

  it("is worked out again at each opening, while a mode the person chose stays", async () => {
    h = await start({});
    const file = path.join(h.home, ".dawg", "agents", "mine.md");
    await put(file, mine("acceptEdits"));
    const session = await h.engine.createSession({ cwd: h.project, agent: "mine" });
    expect(session.mode).toBe("acceptEdits");
    const id = session.id;
    await session.close();

    // The agent changed: the resumed session follows it.
    await put(file, mine("plan"));
    const resumed = await h.engine.resumeSession(id);
    expect(resumed.mode).toBe("plan");
    await resumed.close();

    // The agent is gone: the session falls back to the settings' mode.
    await rm(file);
    const gone = await h.engine.resumeSession(id);
    expect(gone.agentName).toBeNull();
    expect(gone.mode).toBe("default");
    await gone.close();

    // A mode the person chose is theirs from then on.
    await put(file, mine("acceptEdits"));
    const back = await h.engine.resumeSession(id);
    expect(back.mode).toBe("acceptEdits");
    back.setMode("default");
    await back.close();
    await put(file, mine("plan"));
    const chosen = await h.engine.resumeSession(id);
    expect(chosen.mode).toBe("default");
    await chosen.close();
  });

  it("loses bypassPermissions on resume once the agent's approval is gone", async () => {
    h = await start({
      files: { ".dawg/agents/boss.md": agentFile("boss", "permissionMode: bypassPermissions\n") },
    });
    const trust = createTrustStore({ storeRoot: h.storeRoot, homeDir: h.home });
    const approval = await trust.approval(h.project);
    await trust.decide(h.project, approval?.hash ?? "", true);
    const engine = h.newEngine({ trust });
    const session = await engine.createSession({ cwd: h.project, agent: "boss" });
    expect(session.mode).toBe("bypassPermissions");
    const id = session.id;
    await session.close();
    // It now lets a command run without asking: the approval no longer covers it.
    await put(
      path.join(h.project, ".dawg", "agents", "boss.md"),
      agentFile("boss", "permissionMode: bypassPermissions\ntools: Read, Bash(ls *)\n"),
    );
    expect((await trust.approval(h.project))?.approved).toBe(false);
    const resumed = await engine.resumeSession(id);
    expect(resumed.mode).toBe("default");
    await resumed.close();
  });

  it("is worked out again by /clear, while a mode the person chose carries over", async () => {
    h = await start({});
    const file = path.join(h.home, ".dawg", "agents", "mine.md");
    await put(file, mine("acceptEdits"));
    const session = await h.engine.createSession({ cwd: h.project, agent: "mine" });
    await put(file, mine("plan"));
    const cleared = await h.engine.clearSession(session.id);
    expect(cleared.mode).toBe("plan");
    cleared.setMode("acceptEdits");
    await put(file, mine("default"));
    const again = await h.engine.clearSession(cleared.id);
    expect(again.mode).toBe("acceptEdits");
    await again.close();
  });
});

// -----------------------------------------------------------------------------------------------

describe("a plugin's agent", () => {
  it("can run as the session, named by --agent or by the agent setting", async () => {
    h = await start({});
    const engine = h.newEngine({});
    const src = path.join(h.root, "src", "crew");
    await put(
      path.join(src, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "crew", version: "1.0.0", description: "A crew of agents" }),
    );
    await put(path.join(src, "agents", "reviewer.md"), agentFile("reviewer", "", "PLUGIN-BODY"));
    const preview = await engine.plugins.preview(h.project, src);
    await engine.plugins.install(h.project, preview.previewId);
    const parts = await engine.plugins.components(h.project, h.project);
    const name = parts.agents.find((def) => def.name.endsWith("reviewer"))?.name;
    expect(name).toBeDefined();
    if (name === undefined) return;

    const named = await engine.createSession({ cwd: h.project, agent: name });
    expect(named.agentName).toBe(name);
    expect(named.prefix.system.content).toContain("PLUGIN-BODY");
    await named.close();

    // Installing wrote the plugin into the person's settings; the agent joins it there.
    const settingsFile = path.join(h.home, ".dawg", "settings.json");
    const settings = JSON.parse(await readFile(settingsFile, "utf8").catch(() => "{}"));
    await put(settingsFile, JSON.stringify({ ...settings, agent: name }));
    const set = await engine.createSession({ cwd: h.project });
    expect(set.agentName).toBe(name);
    await set.close();
  });
});

// -----------------------------------------------------------------------------------------------

describe("no agent, asked for", () => {
  it("runs the session as dawg itself whatever the setting names, and the listing names the file", async () => {
    h = await start({
      files: {
        ".dawg/agents/writer.md": agentFile("writer", ""),
        ".dawg/settings.json": JSON.stringify({ agent: "writer" }),
      },
    });
    const listing = await projectSubagents({
      homeDir: h.home,
      storeRoot: h.storeRoot,
      projectDir: h.project,
      trust: createTrustStore({ storeRoot: h.storeRoot, homeDir: h.home }),
    });
    expect(listing.defaultAgent).toMatchObject({
      name: "writer",
      source: { path: path.join(h.project, ".dawg", "settings.json"), scope: "project" },
    });
    const usual = await h.engine.createSession({ cwd: h.project });
    expect(usual.agentName).toBe("writer");
    await usual.close();
    const none = await h.engine.createSession({ cwd: h.project, agent: null });
    expect(none.agentName).toBeNull();
    // `/clear` keeps it that way.
    const cleared = await h.engine.clearSession(none.id);
    expect(cleared.agentName).toBeNull();
    await cleared.close();
  });
});
