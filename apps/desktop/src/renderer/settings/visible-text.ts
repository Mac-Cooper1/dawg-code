/**
 * Round 8: text from settings files and from a model, shown on Settings → Permissions as plain
 * text, written out by the shared `visibleText` (@dawg/protocol) that every client uses for
 * model-written text. It writes out as `\u{…}` the control and direction-changing characters and
 * the invisible ones that could hide part of a rule from the person reading it: zero-width marks,
 * word joiners, the Arabic letter mark, the byte order mark, the line and paragraph separators,
 * the soft hyphen, the combining grapheme joiner, the Mongolian vowel separator, variation
 * selectors, the Hangul fillers and (round 8 review) the tag characters U+E0000 to U+E007F, which
 * can carry a whole hidden sentence that the check reads. Tabs and line feeds stay.
 */
import { visibleText } from "@dawg/protocol";

export function visibleRuleText(text: string): string {
  return visibleText(text);
}
