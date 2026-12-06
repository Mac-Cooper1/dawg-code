/**
 * Export diagnostics (Phase 5, Part A, "Diagnostics"): a zip the person can look through and
 * attach to an issue themselves. Nothing is uploaded.
 *
 * What goes in, listed to the person before anything is saved (`previewOf`). The preview only
 * looks at the files on disk (their names and sizes); they are read, and redacted, when the zip
 * is written. Only regular files inside the logs and crash folders are taken: a link, to a file
 * or a folder, is passed over, and a file is opened without following one.
 * - logs: every file in `<data root>/logs` (main's and the engine host's, the runtime's), each
 *   line redacted again (redact.ts), in case an older file predates a rule;
 * - the hardware profile, the app's, Electron's and the runtime's versions;
 * - the model and runtime settings: the models on this Mac, servers (addresses without
 *   credentials), the runtime's state, the helper, the app's settings;
 * - a summary of the compatibility report, for the person's own setup and the project of the
 *   session shown;
 * - and only when the person ticks their boxes, both off by default:
 *   - that session's transcript (its last 10 MB), with keys and tokens taken out;
 *   - crash reports from `<data root>/crashes` (crash.ts), the newest ten. A minidump holds pieces
 *     of memory (prompt text, file contents, keys) that cannot be redacted, so it is never in an
 *     export the person did not ask for.
 *
 * The home folder is written `~` in every text file. The app's settings keep a list (of project
 * folders, say) only as its count.
 *
 * The zip is made with macOS's `ditto` (`zip` elsewhere, for the tests on Linux): no dependency.
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CompatItem, CompatItemStatus } from "@dawg/protocol";
import type { ModelsState } from "../../shared/bridge.ts";
import type {
  DiagnosticsPreview,
  DiagnosticsRequest,
  DiagnosticsSaveResult,
  DiagnosticsSection,
  DiagnosticsSectionId,
} from "../../shared/diagnostics.ts";
import { formatDisk, formatMemory, messageOf } from "../models/format.ts";
import { redactSecrets, redactText } from "./redact.ts";

/** Crash reports beyond this many, oldest first, stay out. */
export const MAX_CRASH_REPORTS = 10;
/** A log file longer than this goes in as its last part. */
export const MAX_LOG_BYTES = 10 * 1024 * 1024;
/** A transcript longer than this goes in as its last part. */
export const MAX_TRANSCRIPT_BYTES = 10 * 1024 * 1024;

export interface DiagnosticsSources {
  dataRoot: string;
  homeDir: string;
  app: {
    version: string;
    packaged: boolean;
    /** The app's own architecture (`process.arch`). */
    arch: string;
    /** The x64 app running through Rosetta on Apple silicon. */
    translated: boolean;
  };
  /** `process.versions`. */
  versions: Readonly<Record<string, string | undefined>>;
  protocolVersion: number;
  /** The models state: the hardware profile, the models, servers and the runtime. */
  modelsState(): Promise<ModelsState>;
  /** The app's own settings (`<data root>/settings.json`'s desktop part). */
  desktopSettings(): Promise<unknown>;
  /** llama-server's version line, or null when there is none for this Mac. */
  runtimeVersion(): Promise<string | null>;
  /** The compatibility report's items for a setup: the person's own (null) or a project's. */
  compatReport(projectDir: string | null): Promise<{ items: CompatItem[] }>;
  /** Where a session's transcript is kept (it may not exist). */
  transcriptFile(projectDir: string, sessionId: string): Promise<string>;
  now?(): Date;
  /** Exact strings never to write, besides what redact.ts finds itself. */
  secrets?(): readonly string[];
}

export interface DiagnosticsEntry {
  name: string;
  /** Its size for the preview: exact for what is made here, the file's own for one read later. */
  bytes: number;
  /** What goes in the zip. A file on disk is read, and redacted, only now; null if it is gone. */
  read(): Promise<Buffer | null>;
}

