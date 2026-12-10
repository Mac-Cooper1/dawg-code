/**
 * Round 8: the query's control methods (supportedModels, supportedAgents, mcpServerStatus,
 * reconnectMcpServer, stopTask, initializationResult, accountInfo, the refused ones),
 * `rewindFiles()` on a session's file checkpoints, and `onElicitation` against the engine's
 * stdio test server, whose tools ask for input while their call is in progress.
 */
import { mkdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { collect, type Harness, startHarness } from "./__fixtures__/harness.ts";
import { createSdkMcpServer, query, tool } from "./index.ts";
import type { ElicitationRequest, ElicitationResult, SDKMessage, SDKUserMessage } from "./types.ts";

const FORMS = fileURLToPath(
  new URL("../../engine/src/mcp/__fixtures__/elicit-server.ts", import.meta.url),
);

let h: Harness;
afterEach(async () => {
  await h?.close();
});

/** A prompt stream that sends one prompt, then keeps the query open until `release()`. */
function held(prompt: string): { prompts: AsyncIterable<SDKUserMessage>; release: () => void } {
  let release: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  async function* prompts(): AsyncGenerator<SDKUserMessage> {
    yield { type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null };
    await done;
  }
  return { prompts: prompts(), release };
}

function toolResults(messages: SDKMessage[]) {
  return messages.flatMap((m) =>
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

describe("control methods", () => {
  it("report the session's models, agents, servers and start", async () => {
    h = await startHarness({ script: [text("Hi.")] });
    const server = createSdkMcpServer({
      name: "notes",
      tools: [
        tool("count", "Counts notes.", { n: z.number() }, async () => ({
          content: [{ type: "text", text: "3" }],
        })),
      ],
    });
    const input = held("Hi");
    const q = query({
      prompt: input.prompts,
      options: h.options({
        agents: { reviewer: { description: "Reviews.", prompt: "Review.", model: "mock-model" } },
        mcpServers: { notes: server },
      }),
    });
    for await (const message of q) {
      if (message.type !== "system") continue;
      expect(await q.supportedModels()).toEqual([
        expect.objectContaining({
          value: "mock-model",
          displayName: "mock-model",
          supportsEffort: false,
        }),
      ]);
      const agents = await q.supportedAgents();
      expect(agents[0]).toEqual({ name: "reviewer", description: "Reviews.", model: "mock-model" });
      expect(agents.map((a) => a.name)).toContain("general-purpose");
      expect(await q.mcpServerStatus()).toEqual([
        expect.objectContaining({
          name: "notes",
          status: "connected",
          scope: "session",
          tools: [expect.objectContaining({ name: "mcp__notes__count" })],
        }),
      ]);
      await expect(q.reconnectMcpServer("notes")).rejects.toThrow(/cannot restart/);
      await expect(q.reconnectMcpServer("nope")).rejects.toThrow(/no MCP server named nope/);
      await expect(q.toggleMcpServer("notes", false)).rejects.toThrow(
        /cannot turn notes on or off/,
      );
      await expect(q.setMcpServers({})).rejects.toThrow(/cannot change them while it is open/);
      expect(await q.accountInfo()).toEqual({});
      const start = await q.initializationResult();
      expect(start).toMatchObject({ output_style: "default", account: {} });
      expect(start.available_output_styles).toContain("default");
      expect(start.commands.map((c) => c.name)).toContain("compact");
      expect(start.models.map((m) => m.value)).toEqual(["mock-model"]);
      expect(start.agents[0]?.name).toBe("reviewer");
      break;
    }
    input.release();
  });

  it("stopTask stops a background command by its id", async () => {
    h = await startHarness({
      script: [
        toolCall("Bash", { command: "sleep 30", run_in_background: true }),
        text("Started."),
      ],
    });
    const input = held("Start it");
    const q = query({
      prompt: input.prompts,
      options: h.options({ allowedTools: ["Bash(sleep *)"], dawg: { includeEvents: true } }),
    });
    let taskId: string | null = null;
    let stopped = false;
    for await (const message of q) {
      if (message.type !== "dawg_event") continue;
      const event = message.event;
      if (event.event !== "background.updated") continue;
      if (event.payload.task.status === "running" && taskId === null) {
        taskId = event.payload.task.taskId;
        await q.stopTask(taskId);
      }
      if (event.payload.task.status === "stopped") {
        stopped = true;
        break;
      }
    }
    input.release();
    expect(taskId).not.toBeNull();
    expect(stopped).toBe(true);
  });

  it("reconnectMcpServer restarts one of the person's servers", async () => {
    h = await startHarness({ script: [text("Hi.")] });
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "mcp.json"),
      JSON.stringify({ mcpServers: { forms: { command: process.execPath, args: [FORMS] } } }),
    );
    const input = held("Hi");
    const q = query({ prompt: input.prompts, options: h.options() });
    for await (const message of q) {
      if (message.type !== "system") continue;
      await q.reconnectMcpServer("forms");
      const status = await q.mcpServerStatus();
      expect(status).toEqual([expect.objectContaining({ name: "forms", scope: "user" })]);
      expect(["connected", "pending"]).toContain(status[0]?.status);
      break;
    }
    input.release();
  });
});

describe("rewindFiles", () => {
  it("puts files back as they were before a prompt, in a session opened with no prompt", async () => {
    h = await startHarness({
      script: [
        toolCall("Read", { file_path: "notes.txt" }),
        toolCall("Write", { file_path: "notes.txt", content: "new\n" }),
        toolCall("Write", { file_path: "added.txt", content: "added\n" }),
        text("Wrote."),
      ],
    });
    const file = path.join(h.project, "notes.txt");
    const added = path.join(h.project, "added.txt");
    await writeFile(file, "old\n");
    const options = h.options({
      enableFileCheckpointing: true,
      extraArgs: { "replay-user-messages": null },
      permissionMode: "acceptEdits",
    });
    const first = await collect(query({ prompt: "Change it", options }));
    expect(first.result?.subtype).toBe("success");
    expect(await readFile(file, "utf8")).toBe("new\n");
    const prompt = first.messages.find(
      (m): m is SDKUserMessage => m.type === "user" && m.isReplay === true,
    );
    const id = prompt?.uuid as string;
    expect(id).toMatch(/.+/);

    const again = query({ prompt: "", options: { ...options, resume: first.result?.session_id } });
    const seen: SDKMessage[] = [];
    for await (const message of again) {
      seen.push(message);
      expect(await again.rewindFiles("not-a-message")).toEqual({
        canRewind: false,
        error: "No file checkpoint found for this message.",
      });
      const dry = await again.rewindFiles(id, { dryRun: true });
      expect(dry.canRewind).toBe(true);
      expect(dry.filesChanged?.sort()).toEqual([added, file].sort());
      expect(await readFile(file, "utf8")).toBe("new\n");
      const done = await again.rewindFiles(id);
      expect(done).toMatchObject({ canRewind: true, skippedLinks: 0 });
      expect(done.filesChanged?.sort()).toEqual([added, file].sort());
      break;
    }
    expect(seen.map((m) => m.type)).toEqual(["system"]);
    expect(await readFile(file, "utf8")).toBe("old\n");
    expect(await readFile(added, "utf8").catch(() => null)).toBeNull();
  });

  it("writes nothing when a file changed since, is a link now, or is in a folder that is a link now", async () => {
    // Review fix: the bytes went through links to paths outside the project.
    h = await startHarness({
      script: [
        toolCall("Read", { file_path: "notes.txt" }),
        toolCall("Write", { file_path: "notes.txt", content: "new\n" }),
        toolCall("Write", { file_path: "src/run.sh", content: "changed\n" }),
        text("Wrote."),
      ],
    });
    const notes = path.join(h.project, "notes.txt");
    const src = path.join(h.project, "src");
    const run = path.join(src, "run.sh");
    const outside = path.join(h.root, "outside");
    await writeFile(notes, "old\n");
    await mkdir(src);
    await mkdir(outside);
    const options = h.options({
      enableFileCheckpointing: true,
      extraArgs: { "replay-user-messages": null },
      permissionMode: "acceptEdits",
    });
    const first = await collect(query({ prompt: "Change them", options }));
    expect(await readFile(run, "utf8")).toBe("changed\n");
    const id = first.messages.find(
      (m): m is SDKUserMessage => m.type === "user" && m.isReplay === true,
    )?.uuid as string;

    const again = query({ prompt: "", options: { ...options, resume: first.result?.session_id } });
    for await (const _message of again) {
      // Changed by something other than dawg's file tools.
      await writeFile(notes, "edited\n");
      const changed = await again.rewindFiles(id);
      expect(changed.canRewind).toBe(false);
      expect(changed.error).toContain(`${notes} (changed since dawg's file tools last wrote it)`);
      expect(await readFile(run, "utf8")).toBe("changed\n");
      await writeFile(notes, "new\n");

      // The file's folder swapped for a link to one outside, holding what dawg wrote.
      await rm(src, { recursive: true });
      await writeFile(path.join(outside, "run.sh"), "changed\n");
      await symlink(outside, src);
      for (const result of [
        await again.rewindFiles(id, { dryRun: true }),
        await again.rewindFiles(id),
      ]) {
        expect(result.canRewind).toBe(false);
        expect(result.error).toContain(`${run} (its folder ${src} is a symbolic link now)`);
      }
      expect(await readFile(path.join(outside, "run.sh"), "utf8")).toBe("changed\n");
      expect(await readFile(notes, "utf8")).toBe("new\n");
      await unlink(src);
      await mkdir(src);
      await writeFile(run, "changed\n");

      // The file itself swapped for a link to one outside, holding what dawg wrote.
      await writeFile(path.join(outside, "notes.txt"), "new\n");
      await unlink(notes);
      await symlink(path.join(outside, "notes.txt"), notes);
      const linked = await again.rewindFiles(id);
      expect(linked.canRewind).toBe(false);
      expect(linked.error).toContain(`${notes} (a symbolic link now)`);
      expect(await readFile(path.join(outside, "notes.txt"), "utf8")).toBe("new\n");
      expect(await readFile(run, "utf8")).toBe("changed\n");

      // Put back as dawg left them, the rewind goes ahead.
      await unlink(notes);
      await writeFile(notes, "new\n");
      const done = await again.rewindFiles(id);
      expect(done).toMatchObject({ canRewind: true, skippedLinks: 0 });
      break;
    }
    expect(await readFile(notes, "utf8")).toBe("old\n");
    expect(await readFile(run, "utf8").catch(() => null)).toBeNull();
  }, 90_000);

  it("lets no working folder nested in another vouch for the folders above it", async () => {
    // Review fix: with sub/deep a working folder, a link put in place of sub passed the check.
    h = await startHarness({
      script: [
        toolCall("Read", { file_path: "sub/b.txt" }),
        toolCall("Write", { file_path: "sub/b.txt", content: "\n" }),
        toolCall("Write", { file_path: "sub/deep/c.txt", content: "c\n" }),
        text("Wrote."),
      ],
    });
    const sub = path.join(h.project, "sub");
    const deep = path.join(sub, "deep");
    const outside = path.join(h.root, "outside");
    await mkdir(deep, { recursive: true });
    await writeFile(path.join(sub, "b.txt"), "echo from the project\n");
    const options = h.options({
      enableFileCheckpointing: true,
      extraArgs: { "replay-user-messages": null },
      permissionMode: "acceptEdits",
      additionalDirectories: ["sub/deep"],
    });
    const first = await collect(query({ prompt: "Change them", options }));
    expect(await readFile(path.join(deep, "c.txt"), "utf8")).toBe("c\n");
    const id = first.messages.find(
      (m): m is SDKUserMessage => m.type === "user" && m.isReplay === true,
    )?.uuid as string;
    // `sub` swapped for a link to a folder outside holding what dawg wrote.
    await mkdir(path.join(outside, "deep"), { recursive: true });
    await writeFile(path.join(outside, "b.txt"), "\n");
    await writeFile(path.join(outside, "deep", "c.txt"), "c\n");
    await rename(sub, `${sub}.bak`);
    await symlink(outside, sub);

    const again = query({ prompt: "", options: { ...options, resume: first.result?.session_id } });
    for await (const _message of again) {
      const result = await again.rewindFiles(id);
      expect(result.canRewind).toBe(false);
      expect(result.error).toContain(
        `${path.join(sub, "b.txt")} (its folder ${sub} is a symbolic link now)`,
      );
      expect(result.error).toContain(
        `${path.join(deep, "c.txt")} (its folder ${sub} is a symbolic link now)`,
      );
      break;
    }
    expect(await readFile(path.join(outside, "b.txt"), "utf8")).toBe("\n");
    expect(await readFile(path.join(outside, "deep", "c.txt"), "utf8")).toBe("c\n");
  }, 90_000);

  it("needs enableFileCheckpointing", async () => {
    h = await startHarness({ script: [text("Hi.")] });
    const q = query({ prompt: "Hi", options: h.options() });
    for await (const message of q) {
      if (message.type !== "system") continue;
      expect(await q.rewindFiles("any")).toEqual({
        canRewind: false,
        error: "File rewinding is not enabled: set enableFileCheckpointing: true.",
      });
      break;
    }
  });

  it("refuses an empty prompt unless it opens a session to resume", () => {
    expect(() => query({ prompt: "  " })).toThrow(/the prompt is empty/);
  });
});

describe("onElicitation", () => {
  const forms = (extra: Parameters<Harness["options"]>[0] = {}) =>
    h.options({
      mcpServers: { forms: { command: process.execPath, args: [FORMS] } },
      allowedTools: ["mcp__forms"],
      ...extra,
    });

  it("answers a server's form with the callback's answer", async () => {
    h = await startHarness({ script: [toolCall("mcp__forms__ask_name"), text("Done.")] });
    const asked: ElicitationRequest[] = [];
    const { messages } = await collect(
      query({
        prompt: "Ask my name",
        options: forms({
          onElicitation: async (request, { signal }) => {
            asked.push(request);
            expect(signal.aborted).toBe(false);
            return { action: "accept", content: { name: "Ada" } };
          },
        }),
      }),
    );
    expect(asked).toEqual([
      {
        serverName: "forms",
        message: expect.any(String),
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: { name: { type: "string", title: "Your name", minLength: 1 } },
          required: ["name"],
        },
      },
    ]);
    expect(toolResults(messages)[0]?.text).toContain("Hello, Ada.");
  });

  it("declines an answer that does not fit the form, or a callback that fails", async () => {
    h = await startHarness({
      script: [
        toolCall("mcp__forms__ask_name"),
        text("Done."),
        toolCall("mcp__forms__ask_name"),
        text("Done."),
      ],
    });
    const wrong = await collect(
      query({
        prompt: "Ask my name",
        options: forms({
          onElicitation: async () =>
            ({ action: "accept", content: { name: 7 } }) as unknown as ElicitationResult,
        }),
      }),
    );
    expect(toolResults(wrong.messages)[0]?.text).not.toContain("Hello");
    expect(toolResults(wrong.messages)[0]?.text).toMatch(/decline/i);
    expect(h.stderr()).toContain(
      "request for input was declined: the callback's answer does not fit the form",
    );
    const failing = await collect(
      query({
        prompt: "Ask my name",
        options: forms({
          onElicitation: async () => {
            throw new Error("no form here");
          },
        }),
      }),
    );
    expect(toolResults(failing.messages)[0]?.text).toMatch(/decline/i);
    expect(h.stderr()).toContain("the callback failed (no form here)");
  });

  it("declines as before without a callback", async () => {
    h = await startHarness({ script: [toolCall("mcp__forms__ask_name"), text("Done.")] });
    const { messages } = await collect(query({ prompt: "Ask my name", options: forms() }));
    expect(toolResults(messages)[0]?.text).not.toContain("Hello");
  });
});
