import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  newFileRefusal,
  newFolderNote,
  searchPathHint,
  shortenedFolder,
  shortenedFolderSlip,
} from "./shortened-folder.ts";

describe("shortenedFolder", () => {
  const cwd = "/Users/kim/code/app";

  it.each([
    [
      "code/app/src/main.ts",
      {
        form: "relative",
        count: 2,
        startsIn: "/Users/kim/code/app/code/app",
        rest: ["src", "main.ts"],
        meant: "/Users/kim/code/app/src/main.ts",
      },
    ],
    [
      "app/src/main.ts",
      {
        form: "relative",
        count: 1,
        startsIn: "/Users/kim/code/app/app",
        rest: ["src", "main.ts"],
        meant: "/Users/kim/code/app/src/main.ts",
      },
    ],
    // Only the first "/" left off.
    [
      "Users/kim/code/app/src/main.ts",
      {
        form: "relative",
        count: 4,
        startsIn: "/Users/kim/code/app/Users/kim/code/app",
        rest: ["src", "main.ts"],
        meant: "/Users/kim/code/app/src/main.ts",
      },
    ],
    [
      "/app/src/main.ts",
      {
        form: "absolute",
        count: 1,
        startsIn: "/app",
        rest: ["src", "main.ts"],
        meant: "/Users/kim/code/app/src/main.ts",
      },
    ],
    [
      "/code/app/README.md",
      {
        form: "absolute",
        count: 2,
        startsIn: "/code/app",
        rest: ["README.md"],
        meant: "/Users/kim/code/app/README.md",
      },
    ],
    // The path is the end and nothing more: the working directory itself.
    [
      "code/app",
      {
        form: "relative",
        count: 2,
        startsIn: "/Users/kim/code/app/code/app",
        rest: [],
        meant: "/Users/kim/code/app",
      },
    ],
    ["/app/", { form: "absolute", count: 1, startsIn: "/app", rest: [], meant: cwd }],
  ])("reads %j as the working directory's end and a path inside it", (input, expected) => {
    expect(shortenedFolder(input, cwd)).toEqual({ ...expected, workingDirectory: cwd });
  });

  it("looks past wrappers, a leading ./ and doubled slashes", () => {
    const plain = shortenedFolder("code/app/src/main.ts", cwd);
    expect(shortenedFolder("./code/app//src/main.ts", cwd)).toEqual(plain);
    expect(shortenedFolder(' "code/app/src/main.ts" ', cwd)).toEqual(plain);
    expect(shortenedFolder("`code/app/src/main.ts`", cwd)).toEqual(plain);
  });

  it.each([
    ["src/main.ts"],
    ["apps/src/main.ts"],
    // Folders of the working directory's path, but not its end.
    ["kim/code/src/main.ts"],
    ["Users/kim/src/main.ts"],
    // Inside the working directory already.
    ["/Users/kim/code/app/src/main.ts"],
    ["/Users/kim/code/app"],
    ["/etc/hosts"],
    // Paths that climb are not guessed at.
    ["../app/src/main.ts"],
    ["code/app/../main.ts"],
    [""],
    ["."],
    ["/"],
  ])("finds nothing in %j", (input) => {
    expect(shortenedFolder(input, cwd)).toBeNull();
  });

  it("leaves a path inside an added working directory alone", () => {
    expect(shortenedFolder("/srv/code/app/a.ts", cwd, [cwd, "/srv/code/app"])).toBeNull();
  });

  it("knows the end of an added working directory, and where a relative path starts", () => {
    expect(shortenedFolder("shared/lib/a.ts", cwd, [cwd, "/srv/shared/lib"])).toEqual({
      form: "relative",
      workingDirectory: "/srv/shared/lib",
      count: 2,
      startsIn: "/Users/kim/code/app/shared/lib",
      rest: ["a.ts"],
      meant: "/srv/shared/lib/a.ts",
    });
    expect(shortenedFolder("/lib/a.ts", cwd, [cwd, "/srv/shared/lib"])).toMatchObject({
      form: "absolute",
      workingDirectory: "/srv/shared/lib",
      startsIn: "/lib",
      meant: "/srv/shared/lib/a.ts",
    });
  });

  it("takes the longest end, and the working directory before an added one", () => {
    // Both end in "app"; only the added one ends in "kit/app".
    expect(shortenedFolder("kit/app/a.ts", cwd, [cwd, "/srv/kit/app"])).toMatchObject({
      workingDirectory: "/srv/kit/app",
      count: 2,
    });
    expect(shortenedFolder("app/a.ts", cwd, ["/srv/kit/app", cwd])).toMatchObject({
      workingDirectory: cwd,
      count: 1,
    });
  });

  it("reads ~ as the home directory before looking", () => {
    // ~/code/app/x is inside the working directory, so there is nothing to find.
    expect(shortenedFolder("~/code/app/x.ts", cwd, [cwd], "/Users/kim")).toBeNull();
    expect(shortenedFolder("~/app/x.ts", cwd, [cwd], "/Users/kim")).toBeNull();
  });
});

