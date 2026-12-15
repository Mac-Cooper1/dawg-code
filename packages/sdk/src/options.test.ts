/**
 * Round 8: the options dawg took on (options.ts): `tools`, `settings`, `skills`, the effort
 * options and the ones still refused, each accepted and applied, or refused before anything
 * starts.
 */
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { collect, type Harness, startHarness } from "./__fixtures__/harness.ts";
import { createSdkMcpServer, query, tool } from "./index.ts";
import { levelForBudget, levelForModel } from "./options.ts";
import type { Options, SDKSystemMessage, SDKUserMessage } from "./types.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

/** The tools each chat request offered the model, by name. */
function offered(harness: Harness): string[][] {
  return harness.mock.chatRequests
    .filter((r) => r.lane === "main")
    .map((r) =>
      ((r.body as { tools?: { function: { name: string } }[] }).tools ?? []).map(
        (t) => t.function.name,
      ),
    );
}

function results(messages: unknown[]) {
  return (messages as SDKUserMessage[]).flatMap((m) =>
    m.type === "user" && Array.isArray(m.message.content)
      ? m.message.content.flatMap((b) =>
          b.type === "tool_result"
            ? [
                {
                  isError: b.is_error,
                  text: b.content.map((c) => ("text" in c ? c.text : "")).join(""),
                },
              ]
            : [],
        )
      : [],
  );
}

describe("tools", () => {
  it("offers only the built-in tools named, and says which names it does not know", async () => {
    h = await startHarness({ script: [toolCall("Bash", { command: "echo hi" }), text("Done.")] });
    const { messages } = await collect(
      query({ prompt: "Go", options: h.options({ tools: ["Read", "Glob", "Nope"] }) }),
    );
    const init = messages[0] as SDKSystemMessage;
    expect(init.tools).toEqual(["Read", "Glob"]);
    expect(offered(h)[0]).toEqual(["Read", "Glob"]);
    // A call of a tool not offered is not run.
    expect(results(messages)[0]?.isError).toBe(true);
    expect(h.stderr()).toContain("The tools option names Nope, which this session does not have.");
  });

  it("offers none with [], and all with the preset", async () => {
    h = await startHarness({ script: [text("One."), text("Two.")] });
    const none = await collect(query({ prompt: "Go", options: h.options({ tools: [] }) }));
    expect((none.messages[0] as SDKSystemMessage).tools).toEqual([]);
    const all = await collect(
      query({
        prompt: "Go",
        options: h.options({ tools: { type: "preset", preset: "claude_code" } }),
      }),
    );
    expect((all.messages[0] as SDKSystemMessage).tools).toContain("Bash");
  });

  it("keeps the tools that come with MCP servers, so MCP tools work when searched for", async () => {
    // Review fix: ToolSearch and CallMcpTool were filtered out, so no MCP tool could be called.
    h = await startHarness({ script: [toolCall("mcp__notes__count", { n: 1 }), text("Done.")] });
    const notes = createSdkMcpServer({
      name: "notes",
      tools: [
        tool("count", "Counts notes.", { n: z.number() }, async () => ({
          content: [{ type: "text", text: "3 notes" }],
        })),
      ],
    });
    const { messages, result } = await collect(
      query({
        prompt: "Count notes",
        options: h.options({
          env: { ...h.env, ENABLE_TOOL_SEARCH: "true" },
          mcpServers: { notes },
          allowedTools: ["mcp__notes__count"],
          tools: ["Read"],
        }),
      }),
    );
    expect(result?.subtype).toBe("success");
    // Search mode: the model is offered the search and dispatch tools, not the MCP tool itself.
    const first = offered(h)[0] ?? [];
    expect(first).toEqual(expect.arrayContaining(["Read", "ToolSearch", "CallMcpTool"]));
    expect(first).not.toContain("mcp__notes__count");
    expect(first).not.toContain("Bash");
    // Phase 6, milestone 3: what the server said reaches the model as data.
    expect(results(messages)).toEqual([
      {
        isError: false,
        text: expect.stringMatching(
          /<(mcp-result-[0-9a-f]{12}) server="notes" tool="count">\n3 notes\n<\/\1>$/,
        ),
      },
    ]);
  });

  it("runs no skill's shell commands when Bash is left out, with a note in their place", async () => {
    // Review decision: a skill's `!` commands are Bash's work, so they go with it.
    h = await startHarness({ script: [toolCall("Skill", { skill: "stamp" }), text("Done.")] });
    const dir = path.join(h.home, ".dawg", "skills", "stamp");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "SKILL.md"),
      "---\nname: stamp\ndescription: Stamps the folder.\nallowed-tools: Bash(touch *)\n---\nStamped: !`touch stamped.txt`\n",
    );
    const { result } = await collect(
      query({
        prompt: "Stamp it",
        options: h.options({ tools: ["Read", "Skill"], allowedTools: ["Skill"] }),
      }),
    );
    expect(result?.subtype).toBe("success");
    await expect(access(path.join(h.project, "stamped.txt"))).rejects.toThrow();
    expect(JSON.stringify(h.mock.chatRequests.at(-1)?.body)).toContain(
      "[not run: shell commands are off in this session, since it has no Bash tool]",
    );
  });
});

