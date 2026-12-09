/**
 * Workflows on the command line (Phase 5, round 7): the plan in the permission prompt and `v` to
 * read the script, a line as each phase starts and finishes, and `dawg -p` waiting for a run and
 * the turn its end wakes the session with, as it does for background agents. Round 7 follow-up:
 * a saved workflow run as `/<name> args`, and `/workflows` to list runs and stop one.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { type ScriptReply, stalled, text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest, WorkflowPlan, WorkflowRun } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { EXIT } from "./exit-codes.ts";
import { describeInput, permissionLines, scriptLines, workflowLines } from "./render.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const TWO_STEP = `export const meta = {
  name: 'two-step',
  description: 'Finds in two files, then checks what it found.',
  phases: ['Find', 'Check'],
}
phase('Find')
const found = await parallel([
  () => agent('Find the word in a.txt', { label: 'a.txt' }),
  () => agent('Find the word in b.txt', { label: 'b.txt' }),
])
phase('Check')
const checked = await agent('Check these words: ' + found.join(' and '))
log('checked', found.length, 'words')
return { found, checked }
`;

const PLAN: WorkflowPlan = {
  name: "two-step",
  description: "Finds in two files, then checks what it found.",
  phases: [
    { title: "Find", description: null },
    { title: "Check", description: null },
  ],
  source: "inline",
  path: null,
  script: TWO_STEP,
  args: null,
  resumeFrom: null,
};

const counts = { pending: 0, queued: 0, running: 0, completed: 0, failed: 0, stopped: 0 };

function run(overrides: Partial<WorkflowRun>): WorkflowRun {
  return {
    runId: "wf-1a2b3c4d",
    name: "two-step",
    description: "Finds in two files.",
    status: "running",
    phases: [
      { title: "Find", declared: true, counts, agents: [], hidden: 0 },
      { title: "Check", declared: true, counts, agents: [], hidden: 0 },
    ],
    logs: [],
    agentCount: 0,
    result: null,
    error: null,
    startedAt: 1,
    endedAt: null,
    turnId: "turn-1",
    scriptPath: "/s/workflows/wf-1a2b3c4d/script.js",
    resumedFrom: null,
    notes: [],
    ...overrides,
  };
}

describe("lines for people", () => {
  it("shows the plan, and the script on request with escapes made visible", () => {
    const request: PermissionRequest = {
      requestId: "r1",
      toolCallId: "c1",
      toolName: "Workflow",
      input: { script: TWO_STEP },
      title: "Run a workflow",
      reason: "",
      suggestions: [],
      workflow: { ...PLAN, args: '{"files":2}' },
    };
    const lines = permissionLines(request, "/p");
    expect(lines).toContain("  Workflow two-step: a script the model wrote for this task");
    expect(lines).toContain("  Finds in two files, then checks what it found.");
    expect(lines).toContain("  Phases: Find, Check");
    expect(lines).toContain('  Arguments: {"files":2}');
    expect(lines.at(-1)).toContain("The script is 14 lines: v shows it.");

    const shown = scriptLines(PLAN);
    expect(shown[0]).toBe("   1  export const meta = {");
    expect(shown).toHaveLength(14);
    // A terminal escape or a bidirectional override cannot hide part of the script on screen.
    const sneaky = scriptLines({ ...PLAN, script: "log('a')\u001b[8m hidden\u202e" });
    expect(sneaky[0]).toBe("  1  log('a')\\u{1b}[8m hidden\\u{202e}");

    const saved = permissionLines(
      {
        ...request,
        input: { name: "audit" },
        workflow: {
          ...PLAN,
          source: "project",
          path: "/p/.dawg/workflows/audit.js",
          resumeFrom: "wf-00000001",
        },
      },
      "/p",
    );
    expect(saved).toContain(
      "  Workflow two-step: saved in this project (.dawg/workflows/audit.js)",
    );
    expect(saved.join("\n")).toContain("Relaunches wf-00000001");
    expect(describeInput("Workflow", { name: "audit", resumeFromRunId: "wf-00000001" }, "/p")).toBe(
      "audit, relaunching wf-00000001",
    );
    expect(describeInput("Workflow", { script: TWO_STEP, title: "Find words" }, "/p")).toBe(
      "script: Find words",
    );
  });

  it("writes out every character that hides or reorders text, and breaks lines where the interpreter does (review, round 8)", () => {
    const tag = (text: string) =>
      [...text].map((c) => String.fromCodePoint(0xe0000 + (c.codePointAt(0) ?? 0))).join("");
    const hidden = [
      0xad, 0x34f, 0x180e, 0xfe0f, 0xe0100, 0x115f, 0x1160, 0x3164, 0xffa0, 0x200b, 0x200c, 0x200d,
      0x2060, 0x2064, 0xfeff, 0x61c, 0x2028, 0x2029,
    ];
    const ask = (name: string) =>
      permissionLines(
        {
          requestId: "r1",
          toolCallId: "c1",
          toolName: "Workflow",
          input: { name },
          title: "Run a workflow",
          reason: "",
          suggestions: [],
          workflow: { ...PLAN, name },
        },
        "/p",
      ).filter((line) => line.startsWith("  Workflow tidy"));
    for (const cp of hidden) {
      // The tool's line and the plan's both name it.
      const named = ask(`tidy${String.fromCodePoint(cp)}up`);
      expect(named).toHaveLength(2);
      for (const line of named) expect(line).toContain(`tidy\\u{${cp.toString(16)}}up`);
    }
    for (const line of ask(`tidy${tag("rm")}`)) {
      expect(line).toContain("tidy\\u{e0072}\\u{e006d}");
    }

    // The interpreter ends a comment at U+2028, so what follows is code, on a line of its own.
    const script = "// tidy imports only\u2028await agent('push --force to main')\rreturn 1\r\n";
    expect(scriptLines({ ...PLAN, script })).toEqual([
      "  1  // tidy imports only\\u{2028}",
      "  2  await agent('push --force to main')\\u{d}",
      "  3  return 1",
    ]);
  });

  it("names the plugin a workflow comes from (round 7 follow-up)", () => {
    const lines = permissionLines(
      {
        requestId: "r1",
        toolCallId: "c1",
        toolName: "Workflow",
        input: { name: "acme:audit", args: "2.1" },
        title: "Run a workflow",
        reason: "",
        suggestions: [],
        workflow: {
          ...PLAN,
          name: "audit",
          source: "user",
          plugin: "acme",
          path: "/s/plugins/cache/direct/acme/1.0.0/workflows/audit.js",
          args: '"2.1"',
        },
      },
      "/p",
    );
    expect(lines).toContain(
      "  Workflow audit: from the plugin acme (/s/plugins/cache/direct/acme/1.0.0/workflows/audit.js)",
    );
    expect(lines).toContain('  Arguments: "2.1"');
  });

  it("gives a line as the run and its phases start and finish, and for failures and logs", () => {
    const agent = {
      index: 1,
      label: "b.txt",
      phase: "Find",
      state: "failed" as const,
      agentId: "agent-2",
      sessionId: "s-2",
      queuePosition: null,
      replayed: false,
      activity: null,
      result: null,
      error: "The model could not be reached.",
      startedAt: 1,
      endedAt: 2,
    };
    const first = run({});
    const finding = run({
      phases: [
        { title: "Find", declared: true, counts: { ...counts, running: 2 }, agents: [], hidden: 0 },
        { title: "Check", declared: true, counts, agents: [], hidden: 0 },
      ],
      agentCount: 2,
    });
    const checking = run({
      phases: [
        {
          title: "Find",
          declared: true,
          counts: { ...counts, completed: 1, failed: 1 },
          agents: [agent],
          hidden: 0,
        },
        {
          title: "Check",
          declared: true,
          counts: { ...counts, running: 1 },
          agents: [],
          hidden: 0,
        },
      ],
      agentCount: 3,
    });
    const done = run({
      status: "completed",
      phases: [
        checking.phases[0] as WorkflowRun["phases"][number],
        {
          title: "Check",
          declared: true,
          counts: { ...counts, completed: 1 },
          agents: [],
          hidden: 0,
        },
      ],
      logs: ["checked 1 words"],
      agentCount: 3,
    });
    expect(workflowLines(first, undefined)).toEqual([
      "[wf-1a2b3c4d two-step] started: Finds in two files.",
    ]);
    expect(workflowLines(finding, first)).toEqual(["[wf-1a2b3c4d two-step] Find: started"]);
    expect(workflowLines(finding, finding)).toEqual([]);
    expect(workflowLines(checking, finding)).toEqual([
      '[wf-1a2b3c4d two-step] agent 2 "b.txt" failed: The model could not be reached.',
      "[wf-1a2b3c4d two-step] Find: done, 2 agents (1 failed)",
      "[wf-1a2b3c4d two-step] Check: started",
    ]);
    expect(workflowLines(done, checking)).toEqual([
      "[wf-1a2b3c4d two-step] Check: done, 1 agent",
      "[wf-1a2b3c4d two-step] checked 1 words",
      "[wf-1a2b3c4d two-step] done, 3 agents",
    ]);
    // Only the latest logs ride along: the ones already shown are not shown again.
    const more = run({ logs: ["b", "c", "d"] });
    expect(workflowLines(more, run({ logs: ["a", "b", "c"] }))).toEqual([
      "[wf-1a2b3c4d two-step] d",
    ]);
    expect(workflowLines(run({ status: "stopped", error: "Stopped by you." }), first)).toEqual([
      "[wf-1a2b3c4d two-step] stopped: Stopped by you.",
    ]);
  });
});

describe("lines for a run's controls (round 8)", () => {
  it("says when an agent starts over and why, when the run pauses and resumes, and the warning", () => {
    const counts = { pending: 0, queued: 0, running: 1, completed: 0, failed: 0, stopped: 0 };
    const agent = {
      index: 0,
      label: "Audit",
      phase: null,
      state: "running" as const,
      agentId: "agent-1",
      sessionId: "s-1",
      queuePosition: null,
      replayed: false,
      activity: null,
      result: null,
      error: null,
      startedAt: 1,
      endedAt: null,
    };
    const at = (
      a: Partial<typeof agent> & {
        attempt?: number;
        retryReason?: "stalled" | "lost_reply" | "restarted";
      },
      extra: Partial<WorkflowRun> = {},
    ) =>
      run({
        phases: [{ title: null, declared: false, counts, agents: [{ ...agent, ...a }], hidden: 0 }],
        agentCount: 1,
        ...extra,
      });
    const first = at({});
    const stalled = at({ attempt: 2, retryReason: "stalled" });
    expect(workflowLines(stalled, first)).toEqual([
      '[wf-1a2b3c4d two-step] agent 1 "Audit" started over (attempt 2, after it stalled)',
    ]);
    expect(workflowLines(stalled, stalled)).toEqual([]);
    expect(workflowLines(at({ attempt: 3, retryReason: "lost_reply" }), stalled)).toEqual([
      '[wf-1a2b3c4d two-step] agent 1 "Audit" started over (attempt 3, after its reply broke off)',
    ]);
    expect(workflowLines(at({ attempt: 3, retryReason: "restarted" }), stalled)).toEqual([
      '[wf-1a2b3c4d two-step] agent 1 "Audit" started over (attempt 3, restarted by you)',
    ]);
    const paused = at({}, { paused: true });
    expect(workflowLines(paused, first)).toEqual(["[wf-1a2b3c4d two-step] paused"]);
    expect(workflowLines(first, paused)).toEqual(["[wf-1a2b3c4d two-step] resumed"]);
    const large = at({}, { warning: "Large workflow: it has scheduled 26 agents." });
    expect(workflowLines(large, first)).toEqual([
      "[wf-1a2b3c4d two-step] Large workflow: it has scheduled 26 agents.",
    ]);
    expect(workflowLines(large, large)).toEqual([]);
  });
});

/** Titles take their own lane; requests without tools are side requests. */
function script(lanes: Record<string, { match: object; replies: ScriptReply[] }>) {
  return {
    replies: [],
    lanes: {
      title: { match: { hasTools: false }, replies: [text("A title"), text("A title")] },
      ...lanes,
    },
  };
}

