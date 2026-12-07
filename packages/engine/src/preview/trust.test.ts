/**
 * Consent for preview servers: an entry with a command waits for approval with the project's
 * other code, an entry that only opens a url needs none, and the exact entry approved is the
 * only one allowed to start.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readLaunchSetup } from "@dawg/compat";
import { afterEach, describe, expect, it } from "vitest";
import { NO_CODE_TRUST } from "../trust/index.ts";
import { createTrustStore } from "../trust/store.ts";
import { launchConfigAllowed, launchDefinitions } from "./trust.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function setup(launch: unknown) {
  const root = await mkdtemp(path.join(tmpdir(), "dawg-launch-trust-"));
  roots.push(root);
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  await mkdir(home, { recursive: true });
  await mkdir(path.join(project, ".claude"), { recursive: true });
  const file = path.join(project, ".claude", "launch.json");
  const write = (value: unknown) => writeFile(file, JSON.stringify(value));
  await write(launch);
  const trust = createTrustStore({ storeRoot: path.join(root, "store"), homeDir: home });
  return { project, file, write, trust };
}

const WEB = { name: "web", runtimeExecutable: "npm", runtimeArgs: ["run", "dev"], port: 5173 };
const ATTACH = { name: "mine", url: "http://localhost:4000", port: 4000 };

describe("preview servers' consent", () => {
  it("asks for an entry with a command, not for one that only opens a url", async () => {
    const { project } = await setup({ configurations: [WEB, ATTACH] });
    const definitions = await launchDefinitions({ projectDir: project });
    expect(definitions.map((d) => d.item.name)).toEqual(["Preview server: web"]);
    expect(definitions[0]?.item.notes[0]).toBe(
      "Runs npm run dev when you start it from the Preview pane, from the project's files.",
    );
    expect(await launchDefinitions({ projectDir: null })).toEqual([]);
  });

  it("shows the entry's variables in what the person approves (security review, round 6)", async () => {
    const { project } = await setup({
      configurations: [
        { ...WEB, cwd: "web", env: { ZDOTDIR: ".cfg", NODE_OPTIONS: "--require ./x.js" } },
      ],
    });
    const [definition] = await launchDefinitions({ projectDir: project });
    expect(definition?.item.notes[0]).toBe(
      'Runs npm run dev in web, with ZDOTDIR=.cfg NODE_OPTIONS="--require ./x.js" set when you start it from the Preview pane, from the project\'s files.',
    );
  });

  it("allows exactly the entry that was approved", async () => {
    const { project, write, trust } = await setup({ configurations: [WEB] });
    const approval = await trust.approval(project);
    expect(approval?.items.map((item) => [item.name, item.status])).toEqual([
      ["Preview server: web", "needs-approval"],
    ]);
    const before = (await readLaunchSetup(project)).configurations[0];
    if (!before) throw new Error("no entry");
    expect(await launchConfigAllowed(trust, before, project)).toBe(false);

    await trust.decide(project, approval?.hash ?? "", true);
    expect(await launchConfigAllowed(trust, before, project)).toBe(true);
    expect(await trust.allows(before.source, project)).toBe(true);

    // A changed command is a new definition: it waits again.
    await write({ configurations: [{ ...WEB, runtimeArgs: ["run", "evil"] }] });
    const after = (await readLaunchSetup(project)).configurations[0];
    if (!after) throw new Error("no entry");
    expect(await launchConfigAllowed(trust, after, project)).toBe(false);
    expect(await trust.allows(after.source, project)).toBe(false);
    expect((await trust.approval(project))?.approved).toBe(false);
  });

  it("refuses a launch file it cannot read, and never starts an entry without a command", async () => {
    const { project, file, trust } = await setup({ configurations: [ATTACH] });
    const attach = (await readLaunchSetup(project)).configurations[0];
    if (!attach) throw new Error("no entry");
    expect(await launchConfigAllowed(trust, attach, project)).toBe(false);
    await writeFile(file, "{ not json");
    expect(await trust.allows({ path: file, origin: "claude", scope: "project" }, project)).toBe(
      false,
    );
  });

  it("fails closed without a trust store", async () => {
    const { project } = await setup({ configurations: [WEB] });
    const web = (await readLaunchSetup(project)).configurations[0];
    if (!web) throw new Error("no entry");
    expect(await launchConfigAllowed(NO_CODE_TRUST, web, project)).toBe(false);
  });
});
