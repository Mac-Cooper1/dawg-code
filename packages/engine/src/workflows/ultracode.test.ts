/**
 * Round 8: what reaches the model with a prompt: saved and plugin workflows that came or went
 * while the session was open, a changed size guideline, ultracode, and the `ultracode` keyword;
 * and the settings that decide them. The manager is read from temporary folders only.
 */
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginWorkflow } from "@dawg/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type WorkflowHost, WorkflowManager } from "./manager.ts";
import type { WorkflowLauncher } from "./run.ts";
import { type WorkflowPreferences, workflowPreferences } from "./settings.ts";
import {
  guidelineAdvice,
  guidelineChangedNote,
  mentionsUltracode,
  personWords,
  ULTRACODE_KEYWORD_NOTE,
  ULTRACODE_NOTE,
} from "./ultracode.ts";

let root: string;
let home: string;
let project: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "dawg-workflow-notes-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  await mkdir(path.join(project, ".git"), { recursive: true });
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const MINE = `export const meta = { name: 'mine', description: 'Does my thing.' }
return await agent('Do it')`;

async function put(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

function preferences(extra: Partial<WorkflowPreferences> = {}): WorkflowPreferences {
  return {
    sizeGuideline: { value: "medium", chosen: false, file: null },
    ultracode: false,
    keywordTrigger: true,
    problems: [],
    ...extra,
  };
}

/** A manager over the temporary folders, bound to a host that answers only what notes need. */
async function manager(state: { prefs: WorkflowPreferences; off?: string | null }) {
  const m = await WorkflowManager.load({ homeDir: home, cwd: project, projectDir: project });
  const host = {
    sessionId: "s1",
    sessionDir: path.join(root, "session"),
    cwd: project,
    projectDir: project,
    storedEvents: () => [],
    environment: () => ({}),
    workflowsOff: () => state.off ?? null,
    preferences: () => state.prefs,
  } as unknown as WorkflowHost;
  m.bind(host, {} as WorkflowLauncher);
  return m;
}

const typed = (text: string) => ({ text, typed: true, offered: true });

/** The notes for one prompt that was accepted, so the model counts as told of them. */
function said(m: WorkflowManager, input: Parameters<WorkflowManager["turnNotes"]>[0]): string[] {
  const { notes, told } = m.turnNotes(input);
  told();
  return notes;
}

describe("mentionsUltracode", () => {
  it("finds the word, and not inside code or another word", () => {
    for (const text of [
      "ultracode: fix the flaky tests",
      "Please ULTRACODE this.",
      "go\nultracode",
    ]) {
      expect(mentionsUltracode(text)).toBe(true);
    }
    for (const text of [
      "what does `ultracode` do?",
      "```\nultracode\n```",
      "ultracoder",
      "my-ultracode-branch",
      "ultracode_mode",
      "nothing here",
    ]) {
      expect(mentionsUltracode(text)).toBe(false);
    }
  });
});

describe("workflowPreferences", () => {
  it("takes each setting from the first file that sets it well, and reports one it ignored", async () => {
    const high = path.join(root, "high.json");
    const low = path.join(root, "low.json");
    await writeFile(high, JSON.stringify({ ultracode: true, workflowSizeGuideline: "huge" }));
    await writeFile(
      low,
      JSON.stringify({
        ultracode: false,
        workflowSizeGuideline: "small",
        workflowKeywordTriggerEnabled: false,
      }),
    );
    const out = workflowPreferences([
      { path: path.join(root, "missing.json"), exists: false },
      { path: high, exists: true },
      { path: low, exists: true },
    ]);
    expect(out).toMatchObject({
      sizeGuideline: { value: "small", chosen: true, file: low },
      ultracode: true,
      keywordTrigger: false,
    });
    expect(out.problems).toHaveLength(1);
    expect(out.problems[0]).toContain("workflowSizeGuideline");
    expect(workflowPreferences([])).toEqual(preferences());
  });
});

describe("the person's words (round 8 review)", () => {
  it("leave out a failing check's log and what was attached, a review comment's quote included", () => {
    const prompt = {
      content: [
        { type: "text" as const, text: "Failing check: ultracode (CI)\n```\nultracode\n```" },
        { type: "image" as const, mediaType: "image/png", data: "AA==" },
        {
          type: "text" as const,
          text: 'A comment on the changes:\n\nsrc/ultracode.ts:3\n>   "ultracode": true,',
        },
        { type: "text" as const, text: "Why does this fail?" },
      ],
      checkLogParts: [0],
      attachedParts: [2],
    };
    expect(personWords(prompt)).toBe("Why does this fail?");
    expect(mentionsUltracode(personWords(prompt))).toBe(false);
    // Without the marks, the same prompt would ask for a workflow.
    expect(mentionsUltracode(personWords({ content: prompt.content }))).toBe(true);
    expect(
      personWords({
        ...prompt,
        content: [...prompt.content, { type: "text", text: "ultracode: fix it" }],
      }),
    ).toBe("Why does this fail?\nultracode: fix it");
  });
});

describe("the size guideline", () => {
  it("reads as advice the model may set aside", () => {
    expect(guidelineAdvice("small")).toContain("aim for fewer than 5 agents");
    expect(guidelineAdvice("unrestricted")).toContain("Size each workflow to its task.");
  });

  it("reaches the model as a note once it changes after the prompt was built", async () => {
    const state = { prefs: preferences() };
    const m = await manager(state);
    expect(m.described().guideline).toBe("medium");
    expect(said(m, typed("hi"))).toEqual([]);
    state.prefs = preferences({
      sizeGuideline: { value: "small", chosen: true, file: "settings.json" },
    });
    expect(said(m, typed("hi"))).toEqual([guidelineChangedNote("small")]);
    expect(said(m, typed("hi"))).toEqual([]);
  });

  it("is told again with the next prompt when a hook refused the one it came with (review, round 8)", async () => {
    const state = { prefs: preferences() };
    const m = await manager(state);
    m.described();
    state.prefs = preferences({
      sizeGuideline: { value: "large", chosen: true, file: "settings.json" },
    });
    // A UserPromptSubmit hook refuses the prompt: its notes are never written, nor counted.
    expect(m.turnNotes(typed("hi")).notes).toEqual([guidelineChangedNote("large")]);
    expect(said(m, typed("hi again"))).toEqual([guidelineChangedNote("large")]);
    expect(said(m, typed("and again"))).toEqual([]);
  });
});

describe("ultracode", () => {
  it("adds its note to every prompt while on, from the setting or this session's choice", async () => {
    const state = { prefs: preferences({ ultracode: true }) };
    const m = await manager(state);
    m.described();
    expect(m.ultracode).toBe(true);
    expect(said(m, typed("fix it"))).toEqual([ULTRACODE_NOTE]);
    expect(said(m, { text: "fix it", typed: false, offered: true })).toEqual([ULTRACODE_NOTE]);
    m.setUltracode(false);
    expect(m.ultracode).toBe(false);
    expect(said(m, typed("fix it"))).toEqual([]);
    m.setUltracode(true);
    expect(said(m, typed("fix it"))).toEqual([ULTRACODE_NOTE]);
    // Without the Workflow tool there is nothing to ask for.
    expect(said(m, { text: "fix it", typed: true, offered: false })).toEqual([]);
  });

  it("is off, and says nothing, while workflows are off", async () => {
    const state = { prefs: preferences({ ultracode: true }), off: "disableWorkflows is true." };
    const m = await manager(state);
    expect(m.ultracode).toBe(false);
    expect(said(m, typed("ultracode: fix it"))).toEqual([]);
  });

  it("asks for one workflow when the person types the keyword, unless the keyword is turned off", async () => {
    const state = { prefs: preferences() };
    const m = await manager(state);
    m.described();
    expect(said(m, typed("ultracode: fix the flaky tests"))).toEqual([ULTRACODE_KEYWORD_NOTE]);
    expect(said(m, typed("fix the flaky tests"))).toEqual([]);
    // Not from text nobody typed (a hook's, a scheduled task's), nor inside code.
    expect(said(m, { text: "ultracode it", typed: false, offered: true })).toEqual([]);
    expect(said(m, typed("what is `ultracode`?"))).toEqual([]);
    state.prefs = preferences({ keywordTrigger: false });
    expect(said(m, typed("ultracode: fix it"))).toEqual([]);
  });
});

describe("workflows that appear while a session is open", () => {
  it("are read again when the folders change, and the model is told of each change once", async () => {
    const state = { prefs: preferences() };
    const m = await manager(state);
    expect(m.described().workflows).toEqual([]);
    let changes = 0;
    const off = m.onChange(() => {
      changes += 1;
    });
    expect(await m.refresh()).toBe(false);

    const file = path.join(home, ".dawg", "workflows", "mine.js");
    await put(file, MINE);
    expect(await m.refresh()).toBe(true);
    expect(m.version).toBe(1);
    expect(changes).toBe(1);
    expect(m.saved.byName.get("mine")?.path).toBe(file);
    const notes = said(m, typed("hi"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("The saved workflows changed while this session was open.");
    expect(notes[0]).toContain("- mine: Does my thing.");
    expect(said(m, typed("hi"))).toEqual([]);
    expect(await m.refresh()).toBe(false);

    // A project's file is named only: its words are someone else's until approved.
    await put(
      path.join(project, ".dawg", "workflows", "theirs.js"),
      MINE.replace("mine", "theirs"),
    );
    expect(await m.refresh()).toBe(true);
    expect(said(m, typed("hi"))[0]).toContain(
      "- theirs (from the project's files; runs only once the person has approved it)",
    );

    await unlink(file);
    expect(await m.refresh()).toBe(true);
    expect(said(m, typed("hi"))).toEqual([
      "The saved workflows changed while this session was open.\nNo longer available: mine.",
    ]);
    off();
    await put(file, MINE);
    expect(await m.refresh()).toBe(true);
    expect(changes).toBe(3);
  });

  it("takes a plugin's workflows in when the plugin files change after the first look", async () => {
    const m = await manager({ prefs: preferences() });
    const pluginDir = path.join(root, "store", "acme");
    const script = `export const meta = { name: 'release-audit', description: 'Audits a release.' }
return await agent('Audit')`;
    const workflow: PluginWorkflow = {
      plugin: "acme",
      path: path.join(pluginDir, "workflows", "release-audit.js"),
      rel: "workflows/release-audit.js",
      source: {
        path: path.join(pluginDir, "workflows", "release-audit.js"),
        origin: "claude",
        scope: "user",
        plugin: "acme@market",
      },
      script,
      problem: null,
    };
    let signature = "one";
    let loads = 0;
    const plugins = {
      signature: async () => signature,
      load: async () => {
        loads += 1;
        return { workflows: [workflow], folders: [pluginDir] };
      },
    };
    // The first look only notes the files: the session read its plugins as it opened.
    expect(await m.refresh(plugins)).toBe(false);
    expect(loads).toBe(0);
    expect(await m.refresh(plugins)).toBe(false);
    signature = "two";
    expect(await m.refresh(plugins)).toBe(true);
    expect(loads).toBe(1);
    expect(m.saved.byName.has("acme:release-audit")).toBe(true);
    expect(said(m, typed("hi"))[0]).toContain(
      "- acme:release-audit (from the plugin acme): Audits a release.",
    );
  });
});
