/**
 * main's log file: `<data root>/logs/main.log`, rotated (5 MB, three older files kept), never
 * under `~/Library/Logs`. It holds what main prints today, the engine host's output with it
 * (main forwards that line by line with an "[engine-host]" prefix, engine-host-process.ts), each
 * line redacted (redact.ts) and stamped with the time. The console keeps printing exactly what
 * it did. The bundled runtime keeps its own logs in the same folder (`runtime.log`,
 * `llama-server.log` and the helper's, from @dawg/models).
 *
 * Writes are synchronous, as the runtime's are, so the lines before a crash are on disk. A log
 * that cannot be written (a read-only data root) stops trying and never breaks the console.
 */
import path from "node:path";
import { format } from "node:util";
import { RotatingLog } from "@dawg/models";
import { redactLine, redactPrivateKeys } from "./redact.ts";

export const MAIN_LOG_NAME = "main.log";

/** Like the runtime's own log: 5 MB a file, three older files kept. */
export const MAIN_LOG_LIMITS = { maxBytes: 5 * 1024 * 1024, files: 3 } as const;

/** `<data root>/logs`: main's log, the runtime's, and what Electron would call its logs path. */
export function logsDir(dataRoot: string): string {
  return path.join(dataRoot, "logs");
}

export interface AppLog {
  readonly path: string;
  /** Writes one message (one or more lines), redacted, each line stamped with the time. */
  write(message: string): void;
  /** Exact strings to take out from now on as well (a key main holds). */
  addSecrets(secrets: readonly string[]): void;
  /** The strings added so far, for an export to take out too. */
  secrets(): readonly string[];
  close(): void;
}

export interface AppLogOptions {
  dir: string;
  name?: string;
  maxBytes?: number;
  files?: number;
  now?: () => Date;
}

export function createAppLog(options: AppLogOptions): AppLog {
  const file = path.join(options.dir, options.name ?? MAIN_LOG_NAME);
  const now = options.now ?? (() => new Date());
  let secrets: readonly string[] = [];
  let log: RotatingLog | null = null;
  let failed = false;
  return {
    path: file,
    write(message) {
      if (failed) return;
      try {
        log ??= new RotatingLog(file, {
          maxBytes: options.maxBytes ?? MAIN_LOG_LIMITS.maxBytes,
          files: options.files ?? MAIN_LOG_LIMITS.files,
          tailLines: 1,
        });
        const stamp = now().toISOString();
        // A private key block spans lines: it goes before the message is split.
        for (const line of redactPrivateKeys(message).split("\n")) {
          if (line.trim() === "") continue;
          log.writeLine(`${stamp} ${redactLine(line, secrets)}`);
        }
      } catch {
        // The console still has it; a log that cannot be written is not worth a crash.
        failed = true;
        log?.close();
        log = null;
      }
    },
    addSecrets(more) {
      const added = more.filter((secret) => secret.length >= 4 && !secrets.includes(secret));
      if (added.length > 0) secrets = [...secrets, ...new Set(added)];
    },
    secrets: () => secrets,
    close() {
      log?.close();
      log = null;
    },
  };
}

type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug";
const METHODS: readonly ConsoleMethod[] = ["log", "info", "warn", "error", "debug"];

/** The console methods `teeConsole` copies, on a console or a stand-in for tests. */
export type ConsoleLike = Record<ConsoleMethod, (...args: unknown[]) => void>;

/**
 * Copies everything printed through `target` into `log` as well. The console prints as before;
 * warnings and errors are marked as such in the file. Returns a function that puts the console
 * back.
 */
export function teeConsole(target: ConsoleLike, log: Pick<AppLog, "write">): () => void {
  const originals = new Map<ConsoleMethod, (...args: unknown[]) => void>();
  for (const method of METHODS) {
    const original = target[method];
    originals.set(method, original);
    target[method] = (...args: unknown[]) => {
      original.apply(target, args);
      const text = format(...args);
      log.write(method === "warn" || method === "error" ? `[${method}] ${text}` : text);
    };
  }
  return () => {
    for (const [method, original] of originals) target[method] = original;
  };
}
