/**
 * A NotebookEdit call is an edit like any other on a whole engine: the notebook is saved in the
 * prompt's checkpoint before it changes, and rewinding puts it back byte for byte.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "../../runtime/__fixtures__/harness.ts";
import { rewindSession } from "../../runtime/rewind.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const NOTEBOOK = `${JSON.stringify(
  {
    cells: [{ cell_type: "markdown", id: "intro", metadata: {}, source: ["# Before"] }],
    metadata: {},
    nbformat: 4,
    nbformat_minor: 5,
  },
  null,
  1,
)}\n`;

describe("rewinding a notebook edit", () => {
  it("is checkpointed and restored", async () => {
    h = await startHarness({
      files: { "nb.ipynb": NOTEBOOK },
      script: [
        toolCall("Read", { file_path: "nb.ipynb" }),
        toolCall("NotebookEdit", {
          notebook_path: "nb.ipynb",
          cell_id: "intro",
          new_source: "# After",
        }),
        text("Changed the title."),
      ],
    });
    const harness = h;
    const session = await harness.engine.createSession({
      cwd: harness.project,
      mode: "acceptEdits",
    });
    await session.run({ content: [{ type: "text", text: "Retitle the notebook" }] });
    const file = path.join(harness.project, "nb.ipynb");
    expect(JSON.parse(await readFile(file, "utf8")).cells[0].source).toEqual(["# After"]);

    const { checkpoints } = await session.checkpoints();
    expect(checkpoints[0]?.files).toEqual([{ path: file, change: "modified", agents: [] }]);
    const outcome = await rewindSession(harness.engine, session, {
      checkpointId: checkpoints[0]?.id as string,
      action: "both",
      overwrite: false,
      instructions: null,
    });
    expect(outcome.outcome).toBe("done");
    expect(await readFile(file, "utf8")).toBe(NOTEBOOK);
    await outcome.session?.close();
  });
});
