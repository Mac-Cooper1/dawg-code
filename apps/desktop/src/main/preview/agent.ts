/**
 * Round 9: the main-process side of the agent's preview tools. The window passes on what the
 * engine asked for one of its sessions (`preview.requested`); this does it on that session's own
 * page in that window (views.ts) or with the session's launch entries (servers.ts), and answers in
 * dawg's words. What it reads from the page or the launch files is the page's and the project's
 * data, bounded, and the engine marks it so for the model.
 *
 * Starting a server keeps the consent it needs from the Preview pane: an entry that runs the
 * project's code starts only once the person has approved it; the agent is told to ask them.
 */
import type { LaunchSetup } from "@dawg/compat";
import { PREVIEW_LIMITS, type PreviewActionResult } from "@dawg/protocol";
import type { WebContents } from "electron";
import type { PreviewAgentInput, PreviewServerInfo } from "../../shared/preview.ts";
import type { ServerService } from "./servers.ts";
import type { PreviewViews } from "./views.ts";

export interface PreviewAgentOptions {
  views: PreviewViews;
  servers: ServerService;
  /** A folder's launch files, for `autoVerify`. */
  readSetup(folder: string): Promise<LaunchSetup>;
  /** The Preview pane's "Auto-verify changes". */
  autoVerify(): Promise<boolean>;
}

export interface PreviewAgent {
  act(owner: WebContents, input: PreviewAgentInput): Promise<PreviewActionResult>;
}

function result(ok: boolean, note: string, more: Partial<PreviewActionResult> = {}) {
  return {
    ok,
    note:
      note.length > PREVIEW_LIMITS.noteChars
        ? `${note.slice(0, PREVIEW_LIMITS.noteChars - 1)}…`
        : note,
    content: null,
    image: null,
    page: null,
    cursor: null,
    ...more,
  } satisfies PreviewActionResult;
}

const STATUS_TEXT: Record<PreviewServerInfo["status"], string> = {
  ready: "not running",
  "needs-approval": "waits for the person's approval of the project's code",
  invalid: "cannot be used",
  starting: "starting",
  running: "running",
  stopped: "stopped",
  failed: "failed",
};

/** The launch entries as lines: names, commands and addresses are the project's own text. */
export function serversText(servers: readonly PreviewServerInfo[], problems: readonly string[]) {
  const lines = servers.map((server) => {
    const parts = [`- ${JSON.stringify(server.name)}: ${STATUS_TEXT[server.status]}`];
    parts.push(server.command === null ? `opens ${server.url}` : `runs ${server.command}`);
    if (server.command !== null) parts.push(`at ${server.url}`);
    if (server.message !== null) parts.push(server.message);
    return parts.join("; ");
  });
  for (const problem of problems) lines.push(`- problem: ${problem}`);
  const text = lines.join("\n");
  return text.length > PREVIEW_LIMITS.contentChars
    ? `${text.slice(0, PREVIEW_LIMITS.contentChars - 1)}…`
    : text;
}

export function createPreviewAgent(options: PreviewAgentOptions): PreviewAgent {
  const { views, servers } = options;

  return {
    async act(owner, input) {
      const { page, folder, action } = input;
      const where = { projectDir: page.projectDir, folder };
      try {
        switch (action.kind) {
          case "servers": {
            const state = await servers.list(page.projectDir, folder);
            if (state.servers.length === 0 && state.problems.length === 0) {
              return result(
                true,
                "The project has no launch.json servers. Start one yourself (with Bash in the background) and open it with PreviewNavigate.",
              );
            }
            return result(
              true,
              `${state.servers.length} server${state.servers.length === 1 ? "" : "s"} in the project's launch files.`,
              { content: serversText(state.servers, state.problems) },
            );
          }
          case "start": {
            const started = await servers.start({ ...where, name: action.server });
            if (!started.ok) {
              const why =
                started.reason === "needs-approval"
                  ? `"${action.server}" runs the project's code, so it starts only once the person approves the project's code in dawg-code (the Preview pane's "Review the project's code"). Ask them to, then try again.`
                  : started.reason === "port-busy"
                    ? `${started.message} Something else answers there: open it with PreviewNavigate, or ask the person to start "${action.server}" on another port from the Preview pane.`
                    : started.message;
              return result(false, why);
            }
            const opened = await views.act(owner, page, { kind: "navigate", url: started.url });
            return { ...opened, note: `"${action.server}" runs. ${opened.note}` };
          }
          case "stop": {
            const state = await servers.list(page.projectDir, folder);
            const server = state.servers.find((entry) => entry.name === action.server);
            if (server === undefined) {
              return result(
                false,
                `There is no server named "${action.server}"; PreviewServers lists them.`,
              );
            }
            if (server.status !== "running" && server.status !== "starting") {
              return result(true, `"${action.server}" is not running.`);
            }
            await servers.stop({ ...where, name: action.server });
            return result(true, `Stopping "${action.server}".`);
          }
          case "status": {
            const state = views.state(owner, page);
            const on =
              (await options.autoVerify().catch(() => true)) &&
              (await options.readSetup(folder).then(
                (setup) => setup.autoVerify !== false,
                () => true,
              ));
            return result(true, state.url === null ? "No page is open." : "A page is open.", {
              page:
                state.url === null
                  ? null
                  : {
                      url: state.url.slice(0, PREVIEW_LIMITS.urlChars),
                      title: state.title.slice(0, 1000),
                    },
              autoVerify: on,
            });
          }
          default:
            return await views.act(owner, page, action);
        }
      } catch (error) {
        return result(
          false,
          `The preview could not do that: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}
