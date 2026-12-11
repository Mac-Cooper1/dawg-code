/**
 * Keybindings in the terminal (round 5; code.claude.com/docs/en/keybindings): dawg's
 * `~/.dawg/keybindings.json` over Claude Code's `~/.claude/keybindings.json`, key by key, applied
 * to the line editor for the documented actions it has (compat's `CLI_ACTIONS`) and for
 * `command:<name>`, chords included. Either file changing reloads them. A binding the terminal
 * cannot apply is said once, when the files are read.
 */
import { type FSWatcher, watch } from "node:fs";
import path from "node:path";
import {
  ChordMatcher,
  cliSupport,
  commandActionName,
  type Keystroke,
  keystroke,
  loadKeybindings,
  type ResolvedKeybindings,
} from "@dawg/compat";

/** A key as Node's readline reports it. */
export interface ReadlineKey {
  sequence?: string;
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

const NAMES: Readonly<Record<string, string>> = {
  return: "enter",
  enter: "enter",
  escape: "escape",
  tab: "tab",
  space: "space",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  pageup: "pageup",
  pagedown: "pagedown",
  home: "home",
  end: "end",
  backspace: "backspace",
  delete: "delete",
};

/** A readline key press as a keystroke; null for one that cannot be bound (pasted text). */
export function cliKeystroke(key: ReadlineKey | undefined, sequence: string): Keystroke | null {
  const name = key?.name;
  const modifiers = {
    ctrl: key?.ctrl === true,
    alt: key?.meta === true,
    shift: key?.shift === true,
  };
  if (name !== undefined && NAMES[name] !== undefined) return keystroke(NAMES[name], modifiers);
  if (name !== undefined && /^f([1-9]|1[0-9]|2[0-4])$/.test(name))
    return keystroke(name, modifiers);
  if (name !== undefined && /^[a-z0-9]$/.test(name)) return keystroke(name, modifiers);
  // Punctuation has no name: the character is the key.
  const chars = [...(key?.sequence ?? sequence)];
  if (chars.length === 1 && chars[0] !== undefined && chars[0] >= " ") {
    return keystroke(chars[0].toLowerCase(), { ...modifiers, shift: false });
  }
  return null;
}

/** What a key does in the line editor: the documented action, or null to do nothing. */
export type CliAction = string | null;

/**
 * Keys the line editor itself turns into a documented action: Return submits, ↑ and ↓ walk the
 * history, Ctrl+L redraws. A null on one of them takes it from that action, so the editor does
 * not get it. A null on any other key only takes it from the binding it replaced (Claude Code's
 * file): the editor gets it as usual (round 8 review: an unbound Esc stays the editor's).
 */
const EDITOR_ACTION_KEYS: ReadonlySet<string> = new Set(["enter", "up", "down", "ctrl+l"]);

/** The bindings the terminal applies, and why it skips the others. */
export function cliBindings(resolved: ResolvedKeybindings): {
  bindings: { chord: Keystroke[]; value: CliAction }[];
  skipped: string[];
} {
  const bindings: { chord: Keystroke[]; value: CliAction }[] = [];
  const skipped: string[] = [];
  for (const binding of resolved.bindings) {
    const support = cliSupport(binding);
    if (support.applied) bindings.push({ chord: binding.chord, value: binding.action });
    else if (binding.context === "Chat" || binding.context === "Global") {
      skipped.push(`${binding.keys}: ${support.reason}`);
    }
  }
  return { bindings, skipped };
}

/** The parts of a readline interface the bindings drive. */
export interface LineEditor {
  _ttyWrite?: (sequence: string, key: ReadlineKey | undefined) => void;
  write(data: string | null, key?: ReadlineKey): void;
  close(): void;
}

export interface CliKeybindingsOptions {
  homeDir: string;
  /** Runs `/<name>` for `command:<name>`. */
  runCommand(name: string): void;
  /** Says something about the files (a problem, a binding the terminal skips). */
  notice(text: string): void;
  /** For tests: watches a folder. */
  watch?: (dir: string, onChange: () => void) => { close(): void };
  now?: () => number;
}

/** The person's keybindings, applied to one line editor. */
export class CliKeybindings {
  readonly #o: CliKeybindingsOptions;
  #matcher = new ChordMatcher<CliAction>([]);
  #watchers: { close(): void }[] = [];
  #original: ((sequence: string, key: ReadlineKey | undefined) => void) | null = null;
  /** The editor's own `_ttyWrite`, put back on close. */
  #unbound: LineEditor["_ttyWrite"] = undefined;
  #editor: LineEditor | null = null;
  /** Keys the bindings send to the editor themselves are not matched again. */
  #replaying = false;
  #reloads = 0;

