/**
 * `dawg` without `-p`: a minimal line-based session for development before the app exists.
 * Streams the reply, prints one line per tool call and a compact diff for edits, asks permission,
 * questions and plan approval on the terminal, and runs slash commands. Plain text only, so it
 * behaves the same when input and output are pipes; lines are read in order, so a script can
 * answer prompts by writing the answers after the message that causes them.
 *
 * Ctrl+C interrupts a running turn; a second one, or one at the prompt, quits. `/exit` and the
 * end of input quit too.
 *
 * Phase 6, milestone 15 (review): a card only the person answers (`onlyThePersonCard`: a dawg
 * proposed or changed, a job, a first handoff, a workflow's step to a dawg) is answered only when
 * standard input is a terminal.
 * Otherwise it is shown and left to them, and the chat ends there.
 *
 * Round 6: a turn the engine starts by itself between turns (a scheduled prompt, a loop's next
 * run, a monitor's lines) is followed like a typed one, under a line that says where it came
 * from. While a self-paced loop waits for its next run, Ctrl+C or Esc at an empty prompt cancels
 * that run instead of quitting.
 */
import path from "node:path";
import { createInterface } from "node:readline";
import { CHAT, type Engine, parseSlashCommand, TERMINAL } from "@dawg/engine";
import {
  type Client,
  type EngineEvent,
  type EventPayload,
  isSessionEvent,
  onlyThePersonCard,
  type PendingRequest,
  type PermissionRequest,
  type PermissionResponse,
  type PlanResponse,
  type QuestionAnswer,
  type QuestionResponse,
  RpcError,
  type SessionSnapshot,
  type WorkflowRun,
} from "@dawg/protocol";
import type { CliOptions } from "./args.ts";
import {
  isProposal,
  leftToThePerson,
  proposalAfter,
  proposalAnswer,
  proposalLines,
  proposalQuestion,
  respondToCard,
} from "./dawg-proposals.ts";
import { answerElicitation } from "./elicitation.ts";
import { cliVersion, resolvePaths } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";
import { CliKeybindings, type LineEditor } from "./keybindings.ts";
import { openInBrowser, signInFromTerminal } from "./mcp-sign-in.ts";
import { importMemoryInteractively } from "./memory-import.ts";
import { AUTO_MODE_NOTE, cycleMode } from "./mode-cycle.ts";
import {
  agentLine,
  autoModeLine,
  colourOn,
  diffLines,
  permissionLines,
  sandboxLine,
  scriptLines,
  toolLine,
  workflowLines,
} from "./render.ts";
import { editorCommand, openInEditor, rewindInteractively } from "./rewind.ts";
import { openChat, openSession, promptSetNotice, runErrorFrom, type Talk } from "./session.ts";
import { type Running, start } from "./start.ts";
import { redrawStatusRows, sessionLineRows, statusLineRows } from "./status-line.ts";
import { approveProjectCode, askProjectCode, dawgOf, hookLine, skippedLine } from "./trust.ts";

type RequestEvent = Extract<
  EngineEvent,
  { event: "permission.requested" | "question.asked" | "plan.proposed" | "elicitation.requested" }
>;

/**
 * Lines from the input, in order; `next` resolves null at the end of input.
 *
 * Round 6 review: at an interactive terminal (`answersAfterQuestion`) an answer counts only when
 * it is typed after its question is shown: `ask` throws away the lines that wait and what is
 * half-typed, so a reply meant for something else (the model's own question, typed just before a
 * scheduled turn asked for a permission) is never taken as an approval. Lines are numbered as
 * they come, so a line read at the prompt can be told from one typed after a question.
 */
class LineQueue {
  #lines: { line: string; n: number }[] = [];
  #waiters: ((line: string | null, n: number) => void)[] = [];
  #closed = false;
  #count = 0;
  /** The number of the line `next` gave last (the first line read is 1). */
  lastTaken = 0;
  /** True at an interactive terminal: only what is typed after a question answers it. */
  answersAfterQuestion = false;
  /** Empties the line being typed, at an interactive terminal. */
  clearTyped: (() => void) | null = null;

