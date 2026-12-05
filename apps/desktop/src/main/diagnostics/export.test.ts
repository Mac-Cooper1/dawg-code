/**
 * Export diagnostics: what goes in, with and without the transcript, what is taken out, and the
 * zip itself (made with macOS's `ditto`, so that part runs on macOS only). Everything is in a
 * temporary data root; nothing reads the person's own files.
 */
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { CompatItem } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mockModelsState } from "../../shared/mock-models.ts";
import {
  createDiagnosticsService,
  type DiagnosticsPlan,
  type DiagnosticsSources,
  diagnosticsName,
  llamaServerVersion,
  MAX_CRASH_REPORTS,
  MAX_TRANSCRIPT_BYTES,
  planDiagnostics,
  planEntries,
  previewOf,
  writeDiagnosticsZip,
} from "./export.ts";
import { REDACTED } from "./redact.ts";

const run = promisify(execFile);

/** Made up, and joined when the test runs, so secret scanners don't take it for a leaked key. */
const KEY = ["sk-proj-", "AbCdEfGhIjKlMnOpQrStUv0123456789"].join("");
const HELD = "held-server-key-1234";

let root: string;
let home: string;
let dataRoot: string;
let project: string;
let transcript: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-diagnostics-test-"));
  home = path.join(root, "home");
  dataRoot = path.join(home, ".dawg");
  project = path.join(home, "code", "tally");
  transcript = path.join(dataRoot, "projects", "tally-1a2b", "sessions", "fix.jsonl");
  await mkdir(path.join(dataRoot, "logs"), { recursive: true });
  await mkdir(path.dirname(transcript), { recursive: true });
  await writeFile(
    path.join(dataRoot, "logs", "main.log"),
    [
      "2026-12-05T10:00:00.000Z starting",
      `2026-12-05T10:00:01.000Z [engine-host] connecting with Authorization: Bearer ${KEY}`,
      '2026-12-05T10:00:02.000Z [engine-host] {"type":"prompt","text":"rename the auth helper"}',
      `2026-12-05T10:00:03.000Z the server key is ${HELD}`,
    ].join("\n"),
  );
  await writeFile(path.join(dataRoot, "logs", "main.log.1"), "older lines\n");
  await writeFile(
    path.join(dataRoot, "logs", "runtime.log"),
    "llama-server ready on 127.0.0.1:8080\n",
  );
  await writeFile(
    transcript,
    `${JSON.stringify({ role: "user", content: `use the key ${KEY} to call the API` })}\n`,
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function item(
  status: CompatItem["status"],
  name: string,
  file: string,
  notes: string[] = [],
): CompatItem {
  return {
    kind: "skill",
    name,
    status,
    notes,
    source: { path: file, origin: "claude", scope: "user" },
  };
}

function sources(overrides: Partial<DiagnosticsSources> = {}): DiagnosticsSources {
  const models = mockModelsState("installed");
  return {
    dataRoot,
    homeDir: home,
    app: { version: "0.5.0", packaged: true, arch: "arm64", translated: false },
    versions: { electron: "45.4.1", chrome: "146.0.7680.65", node: "24.11.0", v8: "14.6" },
    protocolVersion: 2,
    modelsState: async () => ({
      ...models,
      servers: [
        ...models.servers,
        {
          id: "remote:abc",
          kind: "remote",
          url: "https://me:pa55word@llm.example.com/v1",
          reachable: true,
          modelIds: [],
          hasKey: true,
        },
      ],
    }),
    desktopSettings: async () => ({ appearance: "dark", notifications: true }),
    runtimeVersion: async () => "llama.cpp version: 7212 (2a9f4b1), built with Apple clang",
    compatReport: async (projectDir) =>
      projectDir === null
        ? {
            items: [
              item("loaded", "review", path.join(home, ".claude", "skills", "review", "SKILL.md")),
              item(
                "partly-supported",
                "deploy",
                path.join(home, ".claude", "skills", "deploy", "SKILL.md"),
                ["The model field is ignored."],
              ),
            ],
          }
        : {
            items: [
              item("loaded", "lint", path.join(project, ".claude", "skills", "lint", "SKILL.md")),
              item(
                "needs-approval",
                "format on save",
                path.join(project, ".claude", "settings.json"),
                ["Runs a command from this project."],
              ),
            ],
          },
    transcriptFile: async () => transcript,
    now: () => new Date(2026, 11, 5, 10, 42),
    secrets: () => [HELD],
    ...overrides,
  };
}

const REQUEST = { projectDir: "", sessionId: "fix" };

function request(withProject = true) {
  return {
    ...REQUEST,
    projectDir: withProject ? project : null,
    sessionId: withProject ? "fix" : null,
  };
}

const NOTHING_TICKED = { includeTranscript: false, includeCrashReports: false };
const EVERYTHING_TICKED = { includeTranscript: true, includeCrashReports: true };

/** A fake minidump in the data root's crash folder, dated that day of December 2026. */
async function putCrashDump(name: string, day = 1): Promise<string> {
  const dir = path.join(dataRoot, "crashes", "completed");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await writeFile(file, `MDMP fake dump with the prompt "rename the auth helper" in it`);
  const time = new Date(2026, 11, day);
  await utimes(file, time, time);
  return file;
}

async function entry(
  plan: DiagnosticsPlan,
  name: string,
  choices: typeof NOTHING_TICKED = NOTHING_TICKED,
): Promise<string> {
  const found = planEntries(plan, choices).find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no ${name}`);
  const data = await found.read();
  if (!data) throw new Error(`${name} could not be read`);
  return data.toString("utf8");
}

describe("what an export holds", () => {
  it("lists every part before anything is saved, the transcript and crash reports apart", async () => {
    const preview = previewOf(await planDiagnostics(sources(), request()));
    expect(preview.suggestedName).toBe("dawg-code-diagnostics-2026-12-05-1042.zip");
    expect(preview.sections.map((part) => part.id)).toEqual([
      "logs",
      "hardware",
      "versions",
      "runtime",
      "compat",
    ]);
    const files = preview.sections.flatMap((part) => part.files.map((file) => file.name));
    expect(files).toEqual([
      "logs/main.log",
      "logs/main.log.1",
      "logs/runtime.log",
      "hardware.json",
      "versions.json",
      "runtime-settings.json",
      "compatibility.json",
    ]);
    const lines = Object.fromEntries(preview.sections.map((part) => [part.id, part.lines]));
    expect(lines.hardware).toEqual([
      "Apple M4 Max · Apple silicon · 64 GB of memory · 1210 GB free · macOS 26.1",
    ]);
    expect(lines.versions).toEqual([
      "dawg-code 0.5.0 for arm64",
      "Electron 45.4.1 · Chromium 146.0.7680.65 · Node 24.11.0",
      "Engine protocol 2",
      "Model runtime: llama.cpp version: 7212 (2a9f4b1), built with Apple clang",
    ]);
    // None on this Mac: nothing to offer.
    expect(preview.crashReports).toBeNull();
    expect(lines.compat).toEqual([
      "Your setup: 1 loaded, 1 partly supported",
      "~/code/tally: 1 loaded, 1 waiting for approval",
    ]);
    expect(preview.transcript?.files).toEqual([
      { name: "transcript/fix.jsonl", bytes: expect.any(Number) },
    ]);
  });

  it("takes keys and prompt text out of the logs, and keys out of the settings", async () => {
    const plan = await planDiagnostics(sources(), request());
    const main = await entry(plan, "logs/main.log");
    expect(main).not.toContain(KEY);
    expect(main).not.toContain(HELD);
    expect(main).not.toContain("rename the auth helper");
    expect(main).toContain(`Authorization: ${REDACTED}`);
    expect(main).toContain('"text":"[22 characters]"');
    expect(main).toContain(`the server key is ${REDACTED}`);
    const settings = JSON.parse(await entry(plan, "runtime-settings.json"));
    expect(settings.servers.at(-1)).toEqual({
      kind: "remote",
      url: `https://${REDACTED}@llm.example.com/v1`,
      reachable: true,
      models: 0,
      hasKey: true,
    });
    expect(settings.appSettings).toEqual({ appearance: "dark", notifications: true });
    expect(settings.defaultModelId).toBeTypeOf("string");
  });

  it("summarises the compatibility report with paths from home and notes where they matter", async () => {
    const plan = await planDiagnostics(sources(), request());
    const reports = JSON.parse(await entry(plan, "compatibility.json"));
    expect(reports).toEqual([
      {
        setup: "Your setup",
        summary: "1 loaded, 1 partly supported",
        items: [
          {
            kind: "skill",
            name: "review",
            status: "loaded",
            path: "~/.claude/skills/review/SKILL.md",
          },
          {
            kind: "skill",
            name: "deploy",
            status: "partly-supported",
            path: "~/.claude/skills/deploy/SKILL.md",
            notes: ["The model field is ignored."],
          },
        ],
      },
      {
        setup: "~/code/tally",
        summary: "1 loaded, 1 waiting for approval",
        items: [
          {
            kind: "skill",
            name: "lint",
            status: "loaded",
            path: "~/code/tally/.claude/skills/lint/SKILL.md",
          },
          {
            kind: "skill",
            name: "format on save",
            status: "needs-approval",
            path: "~/code/tally/.claude/settings.json",
            notes: ["Runs a command from this project."],
          },
        ],
      },
    ]);
  });

  it("leaves the transcript out unless asked, and takes only keys out of it", async () => {
    const plan = await planDiagnostics(sources(), request());
    expect(planEntries(plan, NOTHING_TICKED).map((file) => file.name)).not.toContain(
      "transcript/fix.jsonl",
    );
    const text = await entry(plan, "transcript/fix.jsonl", {
      ...NOTHING_TICKED,
      includeTranscript: true,
    });
    expect(text).not.toContain(KEY);
    expect(text).toContain(`use the key ${REDACTED} to call the API`);
  });

  it("offers no transcript without a session, or when its file is gone", async () => {
    expect((await planDiagnostics(sources(), request(false))).transcript).toBeNull();
    await rm(transcript);
    expect((await planDiagnostics(sources(), request())).transcript).toBeNull();
  });

  it("leaves crash reports out unless asked, and offers them with their count and date", async () => {
    await putCrashDump("one.dmp", 3);
    const plan = await planDiagnostics(sources(), request());
    expect(plan.sections.map((part) => part.section.id)).not.toContain("crashes");
    const offered = previewOf(plan).crashReports;
    expect(offered).toMatchObject({
      id: "crashes",
      title: "Crash reports",
      files: [{ name: "crashes/one.dmp", bytes: expect.any(Number) }],
    });
    expect(offered?.description).toMatch(/pieces of what was in memory/);
    expect(offered?.lines).toEqual([
      `1 crash report, the newest from ${new Date(2026, 11, 3).toLocaleString()}`,
    ]);
    const names = (choices: typeof NOTHING_TICKED) =>
      planEntries(plan, choices).map((file) => file.name);
    expect(names(NOTHING_TICKED)).not.toContain("crashes/one.dmp");
    expect(names({ ...NOTHING_TICKED, includeTranscript: true })).not.toContain("crashes/one.dmp");
    expect(names({ ...NOTHING_TICKED, includeCrashReports: true })).toContain("crashes/one.dmp");
    expect(names({ ...NOTHING_TICKED, includeCrashReports: true })).not.toContain(
      "transcript/fix.jsonl",
    );
    // A dump is put in as it is: nothing can be redacted from it.
    expect(await entry(plan, "crashes/one.dmp", EVERYTHING_TICKED)).toContain(
      "rename the auth helper",
    );
  });

  it("keeps the newest crash reports only", async () => {
    for (let n = 0; n < MAX_CRASH_REPORTS + 2; n += 1) {
      await putCrashDump(`crash-${String(n).padStart(2, "0")}.dmp`, 1 + n);
    }
    await writeFile(path.join(dataRoot, "crashes", "completed", "settings.dat"), "not a report");
    const plan = await planDiagnostics(sources(), request());
    const crashes = plan.crashReports;
    expect(crashes?.section.files.map((file) => file.name)).toEqual(
      Array.from(
        { length: MAX_CRASH_REPORTS },
        (_, i) => `crashes/crash-${String(11 - i).padStart(2, "0")}.dmp`,
      ),
    );
    expect(crashes?.section.lines[0]).toMatch(/^10 crash reports, the newest from /);
  });

  it("takes only regular files inside the logs and crash folders, never what a link points at", async () => {
    const outside = path.join(home, ".ssh");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "id_rsa"), "FAKE PRIVATE KEY BYTES");
    await mkdir(path.join(outside, "more"), { recursive: true });
    await writeFile(path.join(outside, "more", "planted.dmp"), "OUTSIDE DUMP BYTES");
    await symlink(path.join(outside, "id_rsa"), path.join(dataRoot, "logs", "notes.log"));
    await putCrashDump("real.dmp", 2);
    const crashes = path.join(dataRoot, "crashes", "completed");
    await symlink(path.join(outside, "more", "planted.dmp"), path.join(crashes, "planted.dmp"));
    await symlink(path.join(outside, "more"), path.join(crashes, "linked-folder"));
    const plan = await planDiagnostics(sources(), request());
    const names = planEntries(plan, EVERYTHING_TICKED).map((file) => file.name);
    expect(names).not.toContain("logs/notes.log");
    expect(names.filter((name) => name.startsWith("crashes/"))).toEqual(["crashes/real.dmp"]);
  });

  it("reads nothing for the preview: files are read when the zip is written", async () => {
    await putCrashDump("one.dmp", 2);
    const dump = path.join(dataRoot, "crashes", "completed", "one.dmp");
    await chmod(dump, 0o000);
    const plan = await planDiagnostics(sources(), request());
    // Listed from its size alone, though it cannot be read.
    expect(previewOf(plan).crashReports?.files).toEqual([{ name: "crashes/one.dmp", bytes: 61 }]);
    // A log changed after the preview goes in as it is when the zip is written.
    await writeFile(path.join(dataRoot, "logs", "runtime.log"), "written after the preview\n");
    expect(await entry(plan, "logs/runtime.log")).toBe("written after the preview\n");
    const unreadable = planEntries(plan, EVERYTHING_TICKED).find(
      (file) => file.name === "crashes/one.dmp",
    );
    expect(await unreadable?.read()).toBeNull();
    await chmod(dump, 0o600);
  });

  it("writes the home folder as ~ in every file, and keeps lists of projects as counts", async () => {
    await writeFile(
      path.join(dataRoot, "logs", "main.log"),
      `Could not watch ${home}/code/acme-client: EACCES\n`,
    );
    await writeFile(transcript, `${JSON.stringify({ cwd: project, content: "hi" })}\n`);
    const plan = await planDiagnostics(
      sources({
        desktopSettings: async () => ({
          appearance: "dark",
          projectSetupNoticed: [`${home}/code/acme-client`, `${home}/clients/bank-merger`],
        }),
      }),
      request(),
    );
    expect(await entry(plan, "logs/main.log")).toBe("Could not watch ~/code/acme-client: EACCES\n");
    const settings = JSON.parse(await entry(plan, "runtime-settings.json"));
    expect(settings.appSettings).toEqual({ appearance: "dark", projectSetupNoticed: { count: 2 } });
    const transcriptText = await entry(plan, "transcript/fix.jsonl", EVERYTHING_TICKED);
    expect(transcriptText).toBe(`${JSON.stringify({ cwd: "~/code/tally", content: "hi" })}\n`);
    for (const file of planEntries(plan, { ...EVERYTHING_TICKED, includeCrashReports: false })) {
      expect((await file.read())?.toString("utf8")).not.toContain(home);
    }
  });

  it("puts in only the end of a long transcript, and says what was left out", async () => {
    const line = `${JSON.stringify({ role: "user", content: "x".repeat(1000) })}\n`;
    const lines = Math.ceil((MAX_TRANSCRIPT_BYTES + 5000) / line.length);
    await writeFile(transcript, `${line.repeat(lines - 1)}${JSON.stringify({ last: KEY })}\n`);
    const plan = await planDiagnostics(sources(), request());
    expect(plan.transcript?.section.lines).toEqual([
      expect.stringMatching(
        /^Only its last 10\.0 MB of 10\.\d MB goes in; the earlier part is left out$/,
      ),
    ]);
    const text = await entry(plan, "transcript/fix.jsonl", EVERYTHING_TICKED);
    const [first, second] = text.split("\n");
    expect(JSON.parse(first ?? "")).toEqual({
      note: expect.stringMatching(/^The first \d+ bytes of this transcript are left out\.$/),
    });
    // From a whole line on, keys still taken out.
    expect(JSON.parse(second ?? "")).toEqual({ role: "user", content: "x".repeat(1000) });
    expect(text).not.toContain(KEY);
    expect(text.endsWith(`${JSON.stringify({ last: REDACTED })}\n`)).toBe(true);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_TRANSCRIPT_BYTES + 200);
  });

  it("says which part could not be read and still lists the rest", async () => {
    const plan = await planDiagnostics(
      sources({
        modelsState: async () => {
          throw new Error("the models service is not ready");
        },
        compatReport: async () => {
          throw new Error("settings.json is not JSON");
        },
        runtimeVersion: async () => null,
        app: { version: "0.5.0", packaged: false, arch: "x64", translated: true },
      }),
      request(),
    );
    const lines = Object.fromEntries(
      plan.sections.map((part) => [part.section.id, part.section.lines]),
    );
    expect(lines.hardware).toEqual([
      "This Mac's hardware could not be read",
      "This copy of dawg-code is the Intel one, running through Rosetta",
    ]);
    expect(lines.runtime).toEqual(["The model settings could not be read"]);
    expect(lines.versions?.[0]).toBe("dawg-code 0.5.0 (run from a checkout) for x64");
    expect(lines.versions?.[3]).toBe("Model runtime: none for this Mac");
    expect(lines.compat?.[0]).toBe("Your setup: could not be read: settings.json is not JSON");
    expect(JSON.parse(await entry(plan, "versions.json")).runsThroughRosetta).toBe(true);
  });

  it("says when there are no logs yet", async () => {
    await rm(path.join(dataRoot, "logs"), { recursive: true });
    const plan = await planDiagnostics(sources(), request(false));
    expect(plan.sections[0]?.section).toMatchObject({ files: [], lines: ["No logs yet"] });
  });

  it("names the zip by the local time", () => {
    expect(diagnosticsName(new Date(2026, 0, 3, 9, 5))).toBe(
      "dawg-code-diagnostics-2026-01-03-0905",
    );
  });
});

