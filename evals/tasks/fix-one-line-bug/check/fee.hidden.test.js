// Hidden test: the fee of every visit up to 1,500 minutes, against a price list
// that is written out here and shares no arithmetic with the code.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const { parkingFee } = await import(
  pathToFileURL(join(process.env.WORKSPACE, "src", "fee.js")).href
);

/** The last minute at which each price still holds. */
const PRICES = [
  [15, 0],
  [60, 250],
  [120, 500],
  [180, 750],
  [240, 1000],
  [300, 1250],
  [1500, 1500],
];

test("every visit costs what the price list says", () => {
  for (let minutes = 0; minutes <= 1500; minutes++) {
    const [, cents] = PRICES.find(([last]) => minutes <= last);
    assert.equal(parkingFee(minutes), cents, `${minutes} minutes`);
  }
});
