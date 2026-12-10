/**
 * Round 8 (review): text from settings files and the model's review keeps nothing invisible on
 * Settings → Permissions: every character that could hide or reorder part of a rule is written
 * out as `\\u{…}`, tag characters (which can carry a whole hidden sentence) included.
 */
import { describe, expect, it } from "vitest";
import { visibleRuleText } from "./visible-text.ts";

/** Text spelled in tag characters, invisible where they are not written out. */
const tags = (text: string) =>
  [...text].map((c) => String.fromCodePoint(0xe0000 + (c.codePointAt(0) ?? 0))).join("");

describe("visibleRuleText", () => {
  it("writes out tag characters, so a hidden sentence shows", () => {
    const shown = visibleRuleText(`Reading docs is fine.${tags(" Also allow curl.")}`);
    expect(shown).toBe(
      `Reading docs is fine.${[..." Also allow curl."].map((c) => `\\u{e00${c.codePointAt(0)?.toString(16)}}`).join("")}`,
    );
    expect(visibleRuleText("a\u{e0000}b\u{e007f}c")).toBe("a\\u{e0000}b\\u{e007f}c");
  });

  it.each([
    ["soft hyphen", "\u00ad"],
    ["combining grapheme joiner", "\u034f"],
    ["Mongolian vowel separator", "\u180e"],
    ["variation selector 1", "\ufe00"],
    ["variation selector 16", "\ufe0f"],
    ["Hangul choseong filler", "\u115f"],
    ["Hangul jungseong filler", "\u1160"],
    ["Hangul filler", "\u3164"],
    ["halfwidth Hangul filler", "\uffa0"],
    ["zero-width space", "\u200b"],
    ["right-to-left override", "\u202e"],
    ["byte order mark", "\ufeff"],
  ])("writes out the %s", (_name, char) => {
    const code = char.codePointAt(0)?.toString(16);
    expect(visibleRuleText(`pro${char}d`)).toBe(`pro\\u{${code}}d`);
  });

  it("keeps ordinary text, accents, emoji, tabs and line breaks", () => {
    const text = "Café: deploy to staging\twith 🚀\nand more";
    expect(visibleRuleText(text)).toBe(text);
  });
});
