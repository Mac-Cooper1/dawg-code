import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { missingFileMessage } from "./messages.ts";
import { resolveToolPath } from "./paths.ts";

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** `<temporary>/<unique>/code/app` with the same file name in three folders. */
async function project(): Promise<{ cwd: string; unique: string }> {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-missing-")));
  made.push(top);
  const cwd = path.join(top, "code", "app");
  for (const folder of ["a", "pkg", "pkg/deep"]) {
    await mkdir(path.join(cwd, folder), { recursive: true });
    await writeFile(path.join(cwd, folder, "__init__.py"), "");
  }
  return { cwd, unique: path.basename(top) };
}

/** The suggestions of the message for `input`, in order, with the working directory cut off. */
async function suggestions(input: string, cwd: string, added: string[] = []): Promise<string[]> {
  const message = await missingFileMessage(resolveToolPath(input, cwd), input, [cwd, ...added]);
  return message
    .split("\n")
    .slice(1)
    .filter((line) => line.startsWith("  ") || line.startsWith("Did you mean /"))
    .map((line) =>
      line
        .replace(/^Did you mean /, "")
        .replace(/\?$/, "")
        .trim(),
    )
    .map((line) => path.relative(cwd, line));
}

describe("what a missing file's message offers", () => {
  it("puts the file in the working directory first when the path repeats its end", async () => {
    const { cwd } = await project();
    // Before, the same name in other folders came in the order of a search: a/ first.
    expect(await suggestions("code/app/pkg/__init__.py", cwd)).toEqual([
      "pkg/__init__.py",
      "a/__init__.py",
      "pkg/deep/__init__.py",
    ]);
    expect(await suggestions("app/pkg/deep/__init__.py", cwd)).toEqual([
      "pkg/deep/__init__.py",
      "a/__init__.py",
      "pkg/__init__.py",
    ]);
  });

  it("does the same for the absolute form, with the start of the path left off", async () => {
    const { cwd, unique } = await project();
    expect(await suggestions(`/${unique}/code/app/pkg/__init__.py`, cwd)).toEqual([
      "pkg/__init__.py",
      "a/__init__.py",
      "pkg/deep/__init__.py",
    ]);
    expect((await suggestions("/app/pkg/__init__.py", cwd))[0]).toBe("pkg/__init__.py");
  });

  it("offers the longest ending of the path that is a file, whatever comes before it", async () => {
    const { cwd } = await project();
    // A folder the model made up for the project, at the root and in a relative path.
    expect((await suggestions("/dawg-no-such-root/pkg/deep/__init__.py", cwd))[0]).toBe(
      "pkg/deep/__init__.py",
    );
    expect((await suggestions("project/src/pkg/__init__.py", cwd))[0]).toBe("pkg/__init__.py");
    // The longest ending only: pkg/deep/__init__.py, not also deep/… or the bare name's order.
    expect(await suggestions("x/y/pkg/deep/__init__.py", cwd)).toEqual([
      "pkg/deep/__init__.py",
      "a/__init__.py",
      "pkg/__init__.py",
    ]);
  });

  it("looks in an added working directory too", async () => {
    const { cwd } = await project();
    const top = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-missing-")));
    made.push(top);
    const added = path.join(top, "shared", "lib");
    await mkdir(path.join(added, "util"), { recursive: true });
    await writeFile(path.join(added, "util", "text.py"), "");
    const message = await missingFileMessage(
      resolveToolPath("shared/lib/util/text.py", cwd),
      "shared/lib/util/text.py",
      [cwd, added],
    );
    expect(message).toContain(`Did you mean ${added}/util/text.py?`);
  });

  it("keeps to what it said before for a path that climbs, and for a plain typing slip", async () => {
    const { cwd } = await project();
    // No guess for a path that climbs: the same name, in the order of the search.
    expect(await suggestions("../other/pkg/__init__.py", cwd)).toEqual([
      "a/__init__.py",
      "pkg/__init__.py",
      "pkg/deep/__init__.py",
    ]);
    expect(await suggestions("pkg/__init__.pyy", cwd)).toEqual(["pkg/__init__.py"]);
    const none = await missingFileMessage(path.join(cwd, "nothing.md"), "nothing.md", [cwd]);
    expect(none).toBe(
      `File does not exist: ${cwd}/nothing.md\nNo similarly named file was found nearby. Use Glob to search for it.`,
    );
  });
});
