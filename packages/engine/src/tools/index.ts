/**
 * The built-in tools. `CORE_TOOLS` is in a fixed order because the tool list is part of every
 * request's prefix: reordering it would throw away the prompt cache.
 */
import type { AnyTool } from "../contracts/index.ts";
import { bashTool, taskStopTool } from "./bash/index.ts";
import { editTool } from "./edit/index.ts";
import { globTool } from "./glob/index.ts";
import { grepTool } from "./grep/index.ts";
import { lspTool } from "./lsp/index.ts";
import { monitorTool } from "./monitor/index.ts";
import { notebookEditTool } from "./notebook/index.ts";
import { readTool } from "./read/index.ts";
import { SCHEDULE_TOOLS } from "./schedule/index.ts";
import { webFetchTool } from "./web-fetch/index.ts";
import { webSearchTool } from "./web-search/index.ts";
import { writeTool } from "./write/index.ts";

export {
  type BackgroundTaskInfo,
  type BackgroundTaskStatus,
  type BackgroundTasks,
  getBackgroundTasks,
  getShellState,
} from "./bash/index.ts";
export { fileTracker } from "./files/index.ts";
export { RipgrepNotFoundError, resolveRipgrep } from "./ripgrep/index.ts";
export * from "./web-fetch/index.ts";
export * from "./web-search/index.ts";
export {
  bashTool,
  editTool,
  globTool,
  grepTool,
  lspTool,
  notebookEditTool,
  readTool,
  taskStopTool,
  writeTool,
};

export const CORE_TOOLS: readonly AnyTool[] = [
  readTool,
  writeTool,
  editTool,
  globTool,
  grepTool,
  bashTool,
  taskStopTool,
];

/**
 * The web tools, after the core and interactive tools in the default order so adding them left
 * the earlier tools' place in the prefix alone. WebSearch is offered only to sessions opened
 * while a search service is configured (`ToolDefinition.offered`).
 */
export const WEB_TOOLS: readonly AnyTool[] = [webFetchTool, webSearchTool];

/**
 * Added (Phase 5, round 6): the scheduling tools (CronCreate, CronList, CronDelete,
 * ScheduleWakeup) and Monitor, after the web tools in the default order (../schedule).
 */
export const SCHEDULING_TOOLS: readonly AnyTool[] = [...SCHEDULE_TOOLS, monitorTool];

/**
 * Added (Phase 5, round 6): NotebookEdit and the LSP tool, after the scheduling tools in the
 * default order. A session is offered LSP only when one of its language servers could run
 * (../lsp, ../runtime/session.ts).
 */
export const CODE_TOOLS: readonly AnyTool[] = [notebookEditTool, lspTool];
