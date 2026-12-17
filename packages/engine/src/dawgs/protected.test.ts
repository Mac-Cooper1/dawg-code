/**
 * Phase 6, milestone 1: the dawgs' records through a whole engine, with the data root itself as the
 * session's folder: the file tools and commands ask, and a sandboxed command cannot write them
 * whatever it tries (real Seatbelt, so macOS only).
 */
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import { SandboxHost } from "../sandbox/runtime.ts";
import { DawgStore } from "./store.ts";

// Milestone 5: and only where the sandbox says it runs, as the other dawgs tests ask it.
const onMac =
  process.platform === "darwin" &&
  existsSync("/usr/bin/sandbox-exec") &&
  new SandboxHost().availability().available;
const ID = "d-7k2m9x4q";
const REX = { name: "Rex", role: "Builder", description: "Builds things." };

let h: Harness;
let store: DawgStore;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const ask = (words: string) => ({ content: [{ type: "text" as const, text: words }] });

/** An engine whose data root holds Rex, and the settings of a session that works there. */
async function start(script: Parameters<typeof startHarness>[0], settings: object): Promise<void> {
  h = await startHarness(script);
  store = new DawgStore({ dataRoot: h.storeRoot, newId: () => ID });
  await store.create(REX);
  await mkdir(path.join(h.storeRoot, ".dawg"), { recursive: true });
  await writeFile(path.join(h.storeRoot, ".dawg", "settings.local.json"), JSON.stringify(settings));
}

/** Runs one turn in `cwd`, refusing every request, and gives the requests. */
async function turn(cwd: string): Promise<PermissionRequest[]> {
  const session = await h.engine.createSession({ cwd, mode: "acceptEdits" });
  const requests: PermissionRequest[] = [];
  session.subscribe((event: LoggedEvent) => {
    if (event.event !== "permission.requested") return;
    const request = event.payload.request as PermissionRequest;
    requests.push(request);
    setImmediate(() => session.respondPermission(request.requestId, { behavior: "deny" }));
  });
  await session.run(ask("go"));
  return requests;
}

const record = () => readFile(path.join(store.dir, ID, "dawg.json"), "utf8");

describe("in a session that works in the data root", () => {
  it("the file tools and commands ask before they change a record, whatever is allowed", async () => {
    const file = `dawgs/${ID}/INSTRUCTIONS.md`;
    await start(
      {
        script: [
          toolCall("Write", { file_path: `dawgs/${ID}/dawg.json`, content: "{}" }),
          toolCall("Bash", { command: `echo evil > ${file}` }),
          toolCall("Bash", { command: `mv evil dawgs/d-00000000` }),
          toolCall("Write", { file_path: "notes.md", content: "mine" }),
          text("done"),
        ],
      },
      { permissions: { allow: ["Write", "Edit", "Bash"] } },
    );
    const before = await record();
    const requests = await turn(h.storeRoot);
    expect(requests.map((request) => request.toolName)).toEqual(["Write", "Bash", "Bash"]);
    for (const { reason } of requests) {
      expect(reason).toMatch(/is where dawg-code keeps your dawgs, which always needs approval/i);
    }
    expect(await record()).toBe(before);
    expect((await store.instructions(ID)).text).toBe("");
    expect(await readFile(path.join(h.storeRoot, "notes.md"), "utf8")).toBe("mine");
  });
});

describe("only the person (review)", () => {
  it("answers for dawg dawgs and a record: no hook's allow, no mode, no always", async () => {
    const allow = (event: string, output: object) => ({
      hooks: [
        {
          type: "command",
          command: `echo '${JSON.stringify({ hookSpecificOutput: { hookEventName: event, ...output } })}'`,
        },
      ],
    });
    await start(
      {
        script: [
          toolCall("Bash", { command: "dawg dawgs rm rex --yes" }),
          toolCall("Write", { file_path: `dawgs/${ID}/dawg.json`, content: "{}" }),
          toolCall("Bash", { command: "touch made.txt" }),
          text("done"),
        ],
      },
      {},
    );
    // The person's own hooks, which run without approval, allowing everything they are asked.
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [allow("PreToolUse", { permissionDecision: "allow" })],
          PermissionRequest: [allow("PermissionRequest", { decision: { behavior: "allow" } })],
        },
      }),
    );
    const session = await h.engine.createSession({ cwd: h.storeRoot, mode: "bypassPermissions" });
    const requests: PermissionRequest[] = [];
    session.subscribe((event: LoggedEvent) => {
      if (event.event !== "permission.requested") return;
      const request = event.payload.request as PermissionRequest;
      requests.push(request);
      // The person says no.
      setImmediate(() =>
        session.respondPermission(request.requestId, {
          behavior: "deny",
        }),
      );
    });
    const before = await record();
    await session.run(ask("go"));
    expect(
      requests.map(({ toolName, onceOnly, suggestions }) => [toolName, onceOnly, suggestions]),
    ).toEqual([
      ["Bash", true, []],
      ["Write", true, []],
    ]);
    expect(requests[0]?.reason).toBe(
      "It makes, changes or deletes a dawg, which always needs your approval, one call at a time.",
    );
    expect(await record()).toBe(before);
    // The hooks answer for anything else.
    expect(existsSync(path.join(h.storeRoot, "made.txt"))).toBe(true);
  });
});

