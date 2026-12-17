/**
 * Phase 6, milestone 4: every tool the engine offers is in one of the groups a person is shown for
 * a dawg, or left out on purpose. Compared here, where the engine can be read.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CODE_TOOLS,
  CORE_TOOLS,
  INTERACTIVE_TOOLS,
  MCP_RESOURCE_TOOLS,
  PREVIEW_TOOLS,
  SCHEDULING_TOOLS,
  STARTING_ROLES,
  WEB_TOOLS,
} from "@dawg/engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isGroupOn, LEFT_OUT, TOOL_GROUPS, withGroup } from "../renderer/dawgs/tools.ts";
import type { HostToMain } from "../shared/engine-host-messages.ts";
import { createRealEngine, type RealHostedEngine } from "./real-engine.ts";

let root: string;
let hosted: RealHostedEngine | null = null;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-tool-groups-"));
});
afterEach(async () => {
  await hosted?.dispose();
  hosted = null;
  await rm(root, { recursive: true, force: true });
});

const grouped = TOOL_GROUPS.flatMap(({ tools }) => tools);
const group = (id: string) => {
  const found = TOOL_GROUPS.find((one) => one.id === id);
  if (found === undefined) throw new Error(`No group ${id}`);
  return found;
};

/** What a session is offered, the tools the engine makes for each session included. */
async function offeredToASession(): Promise<string[]> {
  const sent: HostToMain[] = [];
  hosted = createRealEngine({
    dataRoot: path.join(root, "data"),
    homeDir: root,
    ripgrepPath: null,
    send: (message) => sent.push(message),
    log: () => {},
  });
  const cwd = path.join(root, "project");
  await mkdir(cwd);
  const creating = hosted.engine.createSession({ cwd });
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  hosted.receive({
    type: "model-grant",
    requestId: sent[0] !== undefined && "requestId" in sent[0] ? sent[0].requestId : "",
    grant: {
      modelId: "local",
      endpoint: {
        kind: "remote",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "local",
        contextWindow: 131_072,
        capabilities: { tools: true, vision: false, reasoning: false, cacheControl: false },
      },
      generation: 1,
    },
  });
  return (await creating).prefix.tools.map(({ name }) => name);
}

describe("the groups of tools", () => {
  it("hold every tool the engine offers, or leave it out on purpose", async () => {
    const offered = [
      ...(await offeredToASession()),
      // Offered only where something is set up: a search service, a language server, a preview.
      ...[CORE_TOOLS, INTERACTIVE_TOOLS, WEB_TOOLS, SCHEDULING_TOOLS, CODE_TOOLS, PREVIEW_TOOLS]
        .flat()
        .map(({ name }) => name),
      ...MCP_RESOURCE_TOOLS.map(({ name }) => name),
      // Milestone 6: offered only in a dawg's chats and runs.
      "DawgList",
      "DawgSend",
    ];
    expect(offered).toEqual(expect.arrayContaining(["Agent", "Workflow", "Bash"]));
    const known = new Set([...grouped, ...Object.keys(LEFT_OUT)]);
    expect([...new Set(offered)].filter((name) => !known.has(name))).toEqual([]);
  });

  it("name each tool once", () => {
    const all = [...grouped, ...Object.keys(LEFT_OUT)];
    expect(new Set(all).size).toBe(all.length);
  });

  it("shows what each starting role can do", () => {
    const on = (id: string) =>
      TOOL_GROUPS.filter((one) =>
        isGroupOn(one, STARTING_ROLES.find((role) => role.id === id)?.tools ?? []),
      ).map(({ name }) => name);
    // Milestone 6: "all" hands out work too.
    expect(on("builder")).toHaveLength(6);
    expect(on("builder")).toContain("Hand out work");
    expect(on("writer")).toEqual(["Read files", "Write files", "Search the web", "Open sites"]);
    expect(on("reviewer")).toContain("Run commands");
  });

  it("takes a group out of everything and puts it back", () => {
    const less = withGroup(group("run"), "all", false);
    expect(less).not.toBe("all");
    expect(less).toEqual(expect.arrayContaining(["Read", "Write", "Edit", "WebFetch", "Agent"]));
    expect(less).not.toContain("Bash");
    expect(less).not.toContain("Monitor");
    expect(isGroupOn(group("run"), less)).toBe(false);
    expect(withGroup(group("run"), less, true)).toBe("all");
  });

  it("keeps the names it does not know, and leaves what is always on alone", () => {
    const list = ["Read", "Write", "Edit", "WebFetch", "mcp__calendar"];
    const next = withGroup(group("open"), list, false);
    expect(next).toEqual(["Read", "Write", "Edit", "mcp__calendar"]);
    expect(withGroup(group("search"), next, true)).toEqual([...next, "WebSearch"]);
    expect(withGroup(group("write"), list, false)).toBe(list);
    expect(isGroupOn(group("write"), [])).toBe(true);
  });
});