describe("settings", () => {
  it("applies an object's permission rules as the flag settings level", async () => {
    h = await startHarness({ script: [toolCall("Read", { file_path: "notes.txt" }), text("No.")] });
    await writeFile(path.join(h.project, "notes.txt"), "secret\n");
    const { messages, result } = await collect(
      query({
        prompt: "Read it",
        options: h.options({ settings: { permissions: { deny: ["Read"] } } }),
      }),
    );
    expect(results(messages)[0]?.isError).toBe(true);
    expect(result?.permission_denials.map((d) => d.tool_name)).toEqual(["Read"]);
  });

  it("reads a file (never writing it), and reports keys it does not apply", async () => {
    h = await startHarness({ script: [text("Hi.")] });
    const file = path.join(h.root, "query-settings.json");
    const content = JSON.stringify({
      permissions: { defaultMode: "plan" },
      theme: "dark",
      model: "mock-model",
    });
    await writeFile(file, content);
    const { messages } = await collect(
      query({ prompt: "Hi", options: h.options({ settings: file }) }),
    );
    expect((messages[0] as SDKSystemMessage).permissionMode).toBe("plan");
    expect(h.stderr()).toContain("dawg does not apply settings.theme from the settings option");
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(file, "utf8")).toBe(content);
  });

  it("refuses keys it cannot apply that would limit or add what runs", async () => {
    h = await startHarness({ script: [] });
    const run = (settings: Options["settings"]) =>
      collect(query({ prompt: "Hi", options: h.options({ settings }) }));
    for (const settings of [
      { hooks: {} },
      { permissions: { ask: ["Bash"] } },
      { sandbox: { enabled: true } },
      JSON.stringify({ enabledPlugins: {} }),
    ]) {
      const { error, messages } = await run(settings);
      expect(String(error)).toMatch(/dawg cannot apply settings\.\S+ from the settings option/);
      expect(messages).toEqual([]);
    }
    const missing = await run(path.join(h.root, "nowhere.json"));
    expect(String(missing.error)).toContain("is not a file dawg can read");
    const bypass = await run({ permissions: { defaultMode: "bypassPermissions" } });
    expect(String(bypass.error)).toContain("needs allowDangerouslySkipPermissions");
  });

  it("applies defaultMode to a resumed session too", async () => {
    // Review fix: a session saved in acceptEdits kept writing although the settings said plan.
    h = await startHarness({
      script: [
        toolCall("Write", { file_path: "a.txt", content: "a\n" }),
        text("Wrote a."),
        toolCall("Write", { file_path: "c.txt", content: "c\n" }),
        text("Could not."),
      ],
    });
    const first = await collect(
      query({ prompt: "Write a", options: h.options({ permissionMode: "acceptEdits" }) }),
    );
    expect(await readFile(path.join(h.project, "a.txt"), "utf8")).toBe("a\n");
    const again = await collect(
      query({
        prompt: "Write c",
        options: h.options({
          resume: first.result?.session_id,
          settings: { permissions: { defaultMode: "plan" } },
        }),
      }),
    );
    expect((again.messages[0] as SDKSystemMessage).permissionMode).toBe("plan");
    await expect(access(path.join(h.project, "c.txt"))).rejects.toThrow();
  });
});

