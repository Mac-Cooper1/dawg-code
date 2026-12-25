/**
 * `dawg -p`: one turn with nobody to answer, then exit. Permission requests are denied unless a
 * rule or the mode allows them; questions and plans get the "nobody can answer" result. Standard
 * output holds the result in the chosen format and nothing else; diagnostics go to standard error.
 * A card only the person answers (`onlyThePersonCard`, in a dawg's chat) is shown on standard error
 * and ends the run, unanswered: it waits for them in the chat.
 */
import path from "node:path";
import { compileOutputSchema, parseSlashCommand } from "@dawg/engine";
import {
  type EventPayload,
  isSessionEvent,
  onlyThePersonCard,
  type PermissionRequest,
  type SessionEvent,
  type SessionStatus,
  type Usage,
  type WorkflowRun,
} from "@dawg/protocol";
import type { CliOptions } from "./args.ts";
import { leftToThePerson, proposalLines } from "./dawg-proposals.ts";
import { EXIT } from "./exit-codes.ts";
import { type Io, readAll } from "./io.ts";
import {
  agentLine,
  autoModeLine,
  permissionLines,
  sandboxLine,
  toolLine,
  workflowLines,
} from "./render.ts";
import { openSession, promptSetNotice, RunError, runErrorFrom } from "./session.ts";
import { type Running, start } from "./start.ts";
import { type Denial, type ResultLineInput, resultLine, subtypeFor } from "./stream-result.ts";
import { approveProjectCode, dawgOf, hookLine, skippedLine } from "./trust.ts";

type TurnFinished = EventPayload<"turn.finished">;

/** What the result line needs that is known once the session is open. */
type ResultFacts = Omit<ResultLineInput, "end" | "output" | "failure" | "after" | "durationMs"> & {
  startedAt: number;
  totals: () => ResultLineInput["after"];
};

const NOBODY = {
  permissionPrompts: false,
  questions: false,
  planApproval: false,
  elicitation: false,
};

async function promptText(options: CliOptions, io: Io): Promise<string> {
  if (options.prompt !== null && options.prompt.trim() !== "") return options.prompt;
  if (io.stdin.isTTY) {
    throw new RunError(EXIT.usage, "No prompt: give one after -p, or pipe it on standard input.");
  }
  let text: string;
  try {
    text = await readAll(io.stdin);
  } catch (error) {
    throw new RunError(EXIT.usage, error instanceof Error ? error.message : String(error));
  }
  if (text.trim() === "") {
    throw new RunError(EXIT.usage, "No prompt: standard input was empty.");
  }
  return text;
}

function exitFor(stopReason: TurnFinished["stopReason"]): number {
  switch (stopReason) {
    case "completed":
      return EXIT.ok;
    case "turn_limit":
      return EXIT.turnLimit;
    case "interrupted":
      return EXIT.interrupted;
    case "error":
      return EXIT.error;
  }
}

