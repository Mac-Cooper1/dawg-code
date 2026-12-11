/**
 * The Preview pane (Phase 5, Part B, "Browser preview"): what main, the preload and the window
 * agree on, and the pure rules both sides apply.
 *
 * The page lives in a `WebContentsView` main owns, laid over the pane's rectangle (main/preview).
 * It shows only pages served from this Mac: http and https on localhost, 127.0.0.1, [::1] and names
 * ending in .localhost. Anything else is refused with a note the person can act on ("Open in
 * browser"). Servers are found two ways, and the pane only ever offers them:
 * - a loopback address with a port in a command's output (a background command of the agent's, or
 *   the person's terminal), confirmed with `lsof` where it can be;
 * - an entry of the project's `.claude/launch.json` or `.dawg/launch.json`, started from the pane
 *   once the person has approved the project's code (packages/compat/src/launch).
 *
 * Kept apart from bridge.ts so the feature's types sit together; bridge.ts adds the calls.
 */
import {
  type PreviewActionResult,
  PreviewActionSchema,
  type PreviewSize,
  PreviewSizeSchema,
} from "@dawg/protocol";
import { z } from "zod";

// ---------------------------------------------------------------------------------------------
// Addresses and the navigation rule
// ---------------------------------------------------------------------------------------------

export const PREVIEW_URL_MAX = 8192;

/** localhost, names ending in .localhost, 127.0.0.1 and [::1]; case does not matter. */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1"
  );
}

export const REFUSED_SCHEME = "The preview opens only http and https addresses.";
export const REFUSED_HOST =
  "The preview shows only pages served from this Mac: localhost, 127.0.0.1, [::1] and names ending in .localhost.";
export const REFUSED_CREDENTIALS =
  "The preview does not open addresses with a user name or password in them.";

export type NavigationVerdict = { allowed: true } | { allowed: false; reason: string };

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * Whether the preview may go to `url`: the page itself (`main`), or a frame inside it (`frame`).
 * A frame may also be blank, inline (`about:srcdoc`) or a blob the page made; nothing else.
 */
export function previewNavigation(url: string, target: "main" | "frame"): NavigationVerdict {
  if (url === "about:blank") return { allowed: true };
  const parsed = parse(url);
  if (parsed === null) return { allowed: false, reason: REFUSED_SCHEME };
  if (target === "frame") {
    if (parsed.href === "about:srcdoc") return { allowed: true };
    if (parsed.protocol === "blob:") {
      const inner = parse(parsed.pathname);
      return inner !== null && isLoopbackPage(inner)
        ? { allowed: true }
        : { allowed: false, reason: REFUSED_HOST };
    }
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { allowed: false, reason: REFUSED_SCHEME };
  }
  if (!isLoopbackHostname(parsed.hostname)) return { allowed: false, reason: REFUSED_HOST };
  if (parsed.username !== "" || parsed.password !== "") {
    return { allowed: false, reason: REFUSED_CREDENTIALS };
  }
  return { allowed: true };
}

function isLoopbackPage(url: URL): boolean {
  return (
    (url.protocol === "http:" || url.protocol === "https:") && isLoopbackHostname(url.hostname)
  );
}

/**
 * What the person typed in the address field, as an address: "localhost:5173", ":5173" and
 * "5173" all mean http://localhost:5173/. Null when it is not an address at all. The result still
 * goes through `previewNavigation`.
 */
export function addressFromInput(text: string): string | null {
  const typed = text.trim();
  if (typed === "" || typed.length > PREVIEW_URL_MAX || /\s/.test(typed)) return null;
  if (/^\d{1,5}$/.test(typed)) return portAddress(Number(typed));
  if (/^:\d{1,5}(\/.*)?$/.test(typed)) return parse(`http://localhost${typed}`)?.href ?? null;
  if (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ||
    /^(about|blob|data|file|javascript):/i.test(typed)
  ) {
    return parse(typed)?.href ?? null;
  }
  return parse(`http://${typed}`)?.href ?? null;
}

function portAddress(port: number): string | null {
  return port >= 1 && port <= 65535 ? `http://localhost:${port}/` : null;
}

// ---------------------------------------------------------------------------------------------
// Finding servers in a command's output
// ---------------------------------------------------------------------------------------------

/** A loopback address a command printed. */
export interface DetectedServer {
  /** As printed, with 0.0.0.0 and [::] (every interface) read as localhost. */
  url: string;
  port: number;
}

// CSI, OSC (ended by BEL or ST) and two-character escapes: what terminals use for color and
// cursor moves. Built from strings so no control character sits in a regular expression literal.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const TERMINAL_CONTROLS = new RegExp(
  `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}[@-Z\\\\-_]`,
  "g",
);

