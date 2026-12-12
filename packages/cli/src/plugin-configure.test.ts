/**
 * Round 9: `dawg plugin configure`, `install --config`, questions in a terminal, refusals where
 * nobody can be asked, dependencies offered one at a time, and `-p` refusing to turn on a plugin
 * whose values are missing. Temporary HOME and data root; sensitive values in the file store.
 */
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";
import { runPlugin } from "./plugin.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
/** A made-up secret, assembled at run time. */
const secret = () => ["tok", "-test-", "9876", "abcd"].join("");

async function put(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

async function writePlugin(dir: string, extra: Record<string, unknown> = {}): Promise<void> {
  await put(
    path.join(dir, ".claude-plugin", "plugin.json"),
    json({
      name: "acme",
      version: "1.0.0",
      userConfig: {
        region: {
          type: "string",
          title: "Region",
          description: "Where it runs",
          required: true,
          options: ["eu", "us"],
        },
        token: {
          type: "string",
          title: "Token",
          description: "Its key",
          sensitive: true,
          required: true,
        },
        retries: { type: "number", title: "Retries", description: "How often", min: 0, max: 5 },
      },
      ...extra,
    }),
  );
  await put(path.join(dir, "commands", "hello.md"), "---\ndescription: Hi\n---\nSay hi.\n");
}

const MANY_RUNS = 120_000;

describe("dawg plugin configure", () => {
  it(
    "installs with --config, lists values without showing a sensitive one, and saves stdin all or none",
    async () => {
      h = await startHarness();
      const src = path.join(h.root, "src", "acme");
      await writePlugin(src);
      const installed = await h.run(["plugin", "install", src, "--yes", "--config", "region=eu"]);
      expect(installed.code).toBe(EXIT.ok);
      expect(installed.stdout).toContain("2 values not yet set (1 required): token, retries");

      const listed = await h.run(["plugin", "configure", "acme@direct"]);
      expect(listed.stdout).toContain("region  Region (required, set)");
      expect(listed.stdout).toContain("token  Token (required, sensitive, not set)");
      expect(listed.stdout).toContain("--values-stdin");

      // A key it does not ask for: nothing is saved, exit 1, the reason on stderr.
      const token = secret();
      const refused = await h.run(
        ["plugin", "configure", "acme@direct", "--values-stdin", "--json"],
        {
          stdin: JSON.stringify({ token, colour: "red" }),
        },
      );
      expect(refused.code).toBe(EXIT.error);
      expect(JSON.parse(refused.stdout)).toMatchObject({ refused: { option: "colour" } });
      expect(refused.stderr).toContain("none were saved");
      expect(refused.stderr).not.toContain(token);
      const secretsFile = path.join(h.dawgHome, "plugin-secrets.json");
      expect(await readFile(secretsFile, "utf8").catch(() => "")).not.toContain(token);

      const saved = await h.run(["plugin", "configure", "acme@direct", "--values-stdin"], {
        stdin: JSON.stringify({ token, retries: "3" }),
      });
      expect(saved.code).toBe(EXIT.ok);
      expect(saved.stdout).toContain("Configuration saved.");
      expect(await readFile(secretsFile, "utf8")).toContain(token);
      const config = await readFile(path.join(h.dawgHome, "plugins", "config.json"), "utf8");
      expect(config).not.toContain(token);

      const shown = JSON.parse(
        (await h.run(["plugin", "configure", "acme@direct", "--json"])).stdout,
      );
      expect(shown.inputs).toEqual({ region: "eu", retries: 3 });
      expect(shown.unconfigured).toEqual([]);
      expect(shown.choices).toEqual({ region: ["eu", "us"] });
      expect(JSON.stringify(shown)).not.toContain(token);
      expect((await h.run(["plugin", "list"])).stdout).not.toContain(token);
    },
    MANY_RUNS,
  );

  it(
    "refuses to turn on a plugin whose values are missing, in the shell and in -p",
    async () => {
      h = await startHarness({ script: [text("ok")] });
      const src = path.join(h.root, "src", "acme");
      await writePlugin(src, { defaultEnabled: false });
      expect((await h.run(["plugin", "install", src, "--yes"])).code).toBe(EXIT.ok);
      const shell = await h.run(["plugin", "enable", "acme@direct"]);
      expect(shell.code).toBe(EXIT.usage);
      expect(shell.stderr).toContain("needs values before it can be turned on: region, token");
      const headless = await h.run([
        "-p",
        "/plugin enable acme@direct",
        "--endpoint",
        h.mock.baseUrl,
      ]);
      expect(`${headless.stdout}${headless.stderr}`).toContain(
        "needs values before it can be turned on",
      );
    },
    MANY_RUNS,
  );
});

/** A pretend terminal: answers come from `answers`, output is kept. */
function terminal(home: string, cwd: string): { io: Io; output: () => string } {
  const stdout = new PassThrough() as PassThrough & { isTTY?: boolean };
  let written = "";
  stdout.on("data", (chunk: Buffer) => {
    written += chunk.toString("utf8");
  });
  const io: Io = {
    stdin: Object.assign(Readable.from([]), { isTTY: true }),
    stdout: Object.assign(stdout, { isTTY: true }),
    stderr: stdout,
    env: { HOME: home, DAWG_HOME: path.join(home, ".dawg"), DAWG_CREDENTIAL_STORE: "file" },
    cwd,
    onSignal: () => () => {},
    exitNow: () => {
      throw new Error("exit");
    },
  };
  return { io, output: () => written };
}

describe("questions in a terminal", () => {
  it("asks for the values a plugin needs after installing it, and offers each dependency", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dawg-cli-values-"));
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    await mkdir(project, { recursive: true });
    const market = path.join(root, "market");
    await put(
      path.join(market, ".claude-plugin", "marketplace.json"),
      json({
        name: "tools",
        owner: { name: "Tools" },
        plugins: [
          { name: "acme", source: "./acme" },
          { name: "lib", source: "./lib" },
        ],
      }),
    );
    await writePlugin(path.join(market, "acme"), { dependencies: ["lib"] });
    await put(
      path.join(market, "lib", ".claude-plugin", "plugin.json"),
      json({ name: "lib", version: "1.0.0" }),
    );
    const { io, output } = terminal(home, project);
    const token = secret();
    const asked: [string, boolean][] = [];
    const answers = ["mars", "eu", token];
    const deps = {
      ask: async (question: string, sensitive: boolean) => {
        asked.push([question.split("\n")[0] as string, sensitive]);
        return answers.shift() ?? "";
      },
      confirm: async () => true,
    };
    expect(await runPlugin(["marketplace", "add", market], io, deps)).toBe(EXIT.ok);
    expect(await runPlugin(["install", "acme@tools"], io, deps)).toBe(EXIT.ok);
    // A wrong answer is asked again; the sensitive one is read unechoed; optional ones wait.
    expect(asked).toEqual([
      ["Region (one of eu, us)", false],
      ["Region (one of eu, us)", false],
      ["Token (not shown as you type)", true],
    ]);
    expect(output()).toContain("Region should be one of: eu, us.");
    expect(output()).toContain("1 value not yet set: retries");
    expect(output()).toContain("Installed lib@tools");
    expect(output()).not.toContain(token);
    // Turning it on asks for the unset optional one; Enter skips it.
    answers.push("");
    expect(await runPlugin(["enable", "acme@tools"], io, deps)).toBe(EXIT.ok);
    expect(asked.at(-1)?.[0]).toContain("Retries");
  });
});
