/**
 * The updater's IPC channels. None takes input: a window can read the state, ask for a check and
 * ask to restart into a downloaded update, nothing else. Registered by `index.ts`.
 */
import { IPC } from "../../shared/bridge.ts";
import type { UpdateState } from "../../shared/updates.ts";
import type { InvokeHandler } from "../ipc-handlers.ts";
import type { UpdateService } from "./service.ts";

export function createUpdatesInvokeHandlers<Sender>(
  service: UpdateService,
): Record<string, InvokeHandler<Sender>> {
  return {
    [IPC.updatesState]: async (): Promise<UpdateState> => service.state(),
    [IPC.updatesCheck]: async (): Promise<UpdateState> => service.check(),
    [IPC.updatesRestart]: async (): Promise<boolean> => service.restart(),
  };
}