export async function runHeadless(options: CliOptions, io: Io): Promise<number> {
  const log = (line: string) => io.stderr.write(`${line}\n`);
  const verbose = options.verbose ? log : () => {};
  let running: Running | null = null;
  let turn: { sessionId: string; turnId: string } | null = null;
  let terminated = false;
  let signals = 0;
  // Round 9: what `stream-json`'s result line needs once the session is open (./stream-result.ts),
  // so a run that fails after that still ends with one.
  let resultFacts: ResultFacts | null = null;
  const writeResult = (fields: Pick<ResultLineInput, "end" | "output" | "failure">) => {
    if (options.outputFormat !== "stream-json" || resultFacts === null || terminated) return;
    const { startedAt, totals, ...facts } = resultFacts;
    const line = resultLine({
      ...facts,
      ...fields,
      after: totals(),
      durationMs: Date.now() - startedAt,
    });
    io.stdout.write(`${JSON.stringify(line)}\n`);
  };
  const stopSignals = io.onSignal((signal) => {
    signals += 1;
    terminated ||= signal === "SIGTERM";
    const code = terminated ? EXIT.terminated : EXIT.interrupted;
    // Before a turn runs there is nothing to stop cleanly; a second signal never waits.
    if (signals > 1 || turn === null || running === null) io.exitNow(code);
    log("Interrupting... (press Ctrl+C again to quit at once)");
    void running.client
      .request("session.interrupt", { sessionId: turn.sessionId })
      .catch(() => io.exitNow(code));
  });

  try {
    // Round 7 follow-up: a schema dawg cannot use is refused before anything starts. The engine
    // compiles it again when the session opens; this is only to fail early and plainly.
    if (options.jsonSchema !== null) {
      const compiled = await compileOutputSchema(options.jsonSchema);
      if (!compiled.ok) {
        throw new RunError(
          EXIT.usage,
          `--json-schema is not a valid JSON Schema: ${compiled.problem}`,
        );
      }
    }
    const text = await promptText(options, io);
    running = await start(options, io, {
      capabilities: NOBODY,
      // A title costs a model request after the turn; a one-shot run would only abort it.
      generateTitles: false,
      // Nobody sees a status line here, so the person's command never runs for nothing.
      statusLine: false,
      // The run ends with its turn, so nothing scheduled could ever fire: CronCreate and /loop
      // say so instead of accepting a task that would silently never run.
      scheduling: false,
      log,
      verbose,
    });
    const { client } = running;
    const cwd = path.resolve(io.cwd, options.cwd ?? ".");
    // Events that come while the session opens (a resumed session's mode or model being set)
    // are held until its id is known.
    const early: SessionEvent[] = [];
    let handle = (event: SessionEvent) => {
      early.push(event);
    };
    client.onEvent((event) => {
      // Phase 6: a run follows its session, not dawgs.
      if (isSessionEvent(event)) handle(event);
    });
    // Unapproved project code never runs here; the flag approves it before the session opens,
    // so its SessionStart hooks run too.
    if (options.approveProjectCode && options.resume === null) {
      await approveProjectCode(client, cwd, log);
    }
    const snapshot = await openSession(client, options, cwd, log, io.cwd);
    const dawg = dawgOf(running.engine, snapshot.session.id);
    if (options.approveProjectCode && options.resume !== null) {
      await approveProjectCode(client, snapshot.session.projectDir, log, dawg);
    }
    let sessionId = snapshot.session.id;
    if (snapshot.session.agent != null) verbose(`Running as the ${snapshot.session.agent} agent.`);
    const lean = promptSetNotice(snapshot);
    if (lean !== null) verbose(lean);
    const startRequests = snapshot.usage?.totals.requests ?? 0;
    let usage: Usage | null = snapshot.usage;
    let status: SessionStatus = snapshot.session.status;
    const finished = new Map<string, TurnFinished>();
    /**
     * The latest turn to end, and the subagents and workflow runs (round 7) still queued or
     * running.
     */
    let latest: TurnFinished | null = null;
    let turnsStarted = 0;
    const working = new Set<string>();
    let personsCard: PermissionRequest | null = null;
    let wake = () => {};
    const started = new Map<string, { toolName: string; input: Record<string, unknown> }>();
    const workflows = new Map<string, WorkflowRun>();
    const denials: Denial[] = [];
    const zero = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
    resultFacts = {
      sessionId,
      model: snapshot.session.model,
      contextWindow: snapshot.usage?.contextWindow ?? 0,
      before: snapshot.usage?.totals ?? zero,
      denials,
      maxTurns: options.maxTurns,
      startedAt: Date.now(),
      totals: () => usage?.totals ?? zero,
    };

    handle = (event: SessionEvent) => {
      if (event.payload.sessionId !== sessionId) return;
      if (options.outputFormat === "stream-json") io.stdout.write(`${JSON.stringify(event)}\n`);
      switch (event.event) {
        case "usage.updated":
          usage = event.payload.usage;
          break;
        case "session.status":
          status = event.payload.status;
          wake();
          break;
        case "turn.started":
          turnsStarted += 1;
          wake();
          break;
        case "turn.finished":
          finished.set(event.payload.turnId, event.payload);
          latest = event.payload;
          wake();
          break;
        case "subagent.updated": {
          const agent = event.payload.agent;
          if (agent.status === "queued" || agent.status === "running") working.add(agent.agentId);
          else working.delete(agent.agentId);
          // Round 7: a workflow's agents are told of by phase, as below.
          const shown = agent.workflowRunId === undefined;
          if (shown && (agent.status !== "running" || agent.toolUses === 0)) {
            verbose(agentLine(agent));
          }
          wake();
          break;
        }
        // Round 7: a workflow run is waited for like a background agent; the session wakes with
        // a turn of its own when it ends, and that turn's answer is the run's output.
        case "workflow.updated": {
          const run = event.payload.run;
          const key = `workflow:${run.runId}`;
          if (run.status === "running") working.add(key);
          else working.delete(key);
          for (const line of workflowLines(run, workflows.get(run.runId))) verbose(line);
          workflows.set(run.runId, run);
          wake();
          break;
        }
        // Phase 6, milestone 15 (review): a dawg's chat asks something only the person answers. The
        // run ends with the question waiting in the chat, for them to answer there.
        case "permission.requested":
          if (onlyThePersonCard(event.payload.request)) personsCard ??= event.payload.request;
          wake();
          break;
        case "error":
          log(`Error: ${event.payload.error.message}`);
          break;
        case "tool.started":
          started.set(event.payload.toolCallId, event.payload);
          break;
        case "tool.finished": {
          verbose(toolLine(started.get(event.payload.toolCallId), event.payload, cwd));
          // Round 9: for the result line's `permission_denials`, as the SDK lists them.
          if (event.payload.outcome === "denied") {
            denials.push({
              tool_name: event.payload.toolName,
              tool_use_id: event.payload.toolCallId,
              tool_input: started.get(event.payload.toolCallId)?.input ?? {},
            });
          }
          // Round 7: what auto mode's check let run, and why.
          const allowed = autoModeLine(event.payload);
          if (allowed !== null) verbose(allowed);
          // What the sandbox stopped is worth a line even without --verbose.
          const blocked = sandboxLine(event.payload.display);
          if (blocked !== null) log(blocked.trim());
          break;
        }
        case "hook.ran":
          verbose(hookLine(event.payload));
          break;
        case "hook.skipped":
          log(skippedLine(event.payload, true, dawg));
          break;
      }
    };
    for (const event of early.splice(0)) handle(event);
    const until = async (done: () => boolean) => {
      while (!done()) {
        // Milestone 15 (review): nobody is here to answer it, and it is the person's alone.
        // Set by the event handler, which the compiler does not see.
        const card = personsCard as PermissionRequest | null;
        if (card !== null) {
          for (const line of proposalLines(card) ?? permissionLines(card, cwd)) log(line);
          throw new RunError(EXIT.error, leftToThePerson(card));
        }
        await new Promise<void>((resolve) => (wake = resolve));
      }
    };

    // A known slash command at the start of the prompt runs as a command, as typed in a session.
    const command = parseSlashCommand(text);
    let output: string | null = null;
    let turnId: string | null = null;
    if (command !== null && snapshot.commands.some((c) => c.name === command.name)) {
      const result = await client.request("session.command", {
        sessionId,
        name: command.name,
        args: command.args,
      });
      if (result.openedSession !== null) sessionId = result.openedSession.session.id;
      resultFacts.sessionId = sessionId;
      output = result.output;
      turnId = result.turnId;
    } else {
      turnId = (
        await client.request("session.prompt", {
          sessionId,
          prompt: { content: [{ type: "text", text }] },
        })
      ).turnId;
    }

    let end: TurnFinished | null = null;
    if (turnId !== null) {
      turn = { sessionId, turnId };
      const id = turnId;
      await until(() => finished.has(id));
      end = finished.get(id) ?? null;
      // Background agents: the session wakes itself with a turn when one ends, so the run ends
      // once none is left working and no turn of its own follows.
      while (working.size > 0 && !terminated) {
        const before = turnsStarted;
        await until(() => working.size === 0 || terminated);
        await until(() => status !== "working" || terminated);
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
        if (turnsStarted !== before) await until(() => status !== "working" || terminated);
        end = latest ?? end;
      }
    } else {
      // A command that answered at once may still have work running (`/compact`).
      await until(() => status !== "working");
    }

    const stopReason = end?.stopReason ?? "completed";
    const result = end === null ? (output ?? "") : (end.finalText ?? "");
    // Round 7 follow-up: the answer `--json-schema` asked for, when the model gave one.
    const answer = end?.structuredOutput?.output;
    const code = terminated ? EXIT.terminated : exitFor(stopReason);
    if (end?.error)
      log(
        `Error: ${end.error.message}${end.error.detail ? ` (${end.error.detail.split("\n")[0]})` : ""}`,
      );
    if (stopReason === "turn_limit") {
      log(`Stopped: the turn reached its limit of ${options.maxTurns ?? "200"} model requests.`);
    }
    if (stopReason === "interrupted") log("Interrupted.");
    // A run never starts a sign-in: say which servers it went without, and where to sign in.
    const unsigned = await client
      .request("mcp.list", { projectDir: snapshot.session.projectDir, sessionId })
      .then((listed) => listed.servers.filter((s) => s.state === "needs-sign-in"))
      .catch(() => []);
    for (const server of unsigned) {
      log(
        `The MCP server ${server.name} needs sign-in, so this run went without it. Sign in with /mcp login ${server.name} in dawg, or in Settings → MCP servers.`,
      );
    }

    if (options.outputFormat === "text") {
      // With `--json-schema`, the answer is what was asked for: printed as JSON, ready for jq,
      // or nothing when there is none.
      if (options.jsonSchema !== null) {
        if (answer !== undefined) io.stdout.write(`${JSON.stringify(answer)}\n`);
      } else if (result !== "") io.stdout.write(result.endsWith("\n") ? result : `${result}\n`);
    } else if (options.outputFormat === "json") {
      const finalUsage: Usage | null = usage;
      const requests = (finalUsage?.totals.requests ?? startRequests) - startRequests;
      io.stdout.write(
        `${JSON.stringify({
          type: "result",
          // Round 8: success, error_max_turns, error_max_structured_output_retries or
          // error_during_execution.
          subtype: subtypeFor(stopReason, end?.structuredOutput),
          result,
          stopReason,
          isError: stopReason !== "completed",
          error: end?.error ?? null,
          sessionId,
          turnId,
          // Round 5: the agent the session runs as (`--agent`, the `agent` setting), or null.
          agent: snapshot.session.agent ?? null,
          numRequests: requests,
          durationMs: end?.durationMs ?? 0,
          usage: finalUsage,
          // Round 7 follow-up: under the name Claude Code's docs give it, so `jq
          // .structured_output` works as written there; absent when there is no answer.
          ...(answer === undefined ? {} : { structured_output: answer }),
        })}\n`,
      );
    } else {
      // Round 9: after the events, the result line (./stream-result.ts).
      writeResult({ end, output, failure: null });
    }
    return code;
  } catch (error) {
    const failure = runErrorFrom(error);
    log(`Error: ${failure.message}`);
    writeResult({ end: null, output: null, failure: failure.message });
    return failure.exitCode;
  } finally {
    turn = null;
    await running?.close();
    stopSignals();
  }
}