  constructor(options: CliKeybindingsOptions) {
    this.#o = options;
  }

  /** Reads both files again. */
  async reload(): Promise<void> {
    const generation = ++this.#reloads;
    const resolved = await loadKeybindings({ homeDir: this.#o.homeDir });
    if (generation !== this.#reloads) return;
    const { bindings, skipped } = cliBindings(resolved);
    this.#matcher = new ChordMatcher(
      bindings,
      this.#o.now === undefined ? {} : { now: this.#o.now },
    );
    for (const problem of resolved.problems) {
      const where = path.basename(path.dirname(problem.source.path));
      this.#o.notice(
        `Keybindings (${where}/keybindings.json): ${problem.keys === null ? "" : `${problem.keys}: `}${problem.message}`,
      );
    }
    for (const line of skipped) this.#o.notice(`Keybindings: ${line}`);
  }

  /** Starts applying the bindings to `editor`, and reloading when either file changes. */
  async attach(editor: LineEditor): Promise<void> {
    await this.reload();
    const unbound = editor._ttyWrite;
    const original = unbound?.bind(editor);
    if (original === undefined) return;
    this.#unbound = unbound;
    this.#editor = editor;
    this.#original = original;
    editor._ttyWrite = (sequence, key) => this.#press(sequence, key);
    const watchDir =
      this.#o.watch ??
      ((dir: string, onChange: () => void) => {
        let watcher: FSWatcher | null = null;
        try {
          watcher = watch(dir, (_event, file) => {
            if (file === null || String(file) === "keybindings.json") onChange();
          });
          watcher.on("error", () => {});
        } catch {
          // A folder that does not exist yet: nothing to watch until the next start.
        }
        return { close: () => watcher?.close() };
      });
    for (const dir of [".dawg", ".claude"]) {
      this.#watchers.push(
        watchDir(path.join(this.#o.homeDir, dir), () => void this.reload().catch(() => {})),
      );
    }
  }

  close(): void {
    for (const watcher of this.#watchers.splice(0)) watcher.close();
    if (this.#editor !== null && this.#original !== null) this.#editor._ttyWrite = this.#unbound;
  }

  #press(sequence: string, key: ReadlineKey | undefined): void {
    const original = this.#original;
    if (original === null) return;
    const stroke = this.#replaying ? null : cliKeystroke(key, sequence);
    if (stroke === null) {
      original(sequence, key);
      return;
    }
    const result = this.#matcher.feed(stroke);
    if (result.kind === "pending" || result.kind === "broken") return;
    if (result.kind === "none") {
      original(sequence, key);
      return;
    }
    if (
      result.value === null &&
      !result.keys.includes(" ") &&
      !EDITOR_ACTION_KEYS.has(result.keys)
    ) {
      original(sequence, key);
      return;
    }
    this.#perform(result.value, original);
  }

  #send(original: (sequence: string, key: ReadlineKey | undefined) => void, key: ReadlineKey) {
    this.#replaying = true;
    try {
      original(key.sequence ?? "", key);
    } finally {
      this.#replaying = false;
    }
  }

  #perform(action: CliAction, original: (sequence: string, key: ReadlineKey | undefined) => void) {
    if (action === null) return; // Unbound: the editor's own action for the key does not run.
    const command = commandActionName(action);
    if (command !== null) {
      this.#clearLine(original);
      this.#o.runCommand(command);
      return;
    }
    switch (action) {
      case "chat:submit":
        this.#send(original, { name: "return", sequence: "\r" });
        return;
      case "history:previous":
        this.#send(original, { name: "up", sequence: "\u001b[A" });
        return;
      case "history:next":
        this.#send(original, { name: "down", sequence: "\u001b[B" });
        return;
      case "chat:clearInput":
      case "chat:clearScreen":
      case "app:redraw":
        this.#send(original, { name: "l", ctrl: true, sequence: "\f" });
        return;
      case "chat:cancel":
        this.#clearLine(original);
        return;
      case "app:exit":
        this.#editor?.close();
        return;
    }
  }

  #clearLine(original: (sequence: string, key: ReadlineKey | undefined) => void): void {
    this.#send(original, { name: "e", ctrl: true, sequence: "\u0005" });
    this.#send(original, { name: "u", ctrl: true, sequence: "\u0015" });
  }
}
