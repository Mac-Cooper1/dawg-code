/**
 * The Preview pane's IPC channels, every input validated again here (the preload already did).
 * Registered by `index.ts`. A page is the asking window's own: one window cannot drive another's.
 */
import type { WebContents } from "electron";
import { IPC } from "../../shared/bridge.ts";
import {
  type PreviewActionResult,
  PreviewAgentInputSchema,
  PreviewBoundsInputSchema,
  PreviewCandidateSchema,
  type PreviewConsoleEntry,
  PreviewNavigateInputSchema,
  type PreviewOffer,
  PreviewOfferIdSchema,
  PreviewPageSchema,
  PreviewServerInputSchema,
  PreviewServersInputSchema,
  type PreviewServersState,
  PreviewSizeInputSchema,
  type PreviewStartResult,
  type PreviewState,
  PreviewTaskEndedSchema,
} from "../../shared/preview.ts";
import type { InvokeHandler, SendHandler } from "../ipc-handlers.ts";
import { validateInput } from "../validate.ts";
import type { PreviewAgent } from "./agent.ts";
import type { OfferService } from "./offers.ts";
import type { ServerService } from "./servers.ts";
import type { PreviewViews } from "./views.ts";

export interface PreviewServices {
  views: PreviewViews;
  offers: OfferService;
  servers: ServerService;
  /** Round 9: the agent's preview tools. */
  agent: PreviewAgent;
}

export function createPreviewInvokeHandlers(
  services: PreviewServices,
): Record<string, InvokeHandler<WebContents>> {
  const { views, offers, servers, agent } = services;
  const page = (value: unknown) => validateInput(PreviewPageSchema, value, "page");
  return {
    [IPC.previewState]: async (sender, [input]): Promise<PreviewState> =>
      views.state(sender, page(input)),
    [IPC.previewNavigate]: async (sender, [input]): Promise<PreviewState> => {
      const valid = validateInput(PreviewNavigateInputSchema, input, "address");
      return views.navigate(sender, valid.page, valid.url);
    },
    [IPC.previewReload]: async (sender, [input]) => views.reload(sender, page(input)),
    [IPC.previewBack]: async (sender, [input]) => views.back(sender, page(input)),
    [IPC.previewForward]: async (sender, [input]) => views.forward(sender, page(input)),
    [IPC.previewShowDevtools]: async (sender, [input]) => views.showDevtools(sender, page(input)),
    [IPC.previewDismissNotice]: async (sender, [input]) => views.dismissNotice(sender, page(input)),
    [IPC.previewConsole]: async (sender, [input]): Promise<PreviewConsoleEntry[]> =>
      views.console(sender, page(input)),
    [IPC.previewClearConsole]: async (sender, [input]) => views.clearConsole(sender, page(input)),
    // Round 9: on the asking window's own page for the session, never another window's.
    [IPC.previewAct]: async (sender, [input]): Promise<PreviewActionResult> =>
      agent.act(sender, validateInput(PreviewAgentInputSchema, input, "preview request")),
    [IPC.previewStill]: async (sender, [input]): Promise<string | null> =>
      views.still(sender, page(input)),
    [IPC.previewClearData]: async (sender, [input]) => views.clearData(sender, page(input)),
    [IPC.previewSetSize]: async (sender, [input]): Promise<PreviewState> => {
      const valid = validateInput(PreviewSizeInputSchema, input, "size");
      return views.setSize(sender, valid.page, valid.size);
    },
    [IPC.previewOffers]: async (): Promise<PreviewOffer[]> => offers.list(),
    [IPC.previewDismissOffer]: async (_sender, [offerId]) =>
      offers.dismiss(validateInput(PreviewOfferIdSchema, offerId, "offer")),
    [IPC.previewServers]: async (_sender, [input]): Promise<PreviewServersState> => {
      const valid = validateInput(PreviewServersInputSchema, input, "project");
      return servers.list(valid.projectDir, valid.folder);
    },
    [IPC.previewStartServer]: async (_sender, [input]): Promise<PreviewStartResult> =>
      servers.start(validateInput(PreviewServerInputSchema, input, "server")),
    [IPC.previewStopServer]: async (_sender, [input]) => {
      const valid = validateInput(PreviewServerInputSchema, input, "server");
      await servers.stop({
        projectDir: valid.projectDir,
        ...(valid.folder === undefined ? {} : { folder: valid.folder }),
        name: valid.name,
      });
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
      services.views.setBounds(sender, valid.page, valid.rect);
    }),
    [IPC.previewReport]: guarded(IPC.previewReport, (_sender, [input]) => {
      services.offers.report(validateInput(PreviewCandidateSchema, input, "server"));
    }),
    [IPC.previewTaskEnded]: guarded(IPC.previewTaskEnded, (_sender, [input]) => {
      services.offers.taskEnded(validateInput(PreviewTaskEndedSchema, input, "command"));
    }),
  };
}
