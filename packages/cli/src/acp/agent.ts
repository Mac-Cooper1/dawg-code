/**
 * The ACP agent: `initialize`, the session methods and `session/cancel`, on the library's
 * agent-side connection, over one in-process dawg engine. Each ACP session is a dawg session
 * under the same id, so a session started in `dawg` or the app can be loaded in an editor and
 * the other way round.
 *
 * Advertised, and nothing else: `loadSession`; prompts with embedded context, and images when
 * the model takes them; MCP servers over HTTP and SSE (and stdio, which every agent takes);
 * `session/list`, `session/resume`, `session/close` and `session/delete`. Sessions carry config
 * options (model, effort, mode). No authentication: everything is local.
 *
 * Round 8, from ACP's unstable methods (the library's `/unstable` entry, used throughout):
 * `session/fork` (of a whole session: dawg announces no cursors), `session/set_title`,
 * `session/status`, and `session/archive` and `session/unarchive` with the `archived` filter of
 * `session/list`. The rest (providers, quota, `mcp/message`, `session/options`, cursors, prompt
 * suggestions) is not offered. An editor that offers its file system or terminals gets the
 * session's file tools and foreground commands (./files.ts, ./terminals.ts).
 *
 * - `session/close` cancels the session's work as `session/cancel` does, then releases it here
 *   as the end of the connection would: its turn ends, and what it started is stopped. It can be
 *   loaded or resumed again. A session that is not open here is already closed (`{}`).
 * - `session/delete` deletes, for good, a session `session/list` shows, through the engine,
 *   which refuses one another process has open. One open here is closed here first.
 *
 * Nothing the editor sends approves project code: there is no method for it, and `_meta` is
 * never read. `--approve-project-code` on the command line approves what a project defines
 * when one of its sessions opens, for this process only: an editor picks the folders, so
 * nothing is saved, and the person is told in the editor what it approved. A stored session is
 * opened only from its own folder.
 */
import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  type AgentConnection,
  agent,
  type ClientCapabilities,
  PROTOCOL_VERSION,
  RequestError,
  type Stream,
} from "@agentclientprotocol/sdk/unstable";
import { loadSettings } from "@dawg/compat";
import { type ClientAccess, GRANTS } from "@dawg/engine";
import {
  type Client,
  type CompatItem,
  isSessionEvent,
  type MethodParams,
  type PermissionMode,
  PermissionModeSchema,
  type SessionEvent,
  type SessionSnapshot,
  type SessionSummary,
} from "@dawg/protocol";
import type { CliOptions } from "../args.ts";
import { settingsFlagsFrom } from "../engine.ts";
import type { ModelChoice } from "../models.ts";
import { contextWindowWarning } from "../session.ts";
import { approvalLines } from "../trust.ts";
import { editorFiles } from "./files.ts";
import { AcpSession, acpError } from "./session.ts";
import { editorTerminal } from "./terminals.ts";
import { bounded, label, mcpServersFrom } from "./translate.ts";

export interface AcpAgentDeps {
  /** dawg's protocol client, on the in-process engine. */
  client: Client;
  options: CliOptions;
  homeDir: string;
  version: string;
  /** Whether the model new sessions use takes images. */
  images: () => Promise<boolean>;
  /** The models a session may switch to, as the app's model picker lists them. */
  models: () => Promise<ModelChoice[]>;
  /**
   * Closes one session in the engine: its work is interrupted first, then what it started is
   * stopped and its transcript released, as when the connection ends.
   */
  closeSession: (sessionId: string) => Promise<void>;
  /** Whether the engine may put questions and MCP forms to this client, for one session. */
  answering: (sessionId: string, on: { questions: boolean; elicitation: boolean }) => void;
  /**
   * Round 8: where one session's file tools and Bash work, the editor's files and terminals;
   * null puts them back on this Mac.
   */
  clientAccess: (sessionId: string, access: ClientAccess | null) => void;
  /** Round 8: one session's folders now, its working directory and added directories. */
  roots: (sessionId: string) => readonly string[];
  /**
   * `--approve-project-code`: approves what the project defines now, for this process only.
   * The items it approved; null when nothing waited.
   */
  approveForNow: (projectDir: string) => Promise<CompatItem[] | null>;
  log: (line: string) => void;
  verbose: (line: string) => void;
}

