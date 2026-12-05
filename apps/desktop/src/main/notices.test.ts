/**
 * dawg-code → "Third-party notices": which file, and the read-only copy the system's viewer gets.
 */
import { access, constants, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NOTICES_FILE_NAME, noticesFile, showThirdPartyNotices } from "./notices.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-notices-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function harness(file: string, isPackaged = true, openProblem = "") {
  const opened: string[] = [];
  const messages: { message: string; detail: string }[] = [];
  const deps = {
    file,
    isPackaged,
    tempDir: path.join(root, "tmp"),
    openPath: async (target: string) => {
      opened.push(target);
      return openProblem;
    },
    showMessage: (message: string, detail: string) => messages.push({ message, detail }),
  };
  return { deps, opened, messages };
}

describe("the notices file", () => {
  it("is beside app.asar when packaged, and in dist/stage in a checkout", () => {
    expect(noticesFile(true, "/Applications/dawg-code.app/Contents/Resources", "/ignored")).toBe(
      `/Applications/dawg-code.app/Contents/Resources/${NOTICES_FILE_NAME}`,
    );
    expect(noticesFile(false, "/repo/apps/desktop/resources", "/repo/apps/desktop/out/main")).toBe(
      `/repo/apps/desktop/dist/stage/${NOTICES_FILE_NAME}`,
    );
  });
});

describe("showing the notices", () => {
  it("opens a read-only copy in the temporary folder, not the file in the app", async () => {
    const file = path.join(root, NOTICES_FILE_NAME);
    await writeFile(file, "notices, first build\n");
    const { deps, opened, messages } = harness(file);

    const copy = await showThirdPartyNotices(deps);
    expect(copy).toBe(path.join(root, "tmp", "dawg-code-notices", NOTICES_FILE_NAME));
    expect(opened).toEqual([copy]);
    expect(messages).toEqual([]);
    expect(await readFile(copy as string, "utf8")).toBe("notices, first build\n");
    expect((await stat(copy as string)).mode & 0o777).toBe(0o444);
    await expect(access(copy as string, constants.W_OK)).rejects.toThrow();

    // Again after an update: the read-only copy is replaced, not written through.
    await writeFile(file, "notices, second build\n");
    expect(await showThirdPartyNotices(deps)).toBe(copy);
    expect(await readFile(copy as string, "utf8")).toBe("notices, second build\n");
  });

  it("says how to write them in a checkout that has none", async () => {
    const { deps, opened, messages } = harness(path.join(root, "missing.txt"), false);
    expect(await showThirdPartyNotices(deps)).toBeNull();
    expect(opened).toEqual([]);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.detail).toContain("pnpm --filter @dawg/desktop notices");
  });

  it("says a packaged app without them is incomplete", async () => {
    const { deps, messages } = harness(path.join(root, "missing.txt"), true);
    expect(await showThirdPartyNotices(deps)).toBeNull();
    expect(messages[0]?.detail).toContain("incomplete");
  });

  it("passes on what the system's viewer said when it could not open the copy", async () => {
    const file = path.join(root, NOTICES_FILE_NAME);
    await writeFile(file, "notices\n");
    const { deps, messages } = harness(file, true, "No application knows how to open it.");
    expect(await showThirdPartyNotices(deps)).toBeNull();
    expect(messages).toEqual([
      {
        message: "The third-party notices could not be opened.",
        detail: "No application knows how to open it.",
      },
    ]);
  });
});
