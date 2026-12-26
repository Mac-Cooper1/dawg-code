/**
 * The status line in the terminal (round 5): the engine runs the command and sends what it
 * printed; here it is drawn above the prompt, where a line-based terminal has room for it, as
 * Claude Code draws it beside its input. ANSI colours are kept where the terminal shows colour
 * and taken out where it does not; each line is cut to the width with "…", as documented.
 *
 * The command's output is someone else's bytes going straight to the person's terminal, so only
 * what a status line needs gets through (`cleanLine`): SGR colours, and OSC 8 links to http or
 * https addresses. Every other escape sequence (clipboard writes, titles, cursor moves, screen
 * clears, resets, device queries the terminal would answer on standard input) and every other
 * control character is dropped.
 */
import type { StatusLine } from "@dawg/protocol";

// What `cleanLine` leaves: SGR colours (CSI ... m) and OSC 8 links ended by ST.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape sequences is the point.
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

const ESC = "\u001b";
const ST = `${ESC}\\`;
/** A link's address: http or https, with nothing a terminal would act on. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
const LINK = /^https?:\/\/[^\s\u0000-\u001f\u007f-\u009f]+$/i;
/** A link's parameters (`id=...`), plain. */
const LINK_PARAMS = /^[\w=:.-]*$/;

/**
 * One line of the command's output made safe for a terminal: SGR colours kept with `colour`, OSC 8
 * links to http or https kept with `colour` (their text alone without), and every other escape
 * sequence and C0 or C1 control character dropped. A tab becomes a space.
 */
export function cleanLine(line: string, colour: boolean): string {
  let out = "";
  let i = 0;
  /** Whether a link this line opened is still open: only then does its close go through. */
  let linkOpen = false;
  while (i < line.length) {
    const code = line.charCodeAt(i);
    if (code === 0x1b) {
      const next = line[i + 1];
      if (next === "[") {
        // CSI: parameters, intermediates, one final byte.
        let j = i + 2;
        while (j < line.length && /[0-?]/.test(line[j] ?? "")) j++;
        const params = line.slice(i + 2, j);
        while (j < line.length && /[ -/]/.test(line[j] ?? "")) j++;
        const final = line[j];
        if (final === undefined || !/[@-~]/.test(final)) break; // Cut short: drop the rest.
        if (colour && final === "m" && /^[0-9;:]*$/.test(params) && j === i + 2 + params.length) {
          out += line.slice(i, j + 1);
        }
        i = j + 1;
        continue;
      }
      if (next === "]" || next === "P" || next === "X" || next === "^" || next === "_") {
        // OSC, DCS, SOS, PM, APC: a string up to ST (or BEL for OSC). Only an OSC 8 link stays.
        const body = stringEnd(line, i + 2, next === "]");
        if (body === null) break; // Never ended: drop the rest.
        const text = line.slice(i + 2, body.start);
        if (next === "]" && colour) {
          const link = /^8;([^;]*);(.*)$/s.exec(text);
          const target = link?.[2] ?? "";
          if (link && target === "" && linkOpen) {
            out += `${ESC}]8;;${ST}`;
            linkOpen = false;
          } else if (link && LINK_PARAMS.test(link[1] ?? "") && LINK.test(target)) {
            out += `${ESC}]8;${link[1]};${target}${ST}`;
            linkOpen = true;
          }
        }
        i = body.end;
        continue;
      }
      // Any other escape (ESC c, ESC 7, ESC ( B...): intermediates, then one final byte.
      let j = i + 1;
      while (j < line.length && /[ -/]/.test(line[j] ?? "")) j++;
      i = j < line.length ? j + 1 : j;
      continue;
    }
    if (code === 0x09) {
      out += " ";
    } else if (code === 0x9b || code === 0x9d || code === 0x90) {
      // C1 CSI, OSC and DCS: their whole sequence goes.
      const body = code === 0x9b ? csiEnd(line, i + 1) : stringEnd(line, i + 1, code === 0x9d)?.end;
      if (body === null || body === undefined) break;
      i = body;
      continue;
    } else if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) {
      out += line[i];
    }
    i += 1;
  }
  return linkOpen ? `${out}${ESC}]8;;${ST}` : out;
}

