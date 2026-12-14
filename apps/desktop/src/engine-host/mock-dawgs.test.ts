/**
 * Phase 6, milestone 1: the mock engine's starting roles are the engine's. Compared here, where the
 * engine can be read; the mock itself runs in a browser tab too. Its instructions are shorter, and
 * stand in for the engine's.
 */
import { STARTING_ROLES } from "@dawg/engine";
import { expect, it } from "vitest";
import { MOCK_STARTING_ROLES } from "../mock-engine/dawgs.ts";

it("the mock engine has the engine's starting roles", () => {
  const facts = (roles: typeof STARTING_ROLES) =>
    roles.map(({ instructions, ...role }) => {
      expect(instructions).not.toBe("");
      return role;
    });
  expect(facts(MOCK_STARTING_ROLES)).toEqual(facts(STARTING_ROLES));
});