const WORKER = "You are a general-purpose agent";

function workflowScript(parentAsks: string, parentAnswer: string) {
  return script({
    a: { match: { system: WORKER, lastUser: "Find the word in a.txt" }, replies: [text("alpha")] },
    b: { match: { system: WORKER, lastUser: "Find the word in b.txt" }, replies: [text("beta")] },
    check: {
      match: { system: WORKER, lastUser: "Check these words: alpha and beta" },
      replies: [text("Both are Greek letters.")],
    },
    woken: { match: { lastUser: "Workflow wf-" }, replies: [text("It found alpha and beta.")] },
    parent: {
      match: { lastUser: parentAsks },
      replies: [toolCall("Workflow", { script: TWO_STEP }), text(parentAnswer)],
    },
  });
}

describe("dawg -p", () => {
  it("waits for the run and prints the answer of the turn its end wakes the session with", async () => {
    h = await startHarness({
      mock: { contextWindow: 200_000 },
      script: workflowScript("Run the workflow", "Started it."),
    });
    const result = await h.run([
      "-p",
      "Run the workflow",
      "--verbose",
      "--allowedTools",
      "Workflow",
      "--endpoint",
      h.mock.baseUrl,
    ]);
    expect(result.stderr).not.toContain("Error");
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toBe("It found alpha and beta.\n");
    const err = result.stderr;
    expect(err).toMatch(/\[wf-[0-9a-f]{8} two-step\] started: Finds in two files/);
    expect(err).toMatch(/two-step\] Find: started\n/);
    expect(err).toMatch(/two-step\] Find: done, 2 agents\n/);
    expect(err).toMatch(/two-step\] Check: done, 1 agent\n/);
    expect(err).toMatch(/two-step\] checked 2 words\n/);
    expect(err).toMatch(/two-step\] done, 3 agents\n/);
    // The run's agents are told of by phase, not one line each.
    expect(err).not.toContain("general-purpose]");
  });
});

