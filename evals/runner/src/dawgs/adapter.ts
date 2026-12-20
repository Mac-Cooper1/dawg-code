/**
 * Runs a dawgs task: its steps.sh, with `dawg` from this checkout, a data folder of its own inside
 * the run's workspace and the model behind the recording proxy. The data folder is where check.ts
 * looks, so `--keep` keeps every transcript and report of a run that did not pass.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DAWG_CLI_ENTRY } from "../adapters/external.ts";
import { executeLaunch, requireEndpoint } from "../adapters/launch.ts";
import type { AgentAdapter, LaunchSpec, RunContext } from "../adapters/types.ts";

export function buildDawgsLaunch(ctx: RunContext, tmpDir: string): LaunchSpec {
  const endpoint = requireEndpoint(ctx, "dawgs");
  return {
    command: "bash",
    args: [join(ctx.taskDir, "steps.sh")],
    env: {
      WORKSPACE: ctx.workspace,
      TASK_DIR: ctx.taskDir,
      DAWG_EVAL_CLI: DAWG_CLI_ENTRY,
      DAWG_EVAL_MODEL: endpoint.model,
      DAWG_HOME: join(ctx.workspace, "data"),
      DAWG_ENDPOINT: endpoint.openaiBaseUrl,
      DAWG_API_KEY: endpoint.apiKey,
      // Never the Keychain, and never a browser.
      DAWG_CREDENTIAL_STORE: "file",
      BROWSER: "none",
      NO_COLOR: "1",
      TMPDIR: tmpDir,
    },
    files: {},
  };
}

export function dawgsAdapter(): AgentAdapter {
  return {
    id: "dawgs",
    features: new Set(["dawgs"]),
    needsEndpoint: true,
    async run(ctx) {
      // The sandbox listens on a socket in the temporary folder, and macOS takes a socket's path of
      // at most 103 characters: the run's own temporary folder is too deep for one.
      const tmpDir = mkdtempSync("/tmp/dawg-eval-");
      try {
        return await executeLaunch(ctx, buildDawgsLaunch(ctx, tmpDir));
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  };
}
