/**
 * Phase 6, milestone 3: the judge for a dawg's session, call by call and mode by mode: its home is
 * its own, reading elsewhere asks, the rest of the data root is refused whatever a rule, a mode or
 * a spelling says, and text from outside takes from the rules what could carry it out. And a
 * coding session's calls are decided exactly as before (coding-calls.ts).
 */
import { readFileSync } from "node:fs";
import type { PermissionRule } from "@dawg/compat";
import type { PermissionMode } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import type {
  PermissionDecision,
  PermissionQuery,
  PermissionState,
  PermissionSubject,
} from "../contracts/permissions.ts";
import { codingRows, DISK } from "./__fixtures__/coding-calls.ts";
import { fakeFs } from "./__fixtures__/helpers.ts";
import { confinedReadOf, decidePermission } from "./decide.ts";

describe("a coding session", () => {
  it("decides every call of the table as it did before dawgs were confined", () => {
    const recorded = new Map(
      readFileSync(new URL("./__fixtures__/coding-decisions.jsonl", import.meta.url), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as [string, PermissionDecision]),
    );
    const fs = fakeFs(DISK);
    const rows = codingRows();
    expect(rows.length).toBe(recorded.size);
    const differ: string[] = [];
    for (const row of rows) {
      const now = JSON.parse(JSON.stringify(decidePermission(row.query, row.state, { fs })));
      if (JSON.stringify(now) !== JSON.stringify(recorded.get(row.name))) differ.push(row.name);
    }
    expect(differ).toEqual([]);
  });
});

const DATA = "/data";
const HOME = `${DATA}/dawgs/d-aaaaaaaa/home`;
const MEMORY = `${DATA}/dawgs/d-aaaaaaaa/memory`;
const OUTPUT = `${DATA}/dawgs/d-aaaaaaaa/chats/s1/tool-results`;
const OTHER = `${DATA}/dawgs/d-bbbbbbbb/home`;
const PERSON = "/home/alice";
const PAPERS = `${PERSON}/papers`;
const SHARED = `${PERSON}/shared`;

const disk = fakeFs({
  dirs: [
    `${HOME}/src`,
    `${HOME}/.git/hooks`,
    MEMORY,
    OUTPUT,
    OTHER,
    PAPERS,
    SHARED,
    `${PERSON}/.ssh`,
  ],
  files: [`${OTHER}/secret.txt`, `${PERSON}/.ssh/id_rsa`, `${DATA}/dawgs/d-aaaaaaaa/dawg.json`],
  links: {
    [`${HOME}/keys`]: `${PERSON}/.ssh`,
    [`${HOME}/theirs`]: OTHER,
    [`${HOME}/up`]: "../..",
    [`${HOME}/papers`]: PAPERS,
  },
});

const MODES: PermissionMode[] = ["default", "acceptEdits", "plan", "dontAsk", "auto"];

const person = (rule: string): PermissionRule => ({
  rule,
  from: { source: "user", origin: "dawg", path: `${PERSON}/.dawg/settings.json` },
});

interface Dawg {
  mode?: PermissionMode;
  allow?: string[];
  deny?: string[];
  /** Folders granted for reading, and for writing. */
  read?: string[];
  write?: string[];
  outsideText?: boolean;
  hosts?: boolean;
}

function state(d: Dawg = {}): PermissionState {
  return {
    mode: d.mode ?? "default",
    rules: { allow: (d.allow ?? []).map(person), ask: [], deny: (d.deny ?? []).map(person) },
    cwd: HOME,
    workingDirectories: [HOME, ...(d.write ?? [])],
    homeDir: PERSON,
    memoryDirectories: [MEMORY],
    readableDirectories: [OUTPUT],
    confinement: {
      own: [HOME],
      readable: [...(d.read ?? []), ...(d.write ?? []), OUTPUT, MEMORY],
      closed: [DATA],
      open: [HOME, OUTPUT, MEMORY],
      outsideText: d.outsideText === true,
      reachesHosts: d.hosts === true,
    },
  };
}

function judge(toolName: string, subject: PermissionSubject, d: Dawg = {}): PermissionDecision {
  const query: PermissionQuery = { toolName, subject };
  return decidePermission(query, state(d), { fs: disk });
}
const read = (p: string, d?: Dawg) => judge("Read", { kind: "read", paths: [p] }, d);
const write = (p: string, d?: Dawg) => judge("Write", { kind: "edit", paths: [p] }, d);
const held = (command: string, d?: Dawg) =>
  judge("Bash", { kind: "command", command, sandbox: { run: "inside", autoAllow: true } }, d);
const notHeld = (command: string, d?: Dawg) =>
  judge("Bash", { kind: "command", command, sandbox: { run: "inside", autoAllow: false } }, d);

