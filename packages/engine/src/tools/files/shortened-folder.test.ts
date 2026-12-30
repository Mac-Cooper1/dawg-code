import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  madeUpFolderHint,
  newFileRefusal,
  newFolderNote,
  repeatedFolderToBe,
  searchPathHint,
  shortenedFolder,
  shortenedFolderSlip,
  shortenedFolders,
} from "./shortened-folder.ts";

describe("shortenedFolder", () => {
  const cwd = "/Users/kim/code/app";

  it.each([
    [
      "code/app/src/main.ts",
      {
        form: "relative",
        count: 2,
        firstFolder: "/Users/kim/code/app/code",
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
        firstFolder: "/Users/kim/code/app/app",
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
        firstFolder: "/Users/kim/code/app/Users",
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
        firstFolder: "/app",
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
        firstFolder: "/code",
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
        firstFolder: "/Users/kim/code/app/code",
        startsIn: "/Users/kim/code/app/code/app",
        rest: [],
        meant: "/Users/kim/code/app",
      },
    ],
    [
      "/app/",
      { form: "absolute", count: 1, firstFolder: "/app", startsIn: "/app", rest: [], meant: cwd },
    ],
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
    expect(shortenedFolders(input, cwd)).toEqual([]);
  });

  it("leaves a path inside an added working directory alone", () => {
    expect(shortenedFolder("/srv/code/app/a.ts", cwd, [cwd, "/srv/code/app"])).toBeNull();
    // The root as a working directory holds every absolute path, and has no end to repeat.
    expect(shortenedFolders("/app/src/main.ts", cwd, [cwd, "/"])).toEqual([]);
    expect(shortenedFolders("app/src/main.ts", "/")).toEqual([]);
  });

  it("knows the end of an added working directory, and where a relative path starts", () => {
    expect(shortenedFolder("shared/lib/a.ts", cwd, [cwd, "/srv/shared/lib"])).toEqual({
      form: "relative",
      workingDirectory: "/srv/shared/lib",
      count: 2,
      firstFolder: "/Users/kim/code/app/shared",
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

  it("takes the longest end, and gives every working directory that has it, cwd first", () => {
    // Both end in "app"; only the added one ends in "kit/app".
    expect(shortenedFolders("kit/app/a.ts", cwd, [cwd, "/srv/kit/app"])).toMatchObject([
      { workingDirectory: "/srv/kit/app", count: 2 },
    ]);
    expect(shortenedFolders("app/a.ts", cwd, ["/srv/kit/app", cwd])).toMatchObject([
      { workingDirectory: cwd, count: 1, meant: `${cwd}/a.ts` },
      { workingDirectory: "/srv/kit/app", count: 1, meant: "/srv/kit/app/a.ts" },
    ]);
    // The same directory named twice is one reading.
    expect(shortenedFolders("app/a.ts", cwd, [cwd, `${cwd}/`, cwd])).toHaveLength(1);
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

  interface Folders {
    cwd: string;
    workingDirectories: string[];
  }

  async function temporary(): Promise<string> {
    const top = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-short-")));
    made.push(top);
    return top;
  }

  /** `<temporary>/<unique>/code/app`, with src/ and pkg/ in it. */
  async function project(): Promise<{ cwd: string; unique: string; folders: Folders }> {
    const top = await temporary();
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

  it("is a slip while the first folder of the path is not there", async () => {
    const { cwd, folders } = await project();
    expect(await shortenedFolderSlip("code/app/src/new.ts", folders)).toMatchObject({
      form: "relative",
      firstFolder: path.join(cwd, "code"),
      startsIn: path.join(cwd, "code", "app"),
      meant: path.join(cwd, "src", "new.ts"),
      leadsIntoFolder: true,
    });
    expect(await shortenedFolderSlip("code/app/fresh/new.ts", folders)).toMatchObject({
      leadsIntoFolder: false,
    });
  });

  it("is no slip once the path's first folder is there, though the nested folder is still new", async () => {
    // A project at …/code/app that has a code/ folder of its own: code/app/… is an ordinary path.
    const { cwd, folders } = await project();
    await mkdir(path.join(cwd, "code"));
    expect(await shortenedFolderSlip("code/app/src/new.ts", folders)).toBeNull();
    expect(await repeatedFolderToBe("code/app/src/new.ts", folders)).toMatchObject({
      startsIn: path.join(cwd, "code", "app"),
    });
    await mkdir(path.join(cwd, "code", "app"));
    expect(await repeatedFolderToBe("code/app/src/new.ts", folders)).toBeNull();
  });

  it("is a slip for an absolute path whose first folder does not exist", async () => {
    const { cwd, unique, folders } = await project();
    expect(await shortenedFolderSlip(`/${unique}/code/app/src/new.ts`, folders)).toMatchObject({
      form: "absolute",
      count: 3,
      firstFolder: `/${unique}`,
      startsIn: `/${unique}/code/app`,
      meant: path.join(cwd, "src", "new.ts"),
    });
  });

  it("is no slip for an absolute path into a folder that exists", async () => {
    // /tmp is there on every machine the tests run on; the working directory ends in "tmp".
    const cwd = path.join(await temporary(), "tmp");
    await mkdir(cwd);
    const folders = { cwd, workingDirectories: [cwd] };
    expect(shortenedFolder("/tmp/notes.txt", cwd)).not.toBeNull();
    expect(await shortenedFolderSlip("/tmp/notes.txt", folders)).toBeNull();
    expect(await newFileRefusal("Write", "/tmp/notes.txt", folders)).toBeNull();
  });

  describe("newFileRefusal", () => {
    it("refuses a relative path that repeats two folders or more, and names the path meant", async () => {
      const { cwd, folders } = await project();
      expect(await newFileRefusal("Write", "code/app/src/new.ts", folders)).toBe(
        [
          `Nothing was written: wrong path. A relative path already starts in the working directory, ${cwd}, and this one repeats the end of it.`,
          `Call Write again with file_path "${cwd}/src/new.ts".`,
          "If the nested folders are what you want, give their full absolute path.",
        ].join("\n"),
      );
      // A new file at the top of the working directory, and one in a folder that is new too.
      expect(await newFileRefusal("Write", "code/app/notes.txt", folders)).toContain(
        `Call Write again with file_path "${cwd}/notes.txt".`,
      );
      expect(await newFileRefusal("Write", "code/app/fresh/a.ts", folders)).toContain(
        `Call Write again with file_path "${cwd}/fresh/a.ts".`,
      );
    });

    it("says what to call, and spells out no other file in the working directory", async () => {
      // A small model copies a path it is shown, so the nested folders are described, not written;
      // and of the wordings tried on one, it followed the one that names tool, parameter and path.
      const { cwd, unique, folders } = await project();
      for (const input of ["code/app/src/new.ts", `/${unique}/code/app/src/new.ts`]) {
        for (const tool of ["Write", "Edit"]) {
          const message = (await newFileRefusal(tool, input, folders)) ?? "";
          expect(message.split("\n")[1]).toBe(
            `Call ${tool} again with file_path "${cwd}/src/new.ts".`,
          );
          expect(message.split(`${cwd}/`)).toHaveLength(2);
          expect(message).not.toContain(`${cwd}/code`);
        }
      }
    });

    it("goes on for the full absolute path, and once the path's first folder is there", async () => {
      const { cwd, folders } = await project();
      expect(
        await newFileRefusal("Write", path.join(cwd, "code/app/src/new.ts"), folders),
      ).toBeNull();
      // A project that has a folder named as the first repeated one: src/app/… in …/src/app.
      await mkdir(path.join(cwd, "code"));
      expect(await newFileRefusal("Write", "code/app/src/new.ts", folders)).toBeNull();
      expect(await newFileRefusal("Write", "code/app/page.tsx", folders)).toBeNull();
    });

    it("refuses one repeated folder only when the rest leads into a folder that is there", async () => {
      const { cwd, folders } = await project();
      // app/src/… where src/ exists: the project's name put in front of a path inside it.
      expect(await newFileRefusal("Write", "app/src/new.ts", folders)).toContain(
        `Call Write again with file_path "${cwd}/src/new.ts".`,
      );
      // A package named after its project is an ordinary thing to create.
      expect(await newFileRefusal("Write", "app/__init__.py", folders)).toBeNull();
      expect(await newFileRefusal("Write", "app/core/models.py", folders)).toBeNull();
      // LICENSE is a file, not a folder the rest leads into.
      await writeFile(path.join(cwd, "LICENSE"), "MIT\n");
      expect(await newFileRefusal("Write", "app/LICENSE/x", folders)).toBeNull();
    });

    it("leaves a path whose first name is a file to the usual answer", async () => {
      // "code" is a file here: the path cannot be made, and Write says so in its own words.
      const { cwd, folders } = await project();
      await writeFile(path.join(cwd, "code"), "not a folder\n");
      expect(await shortenedFolderSlip("code/app/src/new.ts", folders)).toBeNull();
      expect(await newFileRefusal("Write", "code/app/src/new.ts", folders)).toBeNull();
    });

    it("refuses an absolute path that starts in a folder that does not exist", async () => {
      const { cwd, unique, folders } = await project();
      const input = `/${unique}/code/app/pkg/new.py`;
      expect(await newFileRefusal("Write", input, folders)).toBe(
        [
          `Nothing was written: wrong path. There is no /${unique} here; the working directory is ${cwd}.`,
          `Call Write again with file_path "${cwd}/pkg/new.py".`,
        ].join("\n"),
      );
    });

    it("refuses a path that is the working directory's end and nothing more", async () => {
      const { cwd, unique, folders } = await project();
      expect(await newFileRefusal("Write", "code/app", folders)).toBe(
        [
          `Nothing was written: wrong path. "code/app" names the working directory itself, ${cwd}, not a file.`,
          "Call Write again with the path of a file in it.",
        ].join("\n"),
      );
      expect(await newFileRefusal("Edit", `/${unique}/code/app`, folders)).toBe(
        [
          `Nothing was written: wrong path. "/${unique}/code/app" names the working directory itself, ${cwd}, not a file.`,
          "Call Edit again with the path of a file in it.",
        ].join("\n"),
      );
      // One name alone is a file called as its folder is.
      expect(await newFileRefusal("Write", "app", folders)).toBeNull();
    });

    it("says which working directory it means when that is an added one", async () => {
      const { cwd, folders } = await project();
      const top = await temporary();
      const added = path.join(top, "shared", "lib");
      await mkdir(added, { recursive: true });
      const both = { cwd: folders.cwd, workingDirectories: [cwd, added] };
      expect(await newFileRefusal("Write", "shared/lib/a.ts", both)).toBe(
        [
          `Nothing was written: wrong path. A relative path starts in ${cwd}, and this one begins with the end of the working directory ${added}.`,
          `Call Write again with file_path "${added}/a.ts".`,
          "If the nested folders are what you want, give their full absolute path.",
        ].join("\n"),
      );
      const short = `/${path.basename(top)}/shared/lib/a.ts`;
      expect(await newFileRefusal("Write", short, both)).toBe(
        [
          `Nothing was written: wrong path. There is no /${path.basename(top)} here; a working directory is ${added}.`,
          `Call Write again with file_path "${added}/a.ts".`,
        ].join("\n"),
      );
    });

    it("picks, of two working directories with the same name, the one the path leads into", async () => {
      const first = path.join(await temporary(), "app");
      const second = path.join(await temporary(), "app");
      await mkdir(path.join(first, "docs"), { recursive: true });
      await mkdir(path.join(second, "lib"), { recursive: true });
      const both = { cwd: first, workingDirectories: [first, second] };
      expect(await newFileRefusal("Write", "app/lib/x.ts", both)).toContain(
        `Call Write again with file_path "${second}/lib/x.ts".`,
      );
      expect(await newFileRefusal("Write", "app/docs/x.md", both)).toContain(
        `Call Write again with file_path "${first}/docs/x.md".`,
      );
      // Neither has it: created as written (one repeated name with nothing to say it is a slip).
      expect(await newFileRefusal("Write", "app/other/x.ts", both)).toBeNull();
    });

    it("has nothing against ordinary paths", async () => {
      const { cwd, folders } = await project();
      expect(await newFileRefusal("Write", "src/new.ts", folders)).toBeNull();
      expect(await newFileRefusal("Write", "new.ts", folders)).toBeNull();
      expect(await newFileRefusal("Write", path.join(cwd, "src", "new.ts"), folders)).toBeNull();
      expect(await newFileRefusal("Write", "../elsewhere/new.ts", folders)).toBeNull();
    });

    it("shows the path without the quotes or backticks it came in", async () => {
      const { folders } = await project();
      expect(await newFileRefusal("Write", " `code/app` ", folders)).toContain(
        'Nothing was written: wrong path. "code/app" names',
      );
    });
  });

  describe("newFolderNote", () => {
    it("says that a file went into a new folder that repeats the working directory's end", async () => {
      const { cwd, folders } = await project();
      // One repeated name with nothing to say it is a slip: created as written, with a note.
      expect(await newFileRefusal("Write", "app/__init__.py", folders)).toBeNull();
      expect(newFolderNote(await repeatedFolderToBe("app/__init__.py", folders), folders)).toBe(
        `Note: ${cwd}/app is a new folder, and it repeats the end of the working directory's own path. If you meant ${cwd}/__init__.py, write the file there and delete this one.`,
      );
      // The path's first folder is there, the nested one is new.
      await mkdir(path.join(cwd, "code"));
      expect(newFolderNote(await repeatedFolderToBe("code/app/page.tsx", folders), folders)).toBe(
        `Note: ${cwd}/code/app is a new folder, and it repeats the end of the working directory's own path. If you meant ${cwd}/page.tsx, write the file there and delete this one.`,
      );
    });

    it("names an added working directory when the folder repeats that one's end", async () => {
      const { cwd } = await project();
      const added = path.join(await temporary(), "web");
      await mkdir(added);
      const both = { cwd, workingDirectories: [cwd, added] };
      expect(newFolderNote(await repeatedFolderToBe("web/new/x.ts", both), both)).toBe(
        `Note: ${cwd}/web is a new folder, and it repeats the end of the path of the working directory ${added}. If you meant ${added}/new/x.ts, write the file there and delete this one.`,
      );
    });

    it("has nothing to add for any other new file, or once the folder is there", async () => {
      const { cwd, folders } = await project();
      expect(newFolderNote(await repeatedFolderToBe("src/new.ts", folders), folders)).toBeNull();
      expect(newFolderNote(await repeatedFolderToBe("code/app", folders), folders)).toBeNull();
      expect(newFolderNote(await repeatedFolderToBe("app", folders), folders)).toBeNull();
      await mkdir(path.join(cwd, "app"));
      expect(
        newFolderNote(await repeatedFolderToBe("app/__init__.py", folders), folders),
      ).toBeNull();
    });
  });

  describe("madeUpFolderHint", () => {
    it("offers the ending of the path that leads into a folder the working directory has", async () => {
      const { cwd, unique, folders } = await project();
      // A folder the model made up for the project, whatever the project's own folder is called.
      expect(await madeUpFolderHint("Write", "/dawg-no-such-root/src/new.ts", folders)).toBe(
        `\nCall Write again with file_path "${cwd}/src/new.ts".`,
      );
      expect(
        await madeUpFolderHint("Write", "/dawg-no-such-root/x/project/pkg/deep/new.py", folders),
      ).toBe(`\nCall Write again with file_path "${cwd}/pkg/deep/new.py".`);
      // The working directory's own end: that reading, also for a file at its top.
      expect(await madeUpFolderHint("Write", `/${unique}/code/app/new.ts`, folders)).toBe(
        `\nCall Write again with file_path "${cwd}/new.ts".`,
      );
    });

    it("takes the whole path first: a path in the working directory with a / too many", async () => {
      // A folder name no machine has at its root, in the project twice over.
      const { cwd, folders } = await project();
      await mkdir(path.join(cwd, "dawg-only-here", "engine", "src"), { recursive: true });
      expect(await madeUpFolderHint("Write", "/dawg-only-here/engine/src/new.ts", folders)).toBe(
        `\nCall Write again with file_path "${cwd}/dawg-only-here/engine/src/new.ts".`,
      );
      expect(await madeUpFolderHint("Write", "/dawg-only-here/new.ts", folders)).toBe(
        `\nCall Write again with file_path "${cwd}/dawg-only-here/new.ts".`,
      );
    });

    it("names the working directory when nothing says where the file was meant to go", async () => {
      const { cwd, folders } = await project();
      expect(await madeUpFolderHint("Write", "/dawg-no-such-root/new.ts", folders)).toBe(
        `\nThe working directory is ${cwd}.`,
      );
      expect(await madeUpFolderHint("Write", "/dawg-no-such-root/fresh/new.ts", folders)).toBe(
        `\nThe working directory is ${cwd}.`,
      );
    });

    it("says nothing for a relative path, one inside a working directory, or a real folder elsewhere", async () => {
      const { cwd, folders } = await project();
      expect(await madeUpFolderHint("Write", "fresh/src/new.ts", folders)).toBe("");
      expect(await madeUpFolderHint("Write", path.join(cwd, "fresh/src/new.ts"), folders)).toBe("");
      expect(await madeUpFolderHint("Write", "/dawg-no-such-root/../src/new.ts", folders)).toBe("");
      // /tmp is there: a path into it was most likely meant as it stands.
      expect(await madeUpFolderHint("Write", "/tmp/dawg-no-such-folder/src/new.ts", folders)).toBe(
        "",
      );
      // The root as a working directory holds every path.
      const all = { cwd, workingDirectories: [cwd, "/"] };
      expect(await madeUpFolderHint("Write", "/dawg-no-such-root/src/new.ts", all)).toBe("");
    });
  });

  describe("searchPathHint", () => {
    it("names the working directory for a path that is only its end", async () => {
      const { cwd, unique, folders } = await project();
      const hint = ` The working directory is ${cwd}.\nCall Grep again without path to search it.`;
      expect(await searchPathHint("Grep", `/${unique}/code/app`, folders)).toBe(hint);
      expect(await searchPathHint("Grep", "/app", folders)).toBe(hint);
      expect(await searchPathHint("Grep", "code/app", folders)).toBe(hint);
    });

    it("names the folder inside it when that is there", async () => {
      const { cwd, folders } = await project();
      expect(await searchPathHint("Grep", "/app/src", folders)).toBe(
        `\nCall Grep again with path "${cwd}/src".`,
      );
      expect(await searchPathHint("Grep", "code/app/src/main.ts", folders)).toBe(
        `\nCall Grep again with path "${cwd}/src/main.ts".`,
      );
      // The working directory's end, and then something that is not in it.
      expect(await searchPathHint("Grep", "/app/nowhere", folders)).toBe(
        ` The working directory is ${cwd}.`,
      );
    });

    it("names the working directory for a folder that was made up for the project", async () => {
      // An absolute path whose first folder does not exist at all, whatever the project is called.
      const { cwd, folders } = await project();
      expect(await searchPathHint("Grep", "/dawg-no-such-root", folders)).toBe(
        ` The working directory is ${cwd}.\nCall Grep again without path to search it.`,
      );
      expect(await searchPathHint("Grep", "/dawg-no-such-root/src", folders)).toBe(
        `\nCall Grep again with path "${cwd}/src".`,
      );
      expect(await searchPathHint("Grep", "/dawg-no-such-root/x/src/main.ts", folders)).toBe(
        `\nCall Grep again with path "${cwd}/src/main.ts".`,
      );
      // A folder of the project with a / too many: the whole path, before any ending of it.
      await mkdir(path.join(cwd, "dawg-only-here", "src"), { recursive: true });
      expect(await searchPathHint("Grep", "/dawg-only-here", folders)).toBe(
        `\nCall Grep again with path "${cwd}/dawg-only-here".`,
      );
      expect(await searchPathHint("Grep", "/dawg-only-here/src", folders)).toBe(
        `\nCall Grep again with path "${cwd}/dawg-only-here/src".`,
      );
    });

    it("says nothing for any other path", async () => {
      const { cwd, folders } = await project();
      expect(await searchPathHint("Grep", "nowhere", folders)).toBe("");
      expect(await searchPathHint("Grep", "", folders)).toBe("");
      // A real folder elsewhere, a missing folder in one, and a missing folder in the project.
      expect(await searchPathHint("Grep", "/tmp", folders)).toBe("");
      expect(await searchPathHint("Grep", "/tmp/dawg-no-such-folder/src", folders)).toBe("");
      expect(await searchPathHint("Grep", path.join(cwd, "nowhere"), folders)).toBe("");
    });

    it("names an added working directory", async () => {
      const { cwd, folders } = await project();
      const both = { cwd, workingDirectories: [cwd, "/srv/shared/lib"] };
      expect(await searchPathHint("Grep", "/lib", both)).toBe(
        ' A working directory is /srv/shared/lib.\nCall Grep again with path "/srv/shared/lib".',
      );
      expect(await searchPathHint("Grep", "/lib/nowhere", both)).toBe(
        " A working directory is /srv/shared/lib.",
      );
      // Without that directory the name means nothing here ("shared" is no folder at the root).
      expect(await searchPathHint("Grep", "shared/lib", folders)).toBe("");
    });

    it("looks in every working directory with that end for the folder", async () => {
      const first = path.join(await temporary(), "app");
      const second = path.join(await temporary(), "app");
      await mkdir(first);
      await mkdir(path.join(second, "lib"), { recursive: true });
      const both = { cwd: first, workingDirectories: [first, second] };
      expect(await searchPathHint("Grep", "/app/lib", both)).toBe(
        `\nCall Grep again with path "${second}/lib".`,
      );
    });
  });
});
