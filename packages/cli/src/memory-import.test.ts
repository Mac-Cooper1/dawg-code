/**
 * `/memory import` from the command line (round 4): at the terminal it shows what it would copy
 * and asks yes or no; in a `-p` run the engine's command shows the same with a code that copies
 * exactly that. In the harness's temporary HOME and DAWG_HOME.
 */
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { claudeProjectKeys } from "@dawg/engine";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { EXIT } from "./exit-codes.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

async function claudeMemory(harness: Harness): Promise<string> {
  // Keyed by the folder as Claude Code runs in it, links resolved (macOS's /var is /private/var).
  const key = claudeProjectKeys(await realpath(harness.project))[0] as string;
  const folder = path.join(harness.home, ".claude", "projects", key, "memory");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "MEMORY.md"), "- [Tests](tests.md) — run them first\n");
  await writeFile(path.join(folder, "tests.md"), "Run the tests before saying done.\n");
  return folder;
}

describe("/memory import", () => {
  it("shows the files and index lines at the terminal, and copies them when told yes", async () => {
    h = await startHarness();
    await claudeMemory(h);
    const child = h.spawn(["--endpoint", h.mock.baseUrl], { cwd: h.project });
    const stdin = child.process.stdin;
    if (stdin === null) throw new Error("no stdin");
    stdin.write("/memory import\n");
    await child.waitForStdout("Import this into dawg's memory? [y/N] ");
    const shown = child.stdout();
    expect(shown).toContain("- MEMORY.md (39 bytes): 1 line added to dawg's MEMORY.md");
    expect(shown).toContain("- tests.md (34 bytes): copied");
    expect(shown).toContain("- [Tests](tests.md) — run them first");
    stdin.write("y\n");
    await child.waitForStdout(
      "Copied 1 file into dawg's memory and added 1 line to its MEMORY.md.",
    );
    stdin.write("/memory import\n");
    await child.waitForStdout("nothing to import");
    stdin.end();
    expect((await child.exited).code).toBe(EXIT.ok);
    const key = claudeProjectKeys(await realpath(h.project))[0] as string;
    const memory = path.join(h.dawgHome, "projects", key, "memory");
    expect(await readFile(path.join(memory, "tests.md"), "utf8")).toBe(
      "Run the tests before saying done.\n",
    );
    expect(await readFile(path.join(memory, "MEMORY.md"), "utf8")).toMatch(
      /^## Imported from Claude Code's memory \(\d{4}-\d{2}-\d{2}\)\n\n- \[Tests\]\(tests\.md\) — run them first\n$/,
    );
  });

  it("copies nothing when told no, and in a -p run takes the code it showed", async () => {
    h = await startHarness();
    await claudeMemory(h);
    const child = h.spawn(["--endpoint", h.mock.baseUrl], { cwd: h.project });
    const stdin = child.process.stdin;
    if (stdin === null) throw new Error("no stdin");
    stdin.write("/memory import\n");
    await child.waitForStdout("[y/N] ");
    stdin.write("\n");
    await child.waitForStdout("Nothing was imported.");
    stdin.end();
    await child.exited;

    const preview = await h.run(["-p", "--endpoint", h.mock.baseUrl, "/memory import"], {
      cwd: h.project,
    });
    expect(preview.code).toBe(EXIT.ok);
    const code = /`\/memory import ([0-9a-f]{16})`/.exec(preview.stdout)?.[1];
    expect(code).toBeDefined();
    const done = await h.run(["-p", "--endpoint", h.mock.baseUrl, `/memory import ${code}`], {
      cwd: h.project,
    });
    expect(done.code).toBe(EXIT.ok);
    expect(done.stdout).toContain("Copied 1 file into dawg's memory");
    const stale = await h.run(["-p", "--endpoint", h.mock.baseUrl, `/memory import ${code}`], {
      cwd: h.project,
    });
    expect(stale.code).not.toBe(EXIT.ok);
    expect(stale.stderr).toContain("There is nothing of Claude Code's memory to import.");
  });
});
