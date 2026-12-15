/**
 * `dawg dawgs grant <handle>` and `revoke` (Phase 6, milestone 3): what the person lets a dawg
 * touch beside its own folder: a folder (`--folder`, `--write`), a host (`--host`) or one of their
 * MCP servers (`--mcp`). With none of them, `grant` lists the dawg's grants. No engine is started:
 * the work is the engine's store and its check of a grant (packages/engine/src/dawgs/grants.ts),
 * which the app's `dawg.grant` uses too, so an open app's chats take it at their next turn.
 *
 * Every word printed here is in the engine's dawgs/words.ts.
 */
import path from "node:path";
import {
  Confinement,
  DawgError,
  DawgStore,
  GRANT_HELP,
  GRANTS,
  giveGrant,
  takeGrant,
} from "@dawg/engine";
import { type DawgGrant, type DawgGrants, visibleLine } from "@dawg/protocol";
import { resolvePaths } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";

class UsageError extends Error {}

interface Parsed {
  handle: string;
  grant: DawgGrant | null;
  json: boolean;
}

function parse(argv: readonly string[], cwd: string): Parsed | "help" {
  let handle: string | null = null;
  let grant: DawgGrant | null = null;
  let write = false;
  let json = false;
  const one = (next: DawgGrant) => {
    if (grant !== null) throw new UsageError("Give one grant at a time.");
    grant = next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i] as string;
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--"))
        throw new UsageError(`${word} needs a value.`);
      i += 1;
      return next;
    };
    if (word === "--help" || word === "-h") return "help";
    if (word === "--json") json = true;
    else if (word === "--write") write = true;
    else if (word === "--folder") one({ kind: "folder", path: path.resolve(cwd, value()) });
    else if (word === "--host") one({ kind: "host", host: value() });
    else if (word === "--mcp") one({ kind: "mcp", server: value() });
    else if (word.startsWith("-")) throw new UsageError(`Unknown option ${visibleLine(word, 40)}.`);
    else if (handle === null) handle = word;
    else throw new UsageError("Name one dawg.");
  }
  if (handle === null) throw new UsageError("Name the dawg, by its handle.");
  const given = grant as DawgGrant | null;
  if (write && given?.kind !== "folder") throw new UsageError("--write goes with --folder.");
  return {
    handle,
    grant: given?.kind === "folder" ? { ...given, write } : given,
    json,
  };
}

/** The grants as lines for a person. */
function lines(name: string, grants: DawgGrants): string[] {
  const out: string[] = [];
  for (const folder of grants.folders) {
    const access = folder.access === "write" ? "read and write" : "read";
    out.push(
      `  folder  ${folder.path}  (${access})${folder.broken === null ? "" : `  broken: ${folder.broken}`}`,
    );
  }
  for (const host of grants.hosts) out.push(`  host    ${host}`);
  for (const server of grants.mcp) out.push(`  mcp     ${server}`);
  return out.length === 0 ? [GRANTS.none(name)] : out;
}

export async function runDawgsGrant(
  command: "grant" | "revoke",
  argv: readonly string[],
  io: Io,
): Promise<number> {
  const say = (message: string) => void io.stderr.write(`dawg dawgs ${command}: ${message}\n`);
  try {
    const parsed = parse(argv, io.cwd);
    if (parsed === "help") {
      io.stdout.write(GRANT_HELP);
      return EXIT.ok;
    }
    const { homeDir, dawgHome } = resolvePaths(io.env);
    const places = { dataRoot: dawgHome, homeDir };
    const store = new DawgStore({ dataRoot: dawgHome });
    const found = await store.find(parsed.handle);
    if (found.kind === "unreadable") {
      say(found.dawg.message);
      return EXIT.error;
    }
    const { id, name } = found.dawg.record;
    if (parsed.grant === null) {
      if (command === "revoke") throw new UsageError("Say what to take back.");
      const grants = Confinement.of(found.dawg.record, places).grants();
      io.stdout.write(
        parsed.json ? `${JSON.stringify(grants)}\n` : `${lines(name, grants).join("\n")}\n`,
      );
      return EXIT.ok;
    }
    const { dawg, changed } =
      command === "grant"
        ? await giveGrant(store, id, parsed.grant, places, io.env)
        : await takeGrant(store, id, parsed.grant);
    const grants = Confinement.of(dawg.record, places).grants();
    if (parsed.json) {
      io.stdout.write(`${JSON.stringify(grants)}\n`);
      return EXIT.ok;
    }
    const grant = parsed.grant;
    const said = !changed
      ? GRANTS.unchanged(name)
      : command === "revoke"
        ? GRANTS.revoked(name)
        : grant.kind === "folder"
          ? GRANTS.folderGranted(
              name,
              grants.folders.at(-1)?.path ?? grant.path,
              grant.write === true,
            )
          : grant.kind === "host"
            ? GRANTS.hostGranted(name, grants.hosts.at(-1) ?? grant.host)
            : GRANTS.serverRunsAsYou(grant.server, name);
    io.stdout.write(`${said}\n${lines(name, grants).join("\n")}\n`);
    return EXIT.ok;
  } catch (error) {
    if (error instanceof UsageError) {
      say(error.message);
      return EXIT.usage;
    }
    if (!(error instanceof DawgError)) throw error;
    say(error.message);
    return error.code === "InvalidParams" ? EXIT.usage : EXIT.error;
  }
}
