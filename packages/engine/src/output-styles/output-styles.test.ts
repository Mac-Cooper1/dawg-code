/**
 * Output styles on a whole engine with the real prompt assembler: a style's instructions at the
 * end of the prefix, the coding instructions kept or left out as documented, the prefix the same
 * bytes after a new choice until the next compaction or session, `/output-style`, and the
 * protocol's methods.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { createCommandRegistry } from "../commands/index.ts";
import { buildPromptPrefix, CORE_WITHOUT_CODING } from "../prompt/assembler.ts";
import { CORE_INSTRUCTIONS } from "../prompt/core.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import {
  type Harness,
  type HarnessOptions,
  startHarness,
} from "../runtime/__fixtures__/harness.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { BUILT_IN_STYLE_PROMPTS } from "./builtins.ts";
import { outputStyleHandlers } from "./host-handlers.ts";

let h: Harness | null = null;
afterEach(async () => {
  expect(h?.problems ?? []).toEqual([]);
  await h?.close();
  h = null;
});

const prompt = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

async function start(options: HarnessOptions = {}): Promise<Harness> {
  h = await startHarness({
    ...options,
    engine: { assembler: createPromptAssembler(), ...options.engine },
  });
  return h;
}

async function put(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

function userSettings(harness: Harness): string {
  return path.join(harness.home, ".dawg", "settings.json");
}

function command(harness: Harness, session: SessionRuntime, name: string, args: string) {
  return createCommandRegistry().run(name, {
    args,
    session,
    engine: harness.engine,
    homeDir: harness.home,
    settingsFlags: undefined,
    capabilities: {},
    describeEndpoint: () => null,
  });
}

describe("the assembler", () => {
  it("adds a style last and leaves out the coding section only when asked", () => {
    const base = { tools: [], instructions: "" };
    const plain = buildPromptPrefix(base).system.content;
    const kept = buildPromptPrefix({
      ...base,
      style: { name: "Concise", prompt: "Be brief.", keepCodingInstructions: true },
    }).system.content;
    expect(kept.startsWith(CORE_INSTRUCTIONS)).toBe(true);
    expect(kept.endsWith("# Output style: Concise\n\nBe brief.")).toBe(true);
    const dropped = buildPromptPrefix({
      ...base,
      style: { name: "Poet", prompt: "Rhyme.", keepCodingInstructions: false },
    }).system.content;
    expect(dropped.startsWith(CORE_WITHOUT_CODING)).toBe(true);
    expect(dropped).not.toContain("# How to work");
    expect(dropped).toContain("# Tool calls");
    expect(plain).toContain("# How to work");
    expect(plain).not.toContain("# Output style");
  });

  it("writes every built-in in dawg's own words, short enough for every request", () => {
    for (const [name, words] of Object.entries(BUILT_IN_STYLE_PROMPTS)) {
      expect(words.length, name).toBeLessThan(1200);
    }
    expect(Object.keys(BUILT_IN_STYLE_PROMPTS)).toEqual([
      "Proactive",
      "Concise",
      "Explanatory",
      "Learning",
    ]);
  });
});

describe("a session's style", () => {
  it("opens with the style the settings choose", async () => {
    const harness = await start({ script: [text("Hi.")] });
    await put(userSettings(harness), JSON.stringify({ outputStyle: "Explanatory" }));
    const session = await harness.engine.createSession({ cwd: harness.project });
    expect(session.outputStyle.name).toBe("Explanatory");
    expect(session.prefix.system.content).toContain("# Output style: Explanatory");
    expect(session.prefix.system.content).toContain("# How to work");
  });

  it("uses a custom style's file, without the coding section unless it keeps it", async () => {
    const harness = await start();
    await put(
      path.join(harness.project, ".dawg", "output-styles", "poet.md"),
      "---\nname: Poet\n---\nAnswer in rhyme.\n",
    );
    await put(
      path.join(harness.project, ".dawg", "settings.local.json"),
      JSON.stringify({ outputStyle: "Poet" }),
    );
    const session = await harness.engine.createSession({ cwd: harness.project });
    expect(session.prefix.system.content).toContain("# Output style: Poet\n\nAnswer in rhyme.");
    expect(session.prefix.system.content).not.toContain("# How to work");
  });

  it("keeps the prefix byte for byte after a new choice, until the next compaction", async () => {
    const harness = await start({ script: [text("One."), text("Two.")] });
    const session = await harness.engine.createSession({ cwd: harness.project });
    await session.run(prompt("first"));
    const before = session.prefix.system.content;
    expect(before).not.toContain("# Output style");

    await put(userSettings(harness), JSON.stringify({ outputStyle: "Concise" }));
    await session.run(prompt("second"));
    expect(session.prefix.system.content).toBe(before);
    for (let n = 0; n < harness.mock.chatRequests.length; n++) {
      const first = harness.mock.messages(n)[0] as { content: string };
      expect(first.content).toBe(before);
    }
    expect(session.outputStyle.name).toBe("default");

    // A new session uses it at once; this one at its next compaction.
    const next = await harness.engine.createSession({ cwd: harness.project });
    expect(next.prefix.system.content).toContain("# Output style: Concise");
    harness.mock.addReplies(text("Summary."));
    await session.compact();
    expect(session.outputStyle.name).toBe("Concise");
    expect(session.prefix.system.content).toContain("# Output style: Concise");
  });
});

describe("/output-style", () => {
  it("lists the styles and saves a choice in dawg's own local file", async () => {
    const harness = await start();
    await put(path.join(harness.home, ".claude", "output-styles", "teacher.md"), "Teach.\n");
    const session = await harness.engine.createSession({ cwd: harness.project });
    const listed = await command(harness, session, "output-style", "");
    const out = listed.kind === "output" ? listed.text : "";
    expect(out).toContain("This session uses the output style “default”.");
    expect(out).toContain("- Learning (built in)");
    expect(out).toContain("- teacher (~/.claude/output-styles/teacher.md)");
    expect(out).toContain("next session or compaction");

    const chose = await command(harness, session, "output-style", "Learning");
    expect(chose.kind === "output" ? chose.text : "").toContain(
      "Saved “Learning” as this project's output style in .dawg/settings.local.json.",
    );
    const saved = JSON.parse(
      await readFile(path.join(harness.project, ".dawg", "settings.local.json"), "utf8"),
    );
    expect(saved).toEqual({ outputStyle: "Learning" });
    await expect(command(harness, session, "output-style", "Pirate")).rejects.toThrow(
      /No output style is called “Pirate”/,
    );
  });
});

describe("the protocol's methods", () => {
  it("lists every style with the one chosen and the one a session uses, and selects one", async () => {
    const harness = await start();
    await put(path.join(harness.project, ".claude", "output-styles", "review.md"), "Review.\n");
    const session = await harness.engine.createSession({ cwd: harness.project });
    const handlers = outputStyleHandlers(harness.engine, harness.home);
    const rpc = { id: 1, signal: new AbortController().signal };
    const listed = await handlers["outputStyles.list"](
      { projectDir: harness.project, sessionId: session.id },
      rpc,
    );
    expect(listed.styles.map((s) => s.name)).toEqual([
      "default",
      "Proactive",
      "Concise",
      "Explanatory",
      "Learning",
      "review",
    ]);
    expect(listed.active).toBe("default");
    expect(listed.selected).toEqual({ value: null, name: "default", source: null, unknown: false });
    expect(listed.files.local).toBe(path.join(harness.project, ".dawg", "settings.local.json"));

    const selected = await handlers["outputStyles.select"](
      { projectDir: harness.project, name: "review" },
      rpc,
    );
    expect(selected.path).toBe(path.join(harness.project, ".dawg", "settings.local.json"));
    expect(selected.selected.name).toBe("review");
    const user = await handlers["outputStyles.select"](
      { projectDir: null, name: "Concise", scope: "user" },
      rpc,
    );
    expect(user.path).toBe(userSettings(harness));
    await expect(
      handlers["outputStyles.select"]({ projectDir: harness.project, name: "nope" }, rpc),
    ).rejects.toThrow(/No output style/);
  });
});
