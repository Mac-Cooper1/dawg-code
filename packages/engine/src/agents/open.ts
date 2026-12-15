/**
 * Opens a subagent's session runtime: creates its transcript under the parent's `subagents/`
 * folder (or opens the one it has, for another task), loads the settings and instruction files
 * of the folder it works in, and starts an ordinary runtime with the agent's role.
 *
 * The agent's event log starts with its own work: a fork's copied history is in its transcript
 * (the model sees it) but not described as events, so its transcript view shows what it did.
 */
import path from "node:path";
import { type InstructionSet, loadInstructions } from "@dawg/compat";
import type { ClientCapabilities, PermissionMode } from "@dawg/protocol";
import type { Message } from "../contracts/messages.ts";
import type { RequestPriority } from "../contracts/model.ts";
import type { SessionConfinement } from "../dawgs/confinement.ts";
import type { EngineContext } from "../runtime/context.ts";
import { EventLog } from "../runtime/event-log.ts";
import type { RuntimeInit, SessionRuntime } from "../runtime/session.ts";
import { loadSessionSettings } from "../runtime/settings-reload.ts";
import { type Sidecar, writeSidecar } from "../runtime/sidecar.ts";
import type { ModelConnection } from "../runtime/types.ts";
import { readSessionFile } from "../session/file.ts";
import type { SessionWriter } from "../session/writer.ts";
import type { SessionSkills } from "../skills/session-skills.ts";
import type { SubagentRole } from "./role.ts";
import { createChild, openChild } from "./store.ts";

export interface OpenChildRuntimeInput {
  ctx: EngineContext;
  /** `SessionRuntime.start`, passed in so this module does not import the runtime. */
  start: (init: RuntimeInit) => Promise<SessionRuntime>;
  parent: {
    sessionId: string;
    sessionDir: string;
    projectDir: string;
    model: string | null;
    effort: string | null;
    additionalDirectories: readonly string[];
    /** The parent's own MCP servers, which its agents share. */
    mcpServers?: Readonly<Record<string, unknown>>;
    /** The parent takes only its own servers (`--strict-mcp-config`). */
    strictMcpConfig?: boolean;
    /** Phase 6: how a dawg's chat reads instruction files and skills: not all are for a dawg. */
    loadInstructions?: typeof loadInstructions;
    loadSkills?: (input: { cwd: string; contextWindow: number }) => Promise<SessionSkills>;
    /**
     * Added (Phase 6, milestone 3): the confinement of the dawg whose chat this descends from. The
     * agent's settings, sandbox, rules and MCP servers are then its (../dawgs/confined-session.ts).
     */
    confinement?: SessionConfinement;
    /** Phase 6, milestone 10: the parent's priority, which every agent of it has. */
    priority: RequestPriority;
  };
  connection: ModelConnection;
  capabilities: ClientCapabilities;
  childId: string;
  cwd: string;
  create: {
    title: string;
    mode: PermissionMode;
    initialMessages: Message[];
    /**
     * Added (round 4): its effort level, mapped from the call's or its definition's `effort`;
     * absent for the parent's. Kept in its transcript, so it holds when it is sent more work.
     */
    effort?: string | null;
  } | null;
  role: SubagentRole;
}

/** Added (round 4): what an agent with `omitClaudeMd` gets: no instruction files at all. */
const NO_INSTRUCTIONS: InstructionSet = {
  files: [],
  problems: [],
  externalFiles: [],
  totalSize: 0,
  forFile: async () => ({ files: [], problems: [], externalFiles: [] }),
};

function mcpServersFor(
  parent: OpenChildRuntimeInput["parent"],
  role: SubagentRole,
): { mcpServers?: Readonly<Record<string, unknown>> } {
  const own = role.fork === null ? (role.mcp?.servers ?? {}) : {};
  const servers = { ...(parent.mcpServers ?? {}), ...own };
  return Object.keys(servers).length === 0 ? {} : { mcpServers: servers };
}

export async function openChildRuntime(input: OpenChildRuntimeInput): Promise<SessionRuntime> {
  const { ctx, parent, childId } = input;
  const writerOptions = { now: () => new Date(ctx.clock()), durability: "batched" as const };
  let writer: SessionWriter;
  let dir: string;
  let file: string;
  if (input.create !== null) {
    const created = await createChild({
      parentSessionDir: parent.sessionDir,
      childId,
      cwd: input.cwd,
      title: input.create.title,
      forkedFrom: input.role.fork === null ? null : { sessionId: parent.sessionId, seq: 0 },
      initialState: {
        mode: input.create.mode,
        model: parent.model,
        effort: input.create.effort === undefined ? parent.effort : input.create.effort,
        additionalDirectories: [...parent.additionalDirectories],
      },
      initialMessages: input.create.initialMessages,
      options: writerOptions,
    });
    writer = created.writer;
    dir = created.paths.dir;
    file = created.paths.file;
  } else {
    const opened = await openChild(parent.sessionDir, childId, writerOptions);
    writer = opened.writer;
    dir = opened.paths.dir;
    file = opened.paths.file;
  }
  let log: EventLog | null = null;
  try {
    await writer.flush();
    const { records } = await readSessionFile(file);
    log = EventLog.open(path.join(dir, "events.jsonl"), childId, ctx.clock);
    const cwd = writer.snapshot.meta.cwd;
    const { settings, stamp } =
      parent.confinement === undefined
        ? await loadSessionSettings({
            projectDir: cwd,
            localDir: parent.projectDir,
            homeDir: ctx.homeDir,
            ...(ctx.settingsFlags === undefined ? {} : { flags: ctx.settingsFlags }),
          })
        : await parent.confinement.settings(cwd, ctx.settingsFlags);
    // An agent whose definition sets `omitClaudeMd` starts without CLAUDE.md files and rules,
    // and none are added as it reads files (round 4).
    const instructions =
      input.role.omitClaudeMd === true
        ? NO_INSTRUCTIONS
        : await (parent.loadInstructions ?? loadInstructions)({
            cwd,
            homeDir: ctx.homeDir,
            projectDir: cwd,
            externalImports: ctx.externalImports,
          });
    const state = writer.snapshot.state;
    const sidecar: Sidecar = {
      v: 1,
      lastSeq: log.lastSeq,
      projectDir: parent.projectDir,
      mode: state.mode,
      model: state.model,
      effort: state.effort,
      lastTurnFailed: false,
      forkPoint: null,
    };
    await writeSidecar(dir, sidecar);
    return await input.start({
      ctx,
      writer,
      records,
      log,
      settings,
      settingsStamp: stamp,
      instructions,
      connection: input.connection,
      capabilities: input.capabilities,
      sessionDir: dir,
      sidecar,
      startSource: input.create === null ? "resume" : "startup",
      // Its own memory, when its file sets one (./memory.ts); never the project's.
      memory: input.role.memory?.index ?? null,
      subagent: input.role,
      ...(parent.loadSkills === undefined
        ? {}
        : {
            skills: await parent.loadSkills({
              cwd,
              contextWindow: input.connection.client.endpoint.contextWindow,
            }),
          }),
      priority: parent.priority,
      // The parent's own servers, then its own (./mcp.ts): a name of its own wins.
      ...mcpServersFor(parent, input.role),
      ...(parent.strictMcpConfig === true ? { strictMcpConfig: true } : {}),
      ...(parent.confinement === undefined ? {} : { confinement: parent.confinement }),
    });
  } catch (error) {
    log?.close();
    await writer.close().catch(() => {});
    throw error;
  }
}
