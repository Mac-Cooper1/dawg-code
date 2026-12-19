/**
 * Phase 6, milestone 16: closes an app under test that has dawgs at work, messages waiting or jobs
 * set. Quitting would ask the person first, and nobody answers in a test's teardown.
 */
import type { ElectronApplication } from "@playwright/test";

export async function closeUnasked(app: ElectronApplication | null | undefined): Promise<void> {
  await app?.evaluate(() =>
    (globalThis as unknown as { __dawgAway: { letQuit(): void } }).__dawgAway.letQuit(),
  );
  await app?.close();
}