export interface AcpAgent {
  connection: AgentConnection;
  /** Resolves when the editor closed its end, or `close` was called. */
  closed: Promise<void>;
  close(): void;
}

/** How many of the engine's pages (100 sessions each) one `session/list` reads at most. */
const LIST_PAGES = 50;

/** The longest title dawg keeps (as the engine's `session.rename`). */
const MAX_TITLE = 200;

/** How long the list of models is kept before the endpoint is asked again. */
const MODEL_LIST_MS = 30_000;

export function serveAcp(stream: Stream, deps: AcpAgentDeps): AcpAgent {
  const { client, options, log, verbose } = deps;
  const sessions = new Map<string, AcpSession>();
  /** Sessions being closed here, until they are. */
  const closing = new Map<string, Promise<void>>();
  /** Events of sessions being loaded, until their `AcpSession` exists. */
  const early = new Map<string, SessionEvent[]>();
  let capabilities: ClientCapabilities = {};
  let images = false;
  let connection: AgentConnection | null = null;
  let modelList: { at: number; list: Promise<ModelChoice[]> } | null = null;

  /** The models this dawg can use, asked at most every `MODEL_LIST_MS`; none when that fails. */
  const models = (): Promise<ModelChoice[]> => {
    const now = Date.now();
    if (modelList === null || now - modelList.at > MODEL_LIST_MS) {
      modelList = {
        at: now,
        list: deps.models().catch((error: unknown) => {
          verbose(
            `Could not list the models: ${error instanceof Error ? error.message : String(error)}`,
          );
          return [];
        }),
      };
    }
    return modelList.list;
  };

  const stopEvents = client.onEvent((event) => {
    // Phase 6: an editor follows sessions, not dawgs.
    if (!isSessionEvent(event)) return;
    const id = event.payload.sessionId;
    const session = sessions.get(id);
    if (session !== undefined) session.handle(event);
    else early.get(id)?.push(event);
  });

  const requireSession = (sessionId: string): AcpSession => {
    const session = sessions.get(sessionId);
    if (session === undefined) {
      throw new RequestError(
        -32002,
        `Session ${sessionId} is not open on this connection; load it first.`,
        { sessionId },
      );
    }
    return session;
  };

  const absolute = (value: string, field: string) => {
    if (!path.isAbsolute(value)) {
      throw new RequestError(-32602, `${field} must be an absolute path, not "${value}".`);
    }
  };

  /** The modes a session may switch to: every mode, less bypass where settings turn it off. */
  const allowedModes = async (snapshot: SessionSnapshot): Promise<PermissionMode[]> => {
    const all = [...PermissionModeSchema.options];
    try {
      const settings = await loadSettings({
        projectDir: snapshot.session.cwd,
        localDir: snapshot.session.projectDir,
        homeDir: deps.homeDir,
        flags: settingsFlagsFrom(options),
      });
      return settings.permissions.bypassDisabled
        ? all.filter((mode) => mode !== "bypassPermissions")
        : all;
    } catch {
      return all;
    }
  };

  /** What the person is told about project code that waits for approval, or null. */
  const projectCodeNotice = async (projectDir: string): Promise<string | null> => {
    const report = await client.request("project.inspect", { projectDir }).catch(() => null);
    const approval = report?.approval ?? null;
    if (approval === null || approval.approved) return null;
    if (!approval.items.some((item) => item.status === "needs-approval")) return null;
    return bounded(
      [
        ...approvalLines(approval, projectDir),
        "",
        "dawg acp does not run it until you approve it. Run dawg in the project folder, which asks, or approve it in the dawg app under Settings → Project setup. Starting dawg acp with --approve-project-code approves what the project defines now.",
      ].join("\n"),
    );
  };

  /**
   * `--approve-project-code` for one project: approved for this run only, said on standard
   * error and, through `tell`, in the editor.
   */
  const approveForRun = async (projectDir: string): Promise<string | null> => {
    if (!options.approveProjectCode) return null;
    const items = await deps.approveForNow(projectDir).catch((error: unknown) => {
      log(
        `Could not approve the project code in ${projectDir}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    });
    if (items === null || items.length === 0) return null;
    log(
      `Approved ${items.length} ${items.length === 1 ? "item" : "items"} of project code in ${projectDir} for this run (--approve-project-code): ${items.map((item) => item.name).join("; ")}`,
    );
    return bounded(
      [
        `dawg acp was started with --approve-project-code, so this code from ${projectDir} runs until dawg acp exits. The approval is not saved:`,
        ...items.map((item) => {
          const kind =
            item.kind === "mcp-server"
              ? "MCP server: "
              : item.kind === "other"
                ? ""
                : `${item.kind}: `;
          return `  ${kind}${item.name} (from ${item.source.path})`;
        }),
      ].join("\n"),
    );
  };

  /** The same folder, also through links (/tmp and /private/tmp). */
  const sameFolder = async (a: string, b: string): Promise<boolean> => {
    const real = (p: string) => realpath(p).catch(() => path.resolve(p));
    return (await real(a)) === (await real(b));
  };

  /** A stored session from the list of sessions, or null when it is not listed. */
  const listed = async (
    sessionId: string,
    includeArchived: boolean,
  ): Promise<SessionSummary | null> => {
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const list: MethodParams<"session.list"> = { includeArchived, limit: 1000 };
      if (cursor !== undefined) list.cursor = cursor;
      const result = await client.request("session.list", list);
      const found = result.sessions.find((s) => s.id === sessionId);
      if (found !== undefined) return found;
      if (result.nextCursor === null) return null;
      cursor = result.nextCursor;
    }
    return null;
  };

  /** A stored session, archived or not, or -32002 for one there is not (round 8). */
  const known = async (sessionId: string): Promise<SessionSummary> => {
    const found = await listed(sessionId, true).catch((error: unknown) => {
      throw acpError(error);
    });
    if (found === null) {
      throw new RequestError(-32002, `There is no session ${sessionId}.`, { sessionId });
    }
    return found;
  };

  /** A stored session's folder, or null when it is not listed. */
  const storedFolder = async (sessionId: string): Promise<string | null> =>
    (await listed(sessionId, true))?.cwd ?? null;

  const notFromHere = (sessionId: string, folder: string) =>
    new RequestError(
      -32602,
      `Session ${sessionId} belongs to ${folder}: open it from that folder, not from another one.`,
    );

  const sessionDeps = () => {
    if (connection === null) throw new Error("The connection is not open.");
    return {
      client,
      acp: connection.client,
      notices: capabilities.session?.notices != null,
      plans: capabilities.plan != null,
      compaction: capabilities.session?.compaction != null,
      images,
      // ACP: a mode is advertised only by its own non-null field; `{}` advertises none.
      elicitation: {
        form: capabilities.elicitation?.form != null,
        url: capabilities.elicitation?.url != null,
      },
      answering: deps.answering,
      models,
      verbose,
    };
  };

  /**
   * Closes a session open here (`session/close`, and `session/delete` of one open here): its
   * prompt is cancelled, the engine closes it, and it is no longer open on this connection.
   */
  const closeHere = (session: AcpSession): Promise<void> => {
    let done = closing.get(session.id);
    if (done === undefined) {
      session.beginClose();
      done = deps
        .closeSession(session.id)
        .catch((error: unknown) =>
          log(
            `Could not close session ${session.id}: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
        .finally(() => {
          sessions.delete(session.id);
          closing.delete(session.id);
          session.close();
          deps.clientAccess(session.id, null);
        });
      closing.set(session.id, done);
    }
    return done;
  };

  /**
   * Round 8: the editor's files and terminals for one session, as far as the editor offers them
   * (`fs.readTextFile`, `fs.writeTextFile`, `terminal`), or null for none.
   */
  const editorAccess = (session: AcpSession): ClientAccess | null => {
    if (connection === null) return null;
    const acp = connection.client;
    const read = capabilities.fs?.readTextFile === true;
    const write = capabilities.fs?.writeTextFile === true;
    const access: ClientAccess = {};
    if (read || write) {
      access.files = editorFiles({
        acp,
        sessionId: session.id,
        read,
        write,
        roots: () => deps.roots(session.id),
      });
    }
    if (capabilities.terminal === true) {
      access.terminal = editorTerminal({
        acp,
        sessionId: session.id,
        show: (toolCallId, terminalId) => session.showTerminal(toolCallId, terminalId),
        log: verbose,
      });
    }
    return access.files === undefined && access.terminal === undefined ? null : access;
  };

  /** Makes the `AcpSession` for an opened dawg session, and registers it. */
  const adopt = async (
    snapshot: SessionSnapshot,
    hold: boolean,
    approved: string | null,
  ): Promise<AcpSession> => {
    // Phase 6, milestone 3: a chat with a dawg is not opened in an editor, whose files and
    // terminal would skip its sandbox; ACP for dawgs is left for later.
    if (snapshot.session.dawg !== undefined) {
      await deps.closeSession(snapshot.session.id).catch(() => {});
      throw new RequestError(-32602, GRANTS.noEditor);
    }
    const session = new AcpSession(sessionDeps(), snapshot, await allowedModes(snapshot));
    session.setModelChoices(await models());
    if (hold) session.holdLiveEvents();
    sessions.set(session.id, session);
    const access = editorAccess(session);
    if (access !== null) deps.clientAccess(session.id, access);
    for (const event of early.get(session.id) ?? []) session.handle(event);
    early.delete(session.id);
    if (approved !== null) session.addNotice("Project code approved for this run", approved);
    const waiting = await projectCodeNotice(snapshot.session.projectDir);
    if (waiting !== null) session.addNotice("Project code was not run", waiting);
    const warning = contextWindowWarning(snapshot.modelInfo?.contextWindow ?? 0);
    if (warning !== null) log(warning);
    return session;
  };

  /** Opens a stored session (`session/load`, `session/resume`). */
  const reopen = async (params: {
    sessionId: string;
    cwd: string;
    mcpServers?: Parameters<typeof mcpServersFrom>[0] | undefined;
  }): Promise<{ session: AcpSession; snapshot: SessionSnapshot }> => {
    absolute(params.cwd, "cwd");
    // A session being closed here opens again once it is closed.
    await closing.get(params.sessionId);
    if (sessions.has(params.sessionId)) {
      throw new RequestError(-32600, `Session ${params.sessionId} is already open here.`);
    }
    // A stored session opens only from its own folder, so an editor in one project cannot open
    // (and, with --approve-project-code, approve the code of) another.
    const folder = await storedFolder(params.sessionId).catch(() => null);
    if (folder !== null && !(await sameFolder(folder, params.cwd))) {
      throw notFromHere(params.sessionId, folder);
    }
    const resume: MethodParams<"session.resume"> = { sessionId: params.sessionId };
    const servers = mcpServersFrom(params.mcpServers ?? []);
    if (servers !== null) resume.mcpServers = servers;
    early.set(params.sessionId, []);
    try {
      const snapshot = await client.request("session.resume", resume).catch((error: unknown) => {
        throw acpError(error);
      });
      // Not listed, then: checked again now that it is open, before anything is approved.
      if (!(await sameFolder(snapshot.session.cwd, params.cwd))) {
        throw notFromHere(params.sessionId, snapshot.session.cwd);
      }
      // As for `dawg -p --resume`: the project is known once the session is open.
      const approved = await approveForRun(snapshot.session.projectDir);
      return { session: await adopt(snapshot, true, approved), snapshot };
    } finally {
      early.delete(params.sessionId);
    }
  };

  const app = agent({ name: "dawg" })
    .onRequest("initialize", async ({ params }) => {
      capabilities = params.clientCapabilities ?? {};
      images = await deps.images().catch(() => false);
      return {
        // ACP 1 is the only version dawg speaks, so it is the answer whatever was asked.
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: images, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: true },
          sessionCapabilities: {
            list: {},
            resume: {},
            close: {},
            delete: {},
            // Round 8, unstable.
            fork: {},
            archive: {},
            status: {},
            title: {},
          },
        },
        authMethods: [],
        agentInfo: { name: "dawg", title: "dawg", version: deps.version },
      };
    })
    .onRequest("session/new", async ({ params }) => {
      absolute(params.cwd, "cwd");
      const approved = await approveForRun(params.cwd);
      const create: MethodParams<"session.create"> = { cwd: params.cwd, promptFollows: true };
      const servers = mcpServersFrom(params.mcpServers);
      if (servers !== null) create.mcpServers = servers;
      if (options.model !== null) create.model = options.model;
      const snapshot = await client.request("session.create", create).catch((error: unknown) => {
        throw acpError(error);
      });
      const session = await adopt(snapshot, false, approved);
      setTimeout(() => session.announce(), 0);
      return {
        sessionId: session.id,
        modes: session.modeState(),
        configOptions: session.configOptions(),
      };
    })
    .onRequest("session/load", async ({ params }) => {
      const { session, snapshot } = await reopen(params);
      await session.replay(snapshot.session.lastSeq);
      setTimeout(() => session.announce(), 0);
      return { modes: session.modeState(), configOptions: session.configOptions() };
    })
    .onRequest("session/resume", async ({ params }) => {
      const { session, snapshot } = await reopen(params);
      // No history to send: only the events after the session opened.
      session.release(snapshot.session.lastSeq);
      setTimeout(() => session.announce(), 0);
      return { modes: session.modeState(), configOptions: session.configOptions() };
    })
    .onRequest("session/close", async ({ params }) => {
      // ACP: closing a session that is not open (or no longer exists) succeeds.
      const session = sessions.get(params.sessionId);
      if (session !== undefined) await closeHere(session);
      else await closing.get(params.sessionId);
      return {};
    })
    .onRequest("session/delete", async ({ params }) => {
      const { sessionId } = params;
      // Only what `session/list` can show this editor (archived sessions too, since round 8's
      // `archived` filter). An id it cannot show is an error, under the code ACP clients take as
      // "already gone".
      const found = await listed(sessionId, true).catch((error: unknown) => {
        throw acpError(error);
      });
      if (found === null) {
        throw new RequestError(-32002, `There is no session ${sessionId} to delete.`, {
          sessionId,
        });
      }
      const open = sessions.get(sessionId);
      if (open !== undefined) await closeHere(open);
      else await closing.get(sessionId);
      // The engine refuses a session another process (the app, dawg, another editor) has open.
      await client.request("session.delete", { sessionId }).catch((error: unknown) => {
        throw acpError(error);
      });
      return {};
    })
    .onRequest("session/list", async ({ params }) => {
      const list: MethodParams<"session.list"> = { limit: 100 };
      if (params.cwd != null) {
        absolute(params.cwd, "cwd");
        list.projectDir = params.cwd;
      }
      if (params.cursor != null) list.cursor = params.cursor;
      // Round 8 (unstable): archived sessions are left out unless the editor asks for them.
      const filter = params.archived ?? "exclude";
      if (filter !== "exclude" && filter !== "include" && filter !== "only") {
        throw new RequestError(-32602, `"archived" is exclude, include or only, not "${filter}".`);
      }
      if (filter !== "exclude") list.includeArchived = true;
      // "only" filters before paging (review fix): the engine's pages are read until 100
      // archived sessions are found or there are no more (at most `LIST_PAGES` pages), so no
      // page is short but the last.
      const found: SessionSummary[] = [];
      let nextCursor: string | null = null;
      for (let page = 0; page < LIST_PAGES; page++) {
        const result = await client.request("session.list", list).catch((error: unknown) => {
          throw acpError(error);
        });
        found.push(...result.sessions.filter((s) => filter !== "only" || s.archived));
        nextCursor = result.nextCursor;
        if (filter !== "only" || found.length >= 100 || nextCursor === null) break;
        list.cursor = nextCursor;
      }
      return {
        sessions: found.map((s) => ({
          sessionId: s.id,
          cwd: s.cwd,
          title: s.title,
          updatedAt: new Date(s.lastActivityAt).toISOString(),
          archived: s.archived,
        })),
        nextCursor,
      };
    })
    .onRequest("session/status", async ({ params }) => {
      // Open here (in memory), or stored; it opens nothing.
      if (sessions.has(params.sessionId)) return { status: "open" };
      await known(params.sessionId);
      return { status: "saved" };
    })
    .onRequest("session/set_title", async ({ params }) => {
      await known(params.sessionId);
      const title = label(params.title.trim(), MAX_TITLE);
      if (title === "") throw new RequestError(-32602, "A title needs at least one character.");
      const { session } = await client
        .request("session.rename", { sessionId: params.sessionId, title })
        .catch((error: unknown) => {
          throw acpError(error);
        });
      return { title: session.title ?? title };
    })
    .onRequest("session/archive", async ({ params }) => {
      await known(params.sessionId);
      // As `session/close` first: its work is cancelled and it is no longer open here.
      const open = sessions.get(params.sessionId);
      if (open !== undefined) await closeHere(open);
      else await closing.get(params.sessionId);
      await client
        .request("session.archive", { sessionId: params.sessionId, archived: true })
        .catch((error: unknown) => {
          throw acpError(error);
        });
      return {};
    })
    .onRequest("session/unarchive", async ({ params }) => {
      await known(params.sessionId);
      await client
        .request("session.archive", { sessionId: params.sessionId, archived: false })
        .catch((error: unknown) => {
          throw acpError(error);
        });
      return {};
    })
    .onRequest("session/fork", async ({ params }) => {
      absolute(params.cwd, "cwd");
      // dawg announces no cursors, so any cursor is one it did not announce.
      if (params.cursorId != null) {
        throw new RequestError(-32602, `There is no cursor "${params.cursorId}" to fork at.`);
      }
      if ((params.additionalDirectories ?? []).length > 0) {
        throw new RequestError(-32602, "dawg acp does not take additional directories.");
      }
      // As for `session/load`: a stored session forks only from its own folder, into it.
      const source = await listed(params.sessionId, true).catch((error: unknown) => {
        throw acpError(error);
      });
      if (source === null) {
        throw new RequestError(-32002, `There is no session ${params.sessionId} to fork.`, {
          sessionId: params.sessionId,
        });
      }
      if (!(await sameFolder(source.cwd, params.cwd))) throw notFromHere(source.id, source.cwd);
      const approved = await approveForRun(source.projectDir);
      const fork: MethodParams<"session.fork"> = { sessionId: params.sessionId, cwd: source.cwd };
      let snapshot = await client.request("session.fork", fork).catch((error: unknown) => {
        throw acpError(error);
      });
      // The editor's MCP servers for the new session, as `session/new` takes them: the engine
      // forks without them, so the fork is opened again with them, before the editor has it.
      const servers = mcpServersFrom(params.mcpServers ?? []);
      if (servers !== null) {
        const id = snapshot.session.id;
        await deps.closeSession(id);
        snapshot = await client
          .request("session.resume", { sessionId: id, mcpServers: servers })
          .catch((error: unknown) => {
            throw acpError(error);
          });
      }
      const session = await adopt(snapshot, false, approved);
      setTimeout(() => session.announce(), 0);
      return {
        sessionId: session.id,
        modes: session.modeState(),
        configOptions: session.configOptions(),
      };
    })
    .onRequest("session/prompt", ({ params }) =>
      requireSession(params.sessionId).prompt(params.prompt),
    )
    .onRequest("session/set_mode", async ({ params }) => {
      await requireSession(params.sessionId).setMode(params.modeId);
      return {};
    })
    .onRequest("session/set_config_option", async ({ params }) => ({
      configOptions: await requireSession(params.sessionId).setConfigOption(
        params.configId,
        params.value,
      ),
    }))
    .onNotification("session/cancel", ({ params }) => {
      sessions.get(params.sessionId)?.cancel();
    });

  connection = app.connect(stream);
  const opened = connection;
  const closed = opened.closed.then(() => {
    stopEvents();
    for (const session of sessions.values()) {
      session.close();
      deps.clientAccess(session.id, null);
    }
  });
  return {
    connection: opened,
    closed,
    close: () => opened.close(),
  };
}
