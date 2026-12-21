/**
 * Phase 6, milestone 14 (review): a session made with an id chosen beforehand, for a run whose row
 * names its session before it starts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TempStore, tempStore } from "./__fixtures__/script.ts";
import { newSessionId } from "./paths.ts";

let t: TempStore;
beforeEach(async () => {
  t = await tempStore();
});
afterEach(async () => {
  await t.cleanup();
});

describe("a session's id chosen beforehand", () => {
  it("is the session's, once; another of that shape is refused, and a taken one fails", async () => {
    const id = newSessionId();
    const writer = await t.store.create({ cwd: t.project, id });
    expect(writer.sessionId).toBe(id);
    await writer.close();
    await expect(t.store.create({ cwd: t.project, id })).rejects.toThrow();
    await expect(t.store.create({ cwd: t.project, id: "../outside" })).rejects.toThrow(
      "That is not a session's id.",
    );
    const listed = await t.store.list(t.project);
    expect(listed.map((summary) => summary.id)).toEqual([id]);
  });
});
