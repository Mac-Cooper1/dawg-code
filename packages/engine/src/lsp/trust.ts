/**
 * Consent for language servers (Phase 5 spec, "Notebook editing and LSP diagnostics"). A server
 * is the person's own program, but it reads and often runs the project's code (build scripts,
 * compiler plugins, the project's own toolchain) and may fetch dependencies over the network, so
 * it starts only once the person approves it for the project, as they approve the project's
 * hooks: through the same trust store, the same dialog and the same Project setup page. Each is
 * approved once per project and server, under a hash of its program and arguments, so a different
 * program asks again.
 *
 * Review (round 6):
 * - The consent note says what a server may run or fetch, in general and for that server.
 * - A program whose real path is inside the project (`node_modules/.bin/...`, a `bin/` on PATH)
 *   is the project's own code: the note says so, and the hash of its content is part of the
 *   consent id, so a change to the file asks again.
 * - A program found outside the project is marked `keepUnseen`: another environment with another
 *   PATH (the terminal's `dawg`, the app opened from the Finder) finds another program and
 *   approves that one, and the store keeps this one's approval rather than dropping it
 *   (../trust/store.ts), so the two do not take turns asking.
 *
 * A plugin's servers need nothing here: they come only with an approved plugin (../plugins).
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  commandLine,
  detectLanguageServers,
  extensionList,
  type KnownServer,
  languageServerItemName,
  type ProgramFinder,
} from "@dawg/compat";
import type { CompatSource } from "@dawg/protocol";
import { canonicalJson, sha256, type TrustDefinition } from "../trust/definitions.ts";
import type { CodeTrust } from "../trust/index.ts";

/** Where a well-known server's consent is kept: the project's, under its program. */
export function languageServerSource(command: string): CompatSource {
  return { path: command, origin: "dawg", scope: "project" };
}

/**
 * The consent id of a server as it would run. `contentHash` is the program file's content hash
 * when the program is inside the project (`serverProgram`), else null.
 */
export function languageServerId(
  server: string,
  command: string,
  args: readonly string[],
  contentHash: string | null = null,
): string {
  return sha256(
    canonicalJson({
      kind: "languageServer",
      server,
      command,
      args,
      ...(contentHash === null ? {} : { content: contentHash }),
    }),
  );
}

/** Where a server's program really is, for its consent. */
export interface ServerProgram {
  /** Its path from the project's folder when its real path is inside the project, else null. */
  inProject: string | null;
  /** The hash of the program file's content when it is inside the project, else null. */
  contentHash: string | null;
}

const OUTSIDE: ServerProgram = { inProject: null, contentHash: null };

/** Content hashes by real path, size and time, so a large program is hashed once. */
const hashes = new Map<string, string>();
const MAX_HASHES = 64;

async function fileHash(file: string): Promise<string> {
  const info = await stat(file);
  const key = `${file}\n${info.size}\n${info.mtimeMs}\n${info.ino}`;
  const known = hashes.get(key);
  if (known !== undefined) return known;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  const value = `sha256:${hash.digest("hex")}`;
  if (hashes.size >= MAX_HASHES) hashes.clear();
  hashes.set(key, value);
  return value;
}

function inside(dir: string, file: string): string | null {
  const relative = path.relative(dir, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
    ? relative
    : null;
}

/**
 * Whether a server's program, links resolved, is inside the project, and if so its content's
 * hash. One that cannot be read for its hash gets a hash of its path alone, which no readable
 * content's approval covers.
 */
export async function serverProgram(command: string, projectDir: string): Promise<ServerProgram> {
  let real: string;
  let root: string;
  try {
    [real, root] = await Promise.all([realpath(command), realpath(projectDir)]);
  } catch {
    return OUTSIDE;
  }
  const relative = inside(root, real) ?? inside(path.resolve(projectDir), path.resolve(command));
  if (relative === null) return OUTSIDE;
  try {
    return { inProject: relative, contentHash: await fileHash(real) };
  } catch {
    return { inProject: relative, contentHash: sha256(`unreadable\n${real}`) };
  }
}

/** What the trust dialog says a server will do, one note per line. */
export function languageServerNotes(
  server: KnownServer,
  command: string,
  program: ServerProgram,
): string[] {
  const notes = [
    `Runs ${commandLine(command, server.args)} in the project's folder for ${extensionList(Object.keys(server.extensions))} files, once one is read or edited.`,
    `A language server may run the project's own code and fetch its dependencies over the network${server.runs === undefined ? "" : `: ${server.name} ${server.runs}`}.`,
  ];
  if (program.inProject !== null) {
    notes.push(
      `The program is inside the project (${program.inProject}), so it is the project's own code. Approving covers the file as it is now; if it changes, dawg asks again.`,
    );
  }
  return notes;
}

/** The installed well-known servers a project's languages call for, each a definition. */
export async function languageServerDefinitions(options: {
  projectDir: string | null;
  homeDir: string;
  find?: ProgramFinder;
  known?: readonly KnownServer[];
}): Promise<TrustDefinition[]> {
  const projectDir = options.projectDir;
  if (projectDir === null) return [];
  const found = await detectLanguageServers({
    projectDir,
    homeDir: options.homeDir,
    ...(options.find === undefined ? {} : { find: options.find }),
    ...(options.known === undefined ? {} : { servers: options.known }),
  }).catch(() => []);
  const out: TrustDefinition[] = [];
  for (const { server, command } of found) {
    if (command === null) continue;
    const program = await serverProgram(command, projectDir);
    out.push({
      hash: languageServerId(server.name, command, server.args, program.contentHash),
      scope: "project",
      // A program outside the project: another environment's approval of another program
      // keeps this one's (../trust/store.ts).
      ...(program.inProject === null ? { keepUnseen: true } : {}),
      item: {
        kind: "other",
        name: languageServerItemName(server.name),
        source: languageServerSource(command),
        status: "needs-approval",
        notes: languageServerNotes(server, command, program),
      },
    });
  }
  return out;
}

/** Whether this server, as it would run (its consent id), has the person's consent. */
export async function languageServerAllowed(
  trust: CodeTrust,
  options: { id: string; command: string; projectDir: string },
): Promise<boolean> {
  const source = languageServerSource(options.command);
  // A store that keeps no hashes (tests' fakes) answers for the "file" as a whole, which for a
  // program it cannot read: no.
  const allowed =
    trust.allowsDefinition === undefined
      ? trust.allows(source, options.projectDir)
      : trust.allowsDefinition(source, options.id, options.projectDir);
  return allowed.catch(() => false);
}
