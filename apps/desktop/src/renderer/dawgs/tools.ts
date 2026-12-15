/**
 * A dawg's tools as a person is shown them (Phase 6, milestone 4): five plain things it can do,
 * each standing for the real tools that do it. The record's `tools` is still "all" or a list of
 * real names; nothing here is sent.
 *
 * Reading and writing files are always on: the engine keeps Read, Write and Edit whatever the list
 * says, since a dawg's memory is files it reads and writes (engine dawgs/role.ts). A switch that
 * did nothing would be a lie.
 *
 * Every tool the engine offers is in a group or in `LEFT_OUT`, which a test holds to the engine's
 * own list (engine-host/dawg-tools.test.ts).
 */
import type { DawgList } from "@dawg/protocol";
import { TOOL_GROUP_NAMES } from "./words.ts";

export type ToolGroupId = keyof typeof TOOL_GROUP_NAMES;

export interface ToolGroup {
  id: ToolGroupId;
  name: string;
  /** The one that tells whether the group is on comes first. */
  tools: readonly string[];
  /** Always on. */
  fixed: boolean;
}

export const TOOL_GROUPS: readonly ToolGroup[] = [
  { id: "read", name: TOOL_GROUP_NAMES.read, tools: ["Read", "Glob", "Grep"], fixed: true },
  {
    id: "write",
    name: TOOL_GROUP_NAMES.write,
    tools: ["Write", "Edit", "NotebookEdit"],
    fixed: true,
  },
  {
    id: "run",
    name: TOOL_GROUP_NAMES.run,
    tools: [
      "Bash",
      "TaskStop",
      "Monitor",
      // A preview is a server that a command of the project starts.
      "PreviewStart",
      "PreviewStop",
      "PreviewServers",
      "PreviewNavigate",
      "PreviewSnapshot",
      "PreviewScreenshot",
      "PreviewClick",
      "PreviewType",
      "PreviewFill",
      "PreviewPress",
      "PreviewConsole",
      "PreviewResize",
    ],
    fixed: false,
  },
  { id: "search", name: TOOL_GROUP_NAMES.search, tools: ["WebSearch"], fixed: false },
  { id: "open", name: TOOL_GROUP_NAMES.open, tools: ["WebFetch"], fixed: false },
  // Milestone 6: who it may hand work to is a grant; whether it hands work at all is this.
  { id: "hand", name: TOOL_GROUP_NAMES.hand, tools: ["DawgSend", "DawgList"], fixed: false },
];

/** In no group, and why a person is not asked about them. They stay as the list has them. */
export const LEFT_OUT: Readonly<Record<string, string>> = {
  AskUserQuestion: "How it asks the person something",
  TodoWrite: "Its own list of steps, shown in the Tasks pane",
  EnterPlanMode: "The mode, which is set in the header",
  ExitPlanMode: "The mode, which is set in the header",
  Skill: "Its skills have their own switches",
  Agent: "Subagents have no more than it has itself",
  SendMessage: "Goes with Agent",
  Workflow: "Subagents, run by a script",
  CronCreate: "A schedule, which the person approves each time",
  CronList: "Goes with CronCreate",
  CronDelete: "Goes with CronCreate",
  ScheduleWakeup: "Goes with CronCreate",
  LSP: "Looks things up in code it can read",
  "mcp__*": "MCP servers have their own switches",
  ToolSearch: "Goes with MCP servers",
  CallMcpTool: "Goes with MCP servers",
  ListMcpResourcesTool: "Goes with MCP servers",
  ReadMcpResourceTool: "Goes with MCP servers",
};

const EVERY_TOOL = [...TOOL_GROUPS.flatMap(({ tools }) => tools), ...Object.keys(LEFT_OUT)];

export function isGroupOn(group: ToolGroup, list: DawgList): boolean {
  return group.fixed || list === "all" || list.includes(group.tools[0] ?? "");
}

/** The list with a group turned on or off. What it names beside the group stays. */
export function withGroup(group: ToolGroup, list: DawgList, on: boolean): DawgList {
  if (group.fixed || isGroupOn(group, list) === on) return list;
  const names = list === "all" ? EVERY_TOOL : list;
  const others = names.filter((name) => !group.tools.includes(name));
  const next = on ? [...others, ...group.tools] : others;
  return EVERY_TOOL.every((name) => next.includes(name)) ? "all" : next;
}
