/**
 * Phase 6, milestone 16: the window's side of the Quit question over IPC: its answer, and the
 * question still waiting for one (a window just opened to ask it may mount after main sent it).
 */
import { QuitAnswerSchema, type QuitAsk } from "../../shared/away.ts";
import { IPC } from "../../shared/bridge.ts";
import { validateInput } from "../validate.ts";
import type { Away } from "./away.ts";

export function createAwayInvokeHandlers<Sender>(
  away: () => Away | null,
): Record<string, (sender: Sender, args: unknown[]) => Promise<unknown>> {
  return {
    [IPC.awayQuitAnswer]: async (_sender, [answer]): Promise<string | null> =>
      (await away()?.answer(validateInput(QuitAnswerSchema, answer, "answer"))) ?? null,
    [IPC.awayQuitShown]: async (): Promise<void> => away()?.shown(),
    [IPC.awayQuitPending]: async (): Promise<QuitAsk | null> => away()?.pending() ?? null,
  };
}