function made(name: string, data: Buffer): DiagnosticsEntry {
  return { name, bytes: data.length, read: async () => data };
}

interface PlannedSection {
  section: DiagnosticsSection;
  entries: DiagnosticsEntry[];
}

/** Everything an export would hold, gathered once for the preview or the zip. */
export interface DiagnosticsPlan {
  /** The folder inside the zip and the zip's name, without ".zip". */
  root: string;
  sections: PlannedSection[];
  transcript: PlannedSection | null;
  /** The newest crash dumps; null when there are none. */
  crashReports: PlannedSection | null;
}

/** The parts the person ticked. Both off unless asked for. */
export interface DiagnosticsChoices {
  includeTranscript: boolean;
  includeCrashReports: boolean;
}

/** "dawg-code-diagnostics-2026-12-05-1042", in local time. */
export function diagnosticsName(now: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  const day = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  return `dawg-code-diagnostics-${day}-${two(now.getHours())}${two(now.getMinutes())}`;
}

/** Text as it goes in the zip: the home folder written `~`. */
function homeAsTilde(text: string, homeDir: string): string {
  const home = homeDir.replace(/\/+$/, "");
  if (home.length < 2 || !text.includes(home)) return text;
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`${escaped}(?![\\w.-])`, "g"), "~");
}

function json(value: unknown, secrets: readonly string[], homeDir: string): Buffer {
  const text = redactSecrets(JSON.stringify(value, null, 2), secrets);
  return Buffer.from(`${homeAsTilde(text, homeDir)}\n`, "utf8");
}

function section(
  id: DiagnosticsSectionId,
  title: string,
  description: string,
  entries: DiagnosticsEntry[],
  lines: string[] = [],
): PlannedSection {
  return {
    section: {
      id,
      title,
      description,
      files: entries.map((entry) => ({ name: entry.name, bytes: entry.bytes })),
      lines,
    },
    entries,
  };
}

interface FoundFile {
  name: string;
  file: string;
  size: number;
  mtimeMs: number;
}

/** A folder's regular files, by `lstat`: links, to files or folders, are passed over. */
async function regularFiles(dir: string): Promise<{ files: FoundFile[]; folders: string[] }> {
  const found: { files: FoundFile[]; folders: string[] } = { files: [], folders: [] };
  const self = await lstat(dir).catch(() => null);
  if (!self?.isDirectory()) return found;
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    const file = path.join(dir, name);
    const info = await lstat(file).catch(() => null);
    if (info?.isFile()) found.files.push({ name, file, size: info.size, mtimeMs: info.mtimeMs });
    else if (info?.isDirectory()) found.folders.push(file);
  }
  return found;
}

/**
 * A regular file's bytes, the last `keepLast` of them, opened without following a link (or
 * waiting on a pipe) in case the file was swapped since it was listed. Null if it is not one.
 */
async function readRegularFile(
  file: string,
  keepLast = Number.POSITIVE_INFINITY,
): Promise<{ data: Buffer; size: number } | null> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(file, flags).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const length = Math.min(info.size, keepLast);
    const data = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(
        data,
        filled,
        length - filled,
        info.size - length + filled,
      );
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return { data: data.subarray(0, filled), size: info.size };
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

function logEntries(
  secrets: readonly string[],
  homeDir: string,
  files: readonly FoundFile[],
): DiagnosticsEntry[] {
  // main.log first, then the rest by name, each file's rotated copies after it.
  const order = (name: string) => (name.startsWith("main.log") ? 0 : 1);
  const sorted = [...files].sort(
    (a, b) => order(a.name) - order(b.name) || a.name.localeCompare(b.name),
  );
  return sorted.map((found) => ({
    name: `logs/${found.name}`,
    bytes: Math.min(found.size, MAX_LOG_BYTES),
    read: async () => {
      const read = await readRegularFile(found.file, MAX_LOG_BYTES);
      if (!read) return null;
      const left = read.size - read.data.length;
      const note = left > 0 ? `[the first ${left} bytes are left out]\n` : "";
      const text = homeAsTilde(redactText(read.data.toString("utf8"), secrets), homeDir);
      return Buffer.from(note + text, "utf8");
    },
  }));
}

