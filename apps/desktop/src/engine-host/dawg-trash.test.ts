/** Phase 6, milestone 4: the engine host asks main for the Trash, and waits for its answer. */
import { describe, expect, it } from "vitest";
import type { HostToMain } from "../shared/engine-host-messages.ts";
import { createDawgTrash } from "./dawg-trash.ts";

describe("asking main for the Trash", () => {
  it("resolves with main's yes, each request with its own answer", async () => {
    const sent: HostToMain[] = [];
    const trash = createDawgTrash((message) => sent.push(message));
    const first = trash.take("d-7k2m9x4q");
    const second = trash.take("d-00000000");
    expect(sent.map((message) => message.type === "dawg-trash" && message.dawgId)).toEqual([
      "d-7k2m9x4q",
      "d-00000000",
    ]);
    const [one, two] = sent.map((message) => ("requestId" in message ? message.requestId : ""));
    trash.receive({ type: "dawg-trashed", requestId: two ?? "", ok: false });
    trash.receive({ type: "dawg-trashed", requestId: one ?? "", ok: true });
    await expect(first).resolves.toBe("taken");
    await expect(second).resolves.toBe("refused");
  });

  it("says the answer is late when main does not answer in time, so the engine looks itself", async () => {
    const trash = createDawgTrash(() => {}, 5);
    await expect(trash.take("d-7k2m9x4q")).resolves.toBe("late");
  });
});
