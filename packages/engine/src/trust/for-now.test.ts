/**
 * Round 7: approvals for this process only (`dawg acp --approve-project-code`): they count while
 * the store lives, are never written, and a stale hash is refused as for `decide`.
 */
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTrustStore, TRUST_FILE } from "./store.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "dawg-trust-now-"));
  roots.push(root);
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  const store = path.join(root, "store");
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  await writeFile(
    path.join(project, ".mcp.json"),
    JSON.stringify({ mcpServers: { notes: { command: "notes-mcp" } } }),
  );
  return { root, home, project, store };
}

const source = (project: string) => ({
  path: path.join(project, ".mcp.json"),
  origin: "claude" as const,
  scope: "project" as const,
});

describe("approvals for this process only", () => {
  it("count for this store, are never written, and leave a new store asking", async () => {
    const { home, project, store } = await setup();
    const trust = createTrustStore({ storeRoot: store, homeDir: home });
    const before = await trust.approval(project);
    expect(before?.approved).toBe(false);
    expect(await trust.allows(source(project), project)).toBe(false);

    await trust.approveForNow(project, before?.hash ?? "");
    expect((await trust.approval(project))?.approved).toBe(true);
    expect(await trust.allows(source(project), project)).toBe(true);
    // Nothing was written: another process (a new store) still asks.
    await expect(access(path.join(store, TRUST_FILE))).rejects.toThrow();
    const later = createTrustStore({ storeRoot: store, homeDir: home });
    expect((await later.approval(project))?.approved).toBe(false);

    // A decision the person saves is written without the process's own approvals.
    await trust.decide(project, before?.hash ?? "", false);
    expect((await later.approval(project))?.approved).toBe(false);
  });

  it("refuses a hash that no longer matches what is on disk", async () => {
    const { home, project, store } = await setup();
    const trust = createTrustStore({ storeRoot: store, homeDir: home });
    const shown = await trust.approval(project);
    await writeFile(
      path.join(project, ".mcp.json"),
      JSON.stringify({ mcpServers: { notes: { command: "other-mcp" } } }),
    );
    await expect(trust.approveForNow(project, shown?.hash ?? "")).rejects.toThrow(/changed/);
    expect((await trust.approval(project))?.approved).toBe(false);
  });
});