  push(line: string): void {
    this.#count += 1;
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) waiter(line, this.#count);
    else this.#lines.push({ line, n: this.#count });
  }

  /** Whether a line has come that nothing has taken yet. */
  get waiting(): boolean {
    return this.#lines.length > 0;
  }

  /** How many lines have come so far. */
  get count(): number {
    return this.#count;
  }

  /** Throws away the lines that wait and what is half-typed. How many lines it threw away. */
  dropWaiting(): number {
    const dropped = this.#lines.length;
    this.#lines = [];
    this.clearTyped?.();
    return dropped;
  }

  close(): void {
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter(null, this.#count);
  }

  /** The next line; with `signal`, gives up when it aborts and leaves the line for later. */
  next(signal?: AbortSignal): Promise<string | null> {
    const waiting = this.#lines.shift();
    if (waiting !== undefined) {
      this.lastTaken = waiting.n;
      return Promise.resolve(waiting.line);
    }
    if (this.#closed) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const waiter = (value: string | null, n: number) => {
        signal?.removeEventListener("abort", onAbort);
        if (value !== null) this.lastTaken = n;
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

/** Round 6: a turn of a session. */
interface TurnRef {
  sessionId: string;
  turnId: string;
}

/** The request being answered was closed (the turn was interrupted or ended). */
class RequestClosed extends Error {
  override name = "RequestClosed";
}

export async function runInteractive(
  options: CliOptions,
  io: Io,
  /** Phase 6: the chat with a dawg to open, in place of a session (./dawgs-chat.ts). */
  talk: Talk | null = null,
): Promise<number> {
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
  /**
   * True once input has ended: Ctrl+D on an empty line (even during a turn), or the end of a
   * pipe. Readline then throws on `prompt`, `write`, `pause` and `resume`, so none is called.
   */
  let inputClosed = false;
  rl.on("close", () => {
    inputClosed = true;
    lines.close();
  });
  // Round 6 review: at a terminal, an answer is only what is typed after its question.
  if (tty) {
    lines.answersAfterQuestion = true;
    lines.clearTyped = () => {
      const typed = rl as unknown as { line: string; cursor: number };
      typed.line = "";
      typed.cursor = 0;
    };
  }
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
  /** The session's own line among them: what it does while it waits for a message. */
  let sessionLineDrawn: string | null = null;
  /** True while the prompt waits for a line between turns. */
  let atPrompt = false;
  let keybindings: CliKeybindings | null = null;
  /** The turn being followed, if any. */
  let active: { sessionId: string; turnId: string } | null = null;
  let interrupting = false;
  let quitting = false;
  /** Milestone 15 (review): it ended at a card only the person answers, which waits for them. */
  let leftWaiting = false;
  /** A message to put back on the input line (after `/rewind`). */
  let refill: string | null = null;
  /** Round 6: the session's scheduled prompts and loops, as last sent. */
  let schedules: SessionSnapshot["schedules"];
  /** Round 6: a turn the engine started by itself (scheduled, or a monitor's), to follow. */
  let engineTurn: TurnRef | null = null;
  /** Round 6 review: the session told to hold its own turns while the prompt line has text. */
  let holding: string | null = null;
  /** Round 6 review: lines that had come when a background agent's question was shown. */
  let askedAtPromptAfter = 0;

  /**
   * Round 6 review: while something is half-typed at the prompt, the session starts no turn by
   * itself (scheduled prompt, loop, monitor); it may once the line is sent or cleared.
   */
  const holdWhileTyping = () => {
    const typed = (rl as { line?: string }).line ?? "";
    const want = tty && atPrompt && typed !== "" ? (current?.session.id ?? null) : null;
    if (want === holding) return;
    if (holding !== null) running?.engine.get(holding)?.holdScheduledTurns(false);
    holding = want;
    if (want !== null) running?.engine.get(want)?.holdScheduledTurns(true);
  };

  /** Round 6: cancels a self-paced loop's next run, when one waits; true when it did. */
  const cancelWakeup = (): boolean => {
    const state = schedules;
    const loop = state?.tasks.find((t) => t.loop === "self-paced");
    if (state === undefined || loop === undefined || running === null || current === null) {
      return false;
    }
    // Gone at once, so a second Ctrl+C quits.
    schedules = { ...state, tasks: state.tasks.filter((t) => t !== loop) };
    void running.client
      .request("schedules.cancel", { sessionId: current.session.id, id: loop.id })
      .then(
        // Round 8: the docs' "Pending wakeup cancelled" notice; the app says the same.
        () => err(`\nPending wakeup cancelled: the self-paced loop ${loop.id} will not run again.`),
        (error: unknown) => err(error instanceof Error ? error.message : String(error)),
      )
      .finally(() => {
        if (atPrompt && tty && !inputClosed) rl.prompt(true);
      });
    return true;
  };

  const interrupt = () => {
    if (active === null && atPrompt && cancelWakeup()) return;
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
  // Round 6: Esc on an empty prompt cancels a self-paced loop's next run, as Ctrl+C does.
  if (tty) {
    io.stdin.on("keypress", (_sequence: string, key: { name?: string } | undefined) => {
      holdWhileTyping();
      if (key?.name === "escape" && atPrompt && (rl as { line?: string }).line === "") {
        cancelWakeup();
      }
    });
  }
  // Round 7: Shift+Tab cycles the permission mode (./mode-cycle.ts), auto included. Taken before
  // readline and the person's keybindings see the key. Refused auto mode says why, once a lap.
  let skipAuto = false;
  /** Presses in a row go one after another, each from the mode the last one left. */
  let cycling: Promise<void> = Promise.resolve();
  const cycleOnce = async () => {
    const sessionId = current?.session.id;
    if (running === null || sessionId === undefined) return;
    const { client, engine } = running;
    const mode = engine.get(sessionId)?.mode ?? current?.session.mode ?? "default";
    // The new mode's line (or the refusal) goes under the prompt line, which is drawn again after.
    if (atPrompt && tty) io.stdout.write("\n");
    const { next, refused } = await cycleMode({
      mode,
      skipAuto,
      setMode: (next) => client.request("session.setMode", { sessionId, mode: next }),
    });
    skipAuto = refused !== null && next === "auto";
    if (refused !== null) err(`(${refused} Shift+Tab again to go on to default mode.)`);
    if (atPrompt && tty && !inputClosed) rl.prompt(true);
  };
  const shiftTab = () => {
    cycling = cycling.then(cycleOnce).catch(() => {});
  };
  if (tty) {
    const editor = rl as unknown as LineEditor;
    const plain = editor._ttyWrite?.bind(rl);
    if (plain !== undefined) {
      editor._ttyWrite = (sequence, key) => {
        if (key?.name === "tab" && key.shift === true && key.ctrl !== true && key.meta !== true) {
          shiftTab();
          return;
        }
        plain(sequence, key);
      };
    }
  }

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
    const consent = async (projectDir: string, dawg: ReturnType<typeof dawgOf> = null) => {
      if (options.approveProjectCode) await approveProjectCode(client, projectDir, err, dawg);
      else {
        await askProjectCode(
          client,
          projectDir,
          {
            line: err,
            ask: async (question) => {
              io.stderr.write(question);
              return lines.next();
            },
          },
          dawg,
        );
      }
    };
    if (options.resume === null && talk === null) await consent(cwd);
    // Round 5: the first turn of each session, to follow one an agent's initialPrompt starts.
    const firstTurns = new Map<string, string>();
    const stopFirstTurns = client.onEvent((event) => {
      if (event.event === "turn.started" && !firstTurns.has(event.payload.sessionId)) {
        firstTurns.set(event.payload.sessionId, event.payload.turnId);
      }
    });
    current =
      talk === null
        ? await openSession(client, options, cwd, err, io.cwd)
        : await openChat(client, options, talk, err);
    if (options.resume !== null || talk !== null) {
      await consent(current.session.projectDir, dawgOf(running.engine, current.session.id));
    }
    err(
      talkingWith(running.engine, current) ??
        `dawg ${cliVersion()}: ${current.modelInfo?.id ?? "model"} in ${current.session.cwd}, ` +
          `session ${current.session.id}, ${current.session.mode} mode${asAgent(current)}.`,
    );
    const lean = promptSetNotice(current);
    if (lean !== null) err(lean);
    err("Type /help for commands, /exit to quit. Ctrl+C interrupts a turn.");
    schedules = current.schedules;
    const restored = schedules?.tasks.length ?? 0;
    if (restored > 0) {
      err(
        `${restored === 1 ? "1 scheduled prompt or loop is" : `${restored} scheduled prompts and loops are`} back from last time; they run only while dawg is open. /tasks lists them.`,
      );
    }

    const view = new View(
      io,
      () => current?.session.cwd ?? cwd,
      (sessionId) => (running === null ? null : dawgOf(running.engine, sessionId)),
    );
    // Round 7: the mode the session opened in, so the first change (Shift+Tab) is shown.
    view.knowMode(current.session.mode);
    statusLine = current.statusLine ?? null;
    /**
     * Round 6: while a status line shows, the session's pull request is looked up for its `pr`
     * field (engine/src/pull-request), with the engine's gentle polling.
     */
    let prWatched: string | null = null;
    const followPullRequest = () => {
      const want = tty && statusLine !== null ? (current?.session.id ?? null) : null;
      if (want === prWatched) return;
      const watch = (sessionId: string, watching: boolean) =>
        void client.request("pullRequest.watch", { sessionId, watching }).catch(() => {});
      if (prWatched !== null) watch(prWatched, false);
      prWatched = want;
      if (want !== null) watch(want, true);
    };
    followPullRequest();
    const sessionLine = (): string | null => {
      const open = current === null ? undefined : running?.engine.get(current.session.id);
      return open?.status === "idle" ? open.statusMessage : null;
    };
    /** The status line's rows for this terminal, drawn only at an interactive terminal. */
    const statusRows = () => {
      if (!tty) return [];
      const terminal = {
        columns: (io.stdout as { columns?: number }).columns ?? 80,
        colour: colourOn(io),
      };
      sessionLineDrawn = sessionLine();
      return [
        ...sessionLineRows(sessionLineDrawn, terminal),
        ...statusLineRows(statusLine ?? null, terminal),
      ];
    };
    /** Between turns, new rows replace the old ones above the prompt at once. */
    const redrawStatus = () => {
      if (!atPrompt || !tty || inputClosed) return;
      const rows = statusRows();
      io.stdout.write(redrawStatusRows(statusRowsDrawn, rows));
      statusRowsDrawn = rows.length;
      rl.prompt(true);
    };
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
      // Phase 6: only a session's events; this client asks for no dawg's.
      if (!isSessionEvent(event) || event.payload.sessionId !== current?.session.id) return;
      if (event.event === "statusLine.updated") {
        statusLine = event.payload.statusLine;
        followPullRequest();
        redrawStatus();
        return;
      }
      if (event.event === "session.status" && sessionLine() !== sessionLineDrawn) redrawStatus();
      if (event.event === "schedules.updated") {
        const { sessionId: _id, seq: _seq, time: _time, ...state } = event.payload;
        schedules = state;
        return;
      }
      // Round 6: a turn the engine started by itself while nothing of ours runs: follow it.
      if (event.event === "turn.started" && event.payload.origin !== undefined && active === null) {
        engineTurn = { sessionId: event.payload.sessionId, turnId: event.payload.turnId };
        if (atPrompt && tty) io.stdout.write("\n");
        idleWait?.abort();
      }
      const written = view.written;
      view.render(event);
      if (
        event.event === "permission.requested" ||
        event.event === "question.asked" ||
        event.event === "plan.proposed" ||
        event.event === "elicitation.requested"
      ) {
        requests.push(event);
        closers.set(requestIdOf(event), new AbortController());
        // Phase 6, milestone 15 (review): a card only the person answers is shown whole, or left to
        // them, by the loop below: stop waiting at the prompt, or on a pipe that stays open.
        const card =
          event.event === "permission.requested" && onlyThePersonCard(event.payload.request);
        if (active === null && card) idleWait?.abort();
        // A background agent can ask while no turn of ours runs: ask at the prompt.
        else if (active === null && event.event === "permission.requested") {
          view.endLine();
          for (const l of permissionLines(event.payload.request, view.cwd())) view.line(l);
          view.write(`${permissionQuestion(event.payload.request)}\n`);
          askedAtPromptAfter = lines.count;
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
      // The rows are not the last thing above the prompt any more: new ones do not replace them.
      if (view.written !== written) statusRowsDrawn = 0;
      wake();
    });

    /**
     * Phase 6, milestone 15 (review): a card only the person answers, while input is not a
     * terminal: lines from a pipe are a program's. It is shown and left unanswered, and the chat
     * ends there with its turn waiting: this process holds the chat, so nobody could answer it
     * while it stayed. Opened again, at a terminal or in the app, the chat brings the card back.
     */
    const leaveToThePerson = (request: RequestEvent): boolean => {
      if (io.stdin.isTTY === true || request.event !== "permission.requested") return false;
      const card = request.payload.request;
      if (!onlyThePersonCard(card)) return false;
      view.endLine();
      for (const l of proposalLines(card) ?? permissionLines(card, view.cwd())) view.line(l);
      err(leftToThePerson(card));
      if (lines.waiting) err(TERMINAL.restNotSent);
      leftWaiting = true;
      quitting = true;
      return true;
    };

    /** `engineStarted`: a turn a scheduled prompt or a monitor started (round 6). */
    const follow = async (sessionId: string, turnId: string, engineStarted = false) => {
      active = { sessionId, turnId };
      interrupting = false;
      const key = `${sessionId}/${turnId}`;
      while (!finished.has(key)) {
        const request = requests.shift();
        if (request !== undefined) {
          if (leaveToThePerson(request)) {
            active = null;
            return;
          }
          // Round 6 review: lines from a pipe were written for the person's own turns.
          if (engineStarted && !tty) {
            await refuseForPipe(client, request, view, err);
            continue;
          }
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
        if (
          command?.name === "memory" &&
          /^import$/i.test(command.args) &&
          session.session.dawg === undefined
        ) {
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
            schedules = current.schedules;
            err(
              (running && talkingWith(running.engine, current)) ??
                `Session ${current.session.id} in ${current.session.cwd}${asAgent(current)}.`,
            );
          }
          if (result.turnId !== null) await follow(sessionId, result.turnId);
          else if (compacting) await follow(sessionId, "compaction");
          return;
        }
        const { turnId } = await client.request("session.prompt", {
          sessionId,
          prompt: { content: [{ type: "text", text: line }] },
          // Round 8: typed by the person, so the `ultracode` keyword may ask for a workflow.
          // Review: only from a terminal; lines piped in are a script's, not the person's typing.
          ...(io.stdin.isTTY === true ? { typed: true } : {}),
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
      // Once input has ended dawg is on its way out: no editor takes the terminal.
      if (editor === null || !tty || inputClosed) {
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
    if (leftWaiting) {
      // The card it was opened with waits for the person: nothing more is sent.
    } else if (options.prompt !== null && options.prompt.trim() !== "") await send(options.prompt);
    else {
      // Round 5: with no prompt given, a new agent session's initialPrompt is its first turn,
      // which the engine starts itself: follow it as if it had been typed.
      const first = await initialTurnOf(running.engine, opened.session.id, firstTurns);
      if (first !== null) await follow(opened.session.id, first);
    }
    stopFirstTurns();
    while (!quitting) {
      // Round 6: a scheduled prompt or a monitor's lines started a turn: follow it to its end.
      // (Set by the event handler, which the compiler does not see.)
      const started = engineTurn as TurnRef | null;
      if (active === null && started !== null) {
        engineTurn = null;
        await follow(started.sessionId, started.turnId, true);
        continue;
      }
      const asking = requests[0];
      if (active === null && asking !== undefined && leaveToThePerson(asking)) break;
      // Between turns, a background agent's request for input is asked here; so is a card only the
      // person answers, raised by a turn that a background agent's end started.
      const card =
        asking?.event === "permission.requested" && onlyThePersonCard(asking.payload.request);
      if (
        active === null &&
        asking !== undefined &&
        (card || asking.event === "elicitation.requested")
      ) {
        requests.shift();
        const closer = closers.get(requestIdOf(asking)) ?? new AbortController();
        await answer(client, asking, lines, view, err, closer.signal, io.env);
        continue;
      }
      if (tty) {
        view.endLine();
        // After Ctrl+D (even during a turn) no prompt comes back: what is left is sent, then
        // dawg quits.
        if (!inputClosed) {
          // Round 5: the status line sits just above the prompt.
          const rows = statusRows();
          for (const row of rows) io.stdout.write(`${row}\n`);
          statusRowsDrawn = rows.length;
          // `true` leaves the cursor at the end of anything typed during the turn. Without it
          // readline moves the cursor to the start, so more typing went in front of that text
          // and Ctrl+U cleared nothing.
          rl.prompt(true);
          // A rewound message comes back on the line, to send again or change.
          if (refill !== null) rl.write(refill);
        }
      }
      refill = null;
      idleWait = new AbortController();
      let line: string | null;
      atPrompt = true;
      holdWhileTyping();
      try {
        line = await lines.next(idleWait.signal);
      } catch (error) {
        if (error instanceof RequestClosed) continue;
        throw error;
      } finally {
        idleWait = null;
        atPrompt = false;
        // Sent (or the prompt left): the session may start its own turns again, after its
        // usual idle moment, so a message just sent goes first.
        holdWhileTyping();
      }
      if (line === null) break;
      // Between turns, a line answers a background agent's permission request first.
      const idle = requests[0];
      if (active === null && idle?.event === "permission.requested") {
        // Round 6 review: a line typed before the question was shown does not answer it.
        if (tty && lines.lastTaken <= askedAtPromptAfter) {
          view.line("(typed before the question, so not taken as the answer)");
          view.line(permissionQuestion(idle.payload.request));
          continue;
        }
        const response = permissionAnswer(line, idle.payload.request);
        if (response === null) {
          // Round 7: v shows a workflow's script before the answer.
          if (showsScript(idle.payload.request, line, view)) askedAtPromptAfter = lines.count;
          view.line(permissionQuestion(idle.payload.request));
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
    return leftWaiting ? EXIT.error : EXIT.ok;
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
  readonly #dawg: (sessionId: string) => ReturnType<typeof dawgOf>;
  /** True when the last thing written to standard output did not end a line. */
  #midLine = false;
  /** How often it has written, so that others know whether it did. */
  written = 0;
  readonly #streamed = new Set<string>();
  readonly #started = new Map<string, { toolName: string; input: Record<string, unknown> }>();
  #mode: string | null = null;
  /** Each subagent's state as last shown, so a line goes out only when it changes. */
  readonly #agents = new Map<string, string>();
  /** Round 7: each workflow run as last shown, so only what changed gets a line. */
  readonly #workflows = new Map<string, WorkflowRun>();

  constructor(
    io: Io,
    cwd: () => string,
    /** Phase 6, milestone 20: the dawg whose chat a session is. */
    dawg: (sessionId: string) => ReturnType<typeof dawgOf>,
  ) {
    this.#io = io;
    this.#cwd = cwd;
    this.#dawg = dawg;
  }

  cwd(): string {
    return this.#cwd();
  }

  /** The mode the session is in now, without a line: later changes get one. */
  knowMode(mode: string): void {
    this.#mode = mode;
  }

  write(text: string): void {
    if (text === "") return;
    this.written += 1;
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
        // Round 7: a call auto mode's check let run says so, with its reason.
        const allowed = autoModeLine(event.payload);
        if (allowed !== null) this.line(allowed);
        const blocked = sandboxLine(event.payload.display);
        if (blocked !== null) this.line(blocked);
        if (event.payload.display?.kind === "diff" && event.payload.outcome === "success") {
          for (const l of diffLines(event.payload.display, cwd)) this.line(l);
        }
        break;
      }
      case "turn.started": {
        // Round 6: where a turn nobody typed came from.
        const origin = event.payload.origin;
        if (origin?.kind === "schedule") {
          const what =
            origin.loop === "fixed"
              ? "loop"
              : origin.loop === "self-paced"
                ? "self-paced loop"
                : origin.durable === true
                  ? "durable scheduled prompt"
                  : "scheduled prompt";
          const prompt = event.payload.prompt.content
            .map((p) => (p.type === "text" ? p.text : ""))
            .join(" ")
            .replace(/\s+/g, " ")
            .trim();
          const shown = prompt.length > 80 ? `${prompt.slice(0, 79)}…` : prompt;
          this.line(`(${what} ${origin.scheduleId}, ${origin.humanSchedule}: ${shown})`);
        } else if (origin?.kind === "monitor") {
          const count =
            origin.lines === 0
              ? "ended"
              : origin.lines === 1
                ? "1 new line"
                : `${origin.lines} new lines`;
          this.line(`(monitor ${origin.taskId}, ${origin.description}: ${count})`);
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
          // Round 7: what auto mode is, each time it is entered.
          if (event.payload.mode === "auto") this.line(AUTO_MODE_NOTE);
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
        // Round 7: a workflow's agents are told of by phase (below), not one line each.
        if (agent.workflowRunId !== undefined) break;
        const key = `${agent.status}/${agent.queuePosition ?? ""}`;
        if (this.#agents.get(agent.agentId) === key) break;
        this.#agents.set(agent.agentId, key);
        // Round 4: the agent's colour, where the terminal shows colour.
        this.line(agentLine(agent, { colour: colourOn(this.#io) }));
        break;
      }
      case "hook.skipped":
        this.endLine();
        this.#io.stderr.write(
          `${skippedLine(event.payload, false, this.#dawg(event.payload.sessionId))}\n`,
        );
        break;
      case "workflow.updated": {
        const run = event.payload.run;
        for (const l of workflowLines(run, this.#workflows.get(run.runId))) this.line(l);
        this.#workflows.set(run.runId, run);
        break;
      }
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

/** Phase 6: who the person talks with, in a chat with a dawg; null in a session of dawg's own. */
function talkingWith(engine: Engine, { session, modelInfo }: SessionSnapshot): string | null {
  const record = engine.get(session.id)?.dawg?.record;
  if (record === undefined) return null;
  return CHAT.talkingWith({
    who: CHAT.who(record.name, record.handle, record.role),
    main: session.dawg?.main === true,
    model: modelInfo?.id ?? null,
    mode: session.mode,
  });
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
  // Round 6 review: at a terminal, only what is typed after the question answers it.
  if (lines.answersAfterQuestion) {
    const dropped = lines.dropWaiting();
    if (dropped > 0) {
      view.line(
        dropped === 1
          ? "(a line typed before this question was not taken as the answer)"
          : `(${dropped} lines typed before this question were not taken as the answer)`,
      );
    }
  }
  view.write(question);
  try {
    return await lines.next(signal);
  } finally {
    view.endLine();
  }
}

/** Round 6 review: why an engine-started turn's request is refused when input is a pipe. */
const PIPE_REFUSAL =
  "no one can answer it here: a scheduled prompt or a monitor started this turn, and lines from a pipe answer only your own turns";

/**
 * Round 6 review: a turn the engine started by itself while input comes from a pipe. The piped
 * lines were written for the person's own turns, so none answers this one's requests: each is
 * refused as `dawg -p` refuses it, with a line saying why.
 */
async function refuseForPipe(
  client: Client,
  request: RequestEvent,
  view: View,
  err: (line: string) => void,
): Promise<void> {
  const sessionId = request.payload.sessionId;
  const message = `Refused: ${PIPE_REFUSAL}.`;
  try {
    switch (request.event) {
      case "permission.requested":
        view.line(`(${request.payload.request.toolName} denied: ${PIPE_REFUSAL})`);
        await client.request("permission.respond", {
          sessionId,
          requestId: request.payload.request.requestId,
          response: { behavior: "deny", message },
        });
        return;
      case "question.asked":
        view.line(`(question not answered: ${PIPE_REFUSAL})`);
        await client.request("question.respond", {
          sessionId,
          requestId: request.payload.requestId,
          response: { outcome: "dismissed", message },
        });
        return;
      case "plan.proposed":
        view.line(`(plan not approved: ${PIPE_REFUSAL})`);
        await client.request("plan.respond", {
          sessionId,
          requestId: request.payload.requestId,
          response: { decision: "reject", message },
        });
        return;
      case "elicitation.requested":
        view.line(`(request for input declined: ${PIPE_REFUSAL})`);
        await client.request("elicitation.respond", {
          sessionId,
          requestId: request.payload.requestId,
          action: "decline",
        });
        return;
    }
  } catch (error) {
    // Most often the turn ended before the refusal arrived; nothing waits on it now.
    err(error instanceof Error ? error.message : String(error));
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
        // Milestone 9: a yes to a dawg's proposal the engine refuses at something the person can
        // mend leaves the card open: say why, show it as it is now, and ask again.
        await respondToCard(
          request.payload.request,
          (shown) => answerPermission({ ...request.payload, request: shown }, lines, view, signal),
          (response) =>
            client.request("permission.respond", {
              sessionId,
              requestId: request.payload.request.requestId,
              response,
            }),
          (line) => view.line(line),
        );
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
  // Phase 6, milestone 9: a dawg's proposal, shown whole (dawg-proposals.ts).
  const proposal = isProposal(payload.request);
  const shown = proposalLines(payload.request) ?? permissionLines(payload.request, view.cwd());
  for (const l of shown) view.line(l);
  for (;;) {
    const question = proposal
      ? proposalQuestion(payload.request)
      : permissionQuestion(payload.request);
    const line = await ask(lines, view, question, signal);
    if (line === null) return { behavior: "deny", message: "No answer: the input ended." };
    if (proposal) {
      const response = proposalAnswer(line, payload.request);
      if (response === null) continue;
      for (const l of proposalAfter(payload.request, response)) view.line(l);
      return response;
    }
    const response = permissionAnswer(line, payload.request);
    if (response !== null) return response;
    showsScript(payload.request, line, view);
  }
}

const ALLOW_QUESTION = "Allow? y = once, a = always, n = deny (n <reason> to say why): ";
/** Round 7: a workflow's question also offers its script, and "always" is for that workflow. */
const WORKFLOW_QUESTION =
  "Allow? y = once, a = always for this workflow, n = deny (n <reason> to say why), v = view the script: ";

/** Review (round 7): a project file's script is asked about every time, so "always" is not offered. */
const WORKFLOW_ONCE_QUESTION =
  "Allow? y = once, n = deny (n <reason> to say why), v = view the script: ";

/** Review (round 8): a request allowed one at a time (a durable scheduled prompt). */
const ONCE_QUESTION = "Allow? y = once, n = deny (n <reason> to say why): ";

export function permissionQuestion(request: PermissionRequest): string {
  if (request.workflow === undefined) {
    return request.onceOnly === true ? ONCE_QUESTION : ALLOW_QUESTION;
  }
  return request.suggestions.length === 0 ? WORKFLOW_ONCE_QUESTION : WORKFLOW_QUESTION;
}

/** Prints a workflow's whole script when the line asks for it (v); true when it did. */
function showsScript(request: PermissionRequest, line: string, view: View): boolean {
  if (request.workflow === undefined || !/^v(iew)?$/i.test(line.trim())) return false;
  for (const l of scriptLines(request.workflow)) view.line(l);
  return true;
}

/**
 * An answer to a permission request as typed, or null when the line is not one. Review (round
 * 8): "a" is not an answer to a request allowed one at a time, so the question is asked again.
 */
export function permissionAnswer(
  line: string,
  request: PermissionRequest,
): PermissionResponse | null {
  const text = line.trim();
  if (/^y(es)?$/i.test(text)) return { behavior: "allow", scope: "once" };
  if (/^a(lways)?$/i.test(text)) {
    return request.onceOnly === true ? null : { behavior: "allow", scope: "always" };
  }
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
