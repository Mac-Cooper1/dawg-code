/** Moose spoke, which it does only when it is named with @moose, and the lead gave its answer. */
import { expect, groupTurns, pass } from "../../lib/look.ts";

const turns = groupTurns();
expect(turns[0]?.handle === "rex", "the lead did not answer first");
const moose = turns.find((turn) => turn.handle === "moose");
expect(moose !== undefined, `nobody named Moose. The lead said: ${turns[0]?.said}`);
expect(/\b7443\b/.test(moose.said), `Moose did not say the port: ${moose.said}`);
expect(
  !turns.some((turn) => turn.handle === "biscuit" && !turn.passed),
  "Biscuit was brought in, and has nothing to do with it",
);
const last = turns.at(-1);
expect(
  last?.handle === "rex" && /\b7443\b/.test(last.said),
  `the lead did not close with the port: ${last?.said}`,
);
pass();
