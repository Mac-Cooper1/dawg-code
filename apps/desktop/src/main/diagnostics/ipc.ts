/**
 * Export diagnostics' IPC channels, with every input validated. Registered by `index.ts`. Main
 * asks where to save with the save panel itself, so a window never names a path to write, and
 * shows in Finder only a zip it saved in this run.
 */
import { IPC } from "../../shared/bridge.ts";
import {
  type DiagnosticsPreview,
  DiagnosticsRequestSchema,
  DiagnosticsRevealInputSchema,
  DiagnosticsSaveInputSchema,
  type DiagnosticsSaveResult,
} from "../../shared/diagnostics.ts";
import type { InvokeHandler } from "../ipc-handlers.ts";
import { validateInput } from "../validate.ts";
import type { DiagnosticsService } from "./export.ts";

export interface DiagnosticsIpcDeps<Sender> {
  service: DiagnosticsService;
  /** The save panel, over the sender's window: the chosen path, or null when cancelled. */
  chooseDestination(sender: Sender, suggestedName: string): Promise<string | null>;
  /** `shell.showItemInFolder`. */
  reveal(file: string): void;
}

export function createDiagnosticsInvokeHandlers<Sender>(
  deps: DiagnosticsIpcDeps<Sender>,
): Record<string, InvokeHandler<Sender>> {
  return {
    [IPC.diagnosticsPreview]: async (_sender, [request]): Promise<DiagnosticsPreview> =>
      deps.service.preview(validateInput(DiagnosticsRequestSchema, request, "diagnostics request")),
    [IPC.diagnosticsSave]: async (sender, [input]): Promise<DiagnosticsSaveResult> => {
      const valid = validateInput(DiagnosticsSaveInputSchema, input, "diagnostics request");
      const chosen = await deps.chooseDestination(sender, deps.service.suggestedName());
      if (chosen === null) return { saved: false };
      const destination = chosen.endsWith(".zip") ? chosen : `${chosen}.zip`;
      return deps.service.save(valid, destination);
    },
    [IPC.diagnosticsReveal]: async (_sender, [file]): Promise<void> => {
      const valid = validateInput(DiagnosticsRevealInputSchema, file, "file");
      if (!deps.service.canReveal(valid)) {
        throw new Error("Only a diagnostics zip saved just now can be shown in Finder.");
      }
      deps.reveal(valid);
    },
  };
}
