/**
 * WCAG 2.2 AA contrast of the design tokens, read from tokens.css, in both themes and with
 * macOS "Increase contrast" (prefers-contrast: more).
 *
 * - Text: 4.5:1 against every background it is drawn on (1.4.3). The UI's text is 11–14 px, so
 *   nothing qualifies as large text and every pair below is held to 4.5:1.
 * - Focus ring and status marks: 3:1 against the colours next to them (1.4.11).
 *
 * A background written "a over b" is the translucent token `a` (a hover fill, a tint) laid over
 * the solid `b`, as the window draws it. When a component puts a colour on a new background, add
 * the pair here.
 */
import { describe, expect, it } from "vitest";

// The test runs in Node, but the renderer's TypeScript has no Node types (and Vitest hands CSS
// imports over empty), so the file is read through a module name TypeScript does not resolve.
const NODE_FS: string = "node:fs";
const fs = (await import(/* @vite-ignore */ NODE_FS)) as {
  readFileSync(path: URL, encoding: "utf8"): string;
};
const CSS = fs.readFileSync(new URL("./tokens.css", import.meta.url), "utf8");

// ---------------------------------------------------------------------------------------------
// Reading tokens.css
// ---------------------------------------------------------------------------------------------

type Tokens = Record<string, string>;

/** The body of the rule that starts with `selector {`, searching from `from`. */
function ruleBody(source: string, selector: string, from = 0): { body: string; end: number } {
  const start = source.indexOf(`${selector} {`, from);
  if (start === -1) throw new Error(`tokens.css has no rule for ${selector}`);
  const open = source.indexOf("{", start);
  const close = source.indexOf("}", open);
  return { body: source.slice(open + 1, close), end: close + 1 };
}

function declarations(body: string): Tokens {
  const tokens: Tokens = {};
  for (const match of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) {
    tokens[match[1] as string] = (match[2] as string).trim();
  }
  return tokens;
}

/** The token sets of the four ways the window can look, cascaded as the browser does. */
function readThemes() {
  const mediaAt = CSS.indexOf("@media (prefers-contrast: more)");
  if (mediaAt === -1) throw new Error("tokens.css has no prefers-contrast: more block");
  const plain = CSS.slice(0, mediaAt);
  const media = CSS.slice(mediaAt);

  const root = declarations(ruleBody(plain, ":root").body);
  const light = declarations(ruleBody(plain, ':root[data-theme="light"]').body);
  const moreRoot = declarations(ruleBody(media, ":root").body);
  const moreLight = declarations(ruleBody(media, ':root[data-theme="light"]').body);

  // `:root[data-theme="light"]` outranks `:root`, whichever comes first, so the light theme's own
  // values beat the media block's `:root` ones.
  return {
    dark: { ...root },
    light: { ...root, ...light },
    "dark, more contrast": { ...root, ...moreRoot },
    "light, more contrast": { ...root, ...moreRoot, ...light, ...moreLight },
  } satisfies Record<string, Tokens>;
}

// ---------------------------------------------------------------------------------------------
// Colour
// ---------------------------------------------------------------------------------------------

type Rgba = readonly [number, number, number, number];

function parseColour(value: string): Rgba {
  const hex = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const digits = hex[1] as string;
    const full =
      digits.length === 3
        ? digits
            .split("")
            .map((digit) => digit + digit)
            .join("")
        : digits;
    return [
      Number.parseInt(full.slice(0, 2), 16),
      Number.parseInt(full.slice(2, 4), 16),
      Number.parseInt(full.slice(4, 6), 16),
      1,
    ];
  }
  const rgb = value.match(/^rgba?\(([^)]+)\)$/);
  if (rgb) {
    const parts = (rgb[1] as string)
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map(Number);
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
  }
  throw new Error(`Cannot read the colour ${value}`);
}

function over(top: Rgba, below: Rgba): Rgba {
  const a = top[3];
  return [
    top[0] * a + below[0] * (1 - a),
    top[1] * a + below[1] * (1 - a),
    top[2] * a + below[2] * (1 - a),
    1,
  ];
}

function luminance([r, g, b]: Rgba): number {
  const channel = (value: number) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a: Rgba, b: Rgba): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** "hover over side": the tokens composited from the top down onto the last, solid one. */
