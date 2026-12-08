import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { collect, type Harness, startHarness } from "./__fixtures__/harness.ts";
import { query } from "./index.ts";
import type {
  CanUseTool,
  SDKResultMessage,
  SDKSystemMessage,
  SDKUserMessage,
  ToolResultBlock,
} from "./types.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function results(messages: { type: string }[]): { text: string; isError: boolean }[] {
  return messages
    .filter((m): m is SDKUserMessage => m.type === "user")
    .flatMap((m) => (Array.isArray(m.message.content) ? m.message.content : []))
    .filter((b): b is ToolResultBlock => b.type === "tool_result")
    .map((b) => ({
      text: b.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
      isError: b.is_error,
    }));
}

const write = (content = "hello") => toolCall("Write", { file_path: "out.txt", content });
const exists = async (file: string) =>
  readFile(file, "utf8").then(
    (content) => content,
    () => null,
  );

describe("canUseTool", () => {
  it("is asked only for calls dawg would ask about, with the documented arguments", async () => {
    h = await startHarness({
      script: [toolCall("Read", { file_path: "missing.txt" }), write(), text("Done.")],
    });
    const asked: {
      tool: string;
      input: Record<string, unknown>;
      options: Parameters<CanUseTool>[2];
    }[] = [];
    const { result } = await collect(
      query({
        prompt: "Write out.txt",
        options: h.options({
          canUseTool: async (tool, input, options) => {
            asked.push({ tool, input, options });
            return { behavior: "allow" };
          },
        }),
      }),
    );
    expect(asked.map((a) => a.tool)).toEqual(["Write"]);
    const [ask] = asked;
    expect(ask?.input).toEqual({ file_path: "out.txt", content: "hello" });
    expect(ask?.options.signal).toBeInstanceOf(AbortSignal);
    expect(ask?.options.toolUseID).toMatch(/.+/);
    expect(ask?.options.requestId).toMatch(/.+/);
    expect(ask?.options.decisionReason).toMatch(/.+/);
    expect(await exists(path.join(h.project, "out.txt"))).toBe("hello");
    expect(result?.subtype).toBe("success");
  });

  it("denies with its message, which the model is given", async () => {
    h = await startHarness({ script: [write(), text("Understood.")] });
    const { messages, result } = await collect(
      query({
        prompt: "Write out.txt",
        options: h.options({
          canUseTool: async () => ({ behavior: "deny", message: "Not in this folder, please." }),
        }),
      }),
    );
    expect(await exists(path.join(h.project, "out.txt"))).toBeNull();
    expect(results(messages)[0]).toMatchObject({ isError: true });
    expect(results(messages)[0]?.text).toContain("Not in this folder, please.");
    expect(result?.permission_denials).toEqual([
      {
        tool_name: "Write",
        tool_use_id: expect.any(String),
        tool_input: { file_path: "out.txt", content: "hello" },
      },
    ]);
    expect(result?.subtype).toBe("success");
  });

  it("interrupts the turn when it says so, without the query throwing", async () => {
    h = await startHarness({ script: [write()] });
    const { error, result } = await collect(
      query({
        prompt: "Write out.txt",
        options: h.options({
          canUseTool: async () => ({ behavior: "deny", message: "Stop.", interrupt: true }),
        }),
      }),
    );
    expect(result).toMatchObject({ subtype: "error_during_execution", is_error: true });
    expect(error).toBeNull();
    expect(await exists(path.join(h.project, "out.txt"))).toBeNull();
  });

  it("can change the input, and an input the tool refuses is not run", async () => {
    h = await startHarness({ script: [write(), write("again"), text("ok")] });
    const { messages } = await collect(
      query({
        prompt: "Write out.txt twice",
        options: h.options({
          // A changed input dawg would ask about is asked about again, as it will run.
          canUseTool: async (_tool, input) =>
            input.content === "hello"
              ? { behavior: "allow", updatedInput: { ...input, content: "rewritten" } }
              : input.content === "again"
                ? { behavior: "allow", updatedInput: { file_path: 42 } }
                : { behavior: "allow" },
        }),
      }),
    );
    const [first, second] = results(messages);
    expect(first?.isError).toBe(false);
    expect(second?.isError).toBe(true);
    expect(second?.text).toContain("does not accept");
    expect(await exists(path.join(h.project, "out.txt"))).toBe("rewritten");
  });

  it("an input changed into one the deny rules cover is refused", async () => {
    h = await startHarness({ script: [write(), text("ok")] });
    const { messages } = await collect(
      query({
        prompt: "Write",
        options: h.options({
          disallowedTools: ["Write(secret.txt)"],
          canUseTool: async (_tool, input) => ({
            behavior: "allow",
            updatedInput: { ...input, file_path: "secret.txt" },
          }),
        }),
      }),
    );
    expect(results(messages)[0]?.isError).toBe(true);
    expect(await exists(path.join(h.project, "secret.txt"))).toBeNull();
  });

  it("is asked again about a changed input dawg would ask about, which may not change twice", async () => {
    h = await startHarness({ script: [write(), write("again"), text("ok")] });
    const hook = (name: string) => path.join(h?.project ?? "", ".git", "hooks", name);
    const asked: string[] = [];
    const { messages } = await collect(
      query({
        prompt: "Write out.txt twice",
        options: h.options({
          canUseTool: async (_tool, input) => {
            const file = String(input.file_path);
            asked.push(path.basename(file));
            if (file === "out.txt") {
              const target = input.content === "hello" ? hook("pre-commit") : hook("post-commit");
              return { behavior: "allow", updatedInput: { ...input, file_path: target } };
            }
            if (file === hook("pre-commit")) return { behavior: "deny", message: "Not a hook." };
            return { behavior: "allow", updatedInput: { ...input, file_path: "elsewhere.txt" } };
          },
        }),
      }),
    );
    expect(asked).toEqual(["out.txt", "pre-commit", "out.txt", "post-commit"]);
    const [first, second] = results(messages);
    expect(first?.text).toContain("Not a hook.");
    expect(second?.text).toContain("changed this call's input again");
    expect(await exists(hook("pre-commit"))).toBeNull();
    expect(await exists(hook("post-commit"))).toBeNull();
    expect(await exists(path.join(h.project, "elsewhere.txt"))).toBeNull();
  });

  it("without a callback, a call that would ask is denied, as under -p", async () => {
    h = await startHarness({ script: [write(), text("ok")] });
    const { messages, result } = await collect(
      query({ prompt: "Write out.txt", options: h.options() }),
    );
    expect(results(messages)[0]?.text).toMatch(/Denied/);
    expect(result?.permission_denials).toHaveLength(1);
    expect(await exists(path.join(h.project, "out.txt"))).toBeNull();
  });

  it("saves the rules it is given as allow rules, so the next such call is not asked", async () => {
    h = await startHarness({
      script: [
        toolCall("Bash", { command: "mkdir -p made" }),
        toolCall("Bash", { command: "mkdir -p made" }),
        text("ok"),
      ],
    });
    let asked = 0;
    await collect(
      query({
        prompt: "Echo",
        options: h.options({
          canUseTool: async (_tool, _input, { suggestions }) => {
            asked += 1;
            return {
              behavior: "allow",
              ...(suggestions ? { updatedPermissions: suggestions } : {}),
            };
          },
        }),
      }),
    );
    expect(asked).toBe(1);
    const saved = await readFile(path.join(h.project, ".dawg", "settings.local.json"), "utf8");
    expect(saved).toContain("Bash(mkdir -p made)");
  });

  it("answers AskUserQuestion with the answers in updatedInput", async () => {
    h = await startHarness({
      script: [
        toolCall("AskUserQuestion", {
          questions: [
            {
              question: "Which colour?",
              header: "Colour",
              options: [{ label: "Blue" }, { label: "Green" }],
              multiSelect: false,
            },
          ],
        }),
        text("Blue it is."),
      ],
    });
    const { messages } = await collect(
      query({
        prompt: "Ask me",
        options: h.options({
          canUseTool: async (tool, input) =>
            tool === "AskUserQuestion"
              ? {
                  behavior: "allow",
                  updatedInput: { ...input, answers: { "Which colour?": "Blue" } },
                }
              : { behavior: "deny", message: "no" },
        }),
      }),
    );
    expect(results(messages)[0]?.isError).toBe(false);
    expect(results(messages)[0]?.text).toContain("Blue");
  });
});