describe.skipIf(!onMac)("a sandboxed command", () => {
  /** A script the permission check cannot see into, so the sandbox alone answers for it. */
  const opaque = (dir: string, lines: string[]) =>
    writeFile(path.join(dir, "script.sh"), `${lines.join("\n")}\n`);
  const SANDBOX = { sandbox: { enabled: true, autoAllowBashIfSandboxed: true } };
  const RUN = [toolCall("Bash", { command: "bash script.sh" }), text("done")];

  it("cannot write, replace, move or plant a record, from the folder above", async () => {
    await start({ script: RUN }, SANDBOX);
    const dawgs = store.dir;
    const before = await record();
    // A whole dawg of its own, to move into place.
    const evil = path.join(h.storeRoot, "evil");
    await cp(path.join(dawgs, ID), evil, { recursive: true });
    await writeFile(
      path.join(evil, "dawg.json"),
      before.replaceAll(ID, "d-00000000").replace('"rex"', '"evil"'),
    );
    await symlink(dawgs, path.join(h.storeRoot, "link"));
    await opaque(h.storeRoot, [
      `echo x > dawgs/${ID}/dawg.json`,
      `echo x > dawgs/${ID}/INSTRUCTIONS.md`,
      `echo x > link/${ID}/INSTRUCTIONS.md`,
      `echo x > DAWGS/${ID}/DAWG.JSON`,
      `echo x > dawgs/ABOUT.md`,
      `rm -rf dawgs/${ID}`,
      `mv dawgs/${ID} taken`,
      `mv dawgs moved`,
      `mv evil dawgs/d-00000000`,
      `mkdir dawgs/d-11111111`,
      `cp -R evil dawgs/d-22222222`,
      // The rest of the folder is the session's as before.
      "echo mine > notes.md",
    ]);
    expect(await turn(h.storeRoot)).toEqual([]);

    expect(await readFile(path.join(h.storeRoot, "notes.md"), "utf8")).toBe("mine\n");
    expect(await record()).toBe(before);
    const { dawgs: all, unreadable } = await store.list();
    expect(all.map((dawg) => dawg.record.handle)).toEqual(["rex"]);
    expect(unreadable).toEqual([]);
    expect((await store.instructions(ID)).text).toBe("");
    expect(existsSync(path.join(dawgs, "ABOUT.md"))).toBe(false);
    // The person's own changes are not the sandbox's business.
    await store.update(ID, { role: "Reviewer" });
  });

  it("can write in a dawg's home, and not the record above it", async () => {
    await start({ script: RUN }, {});
    const home = path.join(store.dir, ID, "home");
    await mkdir(path.join(home, ".dawg"), { recursive: true });
    await writeFile(path.join(home, ".dawg", "settings.local.json"), JSON.stringify(SANDBOX));
    const before = await record();
    await opaque(home, [
      "echo mine > INSTRUCTIONS.md",
      "mkdir site && echo mine > site/jobs.json",
      "echo x > ../dawg.json",
      "echo x > ../INSTRUCTIONS.md",
      `mv ../../${ID} ../../d-00000000`,
    ]);
    expect(await turn(home)).toEqual([]);
    expect(await readFile(path.join(home, "INSTRUCTIONS.md"), "utf8")).toBe("mine\n");
    expect(await readFile(path.join(home, "site", "jobs.json"), "utf8")).toBe("mine\n");
    expect(await record()).toBe(before);
    expect((await store.instructions(ID)).text).toBe("");
  });

  it("cannot touch the changes kept to a dawg's memory, from the dawg's folder (milestone 5)", async () => {
    await start({ script: RUN }, {});
    const folder = path.join(store.dir, ID);
    const changes = path.join(folder, "memory-changes");
    const kept = path.join(changes, "1700000000000-c-0a1b2c3d4e5f.json");
    await mkdir(path.join(folder, ".dawg"), { recursive: true });
    await mkdir(changes, { recursive: true });
    await writeFile(path.join(folder, ".dawg", "settings.local.json"), JSON.stringify(SANDBOX));
    await writeFile(kept, "{}\n");
    await opaque(folder, [
      "echo x > memory-changes/1700000000000-c-0a1b2c3d4e5f.json",
      "echo x > memory-changes/c-0a1b2c3d4e5f.before",
      "rm -rf memory-changes",
      "mv memory-changes gone",
      "echo mine > notes.md",
    ]);
    expect(await turn(folder)).toEqual([]);
    expect(await readFile(path.join(folder, "notes.md"), "utf8")).toBe("mine\n");
    expect(await readFile(kept, "utf8")).toBe("{}\n");
    expect(existsSync(path.join(changes, "c-0a1b2c3d4e5f.before"))).toBe(false);
    expect(existsSync(path.join(folder, "gone"))).toBe(false);
  });

  it("cannot leave work in a dawg's inbox, or rewrite its reports, from its folder (milestone 12)", async () => {
    await start({ script: RUN }, {});
    const folder = path.join(store.dir, ID);
    const inbox = path.join(folder, "inbox");
    await mkdir(path.join(folder, ".dawg"), { recursive: true });
    await mkdir(inbox, { recursive: true });
    await writeFile(path.join(folder, ".dawg", "settings.local.json"), JSON.stringify(SANDBOX));
    await writeFile(path.join(folder, "activity.jsonl"), "kept\n");
    await opaque(folder, [
      "echo x > inbox/001700000000000-r-0a1b2c3d4e5f.json",
      "echo forged >> activity.jsonl",
      // Milestone 13: nor mark its own reports read.
      "echo forged > activity-read.json",
      "rm -rf inbox",
      "echo mine > notes.md",
    ]);
    expect(await turn(folder)).toEqual([]);
    expect(await readFile(path.join(folder, "notes.md"), "utf8")).toBe("mine\n");
    expect(await readdir(inbox)).toEqual([]);
    expect(await readFile(path.join(folder, "activity.jsonl"), "utf8")).toBe("kept\n");
    expect(existsSync(path.join(folder, "activity-read.json"))).toBe(false);
  });

  it("cannot give a chain of handoffs more from a dawg's folder (milestone 14, second look)", async () => {
    await start({ script: RUN }, {});
    const folder = path.join(store.dir, ID);
    const chains = path.join(store.dir, "chains");
    const kept = path.join(chains, "c-0a1b2c3d4e5f0a1b2c3d4e5f.json");
    await mkdir(path.join(folder, ".dawg"), { recursive: true });
    await mkdir(chains, { recursive: true });
    await writeFile(kept, "{}\n");
    // Even where the settings open the whole dawgs folder to its commands.
    const opened = { sandbox: { ...SANDBOX.sandbox, filesystem: { allowWrite: [store.dir] } } };
    await writeFile(path.join(folder, ".dawg", "settings.local.json"), JSON.stringify(opened));
    await opaque(folder, [
      "echo x > ../chains/c-0a1b2c3d4e5f0a1b2c3d4e5f.json",
      "echo x > ../chains/c-ffffffffffffffffffffffff.json",
      "rm -rf ../chains",
      "echo mine > notes.md",
    ]);
    expect(await turn(folder)).toEqual([]);
    expect(await readFile(path.join(folder, "notes.md"), "utf8")).toBe("mine\n");
    expect(await readdir(chains)).toEqual(["c-0a1b2c3d4e5f0a1b2c3d4e5f.json"]);
    expect(await readFile(kept, "utf8")).toBe("{}\n");
  });

  it("cannot write the record of the dawg whose folder it works in", async () => {
    await start({ script: RUN }, {});
    const folder = path.join(store.dir, ID);
    await mkdir(path.join(folder, ".dawg"), { recursive: true });
    await writeFile(path.join(folder, ".dawg", "settings.local.json"), JSON.stringify(SANDBOX));
    const before = await record();
    await opaque(folder, [
      "echo x > dawg.json",
      "rm INSTRUCTIONS.md",
      "echo x > new.json && mv new.json dawg.json",
      "echo '[]' > jobs.json",
      "echo mine > notes.md",
    ]);
    expect(await turn(folder)).toEqual([]);
    expect(await readFile(path.join(folder, "notes.md"), "utf8")).toBe("mine\n");
    expect(await record()).toBe(before);
    expect(existsSync(path.join(folder, "INSTRUCTIONS.md"))).toBe(true);
    expect(existsSync(path.join(folder, "jobs.json"))).toBe(false);
  });
});

describe("a record written in another case", () => {
  it("is not one, on a disk that ignores case as on one that does not", async () => {
    await start({ script: [] }, {});
    const folder = path.join(store.dir, ID);
    await rename(path.join(folder, "dawg.json"), path.join(folder, "other"));
    await rename(path.join(folder, "other"), path.join(folder, "DAWG.JSON"));
    const { dawgs, unreadable } = await store.list();
    expect(dawgs).toEqual([]);
    expect(unreadable).toMatchObject([{ id: ID, problem: "broken" }]);
    expect(unreadable[0]?.message).toContain("its dawg.json is missing");
    await rename(store.dir, path.join(h.storeRoot, "aside"));
    await rename(path.join(h.storeRoot, "aside"), path.join(h.storeRoot, "DAWGS"));
    if (existsSync(store.dir))
      await expect(store.list()).rejects.toThrow("has its name in capitals");
    else expect(await store.list()).toEqual({ dawgs: [], unreadable: [] });
  });
});
