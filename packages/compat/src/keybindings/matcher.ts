/**
 * Matches key presses against bindings, chords included (docs, "Chords"): each keystroke of a
 * chord must come within 3 seconds of the one before, or the chord is dropped. The app and the
 * command-line tool each feed it the keystrokes they read.
 */
import { formatChord, type Keystroke } from "./keys.ts";

/** How long a chord waits for its next keystroke. */
export const CHORD_TIMEOUT_MS = 3000;

export type MatchResult<T> =
  /** The keys mean this binding (an unbinding carries its null). */
  | { kind: "match"; value: T; keys: string }
  /** The keys so far start a chord: wait for the next. */
  | { kind: "pending"; keys: string }
  /** No binding: the key does what it would have done. `dropped` names a chord that timed out. */
  | { kind: "none"; dropped: string | null }
  /** The key broke off a chord: both do nothing, as half a chord means nothing. */
  | { kind: "broken"; dropped: string };

export class ChordMatcher<T> {
  readonly #bindings: Map<string, T>;
  readonly #prefixes: Set<string>;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  #pending: Keystroke[] = [];
  #lastAt = 0;

  constructor(
    bindings: readonly { chord: readonly Keystroke[]; value: T }[],
    options: { now?: () => number; timeoutMs?: number } = {},
  ) {
    this.#bindings = new Map(bindings.map((b) => [formatChord(b.chord), b.value]));
    this.#prefixes = new Set();
    for (const binding of bindings) {
      // An unbound chord (null) only takes its own keys away: its first key is not left waiting
      // for the rest (docs, "Unbind default shortcuts", reclaiming a chord's prefix).
      if (binding.value === null) continue;
      for (let length = 1; length < binding.chord.length; length += 1) {
        this.#prefixes.add(formatChord(binding.chord.slice(0, length)));
      }
    }
    this.#now = options.now ?? Date.now;
    this.#timeoutMs = options.timeoutMs ?? CHORD_TIMEOUT_MS;
  }

  /** True while a chord waits for its next keystroke. */
  get pending(): boolean {
    return this.#pending.length > 0 && this.#now() - this.#lastAt <= this.#timeoutMs;
  }

  /** Forgets a chord in progress. */
  reset(): void {
    this.#pending = [];
  }

  feed(stroke: Keystroke): MatchResult<T> {
    const now = this.#now();
    let dropped: string | null = null;
    if (this.#pending.length > 0 && now - this.#lastAt > this.#timeoutMs) {
      dropped = formatChord(this.#pending);
      this.#pending = [];
    }
    const keys = [...this.#pending, stroke];
    const text = formatChord(keys);
    this.#lastAt = now;
    if (this.#prefixes.has(text)) {
      this.#pending = keys;
      return { kind: "pending", keys: text };
    }
    this.#pending = [];
    if (this.#bindings.has(text)) {
      return { kind: "match", value: this.#bindings.get(text) as T, keys: text };
    }
    if (keys.length > 1) return { kind: "broken", dropped: formatChord(keys.slice(0, -1)) };
    return { kind: "none", dropped };
  }
}

/** A keystroke from its parts, for callers that read keys their own way. */
export function keystroke(key: string, modifiers: Partial<Omit<Keystroke, "key">> = {}): Keystroke {
  return {
    key,
    ctrl: modifiers.ctrl === true,
    alt: modifiers.alt === true,
    shift: modifiers.shift === true,
    cmd: modifiers.cmd === true,
  };
}