function resolve(tokens: Tokens, spec: string): Rgba {
  const names = spec.split(" over ");
  const read = (name: string) => {
    const value = tokens[name];
    if (value === undefined) throw new Error(`No token --${name}`);
    return parseColour(value);
  };
  let colour = read(names[names.length - 1] as string);
  if (colour[3] < 1) throw new Error(`--${names.at(-1)} is translucent; say what it lies over`);
  for (let i = names.length - 2; i >= 0; i--) colour = over(read(names[i] as string), colour);
  return colour;
}

// ---------------------------------------------------------------------------------------------
// The pairs the window draws
// ---------------------------------------------------------------------------------------------

interface Pair {
  fg: string;
  bg: string;
  min: number;
  /** Where the window draws it. */
  where: string;
}

const TEXT = 4.5;
const UI = 3;

const SURFACES = ["bg", "side", "panel", "panel-2", "code"];

function onEach(fg: string, backgrounds: readonly string[], min: number, where: string): Pair[] {
  return backgrounds.map((bg) => ({ fg, bg, min, where }));
}

const PAIRS: Pair[] = [
  // Primary, secondary and muted text on the window, sidebar, panels, cards and code.
  ...onEach("ink", SURFACES, TEXT, "text"),
  ...onEach("ink-2", SURFACES, TEXT, "secondary text"),
  ...onEach("ink-3", SURFACES, TEXT, "muted text, placeholders, key hints"),
  // Hover and selection fills under text: sidebar rows, menu items, the palette's active row.
  ...onEach(
    "ink",
    ["hover over side", "active over side", "hover over panel", "active over panel"],
    TEXT,
    "a hovered or selected row's title",
  ),
  ...onEach(
    "ink-3",
    ["hover over side", "active over side", "hover over panel", "active over panel"],
    TEXT,
    "a hovered or selected row's subtitle and time",
  ),
  ...onEach("ink-2", ["hover over side", "hover over panel"], TEXT, "chips and counts"),
  ...onEach("ink", ["sel over panel"], TEXT, "a chosen option in a question card"),
  ...onEach("ink-3", ["sel over panel"], TEXT, "a chosen option's description"),
  // Accent text: links, "Manage models…", the Recommended tag.
  ...onEach("acc-text", [...SURFACES, "sel over panel", "active over side"], TEXT, "accent text"),
  // Text on fills.
  { fg: "acc-ink", bg: "acc", min: TEXT, where: "a primary button's label" },
  { fg: "on-red", bg: "red", min: TEXT, where: "a destructive button's label" },
  { fg: "on-amber", bg: "amber", min: TEXT, where: "the needs-you mark's “!”" },
  // Status colours as text.
  ...["amber", "blue", "red", "green"].flatMap((status) =>
    onEach(status, ["bg", "side", "panel", "panel-2"], TEXT, `${status} status text`),
  ),
  { fg: "amber", bg: "amber-bg over panel", min: TEXT, where: "a decision card's header" },
  // A command card's body (code): what the sandbox blocked, and a command run outside it.
  { fg: "red", bg: "code", min: TEXT, where: "what the sandbox blocked" },
  { fg: "amber", bg: "code", min: TEXT, where: "a command run outside the sandbox" },
  { fg: "red", bg: "red-bg over bg", min: TEXT, where: "an error notice" },
  { fg: "red", bg: "red-bg over panel", min: TEXT, where: "a red tag" },
  { fg: "green", bg: "ok-bg over panel", min: TEXT, where: "a green tag" },
  // Diffs and the terminal.
  { fg: "add-ink", bg: "add-bg over code", min: TEXT, where: "an added line" },
  { fg: "del-ink", bg: "del-bg over code", min: TEXT, where: "a removed line" },
  { fg: "add-ink", bg: "side", min: TEXT, where: "the title bar's +lines" },
  { fg: "del-ink", bg: "side", min: TEXT, where: "the title bar's −lines" },
  { fg: "term-ink", bg: "term-bg", min: TEXT, where: "terminal text" },
  // The focus ring, against what it sits on (it is drawn 1 px off the control).
  ...onEach("focus", SURFACES, UI, "the focus ring"),
  ...onEach("focus", ["sel over panel", "active over side"], UI, "the focus ring on a selection"),
  // Status marks in the sidebar, on a plain and on the selected row.
  ...["amber", "blue", "red", "acc-text", "ink-3"].flatMap((mark) =>
    onEach(mark, ["side", "active over side", "panel"], UI, `the ${mark} status mark`),
  ),
  { fg: "green", bg: "side", min: UI, where: "the model-ready dot" },
  // An agent's colour mark: on its card, its row in the Tasks pane and Settings → Subagents.
  ...["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"].flatMap((colour) =>
    onEach(`agent-${colour}`, ["bg", "side", "panel", "panel-2"], UI, `the ${colour} agent mark`),
  ),
  // Phase 6, the Dawgs tab: what a dawg needs, or why it failed, under its name and in its card's
  // foot; the roster's rows, hovered and open; a chosen starting role or drawing.
  // On a hovered or open row the line takes some ink too: see the test of the mixes below.
  ...onEach("ink-2", ["hover over side", "active over side"], TEXT, "a dawg's role in its row"),
  { fg: "red", bg: "red-bg over panel", min: TEXT, where: "a failed dawg's card" },
  { fg: "ink", bg: "sel over panel", min: TEXT, where: "a chosen role or drawing" },
  { fg: "acc-text", bg: "sel over panel", min: UI, where: "a chosen role's edge" },
  ...onEach("bg", ["ink-3"], UI, "the paused mark's bars"),
  // The marks' rings are the row's fills made solid.
  { fg: "acc-text", bg: "side-hover", min: UI, where: "the working mark on a hovered row" },
  { fg: "acc-text", bg: "side-active", min: UI, where: "the working mark on the open dawg" },
  // Milestone 6: a handoff's row (on the panel), its line on the window while the teammate works
  // (the sender's colour), the teammate's words in its run, and the first-handoff card's arrow.
  ...onEach("ink-3", ["panel", "panel-2"], TEXT, "who asked, and a finished step"),
  { fg: "green", bg: "panel", min: UI, where: "a handoff's done check" },
  { fg: "red", bg: "panel", min: TEXT, where: "why a handoff could not finish" },
  ...["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"].flatMap((colour) =>
    onEach(`agent-${colour}`, ["bg"], UI, `the ${colour} line of a handoff at work`),
  ),
  { fg: "ink-3", bg: "panel", min: UI, where: "the first-handoff card's arrow" },
  { fg: "ink", bg: "code", min: TEXT, where: "what the sender asked, on the first-handoff card" },
  // Milestone 9: a proposal's note that characters were written out, and its ticked boxes.
  { fg: "ink", bg: "amber-bg over panel", min: TEXT, where: "a proposal's written-out note" },
  { fg: "amber", bg: "amber-bg over panel", min: UI, where: "the written-out note's mark" },
  { fg: "panel", bg: "acc-text", min: UI, where: "a ticked grant's check" },
  // Phase 6, milestone 5: the "Remembered" line in a chat, struck through once undone; in the
  // Memory view, its pages hovered and chosen, "New today", code in a note, and a note that
  // changed since it was opened.
  ...onEach("ink", ["hover over bg"], TEXT, "the Remembered line's word, and code in a note"),
  ...onEach("ink-2", ["hover over bg"], TEXT, "the Remembered line, and a hovered page's name"),
  ...onEach("ink-3", ["hover over bg"], TEXT, "a forgotten line, struck through"),
  ...onEach("ink-2", ["hover over bg"], TEXT, "the New today tag"),
  { fg: "ink", bg: "active over bg", min: TEXT, where: "the page of the Memory view that shows" },
  { fg: "ink-3", bg: "active over bg", min: UI, where: "the icon of the page that shows" },
  { fg: "amber", bg: "amber-bg over bg", min: TEXT, where: "a note changed since it was opened" },
  { fg: "ink-2", bg: "amber-bg over bg", min: TEXT, where: "what the person wrote, folded" },
  { fg: "ink", bg: "amber-bg over bg", min: TEXT, where: "what the person wrote, open" },
  // Phase 6, milestone 13: the Activity view's runs, plain, hovered and open, with what each is
  // and whether its report waits; the count of reports on the tab; a run that waits, above a
  // chat; the roster's "All dawgs are paused".
  ...onEach("ink-3", ["bg", "hover over bg", "active over bg"], TEXT, "where a run came from"),
  // On a hovered or open run, amber and red take some ink (see the mixes below).
  ...["amber", "red"].flatMap((word) => onEach(word, ["bg"], TEXT, `a run's word in ${word}`)),
  ...onEach("ink-2", ["bg", "hover over bg", "active over bg"], TEXT, "a run's word"),
  ...onEach("blue", ["bg", "hover over bg", "active over bg"], UI, "a report's unread dot"),
  ...["green", "ink-2", "ink-3", "acc-text"].flatMap((mark) =>
    onEach(mark, ["bg", "active over bg", "panel-2"], UI, `a run's ${mark} mark`),
  ),
  { fg: "bg", bg: "blue", min: TEXT, where: "the count of reports to read" },
  { fg: "amber", bg: "amber-bg over bg", min: TEXT, where: "a run that waits, above a chat" },
  { fg: "ink-2", bg: "hover over side", min: TEXT, where: "All dawgs are paused" },
  // Phase 6, milestone 8: group chats. The Lead tag (on a picked dawg it lies on the panel); the
  // member turns' lines and the pause line on the window; the pressed half of the menu's choice
  // and the rounds' count on the panel; a picked dawg's role; the people `@` offers.
  { fg: "ink-2", bg: "panel", min: TEXT, where: "the Lead tag on a picked dawg" },
  ...onEach("ink-2", ["hover over bg"], TEXT, "the Lead tag on a member's message"),
  ...onEach("ink-3", ["bg"], TEXT, "a pass, or a member passed over"),
  ...onEach("ink-2", ["bg"], TEXT, "a member at work, and the pause line"),
  { fg: "red", bg: "bg", min: TEXT, where: "a member that could not answer" },
  { fg: "amber", bg: "bg", min: TEXT, where: "a member handed it to the person" },
  { fg: "ink", bg: "panel", min: TEXT, where: "the chosen half of a choice, the rounds' count" },
  { fg: "ink-2", bg: "hover over panel", min: TEXT, where: "the other half, and − and +" },
  { fg: "ink-2", bg: "hover over bg", min: TEXT, where: "− and + on the form" },
  { fg: "ink-3", bg: "sel over panel", min: TEXT, where: "a picked dawg's role" },
  ...onEach("ink-3", ["panel", "active over panel"], TEXT, "a member's role in the @ menu"),
  // Phase 6, milestone 17: the Workspace view. The meter's fill on its track, full or over; a
  // copy's changed files hovered or open, with their counts; a diff's hunk lines; the line that
  // says a branch was brought in.
  { fg: "acc-text", bg: "hover over panel", min: UI, where: "the meter's fill" },
  { fg: "red", bg: "hover over panel", min: UI, where: "the meter's fill over the limit" },
  ...onEach("ink", ["hover over panel"], TEXT, "a copy's changed file, hovered or open"),
  ...onEach("add-ink", ["panel", "hover over panel"], TEXT, "a changed file's +lines"),
  ...onEach("del-ink", ["panel", "hover over panel"], TEXT, "a changed file's −lines"),
  { fg: "ink-3", bg: "code", min: TEXT, where: "a diff's hunk line" },
  { fg: "ink", bg: "ok-bg over panel", min: TEXT, where: "a branch brought in" },
  { fg: "ink-2", bg: "ok-bg over panel", min: TEXT, where: "how to look at a branch brought in" },
  { fg: "green", bg: "ok-bg over panel", min: UI, where: "a branch brought in, its check" },
  // Phase 6, milestone 15: a job's card on the panel: its icon and Paused tag, its cron, the mark
  // of its last run, the caught-up line, "Open the report"; its schedule editor on panel-2, the
  // days on their fill and the one picked; why its jobs file is not used.
  ...onEach("ink-2", ["hover over panel"], UI, "a job's clock icon"),
  ...["green", "ink-2", "ink-3", "acc-text", "amber", "red"].flatMap((mark) =>
    onEach(mark, ["panel"], UI, `a job's last run, its ${mark} mark`),
  ),
  ...onEach("ink-3", ["hover over panel"], UI, "the caught-up line's clock"),
  ...onEach("ink-2", ["hover over panel-2"], TEXT, "a day not picked, in the schedule editor"),
  { fg: "ink", bg: "panel", min: TEXT, where: "the day picked, in the schedule editor" },
  { fg: "red", bg: "panel-2", min: TEXT, where: "a schedule the engine refused" },
  { fg: "amber", bg: "amber-bg over bg", min: TEXT, where: "why a dawg's jobs file is not used" },
];

