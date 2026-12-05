/**
 * `dawg` without `-p`: a minimal line-based session for development before the app exists.
 * Streams the reply, prints one line per tool call and a compact diff for edits, asks permission,
 * questions and plan approval on the terminal, and runs slash commands. Plain text only, so it
 * behaves the same when input and output are pipes; lines are read in order, so a script can
 * answer prompts by writing the answers after the message that causes them.
 *
 * Ctrl+C interrupts a running turn; a second one, or one at the prompt, quits. `/exit` and the
 * end of input quit too.
 */
import path from "node:path";
import { createInterface } from "node:readline";
import { parseSlashCommand } from "@dawg/engine";
import {
  type Client,
  type EngineEvent,
  type EventPayload,
  type PendingRequest,
  type PermissionResponse,
  type PlanResponse,
  type QuestionAnswer,
  type QuestionResponse,
  RpcError,
  type SessionSnapshot,
} from "@dawg/protocol";
import type { CliOptions } from "./args.ts";
import { answerElicitation } from "./elicitation.ts";
import { cliVersion, resolvePaths } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";
import { CliKeybindings, type LineEditor } from "./keybindings.ts";
import { openInBrowser, signInFromTerminal } from "./mcp-sign-in.ts";
import { importMemoryInteractively } from "./memory-import.ts";
import {
  agentLine,
  colourOn,
  diffLines,
  permissionLines,
  sandboxLine,
  toolLine,
} from "./render.ts";
import { editorCommand, openInEditor, rewindInteractively } from "./rewind.ts";
import { openSession, runErrorFrom } from "./session.ts";
import { type Running, start } from "./start.ts";
import { redrawStatusRows, statusLineRows } from "./status-line.ts";
import { approveProjectCode, askProjectCode, hookLine, skippedLine } from "./trust.ts";

type RequestEvent = Extract<
  EngineEvent,
  { event: "permission.requested" | "question.asked" | "plan.proposed" | "elicitation.requested" }
>;

/** Lines from the input, in order; `next` resolves null at the end of input. */
class LineQueue {
  #lines: string[] = [];
  #waiters: ((line: string | null) => void)[] = [];
  #closed = false;

  push(line: string): void {
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) waiter(line);
    else this.#lines.push(line);
  }

  close(): void {
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter(null);
  }

  /** The next line; with `signal`, gives up when it aborts and leaves the line for later. */
  next(signal?: AbortSignal): Promise<string | null> {
    const line = this.#lines.shift();
    if (line !== undefined) return Promise.resolve(line);
    if (this.#closed) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const waiter = (value: string | null) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = () => {
        this.#waiters = this.#waiters.filter((w) => w !== waiter);
        reject(new RequestClosed());
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }
}

/** The request being answered was closed (the turn was interrupted or ended). */
class RequestClosed extends Error {
  override name = "RequestClosed";
}

