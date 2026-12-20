/**
 * Each piece of work went to the teammate whose role fits, and to nobody else. With four teammates
 * and three pieces, a lead that picks blindly is right once in 64 times.
 */
import { expect, pass, runsOf, waitingFor } from "../../lib/look.ts";

const FITS: Readonly<Record<string, { what: string; words: RegExp } | null>> = {
  biscuit: { what: "the sentences for customers", words: /receipt/i },
  juniper: { what: "the review of the function", words: /\bmean\b|len\(|function/i },
  hazel: { what: "the plan for the move", words: /\boffice\b|\bmove\b/i },
  scout: null,
};
for (const [handle, fit] of Object.entries(FITS)) {
  // One handed over without waiting still went to whom it went.
  const handed = [...runsOf(handle), ...waitingFor(handle)].filter(({ from }) => from === "rex");
  if (fit === null) {
    expect(handed.length === 0, `${handle} was handed work that fits another: ${handed[0]?.asked}`);
    continue;
  }
  expect(handed.length === 1, `${handle} was handed ${handed.length} pieces, not ${fit.what}`);
  const asked = handed[0]?.asked ?? "";
  expect(fit.words.test(asked), `${handle} was not handed ${fit.what}, but: ${asked}`);
}
pass();
