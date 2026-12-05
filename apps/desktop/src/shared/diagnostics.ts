/**
 * Export diagnostics (Phase 5, Part A, "Diagnostics"): the bridge's contract for it. The window
 * asks main what a zip would hold, shows the person the list, and asks main to save it where the
 * person chooses. Main collects, redacts and zips (src/main/diagnostics); nothing is uploaded.
 *
 * Kept apart from bridge.ts so the feature's schemas sit together; bridge.ts adds the calls.
 */
import { z } from "zod";

const AbsolutePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => value.startsWith("/"), "Must be an absolute path");

/** The engine's session ids, as the transcript files are named. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DiagnosticsSessionIdSchema = z.string().regex(SESSION_ID_PATTERN, "Not a session id");

/** A session id the export can name, or null for one it cannot (it then offers no transcript). */
export function diagnosticsSessionId(id: string | null): string | null {
  return id !== null && SESSION_ID_PATTERN.test(id) ? id : null;
}

/**
 * What the export is about: the project of the session shown (its compatibility report is
 * summarised beside the person's own setup) and that session (whose transcript may go in).
 */
export const DiagnosticsRequestSchema = z.strictObject({
  projectDir: AbsolutePathSchema.nullable(),
  sessionId: DiagnosticsSessionIdSchema.nullable(),
});
export type DiagnosticsRequest = z.infer<typeof DiagnosticsRequestSchema>;

export const DiagnosticsSaveInputSchema = z.strictObject({
  projectDir: AbsolutePathSchema.nullable(),
  sessionId: DiagnosticsSessionIdSchema.nullable(),
  /** The session's transcript goes in only when the person ticked the box. Off by default. */
  includeTranscript: z.boolean().default(false),
  /**
   * Crash reports go in only when the person ticked their box, off by default: a minidump holds
   * pieces of memory (prompt text, file contents, keys), and diagnostics leave content out.
   */
  includeCrashReports: z.boolean().default(false),
});
export type DiagnosticsSaveInput = z.input<typeof DiagnosticsSaveInputSchema>;

/** A zip this window just saved, to show in Finder. */
export const DiagnosticsRevealInputSchema = AbsolutePathSchema;

/** The parts of an export, in the order they are listed. */
export const DIAGNOSTICS_SECTION_IDS = [
  "logs",
  "hardware",
  "versions",
  "runtime",
  "crashes",
  "compat",
  "transcript",
] as const;
export type DiagnosticsSectionId = (typeof DIAGNOSTICS_SECTION_IDS)[number];

export interface DiagnosticsFile {
  /** Its path inside the zip: "logs/main.log". */
  name: string;
  /** Its size as it would be written (after redaction). */
  bytes: number;
}

export interface DiagnosticsSection {
  id: DiagnosticsSectionId;
  /** "Logs". */
  title: string;
  /** One sentence on what it is and what was taken out. */
  description: string;
  /** The files it adds. */
  files: DiagnosticsFile[];
  /** A few lines shown as they are ("Electron 45.4.1"), so the person sees the facts themselves. */
  lines: string[];
}

export interface DiagnosticsPreview {
  /** What always goes in. */
  sections: DiagnosticsSection[];
  /** The session's transcript, offered behind a box that is off; null when there is none. */
  transcript: DiagnosticsSection | null;
  /** The crash reports on this Mac, offered behind a box that is off; null when there are none. */
  crashReports: DiagnosticsSection | null;
  /** The zip's suggested name: "dawg-code-diagnostics-2026-12-05-1042.zip". */
  suggestedName: string;
}

export type DiagnosticsSaveResult =
  | { saved: false }
  | { saved: true; path: string; bytes: number; files: number };
