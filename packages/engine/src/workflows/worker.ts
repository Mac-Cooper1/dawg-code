/**
 * Round 8: the worker thread a workflow's script runs on (Phase 5 spec, "Workflows").
 *
 * The interpreter itself is unchanged (./sandbox.ts: QuickJS in WebAssembly, the prelude, its
 * limits); here it simply runs on a thread of its own, so a script that computes for its whole
 * ten-second slice never holds up the engine's own thread, where every session's requests,
 * events and agents are served. Its host is a set of messages to the engine
 * (./worker-messages.ts): an `agent()` call is a message out and the answer is a message in, and
 * the script's phases, log lines and notes are messages out.
 *
 * After each message that can make the interpreter compute, and once what it set going has run,
 * the worker says so (`idle`), so the engine knows when the script is computing and can end a
 * worker whose interpreter stops answering (./worker-sandbox.ts). The engine ends the thread
 * itself when the run is over; nothing here exits on its own.
 */
import { parentPort, workerData } from "node:worker_threads";
import { type AgentDelivery, type SandboxHost, ScriptSandbox } from "./sandbox.ts";
import type { FromWorker, ToWorker, WorkerStart } from "./worker-messages.ts";

const port = parentPort;
if (port === null) throw new Error("The workflow interpreter runs only as a worker thread.");

function post(message: FromWorker): void {
  port?.postMessage(message);
}

/** Answers the script is waiting on, by the id sent with the question. */
const pending = new Map<number, (delivery: AgentDelivery) => void>();
let nextId = 1;

function ask(question: (id: number) => FromWorker): Promise<AgentDelivery> {
  const id = nextId;
  nextId += 1;
  return new Promise<AgentDelivery>((resolve) => {
    pending.set(id, resolve);
    post(question(id));
  });
}

const host: SandboxHost = {
  agent: (prompt, options) => ask((id) => ({ t: "agent", id, prompt, options })),
  retry: (call, feedback) => ask((id) => ({ t: "retry", id, call, feedback })),
  done: (call, ok, detail) => post({ t: "done", call, ok, detail }),
  phase: (title) => post({ t: "phase", title }),
  log: (text) => post({ t: "log", text }),
  note: (text) => post({ t: "note", text }),
};

/** Computing messages taken so far. */
let handled = 0;
let idleQueued = false;

/**
 * Says `idle` once everything the latest messages set going has run: the interpreter computes
 * only in a message's handler and the promise callbacks after it, all of which have run by the
 * time an immediate fires.
 */
function idleSoon(): void {
  if (idleQueued) return;
  idleQueued = true;
  setImmediate(() => {
    idleQueued = false;
    post({ t: "idle", handled });
  });
}

function serve(sandbox: ScriptSandbox): void {
  port?.on("message", (message: ToWorker) => {
    handled += 1;
    switch (message.t) {
      case "compile": {
        const error = sandbox.compile(message.body);
        post({ t: "compiled", error });
        break;
      }
      case "run":
        void sandbox.run().then((outcome) => post({ t: "outcome", outcome }));
        break;
      case "deliver": {
        const resolve = pending.get(message.id);
        pending.delete(message.id);
        resolve?.(message.delivery);
        break;
      }
    }
    idleSoon();
  });
  post({ t: "ready", limits: sandbox.limits });
}

const start = workerData as WorkerStart;
try {
  serve(
    await ScriptSandbox.create({
      host,
      meta: JSON.parse(start.meta),
      args: start.args === null ? undefined : JSON.parse(start.args),
      limits: start.limits,
    }),
  );
} catch (error) {
  // Nothing is listening, so the thread ends once this is sent.
  post({ t: "failed", message: error instanceof Error ? error.message : String(error) });
}
