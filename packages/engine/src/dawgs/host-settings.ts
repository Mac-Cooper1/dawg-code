/**
 * Milestone 16: `dawg.settings` and `dawg.setSettings` answer with which process runs the dawgs'
 * work with nobody there, and whether the Mac's battery holds it back (`host`, protocol
 * dawg-host.ts), so Settings → Dawgs can say why nothing starts. Placed after the roster's own
 * handlers (./host-handlers.ts), whose answers these are with `host` added.
 */
import type { Handlers, MethodResult } from "@dawg/protocol";
import type { DawgRunner } from "./runner.ts";
import type { DawgStore } from "./store.ts";

export function hostSettingsHandlers(
  store: DawgStore,
  runner: DawgRunner,
): Pick<Handlers, "dawg.settings" | "dawg.setSettings"> {
  const answer = async (read: Awaited<ReturnType<DawgStore["settings"]>>) => {
    const result: MethodResult<"dawg.settings"> = {
      settings: read.settings,
      problem: read.problem,
      host: await runner.hostInfo(),
    };
    return result;
  };
  return {
    "dawg.settings": async () => answer(await store.settings()),
    "dawg.setSettings": async (change) => answer(await store.setSettings(change)),
  };
}