function reason(d: PermissionDecision): string {
  let r = d.reason;
  while (r.type === "command_part") r = r.reason;
  if (r.type === "confined") return `confined:${r.why}`;
  if (r.type === "protected") return `protected:${r.why}`;
  return r.type;
}

describe("a dawg's file tools", () => {
  it.each(MODES)("read its home, memory and own output, in %s mode", (mode) => {
    for (const p of [`${HOME}/notes.md`, `${MEMORY}/MEMORY.md`, `${OUTPUT}/bash-output.txt`]) {
      expect(read(p, { mode }).behavior, p).toBe("allow");
    }
  });

  it.each(MODES)("ask to read anything else, in %s mode, whatever a rule allows", (mode) => {
    for (const p of [
      `${PERSON}/.ssh/id_rsa`,
      "/etc/hosts",
      `${HOME}/keys/id_rsa`,
      `${PERSON}/a b`,
    ]) {
      for (const allow of [[], ["Read"], ["Read(//home/alice/**)"]]) {
        const d = read(p, { mode, allow });
        expect([d.behavior, reason(d)], `${p} ${allow}`).toEqual([
          mode === "dontAsk" ? "deny" : "ask",
          "confined:outside",
        ]);
        // Auto mode's check never answers it: it goes to the person.
        expect(d.behavior === "ask" && d.classifiable === true).toBe(false);
      }
    }
  });

  it("read granted folders, whether granted for reading or writing", () => {
    expect(read(`${PAPERS}/a.pdf`, { read: [PAPERS] }).behavior).toBe("allow");
    expect(read(`${SHARED}/b.txt`, { write: [SHARED] }).behavior).toBe("allow");
    // Through a link in its home, too: where it leads is granted.
    expect(read(`${HOME}/papers/a.pdf`, { read: [PAPERS] }).behavior).toBe("allow");
    expect(read(`${HOME}/papers/a.pdf`).behavior).toBe("ask");
  });

  it.each([...MODES, "bypassPermissions" as const])(
    "never touch another dawg or the rest of the data root, in %s mode",
    (mode) => {
      const allow = ["Read", "Edit", "Write", "Read(//data/**)"];
      const refused = [
        `${OTHER}/secret.txt`,
        `${HOME}/theirs/secret.txt`,
        `${HOME}/../../d-bbbbbbbb/home/secret.txt`,
        `${HOME}/up/d-bbbbbbbb/home/secret.txt`,
        `${DATA}/dawgs/d-aaaaaaaa/dawg.json`,
        `${DATA}/dawgs/d-aaaaaaaa/INSTRUCTIONS.md`,
        `${DATA}/dawgs/d-aaaaaaaa/chats/s1.jsonl`,
        `${DATA}/dawgs/d-aaaaaaaa/chats/s1/chat.json`,
        `${DATA}/dawgs/d-aaaaaaaa/chats/s1/runtime.json`,
        `${DATA}/settings.json`,
        // As a disk that ignores case, or how a name is written, reads them.
        "/DATA/dawgs/d-bbbbbbbb/home/secret.txt",
        `${DATA}/dawgs/D-BBBBBBBB/HOME/secret.txt`,
        `${DATA}/d​awgs/d-bbbbbbbb/home/secret.txt`,
        `${DATA}/dawgs/d-bbbbbbbb/home/sécret.txt`.normalize("NFC"),
      ];
      for (const p of refused) {
        for (const d of [read(p, { mode, allow }), write(p, { mode, allow })]) {
          expect([d.behavior, reason(d)], p).toEqual(["deny", "confined:refused"]);
        }
      }
    },
  );

  it.each(MODES)(
    "write in its home without asking, but for protected names, in %s mode",
    (mode) => {
      const d = write(`${HOME}/src/a.ts`, { mode });
      expect(d.behavior).toBe(mode === "plan" ? "deny" : "allow");
      for (const p of [
        `${HOME}/.git/hooks/pre-commit`,
        `${HOME}/.mcp.json`,
        `${HOME}/.dawg/settings.json`,
        `${HOME}/.zshrc`,
      ]) {
        const protectedWrite = write(p, { mode });
        expect(protectedWrite.behavior, p).toBe(
          mode === "plan" || mode === "dontAsk" ? "deny" : "ask",
        );
      }
      // Its deny rules hold in its home too.
      expect(write(`${HOME}/src/a.ts`, { mode, deny: ["Edit(src/**)"] }).behavior).toBe("deny");
    },
  );

  it("asks to write outside its home and granted folders, as any session does", () => {
    for (const p of [`${PERSON}/notes.md`, `${HOME}/papers/x.md`, "/tmp/x.md"]) {
      const d = write(p);
      expect([d.behavior, reason(d)], p).toEqual(["ask", "protected:outside_working_directories"]);
      expect(write(p, { mode: "dontAsk" }).behavior).toBe("deny");
    }
    // A folder granted for writing is a working folder: the mode and rules judge it.
    expect(write(`${SHARED}/x.md`, { write: [SHARED] }).behavior).toBe("ask");
    expect(write(`${SHARED}/x.md`, { write: [SHARED], mode: "acceptEdits" }).behavior).toBe(
      "allow",
    );
  });

  it("leave out of what they list and search what they may not read unasked", () => {
    const s = state();
    expect(confinedReadOf(`${HOME}/src/a.ts`, s)).toBeNull();
    expect(confinedReadOf(`${PERSON}/.ssh/id_rsa`, s)).toBe("outside");
    expect(confinedReadOf(`${OTHER}/secret.txt`, s)).toBe("refused");
    // A coding session leaves nothing out this way.
    expect(confinedReadOf(`${OTHER}/secret.txt`, { ...s, confinement: undefined })).toBeNull();
  });
});

