/**
 * Phase 6, milestone 14 (review): a turn's own priority on the requests of a foreground session,
 * for a dawg's turn that a teammate's report woke: background work on the model.
 */
import { describe, expect, it } from "vitest";
import type { ModelClient, ModelRequest, RequestPriority } from "../contracts/model.ts";
import { withTurnPriority } from "./background.ts";

function recording(): { client: ModelClient; sent: ModelRequest[] } {
  const sent: ModelRequest[] = [];
  const client = {
    endpoint: {} as ModelClient["endpoint"],
    stream(request: ModelRequest) {
      sent.push(request);
      return (async function* () {})();
    },
    countTokens: async () => 0,
  } as unknown as ModelClient;
  return { client, sent };
}

describe("a turn's own priority", () => {
  it("goes on each request while the turn has one, and none is added otherwise", () => {
    const { client, sent } = recording();
    let turn: RequestPriority | null = null;
    const turned = withTurnPriority(client, () => turn);
    const request = { messages: [] } as unknown as ModelRequest;
    turned.stream(request);
    turn = "background";
    turned.stream(request);
    turn = null;
    turned.stream(request);
    expect(sent.map((r) => r.priority)).toEqual([undefined, "background", undefined]);
  });
});
