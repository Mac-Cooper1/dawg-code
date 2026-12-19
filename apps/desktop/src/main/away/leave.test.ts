/**
 * Phase 6, milestone 16 (review): what stops first once dawg-code is let go. The dawgs' runs stop
 * before their model does, on the app's real engine with a model that goes away as the bundled
 * one does: a run at work ends stopped, and what waits in an inbox stays. A shutdown is never held.
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRealEngine, type RealHostedEngine } from "../../engine-host/real-engine.ts";
import type { HostToMain } from "../../shared/engine-host-messages.ts";
import { createLeaving, MODELS_STOP_MS, RUNS_STOP_MS } from "./leave.ts";

function quitEvent() {
  const event = { held: false, preventDefault: () => (event.held = true) };
  return event;
}

afterEach(() => {
  vi.useRealTimers();
});

/**
 * A model server that begins to answer and never finishes, and is gone at once when closed, as
 * llama-server is when it is stopped: its streams break, and nothing listens any more.
 */
async function stallingModel() {
  let asked = 0;
  const server = createServer((request, response) => {
    if (request.url?.endsWith("/chat/completions") !== true) {
      response.writeHead(404).end();
      return;
    }
    asked += 1;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(": reading the prompt\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    get asked() {
      return asked;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

describe("what stops, and when", () => {
  it("is the runs, then the models, then dawg-code", async () => {
    const order: string[] = [];
    let stopped = () => {};
    const leaving = createLeaving({
      stopRuns: () =>
        new Promise<void>((resolve) => {
          order.push("runs stopping");
          stopped = () => {
            order.push("runs stopped");
            resolve();
          };
        }),
      stopModels: async () => order.push("models"),
      quit: () => order.push("quit"),
      log: () => {},
    });
    const first = quitEvent();
    expect(leaving.begun).toBe(false);
    leaving.beforeQuit(first, false);
    expect(first.held).toBe(true);
    expect(leaving.begun).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    // The models wait for the runs' reports.
    expect(order).toEqual(["runs stopping"]);
    stopped();
    await vi.waitFor(() => expect(order.at(-1)).toBe("quit"));
    expect(order).toEqual(["runs stopping", "runs stopped", "models", "quit"]);
    // The quit that follows goes through.
    const second = quitEvent();
    leaving.beforeQuit(second, false);
    expect(second.held).toBe(false);
  });

  it("waits only so long for either, and goes on when one fails", async () => {
    vi.useFakeTimers();
    const quit = vi.fn();
    const models = vi.fn(() => new Promise<void>(() => {}));
    const leaving = createLeaving({
      stopRuns: () => new Promise<void>(() => {}),
      stopModels: models,
      quit,
      log: () => {},
    });
    leaving.beforeQuit(quitEvent(), false);
    await vi.advanceTimersByTimeAsync(RUNS_STOP_MS - 1);
    expect(models).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(models).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MODELS_STOP_MS);
    expect(quit).toHaveBeenCalledTimes(1);

    const failing = vi.fn();
    const other = createLeaving({
      stopRuns: () => Promise.reject(new Error("no engine")),
      stopModels: () => Promise.reject(new Error("no model")),
      quit: failing,
      log: () => {},
    });
    other.beforeQuit(quitEvent(), false);
    await vi.advanceTimersByTimeAsync(0);
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it("never holds a quit while the Mac shuts down, nor once it has begun to", async () => {
    const stop = vi.fn(() => new Promise<void>(() => {}));
    const deps = { stopRuns: stop, stopModels: stop, quit: vi.fn(), log: () => {} };
    const event = quitEvent();
    createLeaving(deps).beforeQuit(event, true);
    expect(event.held).toBe(false);
    expect(stop).not.toHaveBeenCalled();
    // Quitting already, waiting for the runs, when the Mac shuts down.
    const leaving = createLeaving(deps);
    leaving.beforeQuit(quitEvent(), false);
    const now = quitEvent();
    leaving.beforeQuit(now, true);
    expect(now.held).toBe(false);
  });
});

describe("with a model that goes away, on the app's real engine", () => {
  it("the run at work ends stopped, and no waiting message is failed for want of the model", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dawg-leave-"));
    const dataRoot = path.join(root, "data");
    const model = await stallingModel();
    let gone = false;
    // Main's side: the model it has, or what it says once it is quitting (models/manager.ts).
    const send = (message: HostToMain) => {
      if (message.type !== "model-request") return;
      const { requestId } = message;
      const grant = {
        modelId: "test-model",
        generation: 1,
        endpoint: {
          kind: "bundled" as const,
          baseUrl: model.baseUrl,
          model: "test-model",
          contextWindow: 32_768,
          capabilities: { tools: true, vision: false, reasoning: false, cacheControl: false },
        },
      };
      queueMicrotask(() =>
        hosted.receive(
          gone
            ? {
                type: "model-refused",
                requestId,
                message: "The app is quitting.",
                retryable: false,
              }
            : { type: "model-grant", requestId, grant },
        ),
      );
    };
    const hosted: RealHostedEngine = createRealEngine({
      dataRoot,
      homeDir: path.join(root, "home"),
      ripgrepPath: null,
      send,
      log: () => {},
    });
    const { runner, dawgs } = hosted.engine;
    const made = async (name: string) =>
      (await dawgs.store.create({ name, role: "Researcher", description: "Finds things." })).record
        .id;
    const inbox = async (id: string) =>
      (await readdir(path.join(dataRoot, "dawgs", id, "inbox")).catch(() => [])).filter((name) =>
        /^\d{15}-r-/.test(name),
      ).length;
    const reports = async (id: string) =>
      (await readFile(path.join(dataRoot, "dawgs", id, "activity.jsonl"), "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { report: { outcome: string } }).report.outcome);
    try {
      const rex = await made("Rex");
      const scout = await made("Scout");
      await runner.send(rex, "Read the notes.");
      await vi.waitFor(() => expect(model.asked).toBeGreaterThan(0), {
        timeout: 20_000,
      });
      for (const n of [1, 2, 3]) await runner.send(scout, `Message ${n}.`);

      const quit = new Promise<void>((resolve) => {
        const leaving = createLeaving({
          stopRuns: () => hosted.stopRuns?.() ?? Promise.resolve(),
          stopModels: async () => {
            gone = true;
            await model.stop();
          },
          quit: resolve,
          log: () => {},
        });
        leaving.beforeQuit(quitEvent(), false);
      });
      await quit;
      // The engine host ends only after the models: time in which a runner left going takes every
      // message and fails it. Waited for, and it must not come.
      await vi
        .waitFor(async () => expect(await inbox(scout)).toBe(0), { timeout: 4000, interval: 50 })
        .catch(() => {});
      await hosted.dispose();
      expect(await reports(rex)).toEqual(["stopped"]);
      expect(await reports(scout)).toEqual([]);
      expect(await inbox(scout)).toBe(3);
    } finally {
      await hosted.dispose();
      await model.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