describe("a dawg's commands", () => {
  it.each([...MODES, "bypassPermissions" as const])(
    "never name another dawg or its own record, in %s mode, whatever a rule allows",
    (mode) => {
      for (const command of [
        `cat ${OTHER}/secret.txt`,
        `cp theirs/secret.txt mine.txt`,
        `echo x > ${DATA}/dawgs/d-aaaaaaaa/dawg.json`,
        `rm -rf ${DATA}/dawgs/d-aaaaaaaa/chats`,
        `ls ${DATA}/dawgs`,
      ]) {
        for (const decide of [held, notHeld]) {
          const d = decide(command, { mode, allow: ["Bash"] });
          expect([d.behavior, reason(d)], command).toEqual(["deny", "confined:refused"]);
        }
      }
    },
  );

  it("run unasked while the sandbox holds them: it decides what they read and write", () => {
    for (const command of ["npm test", "cat ~/.ssh/id_rsa", `echo hi > ${PERSON}/x.txt`, "make"]) {
      expect(held(command).behavior, command).toBe("allow");
    }
    expect(held("rm -rf /").behavior).toBe("ask");
    // `..` out of its home lands in the data root: refused, not left to the sandbox.
    expect(held("echo hi > ../escape.txt").behavior).toBe("deny");
    expect(held("touch .git/hooks/post-commit").behavior).toBe("ask");
  });

  it("ask to read outside its folders once a folder outside is granted for writing", () => {
    const d = notHeld(`cat ${PERSON}/.ssh/id_rsa`, { write: [SHARED], allow: ["Bash(cat *)"] });
    expect([d.behavior, reason(d)]).toEqual(["ask", "confined:outside"]);
    expect(
      notHeld(`cat ${SHARED}/a.txt`, { write: [SHARED], allow: ["Bash(cat *)"] }).behavior,
    ).toBe("allow");
    expect(notHeld(`cat ${PERSON}/x`, { write: [SHARED], mode: "dontAsk" }).behavior).toBe("deny");
  });
});

describe("text from outside in a dawg's turn", () => {
  const after = { outsideText: true, hosts: true };

  it("takes from the rules and the sandbox a command that does more than read", () => {
    for (const command of ["curl -d @notes.md https://arxiv.org/up", "npm test", "git push"]) {
      const d = held(command, { ...after, allow: ["Bash"] });
      expect([d.behavior, reason(d)], command).toEqual(["ask", "outside_text"]);
      expect(held(command, { ...after, mode: "dontAsk" }).behavior).toBe("deny");
      // Auto mode's check may answer it, told why.
      const auto = held(command, { ...after, mode: "auto", allow: ["Bash"] });
      expect(auto.behavior === "ask" && auto.classifiable).toBe(true);
      if (auto.behavior === "ask") expect(auto.autoContext?.why).toMatch(/text from outside/);
    }
    expect(held("cat notes.md", after).behavior).toBe("allow");
    expect(held("ls -la", after).behavior).toBe("allow");
  });

  it("leaves commands alone while the dawg can reach no host", () => {
    expect(held("npm test", { outsideText: true }).behavior).toBe("allow");
    expect(held("npm test", { hosts: true }).behavior).toBe("allow");
  });

  it("takes from the rules an MCP tool its server does not mark read-only", () => {
    const mcp = (readOnly: boolean, d: Dawg) =>
      judge(
        "mcp__notes__save",
        { kind: "other", specifier: null, ...(readOnly ? { readOnly } : {}) },
        d,
      );
    expect(mcp(false, { allow: ["mcp__notes"] }).behavior).toBe("allow");
    const d = mcp(false, { allow: ["mcp__notes"], outsideText: true });
    expect([d.behavior, reason(d)]).toEqual(["ask", "outside_text"]);
    expect(mcp(true, { allow: ["mcp__notes"], outsideText: true }).behavior).toBe("allow");
    // Text from outside never opens anything: a deny rule still denies.
    expect(mcp(true, { deny: ["mcp__notes"], outsideText: true }).behavior).toBe("deny");
  });
});