describe("a shortened working directory on disk", () => {
  const made: string[] = [];
  afterEach(async () => {
    for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  /** `<temporary>/<unique>/code/app`, with src/ and pkg/ in it. */
  async function project(): Promise<{ cwd: string; unique: string; folders: Folders }> {
    const top = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-short-")));
    made.push(top);
    const cwd = path.join(top, "code", "app");
    await mkdir(path.join(cwd, "src"), { recursive: true });
    await mkdir(path.join(cwd, "pkg"));
    await writeFile(path.join(cwd, "src", "main.ts"), "export {};\n");
    return {
      cwd,
      unique: path.basename(top),
      folders: { cwd, workingDirectories: [cwd] },
    };
  }
  interface Folders {
    cwd: string;
    workingDirectories: string[];
  }

  it("is a slip while the folder the path starts in is not there", async () => {
    const { cwd, folders } = await project();
    expect(await shortenedFolderSlip("code/app/src/new.ts", folders)).toMatchObject({
      form: "relative",
      startsIn: path.join(cwd, "code", "app"),
      meant: path.join(cwd, "src", "new.ts"),
    });
    await mkdir(path.join(cwd, "code", "app"), { recursive: true });
    expect(await shortenedFolderSlip("code/app/src/new.ts", folders)).toBeNull();
  });

  it("is a slip for an absolute path whose first folder does not exist", async () => {
    const { cwd, unique, folders } = await project();
    expect(await shortenedFolderSlip(`/${unique}/code/app/src/new.ts`, folders)).toMatchObject({
      form: "absolute",
      count: 3,
      startsIn: `/${unique}/code/app`,
      meant: path.join(cwd, "src", "new.ts"),
    });
  });

  it("is no slip for an absolute path into a folder that exists", async () => {
    // /tmp is there on every machine the tests run on; the working directory ends in "tmp".
    const top = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-short-")));
    made.push(top);
    const cwd = path.join(top, "tmp");
    await mkdir(cwd);
    const folders = { cwd, workingDirectories: [cwd] };
    expect(shortenedFolder("/tmp/notes.txt", cwd)).not.toBeNull();
    expect(await shortenedFolderSlip("/tmp/notes.txt", folders)).toBeNull();
  });

  describe("newFileRefusal", () => {
    it("refuses a relative path that repeats two folders or more, and names the path meant", async () => {
      const { cwd, folders } = await project();
      expect(await newFileRefusal("code/app/src/new.ts", folders)).toBe(
        [
          'Nothing was written. "code/app/src/new.ts" begins with the end of the working directory\'s own path, and a relative path already starts in the working directory, so it names folders that do not exist.',
          `Did you mean ${cwd}/src/new.ts?`,
          "To create those folders after all, give the full absolute path.",
        ].join("\n"),
      );
      // A new file at the top of the working directory, and one in a folder that is new too.
      expect(await newFileRefusal("code/app/notes.txt", folders)).toContain(
        `Did you mean ${cwd}/notes.txt?`,
      );
      expect(await newFileRefusal("code/app/fresh/a.ts", folders)).toContain(
        `Did you mean ${cwd}/fresh/a.ts?`,
      );
    });

    it("spells out one path in the working directory: the one that was most likely meant", async () => {
      // A small model copies a path it is shown, so the nested folders are described, not written.
      const { cwd, unique, folders } = await project();
      for (const input of ["code/app/src/new.ts", `/${unique}/code/app/src/new.ts`]) {
        const message = (await newFileRefusal(input, folders)) ?? "";
        expect(message.split(cwd)).toHaveLength(2);
        expect(message).toContain(`Did you mean ${cwd}/src/new.ts?`);
      }
    });

    it("goes on once the folders have been made, and for the full absolute path", async () => {
      const { cwd, folders } = await project();
      expect(await newFileRefusal(path.join(cwd, "code/app/src/new.ts"), folders)).toBeNull();
      await mkdir(path.join(cwd, "code", "app"), { recursive: true });
      expect(await newFileRefusal("code/app/src/new.ts", folders)).toBeNull();
    });

    it("refuses one repeated folder only when the rest leads into a folder that is there", async () => {
      const { cwd, folders } = await project();
      // app/src/… where src/ exists: the project's name put in front of a path inside it.
      expect(await newFileRefusal("app/src/new.ts", folders)).toContain(
        `Did you mean ${cwd}/src/new.ts?`,
      );
      // A package named after its project is an ordinary thing to create.
      expect(await newFileRefusal("app/__init__.py", folders)).toBeNull();
      expect(await newFileRefusal("app/core/models.py", folders)).toBeNull();
      // src/main.ts is a file, not a folder the rest leads into.
      await writeFile(path.join(cwd, "LICENSE"), "MIT\n");
      expect(await newFileRefusal("app/LICENSE/x", folders)).toBeNull();
    });

    it("refuses an absolute path that starts in a folder that does not exist", async () => {
      const { cwd, unique, folders } = await project();
      const input = `/${unique}/code/app/pkg/new.py`;
      expect(await newFileRefusal(input, folders)).toBe(
        [
          `Nothing was written. /${unique}/code/app does not exist: "${input}" begins with the end of the working directory's own path, with the start of it left off.`,
          `Did you mean ${cwd}/pkg/new.py?`,
        ].join("\n"),
      );
    });

    it("says which working directory it means when that is an added one", async () => {
      const { cwd, folders } = await project();
      const top = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-short-")));
      made.push(top);
      const added = path.join(top, "shared", "lib");
      await mkdir(added, { recursive: true });
      const both = { cwd: folders.cwd, workingDirectories: [cwd, added] };
      expect(await newFileRefusal("shared/lib/a.ts", both)).toBe(
        [
          `Nothing was written. "shared/lib/a.ts" begins with the end of the path of the working directory ${added}, but a relative path starts in ${cwd}, so it names folders that do not exist.`,
          `Did you mean ${added}/a.ts?`,
          "To create those folders after all, give the full absolute path.",
        ].join("\n"),
      );
    });

    it("has nothing against ordinary paths, or a path that is only the folder", async () => {
      const { cwd, folders } = await project();
      expect(await newFileRefusal("src/new.ts", folders)).toBeNull();
      expect(await newFileRefusal("new.ts", folders)).toBeNull();
      expect(await newFileRefusal(path.join(cwd, "src", "new.ts"), folders)).toBeNull();
      expect(await newFileRefusal("../elsewhere/new.ts", folders)).toBeNull();
      expect(await newFileRefusal("code/app", folders)).toBeNull();
    });

    it("shows the path without the quotes or backticks it came in", async () => {
      const { folders } = await project();
      expect(await newFileRefusal(" `code/app/src/new.ts` ", folders)).toContain(
        'Nothing was written. "code/app/src/new.ts" begins',
      );
    });
  });

  describe("newFolderNote", () => {
    it("says that a file went into a new folder that repeats the working directory's end", async () => {
      const { cwd, folders } = await project();
      // One repeated name with nothing to say it is a slip: created as written, with a note.
      expect(await newFileRefusal("app/__init__.py", folders)).toBeNull();
      expect(newFolderNote(await shortenedFolderSlip("app/__init__.py", folders))).toBe(
        `Note: ${cwd}/app is a new folder, and it repeats the end of the working directory's own path. If you meant ${cwd}/__init__.py, write the file there and delete this one.`,
      );
    });

    it("has nothing to add for any other new file, or once the folder is there", async () => {
      const { cwd, folders } = await project();
      expect(newFolderNote(await shortenedFolderSlip("src/new.ts", folders))).toBeNull();
      expect(newFolderNote(await shortenedFolderSlip("code/app", folders))).toBeNull();
      await mkdir(path.join(cwd, "app"));
      expect(newFolderNote(await shortenedFolderSlip("app/__init__.py", folders))).toBeNull();
    });
  });

  describe("searchPathHint", () => {
    it("names the working directory for a path that is only its end", async () => {
      const { cwd, unique, folders } = await project();
      const hint = ` Did you mean the working directory, ${cwd}? Leave path out to search it.`;
      expect(await searchPathHint(`/${unique}/code/app`, folders)).toBe(hint);
      expect(await searchPathHint("/app", folders)).toBe(hint);
      expect(await searchPathHint("code/app", folders)).toBe(hint);
    });

    it("names the folder inside it when that is there", async () => {
      const { cwd, folders } = await project();
      expect(await searchPathHint("/app/src", folders)).toBe(` Did you mean ${cwd}/src?`);
      expect(await searchPathHint("code/app/src/main.ts", folders)).toBe(
        ` Did you mean ${cwd}/src/main.ts?`,
      );
      expect(await searchPathHint("/app/nowhere", folders)).toBe("");
    });

    it("says nothing for any other path", async () => {
      const { folders } = await project();
      expect(await searchPathHint("nowhere", folders)).toBe("");
      expect(await searchPathHint("/nowhere/at/all", folders)).toBe("");
      expect(await searchPathHint("", folders)).toBe("");
    });

    it("names an added working directory", async () => {
      const { cwd, folders } = await project();
      const both = { cwd, workingDirectories: [cwd, "/srv/shared/lib"] };
      expect(await searchPathHint("/lib", both)).toBe(
        " Did you mean the working directory /srv/shared/lib?",
      );
      expect(await searchPathHint("/lib", folders)).toBe("");
    });
  });
});
