/**
 * The README's examples compile against the package as it is: every ```ts block is type-checked
 * on its own, with zod for the tool schemas.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");

it("compiles the README's examples", async () => {
  const readme = await readFile(path.join(here, "../README.md"), "utf8");
  const blocks = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
  expect(blocks.length).toBeGreaterThanOrEqual(5);
  const dir = await mkdtemp(path.join(tmpdir(), "dawg-sdk-readme-"));
  try {
    await Promise.all(
      blocks.map((block, i) => writeFile(path.join(dir, `example-${i + 1}.mts`), block)),
    );
    await writeFile(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          lib: ["ES2023"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noUncheckedIndexedAccess: true,
          noEmit: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
          types: ["node"],
          typeRoots: [path.join(repo, "node_modules/@types")],
          paths: {
            "@dawg/sdk": [path.join(repo, "packages/sdk/src/index.ts")],
            zod: [path.join(repo, "packages/sdk/node_modules/zod/index.d.ts")],
          },
        },
        include: ["*.mts"],
      }),
    );
    const tsc = path.join(repo, "node_modules/typescript/bin/tsc");
    const outcome = await run(process.execPath, [tsc, "-p", dir], { cwd: dir }).then(
      () => "",
      (error: { stdout?: string; stderr?: string; message: string }) =>
        `${error.stdout ?? ""}${error.stderr ?? ""}` || error.message,
    );
    expect(outcome).toBe("");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