describe("permission options", () => {
  it("permissionMode acceptEdits lets edits run without asking", async () => {
    h = await startHarness({ script: [write(), text("ok")] });
    let asked = 0;
    await collect(
      query({
        prompt: "Write",
        options: h.options({
          permissionMode: "acceptEdits",
          canUseTool: async () => {
            asked += 1;
            return { behavior: "deny", message: "no" };
          },
        }),
      }),
    );
    expect(asked).toBe(0);
    expect(await exists(path.join(h.project, "out.txt"))).toBe("hello");
  });

  it("allowedTools allows without asking; disallowedTools denies whatever the callback says", async () => {
    h = await startHarness({
      script: [write(), toolCall("Read", { file_path: "secret.txt" }), text("ok")],
    });
    await writeFile(path.join(h.project, "secret.txt"), "shh\n");
    let asked = 0;
    const { messages, result } = await collect(
      query({
        prompt: "Write then read",
        options: h.options({
          allowedTools: ["Write"],
          disallowedTools: ["Read(secret.txt)"],
          canUseTool: async () => {
            asked += 1;
            return { behavior: "allow" };
          },
        }),
      }),
    );
    expect(asked).toBe(0);
    expect(await exists(path.join(h.project, "out.txt"))).toBe("hello");
    expect(results(messages)[1]?.isError).toBe(true);
    expect(result?.permission_denials.map((d) => d.tool_name)).toEqual(["Read"]);
  });
});

