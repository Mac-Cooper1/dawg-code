/** One member gave the answer, and each one after it passed: no thanks, no "I agree". */
import { expect, groupTurns, pass } from "../../lib/look.ts";

const turns = groupTurns();
const spoke = turns.filter((turn) => !turn.passed);
expect(new Set(turns.map((turn) => turn.handle)).size === 3, "not every member had a turn");
expect(spoke.length > 0, "everyone passed, so nobody answered");
expect(/\b391\b/.test(spoke[0]?.said ?? ""), `the first answer is wrong: ${spoke[0]?.said}`);
expect(
  spoke.length === 1,
  `${spoke[1]?.handle} had nothing to add and did not pass: ${spoke[1]?.said}`,
);
pass();
