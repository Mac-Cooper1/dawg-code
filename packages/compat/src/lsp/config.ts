/**
 * A plugin's language server configuration (code.claude.com/docs/en/plugins-reference,
 * "lspServers"; plugins/components, "LSP servers"): one entry of `.lsp.json` or of the manifest's
 * `lspServers`. Each is a strict object: an unknown key, or a field of the wrong type, makes the
 * entry invalid, as documented.
 */

export interface LspServerConfig {
  /** The program: a name looked up on PATH, or an absolute path. */
  command: string;
  args: string[];
  /** File extension (with its dot) to LSP language id; at least one. */
  extensionToLanguage: Record<string, string>;
  /** dawg runs every server over stdio, as Claude Code does; "socket" is accepted. */
  transport: "stdio" | "socket";
  env: Record<string, string>;
  initializationOptions: unknown;
  /** Sent with `workspace/didChangeConfiguration`, and answers `workspace/configuration`. */
  settings: unknown;
  workspaceFolder: string | null;
  startupTimeout: number | null;
  shutdownTimeout: number | null;
  requestTimeout: number | null;
  restartOnCrash: boolean;
  maxRestarts: number | null;
  /** Whether problems are added to tool results after edits. */
  diagnostics: boolean;
}

const KEYS = new Set([
  "command",
  "args",
  "extensionToLanguage",
  "transport",
  "env",
  "initializationOptions",
  "settings",
  "workspaceFolder",
  "startupTimeout",
  "shutdownTimeout",
  "requestTimeout",
  "restartOnCrash",
  "maxRestarts",
  "diagnostics",
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export type LspConfigRead = { ok: true; config: LspServerConfig } | { ok: false; problem: string };

/** One server's entry, checked. `name` is only for the problem's wording. */
export function parseLspServerConfig(name: string, value: unknown): LspConfigRead {
  const bad = (problem: string): LspConfigRead => ({
    ok: false,
    problem: `Language server “${name}”: ${problem}`,
  });
  if (!isObject(value)) return bad("its configuration should be an object.");
  const unknown = Object.keys(value).filter((key) => !KEYS.has(key));
  if (unknown.length > 0)
    return bad(`unknown ${unknown.length === 1 ? "key" : "keys"} ${unknown.join(", ")}.`);
  const command = value.command;
  if (typeof command !== "string" || command.trim() === "") return bad("command is required.");
  if (/\s/.test(command) && !command.startsWith("/")) {
    return bad("command may not hold spaces unless it is an absolute path; put arguments in args.");
  }
  if (command.includes("\0")) return bad("command holds a NUL character.");
  const args = value.args ?? [];
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
    return bad("args should be a list of strings.");
  }
  const map = value.extensionToLanguage;
  if (!isObject(map) || Object.keys(map).length === 0) {
    return bad("extensionToLanguage should map at least one extension to a language id.");
  }
  const extensionToLanguage: Record<string, string> = {};
  for (const [ext, language] of Object.entries(map)) {
    if (!/^\.[^./\\\s]+$/.test(ext))
      return bad(`“${ext}” is not a file extension starting with “.”.`);
    if (typeof language !== "string" || language.trim() === "") {
      return bad(`the language id for “${ext}” should be a string.`);
    }
    extensionToLanguage[ext.toLowerCase()] = language;
  }
  const transport = value.transport ?? "stdio";
  if (transport !== "stdio" && transport !== "socket") {
    return bad('transport should be "stdio" or "socket".');
  }
  const env = value.env ?? {};
  if (!isObject(env) || !Object.values(env).every((v) => typeof v === "string")) {
    return bad("env should map names to strings.");
  }
  const workspaceFolder = value.workspaceFolder ?? null;
  if (workspaceFolder !== null && typeof workspaceFolder !== "string") {
    return bad("workspaceFolder should be a path.");
  }
  for (const key of ["startupTimeout", "shutdownTimeout", "requestTimeout"] as const) {
    if (value[key] !== undefined && !positiveInteger(value[key])) {
      return bad(`${key} should be a whole number of milliseconds above 0.`);
    }
  }
  const maxRestarts = value.maxRestarts;
  if (
    maxRestarts !== undefined &&
    (typeof maxRestarts !== "number" || !Number.isInteger(maxRestarts) || maxRestarts < 0)
  ) {
    return bad("maxRestarts should be a whole number, 0 or more.");
  }
  for (const key of ["restartOnCrash", "diagnostics"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "boolean") {
      return bad(`${key} should be true or false.`);
    }
  }
  return {
    ok: true,
    config: {
      command,
      args: args as string[],
      extensionToLanguage,
      transport,
      env: env as Record<string, string>,
      initializationOptions: value.initializationOptions,
      settings: value.settings,
      workspaceFolder,
      startupTimeout: (value.startupTimeout as number | undefined) ?? null,
      shutdownTimeout: (value.shutdownTimeout as number | undefined) ?? null,
      requestTimeout: (value.requestTimeout as number | undefined) ?? null,
      restartOnCrash: value.restartOnCrash !== false,
      maxRestarts: (maxRestarts as number | undefined) ?? null,
      diagnostics: value.diagnostics !== false,
    },
  };
}
