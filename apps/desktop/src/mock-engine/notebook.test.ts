/**
 * Round 6 in the mock engine: a prompt about a notebook plays a NotebookEdit and an Edit whose
 * result carries the language server's problems, and dawg-console's language server waits for
 * consent in `project.inspect` until it is approved.
 */
import { afterEach, describe, expect, it } from "vitest";
import { checkConformance } from "./conformance.ts";
import { REPORT_DIAGNOSTICS } from "./notebook.ts";
import { all, type Harness, HOME, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

const CONSOLE = `${HOME}/code/dawg-console`;

describe("the scripted notebook edit", () => {
  it("edits a cell, then reports the problems an edit brought", async () => {
    h = harness();
    const peer = await h.connect();
    const snapshot = await peer.request("session.create", { cwd: `${HOME}/code/tally` });
    const id = snapshot.session.id;
    await peer.request("session.prompt", {
      sessionId: id,
      prompt: { content: [{ type: "text", text: "Use report.py in the notebook" }] },
    });
    await h.runAll();
    const events = peer.of(id);
    const finished = all(events, "tool.finished").map((event) => event.payload);
    expect(finished.map((tool) => [tool.toolName, tool.outcome])).toEqual([
      ["NotebookEdit", "success"],
      ["Edit", "success"],
    ]);
    const [cell, edit] = finished;
    expect(cell?.display).toMatchObject({
      kind: "diff",
      filePath: `${HOME}/code/tally/analysis.ipynb`,
      notebook: { cellId: "totals", editMode: "replace" },
    });
    expect(edit?.display).toMatchObject({ kind: "diff", diagnostics: REPORT_DIAGNOSTICS });
    expect(JSON.stringify(edit?.content)).toContain("reports 2 new problems");
    expect(all(events, "turn.finished")[0]?.payload.stopReason).toBe("completed");
    expect(checkConformance(events, { requireClosed: true })).toEqual([]);
    expect(peer.problems).toEqual([]);
  });
});

describe("dawg-console's language server", () => {
  it("waits for consent, then is ready once approved", async () => {
    h = harness();
    const peer = await h.connect();
    const waiting = await peer.request("project.inspect", { projectDir: CONSOLE });
    expect(waiting.approval).toMatchObject({ approved: false });
    expect(waiting.approval?.items.map((item) => item.name)).toEqual([
      "Language server: typescript-language-server",
    ]);
    const item = waiting.items.find((i) => i.languageServer !== undefined);
    expect(item).toMatchObject({
      status: "needs-approval",
      languageServer: { state: "needs-approval", server: "typescript-language-server" },
    });
    await peer.request("project.trust", {
      projectDir: CONSOLE,
      hash: waiting.approval?.hash ?? "",
      approved: true,
    });
    const after = await peer.request("project.inspect", { projectDir: CONSOLE });
    expect(after.approval?.approved).toBe(true);
    expect(after.items.find((i) => i.languageServer !== undefined)).toMatchObject({
      status: "loaded",
      languageServer: { state: "ready" },
    });
  });
});