describe("the zip", () => {
  it("stages the files privately, replaces an old zip, and cleans up", async () => {
    const plan = await planDiagnostics(sources(), request());
    const destination = path.join(root, "out.zip");
    await writeFile(destination, "an older export");
    let staged = "";
    const modes: number[] = [];
    const result = await writeDiagnosticsZip(
      plan,
      NOTHING_TICKED,
      destination,
      async (folder, target) => {
        staged = folder;
        expect(path.basename(folder)).toBe("dawg-code-diagnostics-2026-12-05-1042");
        modes.push((await stat(path.join(folder, "logs", "main.log"))).mode & 0o777);
        expect(target).toBe(destination);
        // The old zip was removed before this one is made.
        await expect(stat(destination)).rejects.toThrow();
        await writeFile(target, "zip bytes");
      },
    );
    expect(result).toEqual({ bytes: 9, files: 7 });
    expect(modes).toEqual([0o600]);
    await expect(stat(staged)).rejects.toThrow();
  });

  it.runIf(process.platform === "darwin")(
    "is a real zip, with the transcript and crash reports only when asked",
    async () => {
      await putCrashDump("one.dmp");
      const service = createDiagnosticsService(sources());
      const list = async (file: string) =>
        (await run("/usr/bin/zipinfo", ["-1", file])).stdout
          .split("\n")
          .filter((line) => line !== "" && !line.endsWith("/"));
      const without = path.join(root, "without.zip");
      expect(await service.save({ ...request(), ...NOTHING_TICKED }, without)).toEqual({
        saved: true,
        path: without,
        bytes: expect.any(Number),
        files: 7,
      });
      const names = await list(without);
      expect(names.sort()).toEqual(
        [
          "logs/main.log",
          "logs/main.log.1",
          "logs/runtime.log",
          "hardware.json",
          "versions.json",
          "runtime-settings.json",
          "compatibility.json",
        ]
          .map((name) => `dawg-code-diagnostics-2026-12-05-1042/${name}`)
          .sort(),
      );
      const main = (
        await run("/usr/bin/unzip", [
          "-p",
          without,
          "dawg-code-diagnostics-2026-12-05-1042/logs/main.log",
        ])
      ).stdout;
      expect(main).not.toContain(KEY);
      expect(main).toContain(REDACTED);

      const withTranscript = path.join(root, "with.zip");
      const saved = await service.save(
        { ...request(), ...NOTHING_TICKED, includeTranscript: true },
        withTranscript,
      );
      expect(saved).toMatchObject({ saved: true, files: 8 });
      const transcriptNames = await list(withTranscript);
      expect(transcriptNames).toContain(
        "dawg-code-diagnostics-2026-12-05-1042/transcript/fix.jsonl",
      );
      expect(transcriptNames.some((name) => name.includes("/crashes/"))).toBe(false);

      const withCrashes = path.join(root, "crashes.zip");
      expect(
        await service.save(
          { ...request(), ...NOTHING_TICKED, includeCrashReports: true },
          withCrashes,
        ),
      ).toMatchObject({ saved: true, files: 8 });
      const crashNames = await list(withCrashes);
      expect(crashNames).toContain("dawg-code-diagnostics-2026-12-05-1042/crashes/one.dmp");
      expect(crashNames.some((name) => name.includes("/transcript/"))).toBe(false);

      expect(service.canReveal(without)).toBe(true);
      expect(service.canReveal(withTranscript)).toBe(true);
      expect(service.canReveal(path.join(root, "elsewhere.zip"))).toBe(false);
      expect(service.suggestedName()).toBe("dawg-code-diagnostics-2026-12-05-1042.zip");
    },
  );
});

describe("llamaServerVersion", () => {
  it("reads llama-server's version lines, and null when it does not run", async () => {
    const binary = path.join(root, "llama-server");
    await writeFile(
      binary,
      "#!/bin/sh\necho 'register_backend: registered backend Metal' >&2\necho 'version: 7212 (2a9f4b1)' >&2\necho 'built with Apple clang 17 for arm64' >&2\n",
    );
    await chmod(binary, 0o755);
    expect(await llamaServerVersion(binary)).toBe(
      "llama.cpp version: 7212 (2a9f4b1), built with Apple clang 17 for arm64",
    );
    expect(await llamaServerVersion(path.join(root, "missing"))).toBeNull();
    expect(await readFile(binary, "utf8")).toContain("version");
  });
});
