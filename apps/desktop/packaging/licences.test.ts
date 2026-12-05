/**
 * The licence rules for what ships (PLAN.md section 12) and the pieces of the notices file.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  collectShippedPackages,
  declaredLicence,
  decodeEntities,
  judgeLicence,
  LicenceExpressionError,
  licenceFiles,
  licenceOptions,
  licenceProblems,
  parseChromiumCredits,
} from "./licences.ts";

describe("licence expressions", () => {
  it("reads a single licence, a choice, and licences that apply together", () => {
    expect(licenceOptions("MIT")).toEqual([["MIT"]]);
    expect(licenceOptions("(MIT OR Apache-2.0)")).toEqual([["MIT"], ["Apache-2.0"]]);
    expect(licenceOptions("MIT AND Zlib")).toEqual([["MIT", "Zlib"]]);
    // AND binds tighter than OR, and distributes over a bracketed choice.
    expect(licenceOptions("MPL-2.0 OR MIT AND BSD-3-Clause")).toEqual([
      ["MPL-2.0"],
      ["MIT", "BSD-3-Clause"],
    ]);
    expect(licenceOptions("(MIT OR ISC) AND BSD-2-Clause")).toEqual([
      ["MIT", "BSD-2-Clause"],
      ["ISC", "BSD-2-Clause"],
    ]);
    expect(licenceOptions("GPL-2.0-only WITH Classpath-exception-2.0 or MIT")).toEqual([
      ["GPL-2.0-only WITH Classpath-exception-2.0"],
      ["MIT"],
    ]);
  });

  it("refuses what is not an expression", () => {
    for (const bad of ["", "MIT OR", "(MIT", "MIT)", "OR MIT", "MIT WITH", "MIT Apache-2.0"]) {
      expect(() => licenceOptions(bad), bad).toThrow(LicenceExpressionError);
    }
  });
});

describe("judging a package's licence", () => {
  it("allows PLAN.md's licences, and a choice with one of them, saying which is used", () => {
    for (const licence of ["MIT", "Apache-2.0", "ISC", "0BSD", "BSD-2-Clause", "BSD-3-Clause"]) {
      expect(judgeLicence(licence)).toEqual({ ok: true, usedUnder: licence });
    }
    // DOMPurify and node-forge offer a choice; the first allowed option is the one used.
    expect(judgeLicence("(MPL-2.0 OR Apache-2.0)")).toEqual({ ok: true, usedUnder: "Apache-2.0" });
    expect(judgeLicence("(BSD-3-Clause OR GPL-2.0)")).toEqual({
      ok: true,
      usedUnder: "BSD-3-Clause",
    });
    expect(judgeLicence("MIT AND ISC")).toEqual({ ok: true, usedUnder: "MIT AND ISC" });
  });

  it("refuses anything else, and a package that declares nothing", () => {
    for (const refused of [
      "GPL-3.0",
      "MPL-2.0",
      "BlueOak-1.0.0",
      "Python-2.0",
      "WTFPL",
      "MIT AND Zlib",
      "Apache-2.0 WITH LLVM-exception",
      "Apache-2.0+",
      "SEE LICENSE IN LICENSE.md",
    ]) {
      expect(judgeLicence(refused).ok, refused).toBe(false);
    }
    expect(judgeLicence(null)).toEqual({ ok: false, reason: "it declares no licence" });
    expect(judgeLicence("  ")).toEqual({ ok: false, reason: "it declares no licence" });
  });

  it("reads the licence from package.json in each of its shapes", () => {
    expect(declaredLicence({ license: "MIT" })).toBe("MIT");
    expect(declaredLicence({ license: { type: "ISC", url: "x" } })).toBe("ISC");
    expect(declaredLicence({ licenses: [{ type: "MIT" }] })).toBe("MIT");
    expect(declaredLicence({ licenses: [{ type: "MIT" }, "Apache-2.0"] })).toBe(
      "(MIT OR Apache-2.0)",
    );
    expect(declaredLicence({})).toBeNull();
  });
});

describe("packages and licence files on disk", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "dawg-licences-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function pkg(dir: string, manifest: Record<string, unknown>, files: string[] = []) {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "package.json"), JSON.stringify(manifest));
    for (const file of files) await writeFile(path.join(dir, file), `${file}\n`);
  }

  it("follows production dependencies and required peers, never development ones", async () => {
    const app = path.join(root, "apps", "app");
    const modules = path.join(root, "node_modules");
    await pkg(app, {
      name: "app",
      dependencies: { "@us/engine": "workspace:*", left: "1" },
      optionalDependencies: { absent: "1" },
      devDependencies: { tool: "1" },
      peerDependencies: { "app-peer": "1" },
    });
    // A workspace package, linked in as pnpm does.
    await pkg(path.join(root, "packages", "engine"), {
      name: "@us/engine",
      version: "0.0.0",
      license: "Apache-2.0",
      dependencies: { right: "2" },
    });
    await mkdir(path.join(app, "node_modules", "@us"), { recursive: true });
    await symlink(
      path.join(root, "packages", "engine"),
      path.join(app, "node_modules", "@us", "engine"),
    );
    await pkg(path.join(modules, "left"), {
      name: "left",
      version: "1.0.0",
      license: "MIT",
      repository: "github:someone/left",
      peerDependencies: { needed: "1", extra: "1" },
      peerDependenciesMeta: { extra: { optional: true } },
    });
    // A nested copy wins over the hoisted one, as Node's lookup does.
    await pkg(path.join(modules, "right"), { name: "right", version: "1.0.0", license: "MIT" });
    await pkg(path.join(root, "packages", "engine", "node_modules", "right"), {
      name: "right",
      version: "2.0.0",
      license: "(GPL-2.0 OR ISC)",
    });
    await pkg(path.join(modules, "needed"), { name: "needed", version: "3.0.0", license: "ISC" });
    await pkg(path.join(modules, "extra"), { name: "extra", version: "1.0.0", license: "GPL-3.0" });
    await pkg(path.join(modules, "tool"), { name: "tool", version: "1.0.0", license: "GPL-3.0" });
    await pkg(path.join(modules, "app-peer"), { name: "app-peer", version: "1.0.0" });

    const shipped = await collectShippedPackages(app);
    expect(shipped.map((entry) => `${entry.name}@${entry.version}`)).toEqual([
      "@us/engine@0.0.0",
      "left@1.0.0",
      "needed@3.0.0",
      "right@2.0.0",
    ]);
    expect(shipped.find((entry) => entry.name === "@us/engine")?.workspace).toBe(true);
    expect(shipped.find((entry) => entry.name === "left")).toMatchObject({
      workspace: false,
      declared: "MIT",
      homepage: "https://github.com/someone/left",
    });
    expect(licenceProblems(shipped)).toEqual([]);

    await pkg(path.join(modules, "needed"), { name: "needed", version: "3.0.0", license: "WTFPL" });
    expect(licenceProblems(await collectShippedPackages(app))).toEqual([
      { package: "needed@3.0.0", reason: "WTFPL is not on PLAN.md's list" },
    ]);
  });

  it("stops when a required dependency is not installed", async () => {
    await pkg(root, { name: "app", dependencies: { missing: "1" } });
    await expect(collectShippedPackages(root)).rejects.toThrow("needs missing");
  });

  it("finds licence and notice files, LICENSE first", async () => {
    await pkg(root, { name: "x" }, [
      "NOTICE",
      "COPYING",
      "LICENSE-MIT",
      "LICENCE.txt",
      "UNLICENSE",
      "README.md",
    ]);
    expect((await licenceFiles(root)).map((file) => path.basename(file))).toEqual([
      "LICENCE.txt",
      "LICENSE-MIT",
      "COPYING",
      "NOTICE",
      "UNLICENSE",
    ]);
  });
});

describe("Chromium's credits", () => {
  it("reads each component's name, homepage and licence as plain text", () => {
    const html = `<html><body>
      <div class="product">
        <span class="title">libpng &amp; zlib</span>
        <span class="homepage"><a href="https://example.org/?a=1&amp;b=2">homepage</a></span>
        <input type="checkbox" hidden id="0"><label for="0">show license</label>
        <div class="licence"><pre>Copyright &lt;c&gt; &#169; &#x41;\r\nline two
</pre></div>
      </div>
      <div class="product">
        <span class="title">no homepage</span>
        <div class="licence"><pre>MIT</pre></div>
      </div>
    </body></html>`;
    expect(parseChromiumCredits(html)).toEqual([
      {
        title: "libpng & zlib",
        homepage: "https://example.org/?a=1&b=2",
        licence: "Copyright <c> © A\nline two",
      },
      { title: "no homepage", homepage: null, licence: "MIT" },
    ]);
  });

  it("fails on a file with no entries, so a changed format is noticed", () => {
    expect(() => parseChromiumCredits("<html></html>")).toThrow("no entries");
  });

  it("decodes named and numbered entities, and leaves unknown ones", () => {
    expect(decodeEntities("&quot;a&quot; &apos;b&apos; &#38; &unknown;")).toBe(
      "\"a\" 'b' & &unknown;",
    );
  });
});

describe("what the app ships today", () => {
  it("is all under PLAN.md's licences", async () => {
    const shipped = await collectShippedPackages(path.resolve(import.meta.dirname, ".."));
    expect(shipped.length).toBeGreaterThan(100);
    expect(shipped.some((entry) => entry.name === "node-pty")).toBe(true);
    // electron-builder and its build-time tree stay out: they are development dependencies.
    expect(shipped.some((entry) => entry.name === "electron-builder")).toBe(false);
    expect(licenceProblems(shipped)).toEqual([]);
  });
});