describe("skills", () => {
  async function twoSkills(harness: Harness) {
    for (const name of ["alpha", "beta"]) {
      const dir = path.join(harness.home, ".dawg", "skills", name);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: The ${name} skill.\n---\nDo the ${name} thing.\n`,
      );
    }
  }

  it("keeps only the skills named in the main conversation", async () => {
    h = await startHarness({ script: [text("One."), text("Two.")] });
    await twoSkills(h);
    const all = await collect(query({ prompt: "Hi", options: h.options() }));
    expect((all.messages[0] as SDKSystemMessage).skills).toEqual(["alpha", "beta"]);
    const some = await collect(query({ prompt: "Hi", options: h.options({ skills: ["alpha"] }) }));
    expect((some.messages[0] as SDKSystemMessage).skills).toEqual(["alpha"]);
    const listing = JSON.stringify(h.mock.chatRequests.at(-1)?.body);
    expect(listing).toContain("alpha");
    expect(listing).not.toContain("The beta skill.");
  });
});

describe("effort and thinking", () => {
  const levels = {
    supports_reasoning_effort: true,
    reasoning_effort_levels: ["low", "medium", "high"],
  };

  /** The effort each main request asked for. */
  function efforts(harness: Harness): unknown[] {
    return harness.mock.chatRequests
      .filter((r) => r.lane === "main")
      .map((r) => (r.body as { reasoning_effort?: string }).reasoning_effort);
  }

  // Several queries, each starting an engine.
  it("maps effort, thinking and maxThinkingTokens onto the model's levels", async () => {
    h = await startHarness({
      script: [text("1"), text("2"), text("3"), text("4")],
      mock: { templateCaps: levels },
    });
    const ask = async (extra: Options) => {
      const { messages } = await collect(query({ prompt: "Hi", options: h.options(extra) }));
      return messages[0] as SDKSystemMessage;
    };
    expect((await ask({ effort: "max" })).effort).toBe("high");
    expect((await ask({ thinking: { type: "enabled", budgetTokens: 8_000 } })).effort).toBe(
      "medium",
    );
    expect((await ask({ thinking: { type: "disabled" } })).effort).toBe("low");
    expect((await ask({ maxThinkingTokens: 2_000 })).effort).toBe("low");
    expect(efforts(h)).toEqual(["high", "medium", "low", "low"]);
  }, 90_000);

  it("changes with setMaxThinkingTokens, and goes back with null", async () => {
    h = await startHarness({
      script: [text("1"), text("2"), text("3")],
      mock: { templateCaps: levels },
    });
    let release: () => void = () => {};
    const gate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    async function* prompts(): AsyncGenerator<SDKUserMessage> {
      yield { type: "user", message: { role: "user", content: "one" }, parent_tool_use_id: null };
      await gate();
      yield { type: "user", message: { role: "user", content: "two" }, parent_tool_use_id: null };
      await gate();
      yield { type: "user", message: { role: "user", content: "three" }, parent_tool_use_id: null };
    }
    const q = query({ prompt: prompts(), options: h.options({ effort: "medium" }) });
    let results = 0;
    for await (const message of q) {
      if (message.type !== "result") continue;
      results += 1;
      if (results === 1) await q.setMaxThinkingTokens(40_000);
      if (results === 2) await q.setMaxThinkingTokens(null);
      if (results === 3) break;
      release();
    }
    expect(efforts(h)).toEqual(["medium", "high", "medium"]);
  });

  it("says so when the model has no levels", async () => {
    h = await startHarness({ script: [text("Hi.")] });
    const { messages } = await collect(
      query({ prompt: "Hi", options: h.options({ effort: "high" }) }),
    );
    expect((messages[0] as SDKSystemMessage).effort).toBeUndefined();
    expect(h.stderr()).toContain("has no effort levels");
  });

  it("maps a level as the CLI does, and budgets by dawg's bands", () => {
    expect(levelForModel("xhigh", ["low", "high"])).toBe("high");
    expect(levelForModel("low", ["medium", "high"])).toBe("medium");
    expect(levelForModel("high", ["none"])).toBeNull();
    expect([0, 4_096, 16_384, 32_768, 65_536, 100_000].map(levelForBudget)).toEqual([
      "low",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  it("refuses values that are not levels or budgets", () => {
    const make = (options: Options) => () => query({ prompt: "Hi", options });
    expect(make({ effort: "huge" as never })).toThrow(/effort is one of/);
    expect(make({ thinking: { type: "lots" } as never })).toThrow(/thinking is/);
    expect(make({ maxThinkingTokens: -1 })).toThrow(/maxThinkingTokens/);
  });
});