/** Every `.dmp` under the crash folder, newest first, at most `MAX_CRASH_REPORTS`. */
async function crashDumps(dataRoot: string): Promise<FoundFile[]> {
  const found: FoundFile[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    const { files, folders } = await regularFiles(dir);
    found.push(...files.filter((file) => file.name.endsWith(".dmp")));
    for (const folder of folders) await walk(folder, depth + 1);
  };
  await walk(path.join(dataRoot, "crashes"), 0);
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_CRASH_REPORTS);
}

/** "48.2 MB" */
function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The app's settings as the zip keeps them: a list (of project folders, say) only as its count. */
function settingsForExport(value: unknown): unknown {
  if (Array.isArray(value)) return { count: value.length };
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, settingsForExport(inner)]),
    );
  }
  return value;
}

const STATUS_WORDS: Record<CompatItemStatus, string> = {
  loaded: "loaded",
  "needs-approval": "waiting for approval",
  "partly-supported": "partly supported",
  "not-supported": "not supported",
  invalid: "could not be read",
};

/** "12 loaded, 1 partly supported", or "nothing found". */
function countLine(items: readonly CompatItem[]): string {
  const counts = new Map<CompatItemStatus, number>();
  for (const item of items) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
  const parts = (Object.keys(STATUS_WORDS) as CompatItemStatus[])
    .filter((status) => (counts.get(status) ?? 0) > 0)
    .map((status) => `${counts.get(status)} ${STATUS_WORDS[status]}`);
  return parts.length > 0 ? parts.join(", ") : "nothing found";
}

function homeRelative(file: string, homeDir: string): string {
  if (file === homeDir) return "~";
  return file.startsWith(`${homeDir}/`) ? `~${file.slice(homeDir.length)}` : file;
}

/** One setup's report, as the zip keeps it: counts, and each item with notes where it has them. */
function compatSummary(name: string, items: readonly CompatItem[], homeDir: string) {
  return {
    setup: name,
    summary: countLine(items),
    items: items.map((item) => ({
      kind: item.kind,
      name: item.name,
      status: item.status,
      path: homeRelative(item.source.path, homeDir),
      ...(item.status === "loaded" || item.notes.length === 0 ? {} : { notes: item.notes }),
    })),
  };
}

async function settle<T>(
  task: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await task() };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

/**
 * The transcript as it goes in: its last `MAX_TRANSCRIPT_BYTES` from a whole line on, with a
 * first line that says how much was left out, keys taken out and the home folder written `~`.
 */
async function readTranscript(
  file: string,
  secrets: readonly string[],
  homeDir: string,
): Promise<Buffer | null> {
  const read = await readRegularFile(file, MAX_TRANSCRIPT_BYTES);
  if (!read) return null;
  let text = read.data.toString("utf8");
  let note = "";
  if (read.size > read.data.length) {
    const lineStart = text.indexOf("\n") + 1;
    const left = read.size - read.data.length + Buffer.byteLength(text.slice(0, lineStart));
    text = text.slice(lineStart);
    note = `${JSON.stringify({ note: `The first ${left} bytes of this transcript are left out.` })}\n`;
  }
  return Buffer.from(note + homeAsTilde(redactSecrets(text, secrets), homeDir), "utf8");
}