/** A terminal's output without its escape sequences (color, cursor moves, titles). */
export function stripTerminalControls(text: string): string {
  return text.replace(TERMINAL_CONTROLS, "");
}

// An http(s) address on a loopback host, or on every interface, with a port.
const LOOPBACK_URL =
  /(?<![\w.-])(https?):\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+localhost):(\d{1,5})(\/[^\s'"`<>()[\]{}|\\^]*)?/gi;

/** Every loopback address with a port in one line of output, in order. */
export function findLoopbackUrls(line: string): DetectedServer[] {
  const found: DetectedServer[] = [];
  for (const match of line.matchAll(LOOPBACK_URL)) {
    const [, scheme = "http", rawHost = "", rawPort = "", rawPath = ""] = match;
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const lower = rawHost.toLowerCase();
    const host = lower === "0.0.0.0" || lower === "[::]" ? "localhost" : lower;
    // Sentence punctuation after an address is not part of it.
    const tail = rawPath.replace(/[.,;:!?]+$/, "");
    const url = parse(`${scheme.toLowerCase()}://${host}:${port}${tail === "" ? "/" : tail}`);
    if (url !== null) found.push({ url: url.href, port });
  }
  return found;
}

/** The most distinct ports one command is offered for, and the longest line kept between chunks. */
export const SCANNER_MAX_PORTS = 16;
const SCANNER_MAX_PARTIAL = 4096;

export interface UrlScanner {
  /**
   * Reads more output and answers with the servers it names for the first time: one per port,
   * the first address printed for it. A line counts once it ends (a newline or a carriage
   * return); `flush` reads what is left.
   */
  push(chunk: string): DetectedServer[];
  flush(): DetectedServer[];
}

export function createUrlScanner(options: { terminal?: boolean } = {}): UrlScanner {
  const ports = new Set<number>();
  let partial = "";

  function scan(lines: string[]): DetectedServer[] {
    const fresh: DetectedServer[] = [];
    for (const line of lines) {
      if (ports.size >= SCANNER_MAX_PORTS) break;
      for (const server of findLoopbackUrls(line)) {
        if (ports.has(server.port) || ports.size >= SCANNER_MAX_PORTS) continue;
        ports.add(server.port);
        fresh.push(server);
      }
    }
    return fresh;
  }

  return {
    push(chunk) {
      const text = partial + (options.terminal ? stripTerminalControls(chunk) : chunk);
      const lines = text.split(/\r\n|\r|\n/);
      partial = (lines.pop() ?? "").slice(-SCANNER_MAX_PARTIAL);
      return scan(lines);
    },
    flush() {
      const rest = partial;
      partial = "";
      return scan([rest]);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Where the page goes in the window
// ---------------------------------------------------------------------------------------------

const Coordinate = z.number().finite().min(-100_000).max(100_000);
const Extent = z.number().finite().min(0).max(100_000);

/** The pane's page area, in the window's CSS pixels (`getBoundingClientRect`). */
export const PreviewRectSchema = z.strictObject({
  x: Coordinate,
  y: Coordinate,
  width: Extent,
  height: Extent,
});
export type PreviewRect = z.infer<typeof PreviewRectSchema>;

export interface ViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The view's bounds for the pane's rectangle: CSS pixels times the window's zoom, each edge
 * rounded, kept inside the window's content. Null when nothing of it would show.
 */
export function previewViewBounds(
  rect: PreviewRect,
  zoom: number,
  content: { width: number; height: number },
): ViewBounds | null {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const clamp = (value: number, max: number) => Math.min(Math.max(Math.round(value), 0), max);
  const left = clamp(rect.x * scale, content.width);
  const top = clamp(rect.y * scale, content.height);
  const right = clamp((rect.x + rect.width) * scale, content.width);
  const bottom = clamp((rect.y + rect.height) * scale, content.height);
  const width = right - left;
  const height = bottom - top;
  return width < 1 || height < 1 ? null : { x: left, y: top, width, height };
}

// ---------------------------------------------------------------------------------------------
// What the pane shows
// ---------------------------------------------------------------------------------------------

/** Why the page is not what the person asked for, with what they can do about it. */
export interface PreviewNotice {
  /**
   * refused: an address the preview does not open (it offers "Open in browser");
   * failed: the page did not load (nothing listening, a bad certificate…);
   * download: the page started a download, which the preview cancels;
   * crashed: the page's process ended.
   */
  kind: "refused" | "failed" | "download" | "crashed";
  /** The address concerned, when there is one. */
  url: string | null;
  /** One or two sentences. */
  text: string;
}

/** One project's page in this window. */
export interface PreviewState {
  /** Round 9: pages are the session's own (the agent's preview tools act on them). */
  sessionId: string;
  projectDir: string;
  /** The page's address, or null before anything was opened. */
  url: string | null;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  notice: PreviewNotice | null;
  /** Round 9: the size the page is shown at (`PreviewResize`); "desktop" is the pane's own. */
  size: PreviewSize;
}

/** Round 9: the sizes a page can be shown at, in CSS pixels; desktop is the pane's own. */
export const PREVIEW_SIZES: Readonly<
  Record<Exclude<PreviewSize, "desktop">, { width: number; height: number }>
> = {
  phone: { width: 390, height: 844 },
  tablet: { width: 820, height: 1180 },
};

export const PREVIEW_CONSOLE_LIMIT = 500;
export const PREVIEW_CONSOLE_TEXT_LIMIT = 4000;

export type PreviewConsoleLevel = "debug" | "info" | "warning" | "error";

/** A console message or page error, or a mark where the page changed. */
export interface PreviewConsoleEntry {
  /** Rises through the page's life; the pane keeps the newest `PREVIEW_CONSOLE_LIMIT`. */
  id: number;
  kind: "message" | "navigation";
  level: PreviewConsoleLevel;
  /** At most `PREVIEW_CONSOLE_TEXT_LIMIT` characters. A navigation's is the new address. */
  text: string;
  /** The script it came from, or "". */
  source: string;
  /** Its line there, or 0. */
  line: number;
  /** Milliseconds since the epoch. */
  at: number;
}

export interface PreviewConsoleEvent {
  sessionId: string;
  projectDir: string;
  /** The list was emptied first ("Clear"). */
  reset: boolean;
  entries: PreviewConsoleEntry[];
}

/** "message (/src/main.ts:12)": the source shortened to its path on the page's own server. */
export function describeConsoleEntry(entry: PreviewConsoleEntry, pageUrl: string | null): string {
  if (entry.kind === "navigation") return `— Opened ${entry.text}`;
  let source = entry.source;
  const page = pageUrl === null ? null : parse(pageUrl);
  const from = source === "" ? null : parse(source);
  if (page !== null && from !== null && from.origin === page.origin) {
    source = `${from.pathname}${from.search}`;
  }
  const where = source === "" ? "" : ` (${source}${entry.line > 0 ? `:${entry.line}` : ""})`;
  return `[${entry.level}] ${entry.text}${where}`;
}

/**
 * What "Send to agent" puts in the composer: the lines, fenced so nothing in them reads as
 * Markdown, under a line saying where they came from. The person sends it, or not.
 */
export function consoleForComposer(
  entries: readonly PreviewConsoleEntry[],
  pageUrl: string | null,
): string {
  const text = entries.map((entry) => describeConsoleEntry(entry, pageUrl)).join("\n");
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const from = pageUrl === null ? "the preview" : `the preview (${pageUrl})`;
  return `Console output from ${from}:\n\n${fence}\n${text}\n${fence}\n`;
}

// ---------------------------------------------------------------------------------------------
// Offers: servers commands started
// ---------------------------------------------------------------------------------------------

export interface PreviewOffer {
  id: string;
  url: string;
  port: number;
  /** The session whose command (or terminal) printed it. */
  sessionId: string;
  source: "background" | "terminal";
  /** The background command's task id, or the terminal's id. */
  sourceId: string;
  /** What started it: the command ("npm run dev"), or the program listening ("node"). */
  label: string;
  /** `lsof` showed a process the command started listening on the port. */
  confirmed: boolean;
  at: number;
}

const SessionRef = z.string().min(1).max(200);

/** A background command printed a loopback address (the window reads its output). */
export const PreviewCandidateSchema = z.strictObject({
  sessionId: SessionRef,
  taskId: z.string().min(1).max(200),
  /** The command, for the offer's text; cut to 200 characters. */
  label: z.string().max(4000),
  url: z.string().min(1).max(2048),
});
export type PreviewCandidate = z.infer<typeof PreviewCandidateSchema>;

/** A background command ended: its offers go. */
export const PreviewTaskEndedSchema = z.strictObject({
  sessionId: SessionRef,
  taskId: z.string().min(1).max(200),
});
export type PreviewTaskEnded = z.infer<typeof PreviewTaskEndedSchema>;

export const PreviewOfferIdSchema = z.string().min(1).max(100);

// ---------------------------------------------------------------------------------------------
// Configured servers (launch.json)
// ---------------------------------------------------------------------------------------------

/**
 * needs-approval: it runs the project's code and waits for the person's consent;
 * ready: it can start (or, with no command, open);
 * starting, running, stopped, failed: its process, started from the pane;
 * invalid: the entry cannot be used (its message says why).
 */
export type PreviewServerStatus =
  | "needs-approval"
  | "ready"
  | "starting"
  | "running"
  | "stopped"
  | "failed"
  | "invalid";

export interface PreviewServerInfo {
  name: string;
  /** Where it opens: the entry's url, or http://localhost:<port>/ (the port it really got). */
  url: string;
  port: number;
  /** "npm run dev", or null for an entry that only opens a url. */
  command: string | null;
  /** The entry's variables as `NAME=value`, each whole, as the person approved them. */
  env: string[];
  /** The folder it runs in, as written ("apps/web"), or "". */
  where: string;
  /** ".claude/launch.json" or ".dawg/launch.json". */
  file: string;
  status: PreviewServerStatus;
  /** Why it failed, stopped or cannot be used, as a sentence; null otherwise. */
  message: string | null;
  /** Its last lines of output, when it failed or stopped. */
  output: string[];
}

export interface PreviewServersState {
  projectDir: string;
  /** Round 9: the folder whose launch files these are: a worktree session's own, else the project. */
  folder: string;
  servers: PreviewServerInfo[];
  /** A launch file that cannot be read, as sentences. */
  problems: string[];
}

const AbsolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => value.startsWith("/"), "Must be an absolute path");

export const PreviewProjectSchema = AbsolutePath;

/**
 * Round 9: a page is a session's own in its window (the agent's preview tools act on the calling
 * session's page only). Its cookies and storage are its project's.
 */
export const PreviewPageSchema = z.strictObject({
  sessionId: SessionRef,
  projectDir: AbsolutePath,
});
export type PreviewPage = z.infer<typeof PreviewPageSchema>;

export const PreviewBoundsInputSchema = z.strictObject({
  page: PreviewPageSchema,
  /** Null hides the page (the pane is hidden or covered). */
  rect: PreviewRectSchema.nullable(),
});
export type PreviewBoundsInput = z.infer<typeof PreviewBoundsInputSchema>;

export const PreviewNavigateInputSchema = z.strictObject({
  page: PreviewPageSchema,
  url: z.string().min(1).max(PREVIEW_URL_MAX),
});
export type PreviewNavigateInput = z.infer<typeof PreviewNavigateInputSchema>;

export const PreviewServerInputSchema = z.strictObject({
  projectDir: AbsolutePath,
  /**
   * Round 9: a worktree session's folder: its own launch files, its servers run there. Approval is
   * still the project's. Left out: the project's folder.
   */
  folder: AbsolutePath.optional(),
  name: z.string().min(1).max(200),
  /** Start on a free port when the entry's is taken (the person chose it). */
  anotherPort: z.boolean().optional(),
});
export type PreviewServerInput = z.infer<typeof PreviewServerInputSchema>;

/**
 * Round 9: the folder whose launch files a session's servers come from: its worktree
 * (`<project>/.dawg/worktrees/<name>`), or the project. Main checks it again.
 */
export function previewFolder(projectDir: string, cwd: string): string {
  const worktrees = `${projectDir.replace(/\/+$/, "")}/.dawg/worktrees/`;
  const name = cwd.startsWith(worktrees) ? cwd.slice(worktrees.length) : "";
  return name !== "" && !name.includes("/") && name !== ".." ? cwd : projectDir;
}

/** Round 9: a project's launch entries as seen from a folder (a worktree's, or its own). */
export const PreviewServersInputSchema = z.strictObject({
  projectDir: AbsolutePath,
  folder: AbsolutePath.optional(),
});
export type PreviewServersInput = z.infer<typeof PreviewServersInputSchema>;

/**
 * Round 9: the agent's preview tools. The window passes on what the engine asked for its session
 * (`preview.requested`); main acts on that session's page and answers.
 */
export const PreviewAgentInputSchema = z.strictObject({
  page: PreviewPageSchema,
  /** The session's folder: a worktree's, for its launch files; else the project's. */
  folder: AbsolutePath,
  action: PreviewActionSchema,
});
export type PreviewAgentInput = z.infer<typeof PreviewAgentInputSchema>;
export type { PreviewActionResult };

export const PreviewSizeInputSchema = z.strictObject({
  page: PreviewPageSchema,
  size: PreviewSizeSchema,
});
export type PreviewSizeInput = z.infer<typeof PreviewSizeInputSchema>;

/** Starting a configured server: where to open once it listens, or why it did not start. */
export type PreviewStartResult =
  | { ok: true; url: string }
  | {
      ok: false;
      /** needs-approval: the project's code waits for consent; port-busy: its port is taken. */
      reason: "needs-approval" | "port-busy" | "invalid" | "failed";
      message: string;
    };
