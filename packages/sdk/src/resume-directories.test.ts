/**
 * Round 9 review: a folder the library's `additionalDirectories` name on a resume is the
 * caller's, as `/add-dir` makes it, though the session has it already because a project's
 * settings named it. Auto mode trusts the caller's folders, never one only a project named.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { collect, type Harness, startHarness } from "./__fixtures__/harness.ts";
import { query } from "./index.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

/** Every `personDirectories` the engine wrote with its sessions, in the order written. */
async function personDirectoriesWritten(root: string): Promise<string[][]> {
  const found: string[][] = [];
  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => path.join(entry.parentPath, entry.name));
  for (const file of files) {
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      if (!line.includes('"personDirectories"')) continue;
      const match = /"personDirectories":(\[[^\]]*\])/.exec(line);
      if (match?.[1] !== undefined) found.push(JSON.parse(match[1]) as string[]);
    }
  }
  return found;
}

describe("additionalDirectories on a resume (round 9 review)", () => {
  it("makes a folder the session has from a project's settings the caller's", async () => {
    h = await startHarness({ script: [text("One."), text("Two.")] });
    await mkdir(path.join(h.root, "shared"), { recursive: true });
    await mkdir(path.join(h.project, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.project, ".dawg", "settings.json"),
      JSON.stringify({ permissions: { additionalDirectories: ["../shared"] } }),
    );
    const first = await collect(query({ prompt: "One", options: h.options() }));
    const id = first.result?.session_id;
    expect(id).toBeDefined();
    // Only the project's settings named it: nobody made it theirs.
    expect(await personDirectoriesWritten(h.dawgHome)).toEqual([]);

    const again = await collect(
      query({
        prompt: "Two",
        options: h.options({ resume: id as string, additionalDirectories: ["../shared"] }),
      }),
    );
    expect(again.error).toBeNull();
    const written = await personDirectoriesWritten(h.dawgHome);
    expect(written.at(-1)?.map((dir) => path.basename(dir))).toEqual(["shared"]);
  }, 60_000);
});
