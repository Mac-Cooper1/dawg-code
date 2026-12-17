import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRevealDawgHome } from "./dawg-home.ts";

let root: string;
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function setUp(env: Record<string, string | undefined> = {}) {
  root = await mkdtemp(path.join(tmpdir(), "dawg-home-"));
  const opened: string[] = [];
  const logs: string[] = [];
  const reveal = createRevealDawgHome({
    dataRoot: root,
    env,
    openPath: async (folder) => {
      opened.push(folder);
      return "";
    },
    log: (message) => logs.push(message),
  });
  return { reveal, opened, logs };
}

describe("Reveal in Finder for a dawg's home", () => {
  it("opens the home main works out from the dawg's id", async () => {
    const { reveal, opened } = await setUp();
    await mkdir(path.join(root, "dawgs", "d-7k2m9x4q", "home"), { recursive: true });
    await reveal("d-7k2m9x4q");
    expect(opened).toEqual([path.join(root, "dawgs", "d-7k2m9x4q", "home")]);
  });

  it("opens nothing for a path, a home that is not there, or one that became a link", async () => {
    const { reveal, opened } = await setUp();
    await expect(reveal("../../Users/me")).rejects.toThrow(/no such dawg/);
    await expect(reveal("d-00000000")).rejects.toThrow(/not there yet/);
    await mkdir(path.join(root, "dawgs", "d-11111111"), { recursive: true });
    await symlink(tmpdir(), path.join(root, "dawgs", "d-11111111", "home"));
    await expect(reveal("d-11111111")).rejects.toThrow(/not there yet/);
    expect(opened).toEqual([]);
  });

  it("never opens Finder in a test", async () => {
    const { reveal, opened, logs } = await setUp({ DAWG_TEST_SERVER_URL: "http://127.0.0.1:1" });
    await mkdir(path.join(root, "dawgs", "d-7k2m9x4q", "home"), { recursive: true });
    await reveal("d-7k2m9x4q");
    expect(opened).toEqual([]);
    expect(logs[0]).toMatch(/Would show/);
  });
});
