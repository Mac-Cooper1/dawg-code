/**
 * The proxy's socket with a temporary folder too deep for one (Phase 6, milestone 20), under the real
 * sandbox runtime on a Mac: a coding session's command runs and reaches the network it may, the
 * socket is in a short folder only its owner enters, sandboxed commands cannot touch it, TMPDIR is
 * as it was, and nothing is left. Without the short folder every command fails: "listen EINVAL".
 */
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultSandboxSettings } from "@dawg/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStateBag, createTestToolContext } from "../testing/context.ts";
import { createBashTool } from "../tools/bash/bash.ts";
import { OWNER_NOTE } from "./left-behind.ts";
import { SandboxHost } from "./runtime.ts";
import { SANDBOX_STATE_KEY, SessionSandbox } from "./session.ts";
import { SocketFolder, tooLongForASocket } from "./socket-folder.ts";

const onMac = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

let root: string;
let deep: string;
const before = process.env.TMPDIR;

/** The short folders there are now. */
const shortFolders = async () =>
  (await readdir("/tmp")).filter((name) => name.startsWith("dawg-socket-"));

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-deep-")));
  const start = path.join(root, "t");
  deep = start.padEnd(150, "t");
  expect(deep).toHaveLength(150);
  await mkdir(deep);
});
afterEach(async () => {
  if (before === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = before;
  await rm(root, { recursive: true, force: true });
});

describe("the folder of the proxy's socket", () => {
  it("is the usual one wherever a socket's path fits", async () => {
    expect(tooLongForASocket("/var/folders/31/_k7m47995n53m4dhcv33l5n00000gn/T")).toBe(false);
    expect(tooLongForASocket("/tmp")).toBe(false);
    expect(tooLongForASocket(deep)).toBe(true);
    // Bytes, not characters.
    expect(tooLongForASocket(`/tmp/${"é".repeat(40)}`)).toBe(true);
    const folder = new SocketFolder();
    process.env.TMPDIR = "/tmp";
    expect(await folder.during(async () => tmpdir())).toBe("/tmp");
    expect(folder.path).toBeNull();
  });

  it("is a short one of dawg-code's own otherwise, the owner's alone, and TMPDIR is put back", async () => {
    process.env.TMPDIR = deep;
    const folder = new SocketFolder();
    const used = await folder.during(async () => tmpdir());
    expect(tmpdir()).toBe(deep);
    expect(used).toBe(folder.path);
    expect(tooLongForASocket(used)).toBe(false);
    const made = await lstat(used);
    expect(made.isDirectory()).toBe(true);
    expect(made.mode & 0o777).toBe(0o700);
    expect(made.uid).toBe(process.getuid?.());

    // A program started meanwhile keeps it as its TMPDIR, so it stays, and is used again.
    expect(await folder.during(async () => tmpdir())).toBe(used);
    // Something cleaned /tmp: there is one again.
    await rm(used, { recursive: true });
    const again = await folder.during(async () => tmpdir());
    expect(again).toBe(folder.path);
    expect((await lstat(again)).isDirectory()).toBe(true);
    await rm(again, { recursive: true });
  });

  it("puts TMPDIR back when the runtime does not start", async () => {
    process.env.TMPDIR = deep;
    const folder = new SocketFolder();
    await expect(folder.during(() => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(process.env.TMPDIR).toBe(deep);
    await rm(folder.path as string, { recursive: true });
  });
});

describe.skipIf(!onMac)(
  "a coding session's sandboxed commands with a TMPDIR of 150 characters",
  () => {
    it("run, cannot touch the socket's folder, and leave only that, for the process to remove", async () => {
      const there = await shortFolders();
      process.env.TMPDIR = deep;
      const project = path.join(root, "project");
      await mkdir(project);
      const host = new SandboxHost();
      const state = createStateBag();
      state.get(
        SANDBOX_STATE_KEY,
        () =>
          new SessionSandbox({
            host,
            settings: () => ({
              ...defaultSandboxSettings(),
              enabled: true,
              // As loose as a person may make it: their own rule opens all of /tmp.
              filesystem: { ...defaultSandboxSettings().filesystem, allowWrite: ["/private/tmp"] },
            }),
            rules: () => ({ allow: [], deny: [] }),
            homeDir: path.join(root, "home"),
          }),
      );
      const test = await createTestToolContext({ cwd: project, state });
      try {
        const run = async (command: string) => {
          const out = await createBashTool({ killGraceMs: 300 }).execute({ command }, test.ctx);
          return out.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
        };
        expect(await run("echo made > made.txt && cat made.txt")).toContain("made");
        expect(process.env.TMPDIR).toBe(deep);
        const [short, ...more] = (await shortFolders()).filter((name) => !there.includes(name));
        expect(more).toEqual([]);
        const folder = path.join("/private/tmp", short ?? "none");
        expect((await lstat(folder)).mode & 0o777).toBe(0o700);
        const socket = (await readdir(folder)).find((name) => name.endsWith(".sock"));
        expect(socket).toMatch(/^srt-mux-.*\.sock$/);

        // The rule does open /tmp, but not this folder in it.
        const free = `/private/tmp/dawg-free-${process.pid}`;
        expect(await run(`touch ${free} && rm ${free} && echo open`)).toContain("open");
        for (const command of [
          `ls ${folder}`,
          `rm -f ${folder}/${socket}`,
          `touch ${folder}/mine`,
          `mv ${folder} ${free}`,
        ]) {
          expect(await run(command), command).toMatch(/not permitted/i);
        }
        expect(await readdir(folder)).toContain(socket);
        const connect = `python3 -c 'import socket; socket.socket(socket.AF_UNIX).connect("${folder}/${socket}")'`;
        expect(await run(connect)).toMatch(/not permitted/i);
      } finally {
        await test.cleanup();
        await host.close();
      }
      const kept = (await shortFolders()).filter((name) => !there.includes(name));
      expect(kept).toHaveLength(1);
      const left = await readdir(path.join("/private/tmp", kept[0] as string));
      expect(left.filter((name) => name !== OWNER_NOTE)).toEqual([]);
      await rm(path.join("/private/tmp", kept[0] as string), { recursive: true });
      expect(await readdir(deep)).toEqual([]);
    });
  },
);
