/**
 * Export diagnostics without main: a plausible preview and a pretend save, for the page in a
 * plain browser and for tests. It validates input as main does and records what was asked, so a
 * test can check the transcript box reached the save.
 */
import type { DawgBridge } from "../../shared/bridge.ts";
import {
  type DiagnosticsPreview,
  DiagnosticsRequestSchema,
  DiagnosticsRevealInputSchema,
  type DiagnosticsSaveInput,
  DiagnosticsSaveInputSchema,
  type DiagnosticsSection,
} from "../../shared/diagnostics.ts";
import { validate } from "./validate.ts";

export interface FakeDiagnostics {
  readonly api: DawgBridge["diagnostics"];
  /** Every save asked for, in order. */
  readonly saves: DiagnosticsSaveInput[];
  /** What was shown in Finder. */
  readonly revealed: string[];
}

export interface FakeDiagnosticsOptions {
  /** Where the pretend save panel puts the zip; null cancels. Default `~/Downloads/<name>`. */
  destination?: string | null;
  homeDir?: string;
  /** How many crash reports there are to offer. Default 2; 0 offers none. */
  crashReports?: number;
}

const NAME = "dawg-code-diagnostics-2026-12-05-1042";

/** The always-included files below: three logs and four JSON files. */
const ALWAYS = 7;

function crashReports(count: number): DiagnosticsSection | null {
  if (count <= 0) return null;
  return {
    id: "crashes",
    title: "Crash reports",
    description:
      "Reports saved on this Mac when part of the app crashed. They can hold pieces of what was in memory at the time, such as prompt text, file contents or keys, and nothing can be taken out of them.",
    files: Array.from({ length: count }, (_, i) => ({
      name: `crashes/7c1e${i}a52-crash.dmp`,
      bytes: 412_160,
    })),
    lines: [
      `${count} ${count === 1 ? "crash report" : "crash reports"}, the newest from 12/4/2026, 6:12:09 PM`,
    ],
  };
}

function sections(projectDir: string | null): DiagnosticsSection[] {
  return [
    {
      id: "logs",
      title: "Logs",
      description:
        "What the app, the engine and the model runtime wrote while they ran. Prompt and file text, passwords, and keys and tokens of the kinds dawg knows are taken out; look through them before you share the zip.",
      files: [
        { name: "logs/main.log", bytes: 48_213 },
        { name: "logs/runtime.log", bytes: 9_402 },
        { name: "logs/llama-server.log", bytes: 120_544 },
      ],
      lines: [],
    },
    {
      id: "hardware",
      title: "Hardware profile",
      description: "The chip, memory, free disk space and macOS version the app found.",
      files: [{ name: "hardware.json", bytes: 214 }],
      lines: ["Apple M4 Max · Apple silicon · 128 GB of memory · 1.2 TB free · macOS 15.7"],
    },
    {
      id: "versions",
      title: "Versions",
      description: "The app's, Electron's, the engine protocol's and the bundled model runtime's.",
      files: [{ name: "versions.json", bytes: 301 }],
      lines: [
        "dawg-code 0.0.0 (run from a checkout) for arm64",
        "Electron 45.4.1 · Chromium 146.0.7680.65 · Node 24.11.0",
        "Engine protocol 3",
        "Model runtime: llama.cpp version: 7212 (2a9f4b1)",
      ],
    },
    {
      id: "runtime",
      title: "Model and runtime settings",
      description:
        "The models and servers set up, the runtime's state and the app's settings, with lists of project folders as counts. Server addresses go in without passwords; keys stay in your Keychain.",
      files: [{ name: "runtime-settings.json", bytes: 1_877 }],
      lines: [
        "Default model: Qwen3.8 27B (8-bit)",
        "Bundled runtime: ready",
        "3 models ready, 1 server",
      ],
    },
    {
      id: "compat",
      title: "Compatibility report",
      description:
        "What dawg found of a Claude Code setup and what it does with each item: names, paths and notes, not the files themselves.",
      files: [{ name: "compatibility.json", bytes: 3_120 }],
      lines: [
        "Your setup: 6 loaded, 1 partly supported",
        ...(projectDir === null ? [] : [`${projectDir}: 4 loaded, 1 waiting for approval`]),
      ],
    },
  ];
}

export function createFakeDiagnostics(options: FakeDiagnosticsOptions = {}): FakeDiagnostics {
  const saves: DiagnosticsSaveInput[] = [];
  const revealed: string[] = [];
  const saved = new Set<string>();
  const home = options.homeDir ?? "/Users/you";
  const crashes = options.crashReports ?? 2;
  const api: DawgBridge["diagnostics"] = {
    preview: async (request): Promise<DiagnosticsPreview> => {
      const valid = validate(DiagnosticsRequestSchema, request, "diagnostics request");
      return {
        sections: sections(valid.projectDir),
        transcript:
          valid.sessionId === null
            ? null
            : {
                id: "transcript",
                title: "This session's transcript",
                description:
                  "Your prompts, the model's answers, and the commands and files the session used. Keys and tokens of the kinds dawg knows are taken out; the rest is as it was.",
                files: [{ name: `transcript/${valid.sessionId}.jsonl`, bytes: 64_090 }],
                lines: [],
              },
        crashReports: crashReports(crashes),
        suggestedName: `${NAME}.zip`,
      };
    },
    save: async (input) => {
      const valid = validate(DiagnosticsSaveInputSchema, input, "diagnostics request");
      saves.push(valid);
      const destination =
        options.destination === undefined ? `${home}/Downloads/${NAME}.zip` : options.destination;
      if (destination === null) return { saved: false };
      saved.add(destination);
      return {
        saved: true,
        path: destination,
        bytes: 61_440,
        files:
          ALWAYS +
          (valid.includeTranscript && valid.sessionId !== null ? 1 : 0) +
          (valid.includeCrashReports ? crashes : 0),
      };
    },
    reveal: async (file) => {
      const valid = validate(DiagnosticsRevealInputSchema, file, "file");
      if (!saved.has(valid))
        throw new Error("Only a diagnostics zip saved just now can be shown in Finder.");
      revealed.push(valid);
    },
  };
  return { api, saves, revealed };
}
