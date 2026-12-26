import assert from "node:assert/strict";
import { test } from "node:test";
import { groupFits, groupsInAnEvening } from "../src/groups.js";

test("a family of five can book", () => {
  assert.equal(groupFits(5), true);
});

test("one person or a whole coach cannot", () => {
  assert.equal(groupFits(1), false);
  assert.equal(groupFits(50), false);
});

test("six groups fit in an evening", () => {
  assert.equal(groupsInAnEvening(), 6);
});