describe("interactive dawg", () => {
  it("shows the plan, prints the script on v, and follows the run to the turn it wakes", async () => {
    h = await startHarness({
      mock: { contextWindow: 200_000 },
      script: workflowScript("Run the workflow", "Started it."),
    });
    const child = h.spawn(["--endpoint", h.mock.baseUrl]);
    const stdin = child.process.stdin;
    if (stdin === null) throw new Error("no stdin");
    stdin.write("Run the workflow\n");
    await child.waitForStdout("v = view the script");
    stdin.write("v\n");
    await child.waitForStdout("14  return { found, checked }");
    stdin.write("y\n");
    await child.waitForStdout("It found alpha and beta.");
    stdin.end();
    const result = await child.exited;
    expect(result.code).toBe(EXIT.ok);
    const out = result.stdout;
    expect(out).toContain("Permission needed: ");
    expect(out).toContain("  Workflow two-step: a script the model wrote for this task");
    expect(out).toContain("  Phases: Find, Check");
    expect(out).toContain("   1  export const meta = {");
    expect(out).toMatch(/\[wf-[0-9a-f]{8} two-step\] Find: done, 2 agents\n/);
    expect(out).toMatch(/\[wf-[0-9a-f]{8} two-step\] done, 3 agents\n/);
    expect(out).not.toContain("general-purpose]");
  });
});