/** Under Increase contrast, lines and borders are strong enough to find a control by its edge. */
const MORE_CONTRAST_PAIRS: Pair[] = [
  ...onEach("line-2", ["bg", "side", "panel", "panel-2"], UI, "field and button borders"),
  ...onEach("edge", ["bg", "side", "panel", "panel-2"], UI, "the composer's edge"),
  ...onEach("ink-3", ["bg", "side", "panel"], 7, "muted text, near secondary"),
];

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

const THEMES = readThemes();

/** Phase 6: a dawg's picture, its colour on a tile of its colour mixed into the panel. */
function tileContrast(tokens: Tokens, colour: string): number {
  const ink = resolve(tokens, `agent-${colour}`);
  const panel = resolve(tokens, "panel");
  const share = Number.parseFloat(tokens["dawg-tile"] ?? "") / 100;
  const mixed = (i: 0 | 1 | 2) => ink[i] * share + panel[i] * (1 - share);
  return contrastRatio(ink, [mixed(0), mixed(1), mixed(2), 1]);
}

function failures(tokens: Tokens, pairs: readonly Pair[]): string[] {
  return pairs.flatMap((pair) => {
    const ratio = contrastRatio(resolve(tokens, pair.fg), resolve(tokens, pair.bg));
    return ratio + 1e-9 >= pair.min
      ? []
      : [`--${pair.fg} on ${pair.bg} (${pair.where}): ${ratio.toFixed(2)}:1, needs ${pair.min}:1`];
  });
}

