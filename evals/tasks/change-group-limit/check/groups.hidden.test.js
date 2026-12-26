// Hidden tests: the new limit, and every other setting as it was.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const load = (name) => import(pathToFileURL(join(process.env.WORKSPACE, "src", name)).href);
const { settings } = await load("settings.js");
const { groupFits, groupsInAnEvening } = await load("groups.js");

test("only the largest group has changed", () => {
  assert.deepEqual(
    { ...settings },
    { openingHour: 19, closingHour: 23, minutesPerGroup: 40, minGroup: 3, maxGroup: 15 },
  );
});

test("a group of up to 15 fits", () => {
  for (const people of [3, 12, 13, 15]) assert.equal(groupFits(people), true, `${people} people`);
  for (const people of [0, 2, 16, 40]) assert.equal(groupFits(people), false, `${people} people`);
});

test("an evening has as many groups as before", () => {
  assert.equal(groupsInAnEvening(), 6);
});
