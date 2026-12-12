/**
 * Round 9: `lsp.restart`, Settings → Project setup's Restart for a failed language server
 * (./manager.ts). The manager checks the person's consent before it starts anything.
 */
import path from "node:path";
import { ErrorCodes, type Handlers, RpcError } from "@dawg/protocol";
import type { Engine } from "../runtime/engine.ts";
import { RuntimeError } from "../runtime/errors.ts";

export function lspHandlers(engine: Engine): Pick<Handlers, "lsp.restart"> {
  return {
    "lsp.restart": async (params) => {
      if (!path.isAbsolute(params.projectDir)) {
        throw new RpcError(ErrorCodes.InvalidParams, "projectDir must be an absolute path.");
      }
      const lsp = engine.lsp;
      const outcome =
        lsp === null
          ? { kind: "not-found" as const }
          : await lsp.restart(params.projectDir, params.server);
      switch (outcome.kind) {
        case "done":
          return { state: outcome.status.state, failure: outcome.status.failure };
        case "not-found":
          throw new RuntimeError(
            "InvalidParams",
            `No language server named ${params.server} has run in this project since its sessions opened.`,
          );
        case "needs-approval":
          throw new RuntimeError(
            "InvalidState",
            `${params.server} waits for your approval for this project, so it was not started. Review it first.`,
          );
        case "busy":
          throw new RuntimeError(
            "InvalidState",
            `${params.server} has not failed (it is ${outcome.status.state === "running" ? "running" : "starting"}), so there is nothing to restart.`,
          );
      }
    },
  };
}