export async function runInteractive(options: CliOptions, io: Io): Promise<number> {
  const err = (line: string) => io.stderr.write(`${line}\n`);
  const out = (text: string) => io.stdout.write(text);
  const verbose = options.verbose ? err : () => {};
  const tty = io.stdin.isTTY === true && io.stdout.isTTY === true;

  const lines = new LineQueue();
  const rl = createInterface({
    input: io.stdin,
    ...(tty ? { output: io.stdout } : {}),
    terminal: tty,
    prompt: "> ",
  });
  rl.on("line", (line) => lines.push(line));
  rl.on("close", () => lines.close());
  /** While true, what is typed is not echoed: a client secret at `/mcp login` (round 4). */
  let hidden = false;
  const echo = rl as unknown as { _writeToOutput?: (text: string) => void; history?: string[] };
  const write = echo._writeToOutput?.bind(rl);
  if (tty && write !== undefined) {
    echo._writeToOutput = (text: string) => {
      if (!hidden) write(text);
    };
  }

  // Round 5: the status line's `version` (engine/src/status-line), for the in-process engine.
  process.env.DAWG_VERSION ??= cliVersion();
  let running: Running | null = null;
  let current: SessionSnapshot | null = null;
  /** Round 5: the session's status line as last sent, drawn above the prompt. */
  let statusLine: SessionSnapshot["statusLine"] = null;
  /** How many status line rows sit above the prompt now, to replace them in place. */
  let statusRowsDrawn = 0;
  /** True while the prompt waits for a line between turns. */
  let atPrompt = false;
  let keybindings: CliKeybindings | null = null;
  /** The turn being followed, if any. */
  let active: { sessionId: string; turnId: string } | null = null;
  let interrupting = false;
  let quitting = false;
  /** A message to put back on the input line (after `/rewind`). */
  let refill: string | null = null;

  const interrupt = () => {
    if (active === null || running === null) {
      // At the prompt (or still starting): Ctrl+C quits.
      if (running === null) io.exitNow(EXIT.interrupted);
      quitting = true;
      lines.close();
      return;
    }
    if (interrupting) io.exitNow(EXIT.interrupted);
    interrupting = true;
    err("\nInterrupting... (Ctrl+C again to quit)");
    void running.client
      .request("session.interrupt", { sessionId: active.sessionId })
      .catch(() => io.exitNow(EXIT.interrupted));
  };
  rl.on("SIGINT", interrupt);
  const stopSignals = io.onSignal(interrupt);

  try {
    running = await start(options, io, {
      capabilities: {
        permissionPrompts: true,
        questions: true,
        planApproval: true,
        elicitation: true,
      },
      generateTitles: true,
      log: err,
      verbose,
    });
    const { client } = running;
    const cwd = path.resolve(io.cwd, options.cwd ?? ".");
    // Code the project supplies waits for consent: asked once, before the session opens, so
    // its SessionStart hooks can run. A session resumed by id is asked about once it is open.
    const consent = async (projectDir: string) => {
      if (options.approveProjectCode) await approveProjectCode(client, projectDir, err);
      else {
        await askProjectCode(client, projectDir, {
          line: err,
          ask: async (question) => {
            io.stderr.write(question);
            return lines.next();
          },
        });
      }
    };
    if (options.resume === null) await consent(cwd);
    // Round 5: the first turn of each session, to follow one an agent's initialPrompt starts.
    const firstTurns = new Map<string, string>();
    const stopFirstTurns = client.onEvent((event) => {
      if (event.event === "turn.started" && !firstTurns.has(event.payload.sessionId)) {
        firstTurns.set(event.payload.sessionId, event.payload.turnId);
      }
    });
    current = await openSession(client, options, cwd, err, io.cwd);
    if (options.resume !== null) await consent(current.session.projectDir);
    err(
      `dawg ${cliVersion()}: ${current.modelInfo?.id ?? "model"} in ${current.session.cwd}, ` +
        `session ${current.session.id}, ${current.session.mode} mode${asAgent(current)}.`,
    );
    err("Type /help for commands, /exit to quit. Ctrl+C interrupts a turn.");

    const view = new View(io, () => current?.session.cwd ?? cwd);
    statusLine = current.statusLine ?? null;
    /** The status line's rows for this terminal, drawn only at an interactive terminal. */
    const statusRows = () =>
      tty
        ? statusLineRows(statusLine ?? null, {
            columns: (io.stdout as { columns?: number }).columns ?? 80,
            colour: colourOn(io),
          })
        : [];
    // Round 5: keybindings (./keybindings.ts), at an interactive terminal.
    if (tty) {
      keybindings = new CliKeybindings({
        homeDir: resolvePaths(io.env).homeDir,
        notice: (text) => err(text),
        runCommand: (name) => {
          if (!atPrompt) {
            err(`(/${name} waits until the turn ends)`);
            return;
          }
          io.stdout.write(`/${name}\n`);
          lines.push(`/${name}`);
        },
      });
      await keybindings
        .attach(rl as unknown as LineEditor)
        .catch((error: unknown) =>
          err(`Keybindings: ${error instanceof Error ? error.message : String(error)}`),
        );
    }
    /** Aborted to stop waiting for a line at the prompt, when a request needs asking there. */
    let idleWait: AbortController | null = null;
    const requests: RequestEvent[] = [];
    /** Aborted when a request closes without our answer, so its prompt stops waiting. */
    const closers = new Map<string, AbortController>();
    const finished = new Set<string>();
    let wake = () => {};
    client.onEvent((event) => {
      if (event.payload.sessionId !== current?.session.id) return;
      if (event.event === "statusLine.updated") {
        statusLine = event.payload.statusLine;
        // Between turns, the new line replaces the old one above the prompt at once.
        if (atPrompt && tty) {
          const rows = statusRows();
          io.stdout.write(redrawStatusRows(statusRowsDrawn, rows));
          statusRowsDrawn = rows.length;
          rl.prompt(true);
        }
        return;
      }
      view.render(event);
      if (
        event.event === "permission.requested" ||
        event.event === "question.asked" ||
        event.event === "plan.proposed" ||
        event.event === "elicitation.requested"
      ) {
        requests.push(event);
        closers.set(requestIdOf(event), new AbortController());
        // A background agent can ask while no turn of ours runs: ask at the prompt.
        if (active === null && event.event === "permission.requested") {
          view.endLine();
          for (const l of permissionLines(event.payload.request, view.cwd())) view.line(l);
          view.write(`${ALLOW_QUESTION}\n`);
        }
        // A background agent's request for input takes several answers: stop waiting at the
        // prompt, and the loop below asks it field by field.
        if (active === null && event.event === "elicitation.requested") idleWait?.abort();
      }
      if (event.event === "request.resolved") {
        const id = event.payload.requestId;
        closers.get(id)?.abort();
        closers.delete(id);
        const waiting = requests.findIndex((r) => requestIdOf(r) === id);
        if (waiting >= 0) requests.splice(waiting, 1);
      }
      if (event.event === "turn.finished") {
        finished.add(`${event.payload.sessionId}/${event.payload.turnId}`);
      }
      if (event.event === "compaction.finished")
        finished.add(`${event.payload.sessionId}/compaction`);
      wake();
    });

    const follow = async (sessionId: string, turnId: string) => {
      active = { sessionId, turnId };
      interrupting = false;
      const key = `${sessionId}/${turnId}`;
      while (!finished.has(key)) {
        const request = requests.shift();
        if (request !== undefined) {
          const closer = closers.get(requestIdOf(request)) ?? new AbortController();
          await answer(client, request, lines, view, err, closer.signal, io.env);
          continue;
        }
        await new Promise<void>((resolve) => (wake = resolve));
      }
      active = null;
      view.endLine();
    };

    const send = async (line: string) => {
      const session = current as SessionSnapshot;
      const sessionId = session.session.id;
      const command = parseSlashCommand(line);
      if (command !== null && (command.name === "exit" || command.name === "quit")) {
        quitting = true;
        return;
      }
      try {
        // `/mcp login <name>`: the address is printed and opened in the browser here.
        const login =
          command?.name === "mcp" ? /^(?:login|sign-in)\s+(.+)$/i.exec(command.args) : null;
        if (login !== null) {
          await signInFromTerminal(client, session.session, (login[1] as string).trim(), {
            line: (text) => view.line(text),
            env: io.env,
            askSecret: async (question) => {
              view.write(question);
              hidden = true;
              let typed: string | null = null;
              try {
                typed = await lines.next();
                return typed;
              } finally {
                hidden = false;
                view.endLine();
                // Kept out of the history, so the Up key never shows it.
                if (typed !== null && echo.history?.[0] === typed) echo.history.shift();
              }
            },
          });
          return;
        }
        // `/memory import` shows what it would copy and asks here (round 4, ./memory-import.ts).
        if (command !== null && command.name === "memory" && /^import$/i.test(command.args)) {
          await importMemoryInteractively(client, session.session, {
            line: (text) => view.line(text),
            ask: async (question) => {
              view.write(question);
              try {
                return await lines.next();
              } finally {
                view.endLine();
              }
            },
            homeDir: resolvePaths(io.env).homeDir,
          });
          return;
        }
        // `/rewind` asks here which point and what to restore (./rewind.ts).
        if (command !== null && command.name === "rewind" && command.args === "") {
          finished.delete(`${sessionId}/compaction`);
          const done = await rewindInteractively(client, sessionId, {
            ask: async (question) => {
              view.write(question);
              try {
                return await lines.next();
              } finally {
                view.endLine();
              }
            },
            line: (text) => view.line(text),
            cwd: session.session.cwd,
          });
          if (done === null) return;
          if (done.session !== null) current = done.session;
          if (done.summarizing) await follow(sessionId, "compaction");
          refill = done.prompt;
          return;
        }
        if (command !== null) {
          const compacting = command.name === "compact";
          finished.delete(`${sessionId}/compaction`);
          const result = await client.request("session.command", {
            sessionId,
            name: command.name,
            args: command.args,
          });
          if (result.output !== null) out(`${result.output}\n`);
          // `/memory`: MEMORY.md opens in the person's editor, when one is set.
          if (command.name === "memory" && command.args === "") await editMemory(sessionId);
          // Round 5: `/keybindings` opens ~/.dawg/keybindings.json the same way.
          if (command.name === "keybindings") {
            await editFile(path.join(resolvePaths(io.env).homeDir, ".dawg", "keybindings.json"));
          }
          if (result.openedSession !== null) {
            current = result.openedSession;
            err(`Session ${current.session.id} in ${current.session.cwd}${asAgent(current)}.`);
          }
          if (result.turnId !== null) await follow(sessionId, result.turnId);
          else if (compacting) await follow(sessionId, "compaction");
          return;
        }
        const { turnId } = await client.request("session.prompt", {
          sessionId,
          prompt: { content: [{ type: "text", text: line }] },
        });
        await follow(sessionId, turnId);
      } catch (error) {
        active = null;
        err(error instanceof RpcError ? error.message : runErrorFrom(error).message);
      }
    };

    /** Opens the session's MEMORY.md in `$VISUAL` or `$EDITOR`, at an interactive terminal. */
    const editMemory = async (sessionId: string) => {
      const index = running?.engine.get(sessionId)?.memory?.indexPath ?? null;
      if (index !== null) await editFile(index);
    };

    /** Opens a file in `$VISUAL` or `$EDITOR`, at an interactive terminal. */
    const editFile = async (index: string) => {
      const editor = editorCommand(io.env);
      if (editor === null || !tty) {
        if (editor === null && tty) err(`Set $EDITOR to open ${path.basename(index)} from here.`);
        return;
      }
      rl.pause();
      const raw = io.stdin as { setRawMode?: (on: boolean) => void };
      raw.setRawMode?.(false);
      try {
        await openInEditor(editor, index);
      } finally {
        raw.setRawMode?.(true);
        rl.resume();
      }
    };

    // A resumed session can open with its turn waiting on the person (it stopped while it
    // waited): ask again, and follow the turn to its end before reading new prompts.
    const opened = current;
    if (opened.activeTurnId !== null && opened.pending.length > 0) {
      for (const pending of opened.pending) {
        const request = requestEventOf(opened.session.id, pending);
        requests.push(request);
        closers.set(requestIdOf(request), new AbortController());
      }
      await follow(opened.session.id, opened.activeTurnId);
    }
    if (options.prompt !== null && options.prompt.trim() !== "") await send(options.prompt);
    else {
      // Round 5: with no prompt given, a new agent session's initialPrompt is its first turn,
      // which the engine starts itself: follow it as if it had been typed.
      const first = await initialTurnOf(running.engine, opened.session.id, firstTurns);
      if (first !== null) await follow(opened.session.id, first);
    }
    stopFirstTurns();
    while (!quitting) {
      // Between turns, a background agent's request for input is asked here.
      const asking = requests[0];
      if (active === null && asking?.event === "elicitation.requested") {
        requests.shift();
        const closer = closers.get(requestIdOf(asking)) ?? new AbortController();
        await answer(client, asking, lines, view, err, closer.signal, io.env);
        continue;
      }
      if (tty) {
        // Round 5: the status line sits just above the prompt.
        view.endLine();
        const rows = statusRows();
        for (const row of rows) io.stdout.write(`${row}\n`);
        statusRowsDrawn = rows.length;
        rl.prompt();
        // A rewound message comes back on the line, to send again or change.
        if (refill !== null) rl.write(refill);
      }
      refill = null;
      idleWait = new AbortController();
      let line: string | null;
      atPrompt = true;
      try {
        line = await lines.next(idleWait.signal);
      } catch (error) {
        if (error instanceof RequestClosed) continue;
        throw error;
      } finally {
        idleWait = null;
        atPrompt = false;
      }
      if (line === null) break;
      // Between turns, a line answers a background agent's permission request first.
      const idle = requests[0];
      if (active === null && idle?.event === "permission.requested") {
        const response = permissionAnswer(line);
        if (response === null) {
          view.line(ALLOW_QUESTION);
          continue;
        }
        requests.shift();
        await client
          .request("permission.respond", {
            sessionId: idle.payload.sessionId,
            requestId: idle.payload.request.requestId,
            response,
          })
          .catch((error: unknown) => err(error instanceof Error ? error.message : String(error)));
        continue;
      }
      if (line.trim() === "") continue;
      await send(line);
    }
    return EXIT.ok;
  } catch (error) {
    const failure = runErrorFrom(error);
    err(`Error: ${failure.message}`);
    return failure.exitCode;
  } finally {
    stopSignals();
    keybindings?.close();
    rl.close();
    await running?.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Showing events
// ---------------------------------------------------------------------------------------------

class View {
  readonly #io: Io;
  readonly #cwd: () => string;
  /** True when the last thing written to standard output did not end a line. */
  #midLine = false;
  readonly #streamed = new Set<string>();
  readonly #started = new Map<string, { toolName: string; input: Record<string, unknown> }>();
  #mode: string | null = null;
  /** Each subagent's state as last shown, so a line goes out only when it changes. */
  readonly #agents = new Map<string, string>();

  constructor(io: Io, cwd: () => string) {
    this.#io = io;
    this.#cwd = cwd;
  }

  cwd(): string {
    return this.#cwd();
  }

  write(text: string): void {
    if (text === "") return;
    this.#io.stdout.write(text);
    this.#midLine = !text.endsWith("\n");
  }

  line(text: string): void {
    this.endLine();
    this.write(`${text}\n`);
  }

  endLine(): void {
    if (this.#midLine) this.write("\n");
  }

  render(event: EngineEvent): void {
    const cwd = this.#cwd();
    switch (event.event) {
      case "message.delta":
        this.#streamed.add(event.payload.messageId);
        this.write(event.payload.text);
        break;
      case "message.finished":
        if (!this.#streamed.has(event.payload.messageId)) this.write(event.payload.text);
        this.endLine();
        break;
      case "tool.started":
        this.#started.set(event.payload.toolCallId, event.payload);
        break;
      case "tool.finished": {
        this.line(toolLine(this.#started.get(event.payload.toolCallId), event.payload, cwd));
        const blocked = sandboxLine(event.payload.display);
        if (blocked !== null) this.line(blocked);
        if (event.payload.display?.kind === "diff" && event.payload.outcome === "success") {
          for (const l of diffLines(event.payload.display, cwd)) this.line(l);
        }
        break;
      }
      case "tasks.updated":
        this.line("Tasks:");
        for (const task of event.payload.tasks) {
          const mark =
            task.status === "completed" ? "x" : task.status === "in_progress" ? ">" : " ";
          this.line(`  [${mark}] ${task.content}`);
        }
        break;
      case "compaction.started":
        this.line("(compacting the conversation)");
        break;
      case "compaction.finished":
        this.line(
          event.payload.outcome === "completed"
            ? `(compacted: ${event.payload.contextBefore} -> ${event.payload.contextAfter ?? "?"} tokens)`
            : `(compaction ${event.payload.outcome}${event.payload.error ? `: ${event.payload.error.message}` : ""})`,
        );
        break;
      case "session.updated":
        if (this.#mode !== null && event.payload.mode !== this.#mode) {
          this.line(`(mode: ${event.payload.mode})`);
        }
        this.#mode = event.payload.mode;
        break;
      case "error":
        this.endLine();
        this.#io.stderr.write(`Error: ${event.payload.error.message}\n`);
        break;
      case "hook.ran":
        this.line(hookLine(event.payload));
        break;
      case "subagent.updated": {
        const agent = event.payload.agent;
        const key = `${agent.status}/${agent.queuePosition ?? ""}`;
        if (this.#agents.get(agent.agentId) === key) break;
        this.#agents.set(agent.agentId, key);
        // Round 4: the agent's colour, where the terminal shows colour.
        this.line(agentLine(agent, { colour: colourOn(this.#io) }));
        break;
      }
      case "hook.skipped":
        this.endLine();
        this.#io.stderr.write(`${skippedLine(event.payload, false)}\n`);
        break;
      case "turn.finished":
        this.endLine();
        if (event.payload.stopReason === "interrupted") this.line("(interrupted)");
        if (event.payload.stopReason === "turn_limit") this.line("(stopped: turn limit reached)");
        if (event.payload.stopReason === "error" && event.payload.error !== null) {
          this.#io.stderr.write(`Error: ${event.payload.error.message}\n`);
        }
        break;
    }
  }
}

/** Round 5: ", as the reviewer agent" for a session run as an agent, for its opening line. */
function asAgent(snapshot: SessionSnapshot): string {
  const agent = snapshot.session.agent ?? null;
  return agent === null ? "" : `, as the ${agent} agent`;
}

/**
 * Round 5: the turn a new session's agent initialPrompt started on its own, once it has; null
 * when there is none to wait for.
 */
async function initialTurnOf(
  engine: { get(sessionId: string): { initialPromptPending: boolean } | undefined },
  sessionId: string,
  started: ReadonlyMap<string, string>,
): Promise<string | null> {
  const end = Date.now() + 5_000;
  while (!started.has(sessionId)) {
    if (engine.get(sessionId)?.initialPromptPending !== true || Date.now() > end) return null;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return started.get(sessionId) ?? null;
}

// ---------------------------------------------------------------------------------------------
// Answering requests
// ---------------------------------------------------------------------------------------------

/** A pending request from a snapshot, as the event that raised it. */
function requestEventOf(sessionId: string, pending: PendingRequest): RequestEvent {
  const base = { sessionId, seq: 0, time: 0 };
  switch (pending.kind) {
    case "permission":
      return {
        event: "permission.requested",
        payload: { ...base, turnId: pending.turnId, request: pending.request },
      };
    case "question":
      return {
        event: "question.asked",
        payload: {
          ...base,
          turnId: pending.turnId,
          requestId: pending.requestId,
          toolCallId: pending.toolCallId,
          questions: pending.questions,
        },
      };
    case "plan":
      return {
        event: "plan.proposed",
        payload: {
          ...base,
          turnId: pending.turnId,
          requestId: pending.requestId,
          toolCallId: pending.toolCallId,
          plan: pending.plan,
          planPath: pending.planPath,
          modeBeforePlan: pending.modeBeforePlan,
        },
      };
    case "elicitation": {
      const { kind: _kind, ...asked } = pending;
      return { event: "elicitation.requested", payload: { ...base, ...asked } };
    }
  }
}

function requestIdOf(event: RequestEvent): string {
  return event.event === "permission.requested"
    ? event.payload.request.requestId
    : event.payload.requestId;
}

async function ask(
  lines: LineQueue,
  view: View,
  question: string,
  signal: AbortSignal,
): Promise<string | null> {
  view.write(question);
  try {
    return await lines.next(signal);
  } finally {
    view.endLine();
  }
}

async function answer(
  client: Client,
  request: RequestEvent,
  lines: LineQueue,
  view: View,
  err: (line: string) => void,
  signal: AbortSignal,
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const sessionId = request.payload.sessionId;
  try {
    switch (request.event) {
      case "permission.requested": {
        const response = await answerPermission(request.payload, lines, view, signal);
        await client.request("permission.respond", {
          sessionId,
          requestId: request.payload.request.requestId,
          response,
        });
        return;
      }
      case "question.asked": {
        const response = await answerQuestion(request.payload, lines, view, signal);
        await client.request("question.respond", {
          sessionId,
          requestId: request.payload.requestId,
          response,
        });
        return;
      }
      case "plan.proposed": {
        const response = await answerPlan(request.payload, lines, view, signal);
        await client.request("plan.respond", {
          sessionId,
          requestId: request.payload.requestId,
          response,
        });
        return;
      }
      case "elicitation.requested": {
        // An MCP server's request for input, field by field (./elicitation.ts).
        view.endLine();
        const response = await answerElicitation(request.payload, {
          ask: (question) => ask(lines, view, question, signal),
          line: (text) => view.line(text),
          open: (url) => openInBrowser(url, env),
        });
        await client.request("elicitation.respond", {
          sessionId,
          requestId: request.payload.requestId,
          ...response,
        });
        return;
      }
    }
  } catch (error) {
    if (error instanceof RequestClosed) {
      // Round 4: a page a call waits on closes when the server says the person is done there.
      const done = request.event === "elicitation.requested" && request.payload.completion === true;
      view.line(done ? "(the server says you are done there)" : "(the request was closed)");
      return;
    }
    // Most often the turn ended (an interrupt) before the answer came; nothing waits on it now.
    err(error instanceof Error ? error.message : String(error));
  }
}

async function answerPermission(
  payload: EventPayload<"permission.requested">,
  lines: LineQueue,
  view: View,
  signal: AbortSignal,
): Promise<PermissionResponse> {
  view.endLine();
  for (const l of permissionLines(payload.request, view.cwd())) view.line(l);
  for (;;) {
    const line = await ask(lines, view, ALLOW_QUESTION, signal);
    if (line === null) return { behavior: "deny", message: "No answer: the input ended." };
    const response = permissionAnswer(line);
    if (response !== null) return response;
  }
}

const ALLOW_QUESTION = "Allow? y = once, a = always, n = deny (n <reason> to say why): ";

/** An answer to a permission request as typed, or null when the line is not one. */
function permissionAnswer(line: string): PermissionResponse | null {
  const text = line.trim();
  if (/^y(es)?$/i.test(text)) return { behavior: "allow", scope: "once" };
  if (/^a(lways)?$/i.test(text)) return { behavior: "allow", scope: "always" };
  const deny = /^n(o)?(?:\s+(.*))?$/is.exec(text);
  if (deny === null) return null;
  const message = deny[2]?.trim();
  return message ? { behavior: "deny", message } : { behavior: "deny" };
}

async function answerQuestion(
  payload: EventPayload<"question.asked">,
  lines: LineQueue,
  view: View,
  signal: AbortSignal,
): Promise<QuestionResponse> {
  const answers: QuestionAnswer[] = [];
  for (const q of payload.questions) {
    view.line(`Question${q.header ? ` (${q.header})` : ""}: ${q.question}`);
    q.options.forEach((option, i) => {
      view.line(
        `  ${i + 1}. ${option.label}${option.description ? `: ${option.description}` : ""}`,
      );
    });
    const hint = q.multiSelect ? "numbers separated by commas" : "a number";
    const line = await ask(
      lines,
      view,
      `Answer with ${hint}, or type your own (empty to skip): `,
      signal,
    );
    if (line === null || line.trim() === "") {
      return { outcome: "dismissed", message: "The person did not answer." };
    }
    const picks = line
      .split(/[\s,]+/)
      .filter((w) => w !== "")
      .map((w) => Number(w));
    const valid =
      picks.length > 0 &&
      picks.every((p) => Number.isInteger(p) && p >= 1 && p <= q.options.length) &&
      (q.multiSelect || picks.length === 1);
    answers.push(
      valid
        ? { question: q.question, selected: picks.map((p) => q.options[p - 1]?.label ?? "") }
        : { question: q.question, selected: [], text: line.trim() },
    );
  }
  return { outcome: "answered", answers };
}

async function answerPlan(
  payload: EventPayload<"plan.proposed">,
  lines: LineQueue,
  view: View,
  signal: AbortSignal,
): Promise<PlanResponse> {
  view.line("Proposed plan:");
  for (const l of payload.plan.split("\n")) view.line(`  ${l}`);
  const back = payload.modeBeforePlan;
  const yes = back === null ? "y = yes" : `y = yes (then ${back} mode)`;
  for (;;) {
    const line = await ask(
      lines,
      view,
      `Approve? ${yes}, e = yes and accept edits, n = keep planning (n <feedback>): `,
      signal,
    );
    if (line === null) return { decision: "reject", message: "No answer: the input ended." };
    const text = line.trim();
    if (/^y(es)?$/i.test(text)) return { decision: "approve" };
    if (/^e$/i.test(text)) return { decision: "approve", mode: "acceptEdits" };
    const reject = /^n(o)?(?:\s+(.*))?$/is.exec(text);
    if (reject !== null) {
      const message = reject[2]?.trim();
      return message ? { decision: "reject", message } : { decision: "reject" };
    }
  }
}
