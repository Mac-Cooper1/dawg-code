/** Reading a workflow script's `meta` without running it. */
import { describe, expect, it } from "vitest";
import { isCommandName, mentionsImport, parseScript } from "./script.ts";

describe("parseScript", () => {
  it("reads meta as written, and keeps the body's line numbers", () => {
    const parsed = parseScript(`// A leading comment.
export const meta = {
  name: 'audit-routes',
  description: "Audits every route \\u2014 twice",
  phases: ['Find', { title: 'Audit', description: \`Per file\` }],
  version: 2,
};
const x = await agent('go')
return x`);
    expect(parsed.meta).toEqual({
      name: "audit-routes",
      description: "Audits every route — twice",
      phases: [
        { title: "Find", description: null },
        { title: "Audit", description: "Per file" },
      ],
    });
    expect(parsed.ignoredMetaKeys).toEqual(["version"]);
    expect(parsed.body.split("\n")[7]).toBe("const x = await agent('go')");
    expect(parsed.body).not.toContain("audit-routes");
  });

  it("refuses meta that is not a plain literal, or not first", () => {
    const cases: [string, RegExp][] = [
      ["const a = 1\nexport const meta = { name: 'x', description: 'y' }", /must begin with/],
      ["export const meta = { name: NAME, description: 'y' }", /./],
      ["export const meta = { ...base, name: 'x', description: 'y' }", /./],
      // A placeholder in a template: "$" and "{" apart, so this file holds no placeholder itself.
      ["export const meta = { name: `x$" + "{1}`, description: 'y' }", /./],
      ["export const meta = { name: f(), description: 'y' }", /./],
      ["export const meta = { description: 'y' }", /name/],
      ["export const meta = { name: 'x', description: 'y', phases: ['A', 'A'] }", /./],
      ["export const meta = { name: 'two\\nlines', description: 'y' }", /./],
    ];
    for (const [script, message] of cases) {
      expect(() => parseScript(script), script).toThrow(message);
    }
  });

  it("refuses a script that imports anything, but not the word in strings or comments", () => {
    const head = "export const meta = { name: 'x', description: 'y' }\n";
    for (const body of [
      "const fs = await import('node:fs')",
      "import fs from 'fs'",
      "import { a } from 'b'",
      "import.meta.url",
      "import * as x from 'y'",
    ]) {
      expect(() => parseScript(head + body), body).toThrow(/import/);
    }
    for (const body of [
      "log('import(x) is not run')",
      "// import('x')\nreturn 1",
      "/* import x from 'y' */ return 1",
      "return `import($" + "{1})`",
      "const o = { import: 1 }; return o.import",
      "return /import\\(/.test('x')",
    ]) {
      expect(() => parseScript(head + body), body).not.toThrow();
    }
  });

  it("refuses a script past the size limit", () => {
    expect(() =>
      parseScript(`export const meta = { name: 'x', description: 'y' }\n${"//".repeat(200_000)}`),
    ).toThrow(/at most/);
  });
});

describe("helpers", () => {
  it("knows a command name", () => {
    expect(isCommandName("audit-routes")).toBe(true);
    expect(isCommandName("a.b_c")).toBe(true);
    expect(isCommandName("-x")).toBe(false);
    expect(isCommandName("with space")).toBe(false);
    expect(isCommandName("x".repeat(65))).toBe(false);
  });

  it("finds import as code only", () => {
    expect(mentionsImport("await import('x')")).toBe(true);
    expect(mentionsImport("const s = 'import(x)'")).toBe(false);
  });
});
