/**
 * Names that look alike (Phase 6, milestone 9, review): a dawg could suggest one whose name a
 * person would take for a teammate's, "Мoose" with a Cyrillic М, or "Moose" with a blank after it.
 * The card warns when a suggested name folds to the same as a dawg's the person has. Folding is
 * rough on purpose: it is a warning, never a refusal, and a false one costs a glance.
 *
 * The table below is a hand-kept list of the common letters that look Latin, chosen by eye. It is
 * not Unicode's confusables data (UTS #39), whose licence is not one this project takes.
 */

/**
 * Letters that look like Latin ones, and what they look like, in lower case. A letter is looked
 * up as it is, then in lower case, then in upper case (Cherokee's capitals lower to letters of
 * their own), so each needs one entry.
 */
const LIKE_LATIN: Readonly<Record<string, string>> = {
  // Cyrillic.
  а: "a",
  в: "b",
  е: "e",
  ё: "e",
  к: "k",
  м: "m",
  н: "h",
  о: "o",
  р: "p",
  с: "c",
  т: "t",
  у: "y",
  х: "x",
  ѕ: "s",
  і: "i",
  ї: "i",
  ј: "j",
  ԁ: "d",
  һ: "h",
  ԛ: "q",
  ԝ: "w",
  ӏ: "l",
  // Greek.
  α: "a",
  β: "b",
  ε: "e",
  ζ: "z",
  η: "n",
  ι: "i",
  κ: "k",
  μ: "u",
  ν: "v",
  ο: "o",
  ρ: "p",
  τ: "t",
  υ: "u",
  χ: "x",
  // Greek capitals, looked up before their small letters, which look otherwise.
  Α: "a",
  Β: "b",
  Ε: "e",
  Ζ: "z",
  Η: "h",
  Ι: "i",
  Κ: "k",
  Μ: "m",
  Ν: "n",
  Ο: "o",
  Ρ: "p",
  Τ: "t",
  Υ: "y",
  Χ: "x",
  // Cyrillic, more.
  ү: "y",
  // Armenian, small letters (capitals lower to them).
  օ: "o",
  ո: "n",
  ս: "u",
  հ: "h",
  ց: "g",
  զ: "q",
  լ: "l",
  // Latin small capitals, U+1D00 to U+1D2B, and one beyond.
  ᴀ: "a",
  ᴃ: "b",
  ᴄ: "c",
  ᴅ: "d",
  ᴆ: "d",
  ᴇ: "e",
  ᴉ: "i",
  ᴊ: "j",
  ᴋ: "k",
  ᴌ: "l",
  ᴍ: "m",
  ᴎ: "n",
  ᴏ: "o",
  ᴐ: "o",
  ᴑ: "o",
  ᴒ: "o",
  ᴓ: "o",
  ᴖ: "o",
  ᴗ: "o",
  ᴘ: "p",
  ᴙ: "r",
  ᴚ: "r",
  ᴛ: "t",
  ᴜ: "u",
  ᴝ: "u",
  ᴞ: "u",
  ᴟ: "m",
  ᴠ: "v",
  ᴡ: "w",
  ᴢ: "z",
  ᴦ: "r",
  ᴨ: "n",
  ᴩ: "p",
  ꜱ: "s",
  // Cherokee, by its capitals.
  Ꭰ: "d",
  Ꭱ: "r",
  Ꭲ: "t",
  Ꭵ: "i",
  Ꭹ: "y",
  Ꭺ: "a",
  Ꭻ: "j",
  Ꭼ: "e",
  Ꮃ: "w",
  Ꮇ: "m",
  Ꮋ: "h",
  Ꮍ: "y",
  Ꮐ: "g",
  Ꮒ: "h",
  Ꮓ: "z",
  Ꮢ: "r",
  Ꮤ: "w",
  Ꮥ: "s",
  Ꮩ: "v",
  Ꮪ: "s",
  Ꮮ: "l",
  Ꮯ: "c",
  Ꮲ: "p",
  Ꮶ: "k",
  Ꮷ: "d",
  Ᏼ: "b",
  // IPA letters that look Latin.
  ɑ: "a",
  ʙ: "b",
  ɖ: "d",
  ɛ: "e",
  ɡ: "g",
  ɢ: "g",
  ʜ: "h",
  ɦ: "h",
  ɩ: "i",
  ɪ: "i",
  ʝ: "j",
  ʟ: "l",
  ɭ: "l",
  ɱ: "m",
  ɴ: "n",
  ɲ: "n",
  ɳ: "n",
  ʀ: "r",
  ɽ: "r",
  ʂ: "s",
  ʈ: "t",
  ʊ: "u",
  ʋ: "v",
  ʏ: "y",
  ʐ: "z",
};

/** What a name looks like, roughly: what two names that a person would mix up share. */
export function foldedName(name: string): string {
  const plain = name
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/[\p{M}\p{White_Space}⠀\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, "");
  return [...plain]
    .map((c) => {
      const lower = c.toLowerCase();
      return LIKE_LATIN[c] ?? LIKE_LATIN[lower] ?? LIKE_LATIN[c.toUpperCase()] ?? lower;
    })
    .join("")
    .replace(/rn/g, "m")
    .replace(/[1il|]/g, "l")
    .replace(/0/g, "o");
}

/** The name of a dawg the person has that `name` looks like, or is; or null. */
export function lookalikeOf(name: string, names: readonly string[]): string | null {
  const folded = foldedName(name);
  if (folded === "") return null;
  return names.find((other) => foldedName(other) === folded) ?? null;
}
