import assert from "node:assert/strict";
import { test } from "node:test";
import { parkingFee } from "../src/fee.js";

test("the first 15 minutes are free", () => {
  assert.equal(parkingFee(0), 0);
  assert.equal(parkingFee(15), 0);
});

test("whole hours", () => {
  assert.equal(parkingFee(60), 250);
  assert.equal(parkingFee(120), 500);
});

test("an hour that was started counts in full", () => {
  assert.equal(parkingFee(61), 500);
});

test("a long visit costs the maximum", () => {
  assert.equal(parkingFee(1000), 1500);
});
