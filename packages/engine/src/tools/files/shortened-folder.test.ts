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
    expect(await newFileRefusal("/tmp/notes.txt", folders)).toBeNull();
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

    it("goes on for the full absolute path, and once the path's first folder is there", async () => {
      const { cwd, folders } = await project();
      expect(await newFileRefusal(path.join(cwd, "code/app/src/new.ts"), folders)).toBeNull();
      // A project that has a folder named as the first repeated one: src/app/… in …/src/app.
      await mkdir(path.join(cwd, "code"));
      expect(await newFileRefusal("code/app/src/new.ts", folders)).toBeNull();
      expect(await newFileRefusal("code/app/page.tsx", folders)).toBeNull();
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
      // LICENSE is a file, not a folder the rest leads into.
      await writeFile(path.join(cwd, "LICENSE"), "MIT\n");
      expect(await newFileRefusal("app/LICENSE/x", folders)).toBeNull();
    });

    it("refuses an absolute path that starts in a folder that does not exist", async () => {
      const { cwd, unique, folders } = await project();
      const input = `/${unique}/code/app/pkg/new.py`;
      expect(await newFileRefusal(input, folders)).toBe(
        [
          `Nothing was written. /${unique} does not exist: "${input}" begins with the end of the working directory's own path, with the start of it left off.`,
          `Did you mean ${cwd}/pkg/new.py?`,
        ].join("\n"),
      );
    });

    it("refuses a path that is the working directory's end and nothing more", async () => {
      const { cwd, unique, folders } = await project();
      expect(await newFileRefusal("code/app", folders)).toBe(
        `Nothing was written. "code/app" is the end of the working directory's own path and nothing more, so it most likely means that directory itself, ${cwd}, not a file. Give the path of a file in it.`,
      );
      expect(await newFileRefusal(`/${unique}/code/app`, folders)).toContain(
        "and nothing more, so it most likely means that directory itself",
      );
      // One name alone is a file called as its folder is.
      expect(await newFileRefusal("app", folders)).toBeNull();
    });

    it("says which working directory it means when that is an added one", async () => {
      const { cwd, folders } = await project();
      const top = await temporary();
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
      const short = `/${path.basename(top)}/shared/lib/a.ts`;
      expect(await newFileRefusal(short, both)).toBe(
        [
          `Nothing was written. /${path.basename(top)} does not exist: "${short}" begins with the end of the path of the working directory ${added}, with the start of it left off.`,
          `Did you mean ${added}/a.ts?`,
        ].join("\n"),
      );
    });

    it("picks, of two working directories with the same name, the one the path leads into", async () => {
      const first = path.join(await temporary(), "app");
      const second = path.join(await temporary(), "app");
      await mkdir(path.join(first, "docs"), { recursive: true });
      await mkdir(path.join(second, "lib"), { recursive: true });
      const both = { cwd: first, workingDirectories: [first, second] };
      expect(await newFileRefusal("app/lib/x.ts", both)).toContain(
        `Did you mean ${second}/lib/x.ts?`,
      );
      expect(await newFileRefusal("app/docs/x.md", both)).toContain(
        `Did you mean ${first}/docs/x.md?`,
      );
      // Neither has it: created as written (one repeated name with nothing to say it is a slip).
      expect(await newFileRefusal("app/other/x.ts", both)).toBeNull();
    });

    it("has nothing against ordinary paths", async () => {
      const { cwd, folders } = await project();
      expect(await newFileRefusal("src/new.ts", folders)).toBeNull();
      expect(await newFileRefusal("new.ts", folders)).toBeNull();
      expect(await newFileRefusal(path.join(cwd, "src", "new.ts"), folders)).toBeNull();
      expect(await newFileRefusal("../elsewhere/new.ts", folders)).toBeNull();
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
      expect(await madeUpFolderHint("/workspace/src/new.ts", folders)).toBe(
        `\nDid you mean ${cwd}/src/new.ts?`,
      );
      expect(await madeUpFolderHint("/home/someone/project/pkg/deep/new.py", folders)).toBe(
        `\nDid you mean ${cwd}/pkg/deep/new.py?`,
      );
      // The working directory's own end: that reading, also for a file at its top.
      expect(await madeUpFolderHint(`/${unique}/code/app/new.ts`, folders)).toBe(
        `\nDid you mean ${cwd}/new.ts?`,
      );
    });

    it("names the working directory when nothing says where the file was meant to go", async () => {
      const { cwd, folders } = await project();
      expect(await madeUpFolderHint("/workspace/new.ts", folders)).toBe(
        `\nThe working directory is ${cwd}.`,
      );
      expect(await madeUpFolderHint("/workspace/fresh/new.ts", folders)).toBe(
        `\nThe working directory is ${cwd}.`,
      );
    });

    it("says nothing for a relative path, or one inside a working directory", async () => {
      const { cwd, folders } = await project();
      expect(await madeUpFolderHint("fresh/src/new.ts", folders)).toBe("");
      expect(await madeUpFolderHint(path.join(cwd, "fresh/src/new.ts"), folders)).toBe("");
      expect(await madeUpFolderHint("/workspace/../src/new.ts", folders)).toBe("");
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

    it("names the working directory for a folder that was made up for the project", async () => {
      // An absolute path whose first folder does not exist at all, whatever the project is called.
      const { cwd, folders } = await project();
      expect(await searchPathHint("/dawg-no-such-root", folders)).toBe(
        ` The working directory is ${cwd}. Leave path out to search it.`,
      );
      expect(await searchPathHint("/dawg-no-such-root/src", folders)).toBe(
        ` Did you mean ${cwd}/src?`,
      );
      expect(await searchPathHint("/dawg-no-such-root/x/src/main.ts", folders)).toBe(
        ` Did you mean ${cwd}/src/main.ts?`,
      );
    });

    it("says nothing for any other path", async () => {
      const { cwd, folders } = await project();
      expect(await searchPathHint("nowhere", folders)).toBe("");
      expect(await searchPathHint("", folders)).toBe("");
      // A real folder elsewhere, a missing folder in one, and a missing folder in the project.
      expect(await searchPathHint("/tmp", folders)).toBe("");
      expect(await searchPathHint("/tmp/dawg-no-such-folder/src", folders)).toBe("");
      expect(await searchPathHint(path.join(cwd, "nowhere"), folders)).toBe("");
    });

    it("names an added working directory", async () => {
      const { cwd, folders } = await project();
      const both = { cwd, workingDirectories: [cwd, "/srv/shared/lib"] };
      expect(await searchPathHint("/lib", both)).toBe(
        " Did you mean the working directory /srv/shared/lib?",
      );
      // Without that directory the name means nothing here ("shared" is no folder at the root).
      expect(await searchPathHint("shared/lib", folders)).toBe("");
    });

    it("looks in every working directory with that end for the folder", async () => {
      const first = path.join(await temporary(), "app");
      const second = path.join(await temporary(), "app");
      await mkdir(first);
      await mkdir(path.join(second, "lib"), { recursive: true });
      const both = { cwd: first, workingDirectories: [first, second] };
      expect(await searchPathHint("/app/lib", both)).toBe(` Did you mean ${second}/lib?`);
    });
  });
});