/** Where a string sequence's text ends and the sequence after its ST (or BEL) does, or null. */
function stringEnd(
  line: string,
  from: number,
  bel: boolean,
): { start: number; end: number } | null {
  for (let j = from; j < line.length; j++) {
    const code = line.charCodeAt(j);
    if (bel && code === 0x07) return { start: j, end: j + 1 };
    if (code === 0x9c) return { start: j, end: j + 1 };
    if (code === 0x1b && line[j + 1] === "\\") return { start: j, end: j + 2 };
  }
  return null;
}

/** Where a C1 CSI sequence ends, or null when it never does. */
function csiEnd(line: string, from: number): number | null {
  let j = from;
  while (j < line.length && /[0-?]/.test(line[j] ?? "")) j++;
  while (j < line.length && /[ -/]/.test(line[j] ?? "")) j++;
  return j < line.length && /[@-~]/.test(line[j] ?? "") ? j + 1 : null;
}

/** Cuts a line to `width` visible columns, ending in "…", keeping its escape sequences. */
export function fitLine(line: string, width: number): string {
  if (width <= 0) return "";
  if ([...stripAnsi(line)].length <= width) return line;
  let out = "";
  let shown = 0;
  let index = 0;
  let linkOpen = false;
  ANSI.lastIndex = 0;
  for (const match of line.matchAll(ANSI)) {
    for (const char of line.slice(index, match.index)) {
      if (shown >= width - 1) break;
      out += char;
      shown += 1;
    }
    out += match[0];
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reading a link's escape sequence.
    const link = /^\u001b\]8;[^;]*;([^\u0007\u001b]*)/.exec(match[0]);
    if (link) linkOpen = link[1] !== "";
    index = (match.index ?? 0) + match[0].length;
  }
  for (const char of line.slice(index)) {
    if (shown >= width - 1) break;
    out += char;
    shown += 1;
  }
  // A colour left on is turned off before the ellipsis, and a link left open is closed.
  return `${out}${linkOpen ? "\u001b]8;;\u001b\\" : ""}\u001b[0m…`;
}

/**
 * The status line's rows for a terminal `columns` wide: padded by the setting's `padding`, cut
 * to fit (two columns of margin each side, as documented), colour kept only with `colour`.
 * Nothing when there is nothing to show; one dim line saying why when it waits or failed.
 */
export function statusLineRows(
  statusLine: StatusLine | null,
  options: { columns: number; colour: boolean },
): string[] {
  if (statusLine === null) return [];
  const pad = " ".repeat(statusLine.padding);
  const width = Math.max(10, options.columns - 4 - statusLine.padding * 2);
  if (statusLine.lines.length === 0) {
    if (statusLine.problem === null) return [];
    const text = fitLine(cleanLine(`(status line: ${statusLine.problem})`, false), width);
    return [options.colour ? `\u001b[2m${pad}${text}\u001b[0m` : `${pad}${text}`];
  }
  return statusLine.lines.map((line) => {
    const fitted = fitLine(cleanLine(line, options.colour), width);
    return options.colour ? `${pad}${fitted}\u001b[0m` : `${pad}${stripAnsi(fitted)}`;
  });
}

/**
 * What the session says it does while it waits for a message (`session.status` while idle), as one
 * dim row above the status line; no row when it says nothing.
 */
export function sessionLineRows(
  message: string | null,
  options: { columns: number; colour: boolean },
): string[] {
  if (message === null) return [];
  const text = fitLine(cleanLine(`(${message})`, false), Math.max(10, options.columns - 4));
  return [options.colour ? `\u001b[2m${text}\u001b[0m` : text];
}

/**
 * What replaces the status line drawn above the prompt with `rows`, the cursor on the prompt's
 * line: that line and the `previous` rows above it are cleared in place, then the new rows are
 * written. The caller draws the prompt again after it.
 */
export function redrawStatusRows(previous: number, rows: readonly string[]): string {
  let out = "\r\u001b[2K";
  for (let i = 0; i < previous; i++) out += "\u001b[1A\u001b[2K";
  for (const row of rows) out += `${row}\n`;
  return out;
}