/** Gathers what an export holds. Never throws for one missing part: that part says why. */
export async function planDiagnostics(
  sources: DiagnosticsSources,
  request: DiagnosticsRequest,
): Promise<DiagnosticsPlan> {
  const now = sources.now?.() ?? new Date();
  const secrets = sources.secrets?.() ?? [];
  const home = sources.homeDir;
  const [models, settings, runtime, logFiles, dumps] = await Promise.all([
    settle(() => sources.modelsState()),
    settle(() => sources.desktopSettings()),
    settle(() => sources.runtimeVersion()),
    regularFiles(path.join(sources.dataRoot, "logs")),
    crashDumps(sources.dataRoot),
  ]);
  const logs = logEntries(secrets, home, logFiles.files);
  const sections: PlannedSection[] = [];

  sections.push(
    section(
      "logs",
      "Logs",
      "What the app, the engine and the model runtime wrote while they ran. Prompt and file text, passwords, and keys and tokens of the kinds dawg knows are taken out; look through them before you share the zip.",
      logs,
      logs.length === 0 ? ["No logs yet"] : [],
    ),
  );

  const machine = models.ok ? models.value.machine : null;
  const hardwareLines: string[] = [];
  if (machine) {
    hardwareLines.push(
      `${machine.chip} · ${machine.arch === "arm64" ? "Apple silicon" : "Intel"} · ${formatMemory(machine.memoryBytes)} of memory · ${formatDisk(machine.freeDiskBytes)} free · macOS ${machine.macosVersion}`,
    );
  } else {
    hardwareLines.push("This Mac's hardware could not be read");
  }
  if (sources.app.translated) {
    hardwareLines.push("This copy of dawg-code is the Intel one, running through Rosetta");
  }
  sections.push(
    section(
      "hardware",
      "Hardware profile",
      "The chip, memory, free disk space and macOS version the app found.",
      [
        made(
          "hardware.json",
          json(
            machine
              ? { ...machine, runsThroughRosetta: sources.app.translated }
              : { error: models.ok ? null : models.error },
            secrets,
            home,
          ),
        ),
      ],
      hardwareLines,
    ),
  );

  const versions = {
    dawgCode: sources.app.version,
    packaged: sources.app.packaged,
    arch: sources.app.arch,
    runsThroughRosetta: sources.app.translated,
    electron: sources.versions.electron ?? null,
    chromium: sources.versions.chrome ?? null,
    node: sources.versions.node ?? null,
    v8: sources.versions.v8 ?? null,
    engineProtocol: sources.protocolVersion,
    runtime: runtime.ok ? runtime.value : null,
  };
  sections.push(
    section(
      "versions",
      "Versions",
      "The app's, Electron's, the engine protocol's and the bundled model runtime's.",
      [made("versions.json", json(versions, secrets, home))],
      [
        `dawg-code ${versions.dawgCode}${versions.packaged ? "" : " (run from a checkout)"} for ${versions.arch}`,
        `Electron ${versions.electron ?? "?"} · Chromium ${versions.chromium ?? "?"} · Node ${versions.node ?? "?"}`,
        `Engine protocol ${versions.engineProtocol}`,
        `Model runtime: ${versions.runtime ?? "none for this Mac"}`,
      ],
    ),
  );

  const state = models.ok ? models.value : null;
  const runtimeSettings = state
    ? {
        defaultModelId: state.defaultModelId,
        idleUnloadMinutes: state.idleUnloadMinutes,
        runtime: state.status,
        models: state.installed.map((option) => ({
          id: option.id,
          label: option.label,
          origin: option.origin,
          contextWindow: option.contextWindow,
        })),
        helper: state.helper
          ? {
              id: state.helper.id,
              state: state.helper.state,
              enabled: state.helper.enabled,
              contextWindow: state.helper.contextWindow,
              message: state.helper.message,
            }
          : null,
        servers: state.servers.map((server) => ({
          kind: server.kind,
          url: server.url,
          reachable: server.reachable,
          models: server.modelIds.length,
          hasKey: server.hasKey,
        })),
        downloads: state.downloads.map((download) => ({
          modelId: download.modelId,
          phase: download.phase,
          error: download.error,
        })),
        appSettings: settings.ok ? settingsForExport(settings.value) : { error: settings.error },
      }
    : { error: models.ok ? null : models.error };
  const defaultLabel =
    state?.installed.find((option) => option.id === state.defaultModelId)?.label ??
    state?.defaultModelId ??
    "none";
  sections.push(
    section(
      "runtime",
      "Model and runtime settings",
      "The models and servers set up, the runtime's state and the app's settings, with lists of project folders as counts. Server addresses go in without passwords; keys stay in your Keychain.",
      [made("runtime-settings.json", json(runtimeSettings, secrets, home))],
      state
        ? [
            `Default model: ${defaultLabel}`,
            `Bundled runtime: ${state.status.state}${state.status.label ? ` (${state.status.label})` : ""}`,
            `${state.installed.length} ${state.installed.length === 1 ? "model" : "models"} ready, ${state.servers.length} ${state.servers.length === 1 ? "server" : "servers"}`,
          ]
        : ["The model settings could not be read"],
    ),
  );

  const crashEntries: DiagnosticsEntry[] = dumps.map((dump) => ({
    name: `crashes/${dump.name}`,
    bytes: dump.size,
    read: async () => (await readRegularFile(dump.file))?.data ?? null,
  }));
  const newest = dumps[0];
  const crashReports =
    newest && crashEntries.length > 0
      ? section(
          "crashes",
          "Crash reports",
          "Reports saved on this Mac when part of the app crashed. They can hold pieces of what was in memory at the time, such as prompt text, file contents or keys, and nothing can be taken out of them.",
          crashEntries,
          [
            `${crashEntries.length} ${crashEntries.length === 1 ? "crash report" : "crash reports"}, the newest from ${new Date(newest.mtimeMs).toLocaleString()}`,
          ],
        )
      : null;

  const setups: { name: string; projectDir: string | null }[] = [
    { name: "Your setup", projectDir: null },
  ];
  if (request.projectDir !== null) {
    setups.push({
      name: homeRelative(request.projectDir, sources.homeDir),
      projectDir: request.projectDir,
    });
  }
  const reports = await Promise.all(
    setups.map(async (setup) => {
      const report = await settle(() => sources.compatReport(setup.projectDir));
      return report.ok
        ? compatSummary(setup.name, report.value.items, sources.homeDir)
        : { setup: setup.name, summary: `could not be read: ${report.error}`, items: [] };
    }),
  );
  sections.push(
    section(
      "compat",
      "Compatibility report",
      "What dawg found of a Claude Code setup and what it does with each item: names, paths and notes, not the files themselves.",
      [made("compatibility.json", json(reports, secrets, home))],
      reports.map((report) => `${report.setup}: ${report.summary}`),
    ),
  );

  let transcript: PlannedSection | null = null;
  if (request.projectDir !== null && request.sessionId !== null) {
    const projectDir = request.projectDir;
    const sessionId = request.sessionId;
    const file = await settle(() => sources.transcriptFile(projectDir, sessionId));
    const info = file.ok ? await lstat(file.value).catch(() => null) : null;
    if (file.ok && info?.isFile()) {
      const cut = info.size > MAX_TRANSCRIPT_BYTES;
      transcript = section(
        "transcript",
        "This session's transcript",
        "Your prompts, the model's answers, and the commands and files the session used. Keys and tokens of the kinds dawg knows are taken out; the rest is as it was.",
        [
          {
            name: `transcript/${sessionId}.jsonl`,
            bytes: Math.min(info.size, MAX_TRANSCRIPT_BYTES),
            read: () => readTranscript(file.value, secrets, home),
          },
        ],
        cut
          ? [
              `Only its last ${megabytes(MAX_TRANSCRIPT_BYTES)} of ${megabytes(info.size)} goes in; the earlier part is left out`,
            ]
          : [],
      );
    }
  }

  return { root: diagnosticsName(now), sections, transcript, crashReports };
}

