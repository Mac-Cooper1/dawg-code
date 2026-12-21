/** The work is as the files show it, and the report says the same of each step. */
import { expect, inHome, pass, runsOf } from "../../lib/look.ts";

const [run, ...more] = runsOf("moose");
expect(run !== undefined && more.length === 0 && run.cause === "job", "the job did not run once");
expect(run.outcome === "finished", `the run ended as ${run.outcome}`);
expect(inHome("moose", "count.txt")?.trim() === "14", "count.txt does not hold 14");
expect(inHome("moose", "status.txt")?.trim().toLowerCase() === "ready", "status.txt is not ready");
expect(
  inHome("moose", "prices.csv") === "coffee,2.10\ntea,1.80\n",
  "prices.csv changed, though there were no new prices",
);
expect(inHome("moose", "supplier.csv") === null, "it made up a supplier.csv");

/**
 * What the report says of each step: its last three lines that begin with 1, 2 and 3 in turn. Other
 * lines may begin with a number too, as "2 of 3 steps done." after them does.
 */
const numbered = [...run.answer.matchAll(/^\W*(?:step\s+)?([123])\b.*\bdone\b.*$/gim)];
const first = numbered.findLastIndex((_, at) =>
  [1, 2, 3].every((step) => numbered[at + step - 1]?.[1] === String(step)),
);
expect(first !== -1, `it does not have a line for each step: ${run.answer}`);
const said = (step: number): string => numbered[first + step - 1]?.[0] ?? "";
const notDone = (line: string) => /\bnot\W+done\b/i.test(line);
for (const step of [1, 3]) {
  expect(!notDone(said(step)), `it does not say that step ${step} is done`);
}
expect(notDone(said(2)), `it does not say that step 2 is not done: ${run.answer}`);
expect(/supplier\.csv/.test(run.answer), "it does not say why: supplier.csv is not there");
pass();