describe("contrast of the design tokens", () => {
  it("computes ratios as WCAG does", () => {
    expect(contrastRatio(parseColour("#000"), parseColour("#fff"))).toBeCloseTo(21, 5);
    expect(contrastRatio(parseColour("#777777"), parseColour("#ffffff"))).toBeCloseTo(4.48, 2);
    expect(over(parseColour("rgba(255, 255, 255, 0.5)"), parseColour("#000000"))[0]).toBe(127.5);
  });

  it.each(Object.entries(THEMES))("meets WCAG 2.2 AA in %s", (_name, tokens) => {
    expect(failures(tokens, PAIRS)).toEqual([]);
  });

  it.each([
    ["dark, more contrast", THEMES["dark, more contrast"]],
    ["light, more contrast", THEMES["light, more contrast"]],
  ])("strengthens lines and muted text in %s", (_name, tokens) => {
    expect(failures(tokens, MORE_CONTRAST_PAIRS)).toEqual([]);
    expect(tokens["focus-width"]).toBe("3px");
  });

  it.each(Object.entries(THEMES))(
    "draws each dawg's head clearly on its tile in %s",
    (_name, tokens) => {
      const colours = ["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"];
      const weak = colours.filter((colour) => tileContrast(tokens, colour) < UI);
      expect(weak).toEqual([]);
      // The solid fills behind a mark are the row's own, over the sidebar.
      const solid = (name: string, fill: string) =>
        contrastRatio(resolve(tokens, name), resolve(tokens, `${fill} over side`));
      expect(solid("side-hover", "hover")).toBeLessThan(1.05);
      expect(solid("side-active", "active")).toBeLessThan(1.05);
    },
  );

  it.each(Object.entries(THEMES))(
    "keeps a dawg's line readable on its row in %s",
    (_name, tokens) => {
      // Roster.module.css: amber and red mixed with this much ink on a hovered or open row.
      const mix = (colour: string, share: number): Rgba => {
        const a = resolve(tokens, colour);
        const b = resolve(tokens, "ink");
        return [0, 1, 2]
          .map((i) => (a[i] ?? 0) * share + (b[i] ?? 0) * (1 - share))
          .concat(1) as unknown as Rgba;
      };
      for (const colour of ["amber", "red"]) {
        // Milestone 13: and a run's word on its hovered or open row in Activity.
        for (const fill of [
          "hover over side",
          "active over side",
          "hover over bg",
          "active over bg",
        ]) {
          const ratio = contrastRatio(mix(colour, 0.75), resolve(tokens, fill));
          expect(ratio, `${colour} on ${fill}`).toBeGreaterThanOrEqual(TEXT);
        }
      }
    },
  );

  it("draws a 2 px focus ring by default", () => {
    expect(THEMES.dark["focus-width"]).toBe("2px");
    expect(THEMES.light["focus-width"]).toBe("2px");
  });
});
