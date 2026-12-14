/**
 * Added (Phase 5, round 9): the window's side of the preview tools, for the host
 * (../host/host.ts). A connection that said it has a preview gets a channel; the sessions it
 * opens send their preview requests to it, and only its answers to its own requests are taken.
 */
import { randomUUID } from "node:crypto";
import type { ClientCapabilities, Handlers } from "@dawg/protocol";
import { RuntimeError } from "../runtime/errors.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { PreviewRouter } from "./router.ts";

type PreviewHandlers = Pick<Handlers, "preview.respond">;

/** One connection's preview channel. */
export class PreviewChannel {
  readonly #router: PreviewRouter;
  #name: string | null = null;

  constructor(router: PreviewRouter) {
    this.#router = router;
  }

  /** At `initialize`: the channel's name for the result, or null when the client has no preview. */
  initialize(capabilities: ClientCapabilities): string | null {
    this.#name = capabilities.preview === true ? (this.#name ?? randomUUID()) : null;
    return this.#name;
  }

  /** The connection opened the session: it now acts on the session's page. */
  attach(sessionId: string, holds: () => boolean): void {
    if (this.#name !== null) this.#router.attach(sessionId, this.#name, holds);
  }

  /** The connection let the session go. */
  detach(sessionId: string): void {
    if (this.#name !== null) this.#router.detach(sessionId, this.#name);
  }

  handlers(requireOpen: (sessionId: string) => Promise<SessionRuntime>): PreviewHandlers {
    return {
      "preview.respond": async (params) => {
        await requireOpen(params.sessionId);
        if (this.#name === null) {
          throw new RuntimeError("RequestNotFound", "This connection has no preview.");
        }
        this.#router.respond(params.sessionId, this.#name, params.requestId, params.result);
        return {};
      },
    };
  }
}
