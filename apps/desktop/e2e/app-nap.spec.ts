/**
 * Phase 6, milestone 16 (the spec's question on App Nap): do timers fire on time in an app with no
 * window and no Dock icon? A timer in main and one in the engine host each tick once a second while
 * every window is closed and the Dock icon hidden, and their drift is written to a file.
 *
 * A measurement, not a check: it runs only when DAWG_APP_NAP_MINUTES is set (how long to measure),
 * and writes its numbers to DAWG_APP_NAP_OUT (default e2e/test-results/app-nap.json). The dev
 * Electron app, on the mock engine; nothing here holds a power assertion or shows a menu bar item.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";

const appDir = path.resolve(import.meta.dirname, "..");
const minutes = Number(process.env.DAWG_APP_NAP_MINUTES ?? "0");
const out = process.env.DAWG_APP_NAP_OUT ?? path.join(appDir, "test-results", "app-nap.json");

/** Each tick's lateness against a clock started at the first tick, and the longest gap. */
function drift(ticks: number[]) {
  if (ticks.length < 2) return { ticks: ticks.length, maxLateMs: null, maxGapMs: null };
  const first = ticks[0] as number;
  let maxLateMs = 0;
  let maxGapMs = 0;
  let late = 0;
  for (let i = 1; i < ticks.length; i += 1) {
    const tick = ticks[i] as number;
    maxGapMs = Math.max(maxGapMs, tick - (ticks[i - 1] as number));
    // Late against when it was due, counting from the first tick.
    late = tick - (first + i * 1000);
    maxLateMs = Math.max(maxLateMs, late);
  }
  return {
    ticks: ticks.length,
    spanMs: (ticks.at(-1) as number) - first,
    maxLateMs,
    endLateMs: late,
    maxGapMs,
    gapsOver2s: ticks.slice(1).filter((t, i) => t - (ticks[i] as number) > 2000).length,
  };
}

test.skip(!(minutes > 0), "Set DAWG_APP_NAP_MINUTES to measure.");

test("timers in main and the engine host with no window and no Dock icon", async () => {
  test.setTimeout((minutes + 3) * 60_000);
  const dawgHome = await mkdtemp(path.join(tmpdir(), "dawg-app-nap-"));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  env.DAWG_HOME = dawgHome;
  env.HOME = path.join(dawgHome, "home");
  await mkdir(env.HOME, { recursive: true });
  env.DAWG_ENGINE = "mock";
  env.DAWG_MOCK_TICKS = "1";
  // The Mac is shared and often loaded: a slow start is no part of what is measured.
  const app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 120_000 });
  // The control: a timer in this test's own process, which is no app and never napped, under the
  // same load. Drift beyond its own is the app's.
  const testTicks: number[] = [];
  const control = setInterval(() => testTicks.push(Date.now()), 1000);
  try {
    await app.firstWindow({ timeout: 120_000 });
    const started = await app.evaluate(({ app: electronApp, BrowserWindow }) => {
      const saved = globalThis as unknown as { napTicks: number[] };
      saved.napTicks = [];
      setInterval(() => saved.napTicks.push(Date.now()), 1000);
      for (const window of BrowserWindow.getAllWindows()) window.close();
      electronApp.dock?.hide();
      return Date.now();
    });
    const log = path.join(dawgHome, "logs", "main.log");
    const hostTicks = async () =>
      [...(await readFile(log, "utf8").catch(() => "")).matchAll(/\[ticks\] (\d+)/g)]
        .map((match) => Number(match[1]))
        .filter((tick) => tick >= started);
    // The measurement is the wait: until the engine host has ticked for the time asked.
    await expect
      .poll(async () => (await hostTicks()).at(-1) ?? 0, {
        timeout: (minutes + 2) * 60_000,
        intervals: [5000],
      })
      .toBeGreaterThan(started + minutes * 60_000);
    const mainTicks = await app.evaluate(
      () => (globalThis as unknown as { napTicks: number[] }).napTicks,
    );
    clearInterval(control);
    const result = {
      minutes,
      loadAverage: (await import("node:os")).loadavg(),
      windows: await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length),
      dockVisible: await app.evaluate(({ app: electronApp }) => electronApp.dock?.isVisible()),
      main: drift(mainTicks.filter((tick) => tick <= started + minutes * 60_000)),
      engineHost: drift((await hostTicks()).filter((tick) => tick <= started + minutes * 60_000)),
      control: drift(
        testTicks.filter((tick) => tick >= started && tick <= started + minutes * 60_000),
      ),
    };
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`App Nap: ${JSON.stringify(result)}`);
  } finally {
    clearInterval(control);
    await app.close();
    await rm(dawgHome, { recursive: true, force: true });
  }
});