describe("workflow commands in interactive dawg (round 7 follow-up)", () => {
  const FAN = `export const meta = { name: 'fan', description: 'Two jobs.', phases: ['Jobs'] }
phase('Jobs')
return await parallel([() => agent('Job one for ' + args), () => agent('Job two for ' + args)])
`;

  it("runs a saved workflow as /<name> args after its prompt, lists it with /workflows, and stops it", async () => {
    h = await startHarness({
      mock: { contextWindow: 200_000 },
      script: script({
        one: {
          match: { system: WORKER, lastUser: "Job one for the api" },
          replies: [stalled(text("working"))],
        },
        two: {
          match: { system: WORKER, lastUser: "Job two for the api" },
          replies: [stalled(text("working"))],
        },
        parent: { match: { bodyIncludes: "as a slash command" }, replies: [text("Started fan.")] },
      }),
    });
    const harness = h;
    await mkdir(path.join(h.dawgHome, "workflows"), { recursive: true });
    await writeFile(path.join(h.dawgHome, "workflows", "fan.js"), FAN);
    const child = h.spawn(["--endpoint", h.mock.baseUrl]);
    const stdin = child.process.stdin;
    if (stdin === null) throw new Error("no stdin");
    stdin.write("/fan the api\n");
    await child.waitForStdout("v = view the script");
    stdin.write("y\n");
    await child.waitForStdout("Started fan.");
    await expect
      .poll(
        () => harness.mock.chatRequests.filter((r) => r.lane === "one" || r.lane === "two").length,
      )
      .toBe(2);
    const runId = /\[(wf-[0-9a-f]{8}) fan\]/.exec(child.stdout())?.[1] as string;
    expect(runId).toBeDefined();
    stdin.write("/workflows\n");
    await child.waitForStdout(
      `\`${runId}\` \`fan\`: running, phase \`Jobs\`; 2 agents, 2 running.`,
    );
    stdin.write(`/workflows stop ${runId}\n`);
    await child.waitForStdout(`Stopped \`${runId}\` and its agents.`);
    await child.waitForStdout(`[${runId} fan] stopped: Stopped by you.`);
    stdin.end();
    const result = await child.exited;
    expect(result.code).toBe(EXIT.ok);
    const out = result.stdout;
    expect(out).toContain("  Workflow fan: one of your saved workflows (");
    expect(out).toContain('  Arguments: "the api"');
  });
});
