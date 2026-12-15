/**
 * Names that look alike (Phase 6, milestone 9, review): a dawg could suggest one whose name a
 * person would take for a teammate's, "Мoose" with a Cyrillic М, or "Moose" with a blank after it.
 * The card warns when a suggested name folds to the same as a dawg's the person has. Folding is
 * rough on purpose: it is a warning, never a refusal, and a false one costs a glance.
 */

/** Letters of other scripts that look like Latin ones, lower case. */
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
};

/** What a name looks like, roughly: what two names that a person would mix up share. */
export function foldedName(name: string): string {
  const plain = name
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\p{M}\p{White_Space}⠀\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, "");
  return [...plain]
    .map((c) => LIKE_LATIN[c] ?? c)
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