export function previewOf(plan: DiagnosticsPlan): DiagnosticsPreview {
  return {
    sections: plan.sections.map((part) => part.section),
    transcript: plan.transcript?.section ?? null,
    crashReports: plan.crashReports?.section ?? null,
    suggestedName: `${plan.root}.zip`,
  };
}

/** The files a zip of `plan` holds, by their names in it: what always goes in, then what was ticked. */
export function planEntries(
  plan: DiagnosticsPlan,
  choices: DiagnosticsChoices,
): DiagnosticsEntry[] {
  const parts = [...plan.sections];
  if (choices.includeCrashReports && plan.crashReports) parts.push(plan.crashReports);
  if (choices.includeTranscript && plan.transcript) parts.push(plan.transcript);
  return parts.flatMap((part) => part.entries);
}

export type ZipFolder = (folder: string, destination: string) => Promise<void>;

function run(command: string, args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, timeout: 120_000 }, (error, _stdout, stderr) => {
      if (error)
        reject(new Error(`${path.basename(command)} failed: ${stderr.trim() || error.message}`));
      else resolve();
    });
  });
}

/**
 * Zips a folder, the folder itself at the top: macOS's `ditto`, or `zip` elsewhere. No resource
 * forks, extended attributes or ACLs, so the zip holds only the files listed (no `__MACOSX`).
 */
