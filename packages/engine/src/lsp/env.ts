/**
 * The environment a language server starts with. Servers need to find their language's toolchain
 * and caches, nothing more, so only a short list of variables passes through from dawg's own
 * environment: never API keys, tokens or the settings' `env` (which may hold them). A plugin's
 * server adds its own `env` and the plugin variables, as documented; that is the plugin's choice,
 * approved with the plugin.
 */
import path from "node:path";
import { programDirs } from "@dawg/compat";

/** Variables passed through as they are. */
const PASSED = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  // Toolchains: where each language keeps its tools, caches and selected version.
  "GOPATH",
  "GOROOT",
  "GOCACHE",
  "GOMODCACHE",
  "GOFLAGS",
  "GOTOOLCHAIN",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "RUSTUP_TOOLCHAIN",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "PYENV_ROOT",
  "PYTHONPATH",
  "NODE_PATH",
  "NVM_DIR",
  "GEM_HOME",
  "GEM_PATH",
  "RBENV_ROOT",
  "DEVELOPER_DIR",
  "SDKROOT",
  "JAVA_HOME",
] as const;

/**
 * The environment for a server whose program is `command` (absolute). PATH is dawg's own, then
 * the program's folder (a `#!/usr/bin/env node` script needs node, often installed beside it),
 * then the usual install folders, since an app opened from the Finder gets a short PATH.
 */
export function serverEnvironment(
  command: string,
  options: { homeDir: string; env?: NodeJS.ProcessEnv; extra?: Readonly<Record<string, string>> },
): Record<string, string> {
  const source = options.env ?? process.env;
  const out: Record<string, string> = {};
  for (const name of PASSED) {
    const value = source[name];
    if (typeof value === "string" && value !== "") out[name] = value;
  }
  const fromPath = (source.PATH ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir));
  const ordered = [...fromPath, path.dirname(command), ...programDirs(options.homeDir, undefined)];
  out.PATH = [...new Set(ordered)].join(path.delimiter);
  out.HOME ??= options.homeDir;
  return { ...out, ...(options.extra ?? {}) };
}
