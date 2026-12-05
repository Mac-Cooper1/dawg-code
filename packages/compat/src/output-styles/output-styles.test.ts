/**
 * Output styles: reading a style file, finding them in every folder with the documented
 * precedence, the `outputStyle` setting, choosing a style, and the report's items.
 */
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CompatSource } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUILT_IN_OUTPUT_STYLES, DEFAULT_OUTPUT_STYLE } from "./builtins.ts";
import { loadOutputStyles } from "./loader.ts";
import { MAX_OUTPUT_STYLE_BYTES, parseOutputStyleText, readOutputStyleFile } from "./read.ts";
import { outputStyleReportItems } from "./report.ts";
import { chooseOutputStyle, readOutputStyleSetting, writeOutputStyleSetting } from "./setting.ts";

let root: string;
let home: string;
let project: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "dawg-output-styles-")));
  home = join(root, "home");
  project = join(root, "project");
  await mkdir(home, { recursive: true });
  await mkdir(join(project, ".git"), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

const source = (path: string): CompatSource => ({ path, origin: "dawg", scope: "user" });

describe("a style file", () => {
  it("reads the documented front matter and the instructions", () => {
    const style = parseOutputStyleText(
      "---\nname: Diagrams first\ndescription: Draws before it explains\nkeep-coding-instructions: true\n---\n\nDraw a diagram first.\n",
      "/x/diagrams.md",
      source("/x/diagrams.md"),
    );
    expect(style).toMatchObject({
      name: "Diagrams first",
      description: "Draws before it explains",
      keepCodingInstructions: true,
      forceForPlugin: false,
      prompt: "Draw a diagram first.",
      status: "loaded",
      notes: [],
    });
  });

  it("takes its name from the file and drops nothing without a word", () => {
    const style = parseOutputStyleText(
      "---\ncolour: blue\nkeep-coding-instructions: maybe\nforce-for-plugin: true\n---\nBe brief.\n",
      "/x/brief.md",
      source("/x/brief.md"),
    );
    expect(style.name).toBe("brief");
    expect(style.keepCodingInstructions).toBe(false);
    expect(style.forceForPlugin).toBe(false);
    expect(style.status).toBe("partly-supported");
    expect(style.notes).toEqual([
      "keep-coding-instructions is not true or false, so it is taken as false.",
      "force-for-plugin applies only to a plugin's styles, so it is ignored here.",
      "Ignored front matter: colour.",
    ]);
  });

  it("loads under its file name when the YAML is broken, as documented", () => {
    const style = parseOutputStyleText(
      "---\nname: [unclosed\n---\nStill here.\n",
      "/x/broken.md",
      source("/x/broken.md"),
    );
    expect(style.name).toBe("broken");
    expect(style.prompt).toBe("Still here.");
    expect(style.status).toBe("partly-supported");
    expect(style.notes[0]).toMatch(/not valid YAML/);
  });

  it("honours force-for-plugin only in a plugin's folder", () => {
    const style = parseOutputStyleText(
      "---\nforce-for-plugin: true\n---\nHi.\n",
      "/p/forced.md",
      source("/p/forced.md"),
      { plugin: true, label: "plugin formatter" },
    );
    expect(style.forceForPlugin).toBe(true);
    expect(style.label).toBe("plugin formatter");
    expect(style.status).toBe("loaded");
  });

  it("is invalid when it cannot be read or is too large", async () => {
    const big = join(root, "big.md");
    await put(big, "x".repeat(MAX_OUTPUT_STYLE_BYTES + 1));
    expect((await readOutputStyleFile(big, source(big))).status).toBe("invalid");
    const gone = join(root, "gone.md");
    expect((await readOutputStyleFile(gone, source(gone))).notes).toEqual([
      "The file cannot be read.",
    ]);
  });

  it("refuses a FIFO or a huge file without waiting on it or reading it", async () => {
    // A repository can link a style to a FIFO (or a device): reading it would wait forever.
    const fifo = join(root, "fifo");
    execFileSync("mkfifo", [fifo]);
    const styles = join(project, ".claude", "output-styles");
    await mkdir(styles, { recursive: true });
    await symlink(fifo, join(styles, "pipe.md"));
    // A sparse 400 MB file: refused from its size, never read.
    await put(join(styles, "huge.md"), "");
    await truncate(join(styles, "huge.md"), 400 * 1024 * 1024);
    const set = await loadOutputStyles({ homeDir: home, cwd: project });
    const byName = new Map(set.all.map((style) => [style.name, style]));
    expect(byName.get("pipe")?.notes).toEqual(["It is not a regular file."]);
    expect(byName.get("huge")?.notes).toEqual(["The file is too large for a style."]);
  });
});

describe("finding styles", () => {
  it("lets the closest folder win, .dawg over .claude, the project over the person", async () => {
    const nested = join(project, "packages", "web");
    await mkdir(nested, { recursive: true });
    await put(join(home, ".claude", "output-styles", "review.md"), "Home claude.\n");
    await put(join(home, ".dawg", "output-styles", "review.md"), "Home dawg.\n");
    await put(join(project, ".claude", "output-styles", "review.md"), "Root claude.\n");
    await put(join(project, ".dawg", "output-styles", "review.md"), "Root dawg.\n");
    await put(join(nested, ".claude", "output-styles", "review.md"), "Nested claude.\n");
    const set = await loadOutputStyles({ homeDir: home, cwd: nested });
    expect(set.styles.map((s) => s.prompt)).toEqual(["Nested claude."]);
    expect(set.all.map((s) => s.prompt)).toEqual([
      "Nested claude.",
      "Root dawg.",
      "Root claude.",
      "Home dawg.",
      "Home claude.",
    ]);
    expect(set.all.slice(1).every((s) => s.overriddenBy === set.all[0]?.path)).toBe(true);
  });

  it("stops at the repository root and never reads the home folder as the project", async () => {
    await put(join(root, ".dawg", "output-styles", "outside.md"), "Outside.\n");
    const set = await loadOutputStyles({ homeDir: home, cwd: project });
    expect(set.all).toEqual([]);
    await put(join(home, ".dawg", "output-styles", "mine.md"), "Mine.\n");
    const inHome = await loadOutputStyles({ homeDir: home, cwd: home });
    expect(inHome.all.map((s) => s.source.scope)).toEqual(["user"]);
  });

  it("adds extra folders last, with their label and plugin", async () => {
    const plugin = join(root, "plugin", "output-styles");
    await put(join(plugin, "fmt.md"), "---\nforce-for-plugin: true\n---\nFormat.\n");
    await put(join(home, ".dawg", "output-styles", "fmt.md"), "Mine.\n");
    const set = await loadOutputStyles({
      homeDir: home,
      cwd: null,
      extraFolders: [
        {
          dir: plugin,
          label: "plugin formatter",
          origin: "dawg",
          scope: "user",
          plugin: true,
          pluginId: "formatter@acme",
        },
      ],
    });
    expect(set.styles.map((s) => s.prompt)).toEqual(["Mine."]);
    expect(set.all[1]).toMatchObject({
      label: "plugin formatter",
      forceForPlugin: true,
      source: { plugin: "formatter@acme" },
    });
  });
});

describe("choosing a style", () => {
  it("reads outputStyle by precedence and reports a value that is not a name", async () => {
    await put(join(home, ".claude", "settings.json"), JSON.stringify({ outputStyle: "Concise" }));
    await put(join(project, ".claude", "settings.json"), JSON.stringify({ outputStyle: 3 }));
    await put(
      join(project, ".dawg", "settings.local.json"),
      JSON.stringify({ outputStyle: "Learning" }),
    );
    const setting = await readOutputStyleSetting({ projectDir: project, homeDir: home });
    expect(setting.value).toBe("Learning");
    expect(setting.source?.scope).toBe("local");
    expect(setting.problems).toHaveLength(1);
  });

  it("uses the default without a setting, and for a name no style has", () => {
    const none = { all: [], styles: [] };
    expect(chooseOutputStyle({ value: null, source: null, problems: [] }, none)).toMatchObject({
      name: DEFAULT_OUTPUT_STYLE,
      builtIn: true,
      keepCodingInstructions: true,
      unknown: false,
    });
    expect(chooseOutputStyle({ value: "Pirate", source: null, problems: [] }, none)).toMatchObject({
      name: DEFAULT_OUTPUT_STYLE,
      unknown: true,
      requested: "Pirate",
    });
  });

  it("keeps the coding instructions for a built-in, and for a custom style only when asked", async () => {
    await put(join(home, ".dawg", "output-styles", "plain.md"), "Plain.\n");
    await put(
      join(home, ".dawg", "output-styles", "keep.md"),
      "---\nkeep-coding-instructions: true\n---\nKeep.\n",
    );
    const set = await loadOutputStyles({ homeDir: home, cwd: null });
    const pick = (value: string) => chooseOutputStyle({ value, source: null, problems: [] }, set);
    expect(pick("Explanatory")).toMatchObject({ builtIn: true, keepCodingInstructions: true });
    expect(pick("plain")).toMatchObject({ builtIn: false, keepCodingInstructions: false });
    expect(pick("keep")).toMatchObject({ builtIn: false, keepCodingInstructions: true });
    // Any case finds a style when no name matches exactly.
    expect(pick("concise").name).toBe("Concise");
  });

  it("lets a plugin's forcing style take the place of the setting", async () => {
    const plugin = join(root, "plugin");
    await put(join(plugin, "fmt.md"), "---\nforce-for-plugin: true\n---\nFormat.\n");
    const set = await loadOutputStyles({
      homeDir: home,
      cwd: null,
      extraFolders: [{ dir: plugin, label: "plugin", origin: "dawg", scope: "user", plugin: true }],
    });
    expect(chooseOutputStyle({ value: "Concise", source: null, problems: [] }, set)).toMatchObject({
      name: "fmt",
      forced: true,
    });
  });

  it("writes the choice to dawg's own file only", async () => {
    await put(
      join(project, ".claude", "settings.local.json"),
      JSON.stringify({ outputStyle: "x" }),
    );
    const written = await writeOutputStyleSetting("Concise", "local", {
      projectDir: project,
      homeDir: home,
    });
    expect(written.path).toBe(join(project, ".dawg", "settings.local.json"));
    expect(JSON.parse(await readFile(written.path, "utf8"))).toEqual({ outputStyle: "Concise" });
    expect(
      JSON.parse(await readFile(join(project, ".claude", "settings.local.json"), "utf8")),
    ).toEqual({ outputStyle: "x" });
    const user = await writeOutputStyleSetting("default", "local", {
      projectDir: null,
      homeDir: home,
    });
    expect(user.path).toBe(join(home, ".dawg", "settings.json"));
  });

  it("lists the five documented built-ins", () => {
    expect(BUILT_IN_OUTPUT_STYLES.map((s) => s.name)).toEqual([
      "default",
      "Proactive",
      "Concise",
      "Explanatory",
      "Learning",
    ]);
  });
});

describe("the report", () => {
  it("lists every style file and every setting, with what sessions use", async () => {
    await put(
      join(home, ".claude", "output-styles", "teacher.md"),
      "---\nname: Teacher\n---\nTeach.\n",
    );
    await put(join(home, ".claude", "settings.json"), JSON.stringify({ outputStyle: "Teacher" }));
    await put(join(project, ".dawg", "settings.json"), JSON.stringify({ outputStyle: "Nope" }));
    const items = await outputStyleReportItems({ homeDir: home, projectDir: project });
    expect(items.map((i) => [i.name, i.status, i.notes.at(-1)])).toEqual([
      ["Output style: Teacher", "loaded", undefined],
      [
        "Output style setting: Nope",
        "invalid",
        "No style is called “Nope”, so sessions use the default.",
      ],
      [
        "Output style setting: Teacher",
        "loaded",
        "Not used: .dawg/settings.json sets outputStyle too.",
      ],
    ]);
  });
});
