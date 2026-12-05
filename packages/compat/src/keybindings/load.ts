/**
 * The person's keybindings: dawg's `~/.dawg/keybindings.json` over Claude Code's
 * `~/.claude/keybindings.json`, key by key (spec, principle 1). Claude Code's file is only read;
 * `/keybindings` creates dawg's own, the one file dawg writes outside a project.
 */
import { mkdir, open } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { CompatSource } from "@dawg/protocol";
import {
  type KeyBinding,
  type KeybindingProblem,
  type KeybindingsFile,
  readKeybindingsFile,
} from "./file.ts";

export interface ResolvedKeybindings {
  /** dawg's file, then Claude Code's. */
  files: KeybindingsFile[];
  /** The bindings in effect: dawg's, then Claude Code's that dawg's do not replace. */
  bindings: KeyBinding[];
  /** Claude Code's bindings that dawg's file replaces. */
  overridden: KeyBinding[];
  /** Every problem: each file's, then conflicts between bindings. */
  problems: KeybindingProblem[];
}

/** The two files, dawg's first. */
export function keybindingsSources(homeDir: string): CompatSource[] {
  const home = resolve(homeDir);
  return [
    { path: join(home, ".dawg", "keybindings.json"), origin: "dawg", scope: "user" },
    { path: join(home, ".claude", "keybindings.json"), origin: "claude", scope: "user" },
  ];
}

const slot = (binding: Pick<KeyBinding, "context" | "keys">) =>
  `${binding.context}\n${binding.keys}`;

/** True when one binding's keys start the other's longer chord. */
const sharesPrefix = (a: KeyBinding, b: KeyBinding) =>
  a.keys.startsWith(`${b.keys} `) || b.keys.startsWith(`${a.keys} `);

/**
 * Settles which binding each key means. dawg's file wins key by key: on the same keys, and also
 * where its binding and Claude Code's share a prefix (a single key against a chord that starts
 * with it), so Claude Code's chord cannot make dawg's key wait. That one is reported as shadowed.
 */
export function resolveKeybindings(files: readonly KeybindingsFile[]): ResolvedKeybindings {
  const taken = new Map<string, KeyBinding>();
  const bindings: KeyBinding[] = [];
  const overridden: KeyBinding[] = [];
  const problems: KeybindingProblem[] = files.flatMap((file) => file.problems);
  for (const file of files) {
    /** The bindings of the files before this one, which win. */
    const earlier = [...bindings];
    for (const binding of file.bindings) {
      const winner = taken.get(slot(binding));
      if (winner !== undefined) {
        overridden.push(binding);
        continue;
      }
      // An unbinding only takes keys away, so it neither shadows nor is shadowed.
      const shadow =
        binding.action === null
          ? undefined
          : earlier.find(
              (other) =>
                other.context === binding.context &&
                other.action !== null &&
                sharesPrefix(other, binding),
            );
      if (shadow !== undefined) {
        overridden.push(binding);
        problems.push({
          source: binding.source,
          context: binding.context,
          keys: binding.keys,
          message: `${binding.keys} is shadowed in ${binding.context} by ${shadow.keys} in ${fileName(shadow)}, which wins.`,
        });
        continue;
      }
      taken.set(slot(binding), binding);
      bindings.push(binding);
    }
  }
  // In one file, a chord keeps its first keystroke for itself (docs, "Unbind default shortcuts"):
  // the same keystroke bound alone in that context never fires.
  for (const binding of bindings) {
    if (binding.chord.length !== 1 || binding.action === null) continue;
    const prefix = bindings.find(
      (other) =>
        other !== binding &&
        other.context === binding.context &&
        other.action !== null &&
        other.chord.length > 1 &&
        other.keys.startsWith(`${binding.keys} `),
    );
    if (prefix !== undefined) {
      problems.push({
        source: binding.source,
        context: binding.context,
        keys: binding.keys,
        message: `${binding.keys} starts the chord ${prefix.keys} in ${binding.context}, so it waits for the chord instead.`,
      });
    }
  }
  return { files: [...files], bindings, overridden, problems };
}

/** Where a binding comes from, as the person knows the file. */
function fileName(binding: KeyBinding): string {
  return binding.source.origin === "dawg" ? "dawg's file" : "Claude Code's file";
}

/** Reads both files and settles them. Never throws. */
export async function loadKeybindings(options: { homeDir: string }): Promise<ResolvedKeybindings> {
  const files = await Promise.all(keybindingsSources(options.homeDir).map(readKeybindingsFile));
  return resolveKeybindings(files);
}

/** What `/keybindings` writes into a new `~/.dawg/keybindings.json`. */
export const KEYBINDINGS_TEMPLATE = `${JSON.stringify(
  {
    $docs: "https://code.claude.com/docs/en/keybindings",
    bindings: [
      {
        context: "Chat",
        bindings: {},
      },
      {
        context: "Global",
        bindings: {},
      },
    ],
  },
  null,
  2,
)}\n`;

/**
 * Makes `~/.dawg/keybindings.json` when there is none, and answers its path. Never replaces a file
 * that is there, and never writes under `.claude`.
 */
export async function createKeybindingsFile(
  homeDir: string,
): Promise<{ path: string; created: boolean }> {
  const source = keybindingsSources(homeDir)[0] as CompatSource;
  await mkdir(dirname(source.path), { recursive: true });
  try {
    // "wx" fails when the file exists, so a file the person already has is never touched.
    const handle = await open(source.path, "wx", 0o644);
    try {
      await handle.writeFile(KEYBINDINGS_TEMPLATE, "utf8");
    } finally {
      await handle.close();
    }
    return { path: source.path, created: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      return { path: source.path, created: false };
    throw error;
  }
}
