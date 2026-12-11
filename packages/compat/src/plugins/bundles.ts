// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bundle manifests write ${__dirname} and the others literally
/**
 * Round 9: MCP bundles a plugin ships (code.claude.com/docs/en/plugins-reference, "MCP servers":
 * a `.mcpb` file, or the older `.dxt`, named in the manifest's `mcpServers`). A bundle is a zip
 * whose `manifest.json` (the MCPB manifest: `manifest_version`, or `dxt_version` in older ones)
 * names the server, how it starts (`server.mcp_config`, or its `type` and `entry_point`) and the
 * values it asks for (`user_config`).
 *
 * Here the bundle is only read, never unpacked: its manifest gives the server's configuration
 * with `${__dirname}` (where the engine unpacks it, `<data root>/plugins/mcpb/<plugin>/<digest>`),
 * `${HOME}`, `${DESKTOP}`, `${DOCUMENTS}`, `${DOWNLOADS}` and `${pathSeparator}` (or `${/}`)
 * written in. The engine unpacks it (./archive.ts) before the server starts, under the plugin's
 * consent: the bundle is one of the plugin's files, so the approval's hash covers its bytes.
 */
import path from "node:path";
import { isPlainObject } from "../report/files.ts";
import { ArchiveError, DEFAULT_ARCHIVE_LIMITS, readZip } from "./archive.ts";
import { isSafeName, shownName } from "./manifest.ts";
import { pluginStoreDir } from "./store.ts";
import { readUserConfigSchema, type UserConfigOption } from "./user-config.ts";
import { pluginDataName } from "./variables.ts";

/** Under `<data root>/plugins`: where bundles are unpacked. */
export const BUNDLES_DIR = "mcpb";
/** The most a bundle's manifest may be. */
const MAX_MANIFEST_BYTES = 1024 * 1024;

export interface BundleRead {
  /** The bundle file (absolute). */
  file: string;
  /** "sha256:<hex>" of the file: names the folder it is unpacked into. */
  digest: string;
  /** Where the engine unpacks it. */
  dir: string;
  /** The server's name, from the bundle's manifest. */
  name: string;
  /** The values the bundle asks for. */
  options: UserConfigOption[];
  /** The server's configuration, before its `${user_config.*}` values are written in. */
  config: Record<string, unknown>;
}

export type BundleResult = { ok: true; bundle: BundleRead } | { ok: false; problem: string };

/** The folder a bundle of `pluginId` with `digest` is unpacked into. */
export function bundleDir(storeRoot: string, pluginId: string, digest: string): string {
  const hex = digest.replace(/^sha256:/, "").slice(0, 32);
  return path.join(pluginStoreDir(storeRoot), BUNDLES_DIR, pluginDataName(pluginId), hex);
}

function writeIn(value: unknown, vars: Readonly<Record<string, string>>): unknown {
  if (typeof value === "string") {
    return value.replace(
      /\$\{(__dirname|HOME|DESKTOP|DOCUMENTS|DOWNLOADS|pathSeparator|\/)\}/g,
      (_, key: string) => (key === "/" ? "/" : (vars[key] ?? "")),
    );
  }
  if (Array.isArray(value)) return value.map((item) => writeIn(item, vars));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = writeIn(item, vars);
    return out;
  }
  return value;
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : null;
}