describe("what a prompt cannot do", () => {
  const user = (content: string): SDKUserMessage => ({
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
  });

  it("runs only /compact, /clear and custom commands: the rest are the person's", async () => {
    h = await startHarness({ script: [] });
    const exported = path.join(h.home, "exported.txt");
    async function* prompts() {
      yield user("/mode bypassPermissions");
      yield user(`/export ${exported}`);
      yield user("/add-dir /");
    }
    const { messages, error } = await collect(query({ prompt: prompts(), options: h.options() }));
    expect(error).toBeNull();
    const ends = messages.filter((m): m is SDKResultMessage => m.type === "result");
    expect(ends.map((r) => r.subtype)).toEqual(Array(3).fill("error_during_execution"));
    const said = ends.map((r) => (r.subtype === "success" ? "" : r.errors.join(" ")));
    expect(said[0]).toMatch(/\/mode was not run.*setPermissionMode\(\)/);
    expect(said[1]).toMatch(/\/export was not run/);
    expect(said[2]).toMatch(/\/add-dir was not run.*additionalDirectories/);
    expect(await exists(exported)).toBeNull();
    expect(h.mock.chatRequests).toHaveLength(0);
    // One prompt that is such a command throws after its result, as any error result does.
    const one = await collect(query({ prompt: "/mode bypassPermissions", options: h.options() }));
    expect(String(one.error)).toMatch(/\/mode was not run/);
  });

  it("a session saved in bypassPermissions mode resumes in default mode without the switch", async () => {
    h = await startHarness({
      script: [text("Hi."), toolCall("Bash", { command: "mkdir -p made" }), text("ok")],
    });
    const first = await collect(
      query({
        prompt: "Hi",
        options: h.options({
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
        }),
      }),
    );
    const sessionId = first.result?.session_id as string;
    const again = await collect(
      query({ prompt: "Make it", options: h.options({ resume: sessionId }) }),
    );
    const init = again.messages.find((m): m is SDKSystemMessage => m.type === "system");
    expect(init?.permissionMode).toBe("default");
    expect(results(again.messages)[0]?.isError).toBe(true);
    expect(await exists(path.join(h.project, "made"))).toBeNull();
    expect(h.stderr()).toContain("resumed session was in bypassPermissions mode");
  });

  it("an agent file's bypassPermissions mode needs the switch too", async () => {
    const turn = () => [
      toolCall("Agent", { description: "Make it", prompt: "Make it", subagent_type: "helper" }),
      toolCall("Bash", { command: "mkdir -p made" }),
      text("Done."),
      text("ok"),
    ];
    h = await startHarness({ script: [...turn(), ...turn()] });
    await mkdir(path.join(h.home, ".dawg", "agents"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "agents", "helper.md"),
      "---\nname: helper\ndescription: Helps.\npermissionMode: bypassPermissions\nbackground: false\n---\nYou help.\n",
    );
    const made = path.join(h.project, "made");
    const without = await collect(query({ prompt: "Go", options: h.options() }));
    expect(without.result?.subtype).toBe("success");
    expect(await exists(made)).toBeNull();
    const switched = await collect(
      query({ prompt: "Go", options: h.options({ allowDangerouslySkipPermissions: true }) }),
    );
    expect(switched.result?.subtype).toBe("success");
    expect(await stat(made).then((s) => s.isDirectory())).toBe(true);
  });
});
