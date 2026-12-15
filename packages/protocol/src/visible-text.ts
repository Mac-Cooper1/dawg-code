/**
 * Added (round 8 review): model-written text as a person sees it before approving it, the same in
 * every client (the app's plan card and Tasks pane, the command line, an editor over ACP, the
 * engine's `/workflows` output). Not a message: shared code, kept here because every client
 * already reads this package.
 *
 * What is written out as `\u{…}` rather than shown: control and format characters (escape
 * sequences, direction marks and overrides, zero-width spaces and joiners, the soft hyphen, the
 * byte order mark, tag characters), lone surrogates, line and paragraph separators, and every
 * other character Unicode says to show nothing for (variation selectors, the combining grapheme
 * joiner, the Hangul fillers). Each either shows nothing or changes what the eye takes in, so a
 * name, an input or a script could hide words from the person approving it. Tabs and line feeds
 * are kept: they show as what they are.
 *
 * A script's lines break where JavaScript breaks them, which is not where a Markdown renderer or a
 * text view does: a `//` comment ends at a carriage return, U+2028 or U+2029 too, so code after
 * one runs. `scriptLines` breaks at each of them and writes the unusual ones out where they are.
 */

/** What `visibleText` writes out. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** The line breaks JavaScript reads in a script, a Windows line ending as one. */
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/g;

function escaped(character: string): string {
  return `\\u{${character.codePointAt(0)?.toString(16)}}`;
}

/** Text with whatever could hide or reorder part of it written out as `\u{…}`. */
export function visibleText(text: string): string {
  return text.replace(HIDDEN, (c) => (c === "\t" || c === "\n" ? c : escaped(c)));
}

/**
 * Phase 6: the first character `visibleText` would write out, and where it is, for a name that is
 * refused rather than shown written out; null when there is none. With `oneLine`, a tab or a line
 * feed counts too.
 */
export function hiddenCharacter(
  text: string,
  options: { oneLine?: boolean } = {},
): { character: string; index: number } | null {
  for (const match of text.matchAll(HIDDEN)) {
    const character = match[0];
    if (options.oneLine !== true && (character === "\t" || character === "\n")) continue;
    return { character, index: match.index };
  }
  return null;
}

/**
 * One line of text, written out first so folding white space cannot hide anything, then folded
 * and cut to `max` characters (with "…").
 */
export function visibleLine(text: string, max = Number.POSITIVE_INFINITY): string {
  const line = visibleText(text).replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * A script line by line, broken where the interpreter breaks it, each line written out as
 * `visibleText` does. A line feed or a Windows line ending is an ordinary break; a lone carriage
 * return, U+2028 or U+2029 is written out at the end of its line, so the person sees that the
 * line ends there. A final line feed ends the last line rather than starting another.
 */
export function scriptLines(script: string): string[] {
  const lines: string[] = [];
  let start = 0;
  let lastBreak = "";
  for (const match of script.matchAll(LINE_BREAK)) {
    const at = match.index ?? 0;
    lastBreak = match[0];
    const mark = lastBreak === "\n" || lastBreak === "\r\n" ? "" : escaped(lastBreak);
    lines.push(visibleText(script.slice(start, at)) + mark);
    start = at + lastBreak.length;
  }
  const last = script.slice(start);
  const endedByLineFeed = last === "" && (lastBreak === "\n" || lastBreak === "\r\n");
  if (!endedByLineFeed) lines.push(visibleText(last));
  return lines;
}
