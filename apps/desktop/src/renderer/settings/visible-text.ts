/**
 * Round 8: text from settings files and from a model, shown on Settings → Permissions as plain
 * text. Control and direction-changing characters are written out as `\u{…}`, as the workflow
 * card shows a script (cards/WorkflowPlan.tsx), and so are the invisible ones that could hide
 * part of a rule from the person reading it: zero-width marks, word joiners, the Arabic letter
 * mark, the byte order mark, the line and paragraph separators, the soft hyphen, the combining
 * grapheme joiner, the Mongolian vowel separator, variation selectors, the Hangul fillers and
 * (round 8 review) the tag characters U+E0000 to U+E007F, which can carry a whole hidden sentence
 * that the check reads. Tabs and line breaks stay.
 */
import { visibleText } from "../cards/WorkflowPlan.tsx";

const INVISIBLE =
  // biome-ignore lint/suspicious/noMisleadingCharacterClass: each mark is found alone, to be written out
  /[\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200d\u2028\u2029\u2060-\u2065\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}]/gu;

export function visibleRuleText(text: string): string {
  return visibleText(text).replace(INVISIBLE, (c) => `\\u{${c.codePointAt(0)?.toString(16)}}`);
}
