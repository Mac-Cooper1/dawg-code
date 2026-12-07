/**
 * The Preview pane's IPC channels, every input validated again here (the preload already did).
 * Registered by `index.ts`. A page is the asking window's own: one window cannot drive another's.
 */
import type { WebContents } from "electron";
import { IPC } from "../../shared/bridge.ts";
import {
  PreviewBoundsInputSchema,
  PreviewCandidateSchema,
  type PreviewConsoleEntry,
  PreviewNavigateInputSchema,
  type PreviewOffer,
  PreviewOfferIdSchema,
  PreviewProjectSchema,
  PreviewServerInputSchema,
  type PreviewServersState,
  type PreviewStartResult,
  type PreviewState,
  PreviewTaskEndedSchema,
} from "../../shared/preview.ts";
import type { InvokeHandler, SendHandler } from "../ipc-handlers.ts";
import { validateInput } from "../validate.ts";
import type { OfferService } from "./offers.ts";
import type { ServerService } from "./servers.ts";
import type { PreviewViews } from "./views.ts";

export interface PreviewServices {
  views: PreviewViews;
  offers: OfferService;
  servers: ServerService;
}

export function createPreviewInvokeHandlers(
  services: PreviewServices,
): Record<string, InvokeHandler<WebContents>> {
  const { views, offers, servers } = services;
  const project = (value: unknown) => validateInput(PreviewProjectSchema, value, "project");
  return {
    [IPC.previewState]: async (sender, [projectDir]): Promise<PreviewState> =>
      views.state(sender, project(projectDir)),
    [IPC.previewNavigate]: async (sender, [input]): Promise<PreviewState> => {
      const valid = validateInput(PreviewNavigateInputSchema, input, "address");
      return views.navigate(sender, valid.projectDir, valid.url);
    },
    [IPC.previewReload]: async (sender, [projectDir]) => views.reload(sender, project(projectDir)),
    [IPC.previewBack]: async (sender, [projectDir]) => views.back(sender, project(projectDir)),
    [IPC.previewForward]: async (sender, [projectDir]) =>
      views.forward(sender, project(projectDir)),
    [IPC.previewShowDevtools]: async (sender, [projectDir]) =>
      views.showDevtools(sender, project(projectDir)),
    [IPC.previewDismissNotice]: async (sender, [projectDir]) =>
      views.dismissNotice(sender, project(projectDir)),
    [IPC.previewConsole]: async (sender, [projectDir]): Promise<PreviewConsoleEntry[]> =>
      views.console(sender, project(projectDir)),
    [IPC.previewClearConsole]: async (sender, [projectDir]) =>
      views.clearConsole(sender, project(projectDir)),
    [IPC.previewOffers]: async (): Promise<PreviewOffer[]> => offers.list(),
    [IPC.previewDismissOffer]: async (_sender, [offerId]) =>
      offers.dismiss(validateInput(PreviewOfferIdSchema, offerId, "offer")),
    [IPC.previewServers]: async (_sender, [projectDir]): Promise<PreviewServersState> =>
      servers.list(project(projectDir)),
    [IPC.previewStartServer]: async (_sender, [input]): Promise<PreviewStartResult> =>
      servers.start(validateInput(PreviewServerInputSchema, input, "server")),
    [IPC.previewStopServer]: async (_sender, [input]) => {
      const valid = validateInput(PreviewServerInputSchema, input, "server");
      await servers.stop({ projectDir: valid.projectDir, name: valid.name });
    },
  };
}

/** The one-way messages: bounds as the pane moves, and what the window read in commands' output. */
export function createPreviewSendHandlers(
  services: PreviewServices,
  log: (message: string) => void,
): Record<string, SendHandler<WebContents>> {
  const guarded =
    (channel: string, handle: (sender: WebContents, args: readonly unknown[]) => void) =>
    (sender: WebContents, args: readonly unknown[]) => {
      try {
        handle(sender, args);
      } catch (error) {
        log(`Dropped "${channel}": ${error instanceof Error ? error.message : String(error)}`);
      }
    };
  return {
    [IPC.previewSetBounds]: guarded(IPC.previewSetBounds, (sender, [input]) => {
      const valid = validateInput(PreviewBoundsInputSchema, input, "bounds");
      services.views.setBounds(sender, valid.projectDir, valid.rect);
    }),
    [IPC.previewReport]: guarded(IPC.previewReport, (_sender, [input]) => {
      services.offers.report(validateInput(PreviewCandidateSchema, input, "server"));
    }),
    [IPC.previewTaskEnded]: guarded(IPC.previewTaskEnded, (_sender, [input]) => {
      services.offers.taskEnded(validateInput(PreviewTaskEndedSchema, input, "command"));
    }),
  };
}