/** Reads a bundle's manifest and the server configuration it gives. Never throws. */
export async function readBundle(
  file: string,
  storeRoot: string,
  pluginId: string,
  homeDir: string,
): Promise<BundleResult> {
  const fail = (problem: string): BundleResult => ({ ok: false, problem });
  let manifest: unknown;
  let digest: string;
  try {
    const zip = await readZip(file, DEFAULT_ARCHIVE_LIMITS);
    digest = zip.digest;
    const entry = zip.entries.find((e) => e.name === "manifest.json" && e.kind === "file");
    if (entry === undefined) return fail("It has no manifest.json.");
    if (entry.size > MAX_MANIFEST_BYTES)
      return fail("Its manifest.json is larger than dawg reads.");
    manifest = JSON.parse(zip.read("manifest.json").toString("utf8"));
  } catch (error) {
    if (error instanceof ArchiveError) return fail(error.message);
    if (error instanceof SyntaxError) return fail("Its manifest.json is not valid JSON.");
    return fail("It could not be read.");
  }
  if (!isPlainObject(manifest)) return fail("Its manifest.json should hold an object.");
  if (typeof manifest.manifest_version !== "string" && typeof manifest.dxt_version !== "string") {
    return fail("Its manifest.json has no manifest_version (or dxt_version).");
  }
  const name = typeof manifest.name === "string" ? manifest.name.trim() : "";
  if (!isSafeName(name)) {
    return fail(`Its name “${shownName(name)}” is not one dawg can use as a server's name.`);
  }
  const server = manifest.server;
  if (!isPlainObject(server)) return fail("Its manifest.json has no server.");
  const type = server.type;
  const entryPoint = typeof server.entry_point === "string" ? server.entry_point : null;
  const dir = bundleDir(storeRoot, pluginId, digest);
  const home = path.resolve(homeDir);
  const vars = {
    __dirname: dir,
    HOME: home,
    DESKTOP: path.join(home, "Desktop"),
    DOCUMENTS: path.join(home, "Documents"),
    DOWNLOADS: path.join(home, "Downloads"),
    pathSeparator: "/",
  };
  let mcp: Record<string, unknown> | null = isPlainObject(server.mcp_config)
    ? { ...server.mcp_config }
    : null;
  // This Mac's own settings, when the bundle gives some.
  if (mcp !== null && isPlainObject(mcp.platform_overrides)) {
    const darwin = mcp.platform_overrides.darwin;
    const { platform_overrides: _, ...rest } = mcp;
    mcp = isPlainObject(darwin) ? { ...rest, ...darwin } : rest;
  }
  if (mcp === null) {
    // Without mcp_config, how each documented server type starts.
    if (entryPoint === null) return fail("Its server has neither mcp_config nor entry_point.");
    const entry = path.join(dir, entryPoint);
    switch (type) {
      case "node":
        mcp = { command: "node", args: [entry] };
        break;
      case "python":
        mcp = { command: "python3", args: [entry] };
        break;
      case "binary":
        mcp = { command: entry, args: [] };
        break;
      case "uv":
        mcp = { command: "uv", args: ["run", "--directory", dir, entryPoint] };
        break;
      default:
        return fail("Its server type should be node, python, binary or uv.");
    }
  }
  if (typeof mcp.command !== "string" || mcp.command.trim() === "") {
    return fail("Its mcp_config has no command.");
  }
  if (mcp.args !== undefined && stringList(mcp.args) === null) {
    return fail("Its mcp_config args should be a list of text.");
  }
  if (
    mcp.env !== undefined &&
    !(isPlainObject(mcp.env) && Object.values(mcp.env).every((item) => typeof item === "string"))
  ) {
    return fail("Its mcp_config env should map names to text.");
  }
  const config = writeIn(
    { command: mcp.command, args: mcp.args ?? [], env: mcp.env ?? {} },
    vars,
  ) as Record<string, unknown>;
  const schema = readUserConfigSchema(manifest.user_config, "user_config", false);
  if (schema.problems.length > 0) return fail(schema.problems.join(" "));
  // The entry point must be inside the bundle, as must a command that names a file in it.
  for (const value of [config.command, ...(config.args as string[])]) {
    if (
      typeof value === "string" &&
      value.startsWith(dir) &&
      path.relative(dir, value).startsWith("..")
    ) {
      return fail("Its command leads outside the bundle.");
    }
  }
  return {
    ok: true,
    bundle: { file, digest, dir, name, options: schema.options, config },
  };
}