export const zipFolder: ZipFolder = (folder, destination) =>
  process.platform === "darwin"
    ? run("/usr/bin/ditto", [
        "-c",
        "-k",
        "--norsrc",
        "--noextattr",
        "--noqtn",
        "--noacl",
        "--keepParent",
        folder,
        destination,
      ])
    : run("zip", ["-r", "-q", "-X", destination, path.basename(folder)], path.dirname(folder));

/**
 * Writes the zip: the files go to a private temporary folder first, which is zipped to
 * `destination` and then removed.
 */
export async function writeDiagnosticsZip(
  plan: DiagnosticsPlan,
  choices: DiagnosticsChoices,
  destination: string,
  zip: ZipFolder = zipFolder,
): Promise<{ bytes: number; files: number }> {
  const entries = planEntries(plan, choices);
  const stage = await mkdtemp(path.join(tmpdir(), "dawg-diagnostics-"));
  try {
    const folder = path.join(stage, plan.root);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    let files = 0;
    for (const entry of entries) {
      const data = await entry.read();
      if (data === null) continue; // gone since the preview
      const file = path.join(folder, entry.name);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, data, { mode: 0o600 });
      files += 1;
    }
    await rm(destination, { force: true });
    await zip(folder, destination);
    return { bytes: (await stat(destination)).size, files };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export interface DiagnosticsService {
  preview(request: DiagnosticsRequest): Promise<DiagnosticsPreview>;
  /** The zip's suggested file name now. */
  suggestedName(): string;
  save(
    request: DiagnosticsRequest & DiagnosticsChoices,
    destination: string,
  ): Promise<DiagnosticsSaveResult>;
  /** Only a zip saved by this run may be shown in Finder. */
  canReveal(file: string): boolean;
}

export function createDiagnosticsService(
  sources: DiagnosticsSources,
  zip: ZipFolder = zipFolder,
): DiagnosticsService {
  const saved = new Set<string>();
  return {
    preview: async (request) => previewOf(await planDiagnostics(sources, request)),
    suggestedName: () => `${diagnosticsName(sources.now?.() ?? new Date())}.zip`,
    async save(request, destination) {
      const plan = await planDiagnostics(sources, request);
      const written = await writeDiagnosticsZip(plan, request, destination, zip);
      saved.add(destination);
      return { saved: true, path: destination, ...written };
    },
    canReveal: (file) => saved.has(file),
  };
}

/**
 * llama-server's own version ("llama.cpp version: 6543 (1a2b3c4), built with …"), or null when
 * it does not run. It prints them and exits; nothing is loaded.
 */
export function llamaServerVersion(binary: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(binary, ["--version"], { timeout: 10_000 }, (_error, stdout, stderr) => {
      const lines = `${stdout}\n${stderr}`.split("\n").map((line) => line.trim());
      const version = lines.find((line) => /^version:/i.test(line));
      const built = lines.find((line) => /^built with/i.test(line));
      if (!version) resolve(null);
      else resolve(built ? `llama.cpp ${version}, ${built}` : `llama.cpp ${version}`);
    });
  });
}
