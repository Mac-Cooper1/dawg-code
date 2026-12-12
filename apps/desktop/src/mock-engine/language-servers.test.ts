/**
 * Round 9 in the mock engine: gopher's gopls is approved but failed, `lsp.restart` starts it
 * again, and the engine's refusals come back as the real engine words them.
 */
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, HOME, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

const GOPHER = `${HOME}/code/gopher`;

describe("restarting a failed language server", () => {
  it("is failed with why, then running once restarted", async () => {
    h = harness();
    const peer = await h.connect();
    const before = await peer.request("project.inspect", { projectDir: GOPHER });
    expect(before.approval?.approved).toBe(true);
    const failed = before.items.find((i) => i.languageServer?.server === "gopls");
    expect(failed).toMatchObject({ status: "loaded", languageServer: { state: "failed" } });
    expect(failed?.notes[0]).toContain("Restart starts it again");
    expect(failed?.notes[0]).toContain("go.mod requires go >= 1.24");

    expect(await peer.request("lsp.restart", { projectDir: GOPHER, server: "gopls" })).toEqual({
      state: "running",
      failure: null,
    });
    const after = await peer.request("project.inspect", { projectDir: GOPHER });
    const running = after.items.find((i) => i.languageServer?.server === "gopls");
    expect(running?.languageServer?.state).toBe("running");
    expect(running?.notes.join(" ")).not.toContain("failed");
    await expect(
      peer.request("lsp.restart", { projectDir: GOPHER, server: "gopls" }),
    ).rejects.toThrow(/has not failed/);
  });

  it("refuses a server it does not know, and one waiting for approval", async () => {
    h = harness();
    const peer = await h.connect();
    await expect(
      peer.request("lsp.restart", { projectDir: GOPHER, server: "clangd" }),
    ).rejects.toThrow(/No language server named clangd/);
    const report = await peer.request("project.inspect", { projectDir: GOPHER });
    await peer.request("project.trust", {
      projectDir: GOPHER,
      hash: report.approval?.hash ?? "",
      approved: false,
    });
    await expect(
      peer.request("lsp.restart", { projectDir: GOPHER, server: "gopls" }),
    ).rejects.toThrow(/waits for your approval/);
  });
});
