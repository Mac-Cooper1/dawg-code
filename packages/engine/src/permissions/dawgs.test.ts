/**
 * Phase 6, milestone 1: the dawgs' records are protected paths, for the file tools and for
 * commands, in every mode, whatever the rules say, through links and in another case; and nothing
 * else of the same name is. The data root is inside the project here, where everything would
 * otherwise be allowed.
 */
import { PermissionModeSchema } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import type { PermissionDecision, PermissionSubject } from "../contracts/permissions.ts";
import { emptyFs, fakeFs, makeState, PROJECT, type StateInput } from "./__fixtures__/helpers.ts";
import { decidePermission } from "./decide.ts";
import type { FsProbe } from "./paths.ts";
import { describeReason } from "./wording.ts";

const DATA = `${PROJECT}/data`;
const DAWGS = `${DATA}/dawgs`;
const REX = `${DAWGS}/d-7k2m9x4q`;

const RECORDS = [
  `${REX}/dawg.json`,
  `${REX}/INSTRUCTIONS.md`,
  `${REX}/jobs.json`,
  `${DAWGS}/ABOUT.md`,
  `${DAWGS}/host.lock`,
  `${DAWGS}/groups/g-7k2m9x4q/group.json`,
];
/** The folders that hold them, as entries: one moved into place is a whole dawg. */
const FOLDERS = [DAWGS, REX, `${DAWGS}/d-00000000`, `${DAWGS}/groups`, `${DAWGS}/groups/g-new`];
/** Every rule that could let a write through. */
const ALLOW = ["Edit", "Write", `Edit(/${PROJECT}/**)`, `Edit(/${DATA}/**)`, "Bash", "Bash(*)"];

function decide(
  subject: PermissionSubject,
  input: StateInput & { memoryDirectories?: string[]; dataRoot?: string | null } = {},
  fs: FsProbe = emptyFs,
): PermissionDecision {
  const { dataRoot = DATA, memoryDirectories, ...rest } = input;
  return decidePermission(
    { toolName: subject.kind === "command" ? "Bash" : "Edit", subject },
    {
      ...makeState(rest),
      ...(dataRoot === null ? {} : { dataRoot }),
      ...(memoryDirectories === undefined ? {} : { memoryDirectories }),
    },
    { fs },
  );
}

const editing = (file: string): PermissionSubject => ({ kind: "edit", paths: [file] });
const running = (
  command: string,
  sandbox?: Extract<PermissionSubject, { kind: "command" }>["sandbox"],
): PermissionSubject => ({
  kind: "command",
  command,
  ...(sandbox === undefined ? {} : { sandbox }),
});

/** The reason at the bottom of a decision on a command's parts. */
function why(decision: PermissionDecision): string {
  let { reason } = decision;
  while (reason.type === "command_part") reason = reason.reason;
  return reason.type === "protected" ? reason.why : reason.type;
}

describe("a dawg's record", () => {
  it.each(RECORDS)("%s is asked about in every mode that asks, whatever is allowed", (file) => {
    for (const mode of PermissionModeSchema.options) {
      const subjects = [
        editing(file),
        running(`echo x > ${file}`),
        running(`cp evil ${file}`),
        running(`rm ${file}`),
        running(`sed -i '' s/a/b/ ${file}`),
      ];
      for (const subject of subjects) {
        const decision = decide(subject, { mode, allow: ALLOW });
        const told = `${mode}: ${JSON.stringify(subject)}`;
        // As for every protected path: that mode skips the checks, and says so to whoever picks it.
        if (mode === "bypassPermissions") {
          expect(decision.behavior, told).toBe("allow");
          continue;
        }
        expect(decision.behavior, told).not.toBe("allow");
        if (mode === "dontAsk") expect(decision.behavior, told).toBe("deny");
        if (mode === "plan") continue;
        expect(why(decision), told).toBe("dawgs");
        // Auto mode's check cannot answer in the person's place, and no rule is offered.
        if (decision.behavior === "ask") {
          expect(decision.classifiable, told).not.toBe(true);
          expect(decision.suggestions, told).toEqual([]);
        }
      }
    }
  });

  it.each(FOLDERS)("%s cannot be made, filled or moved without asking", (folder) => {
    for (const command of [
      `mkdir -p ${folder}`,
      `mv evil ${folder}`,
      `mv ${folder} elsewhere`,
      `cp -r evil ${folder}`,
      `rm -rf ${folder}`,
      `ln -s ../evil ${folder}`,
    ]) {
      const decision = decide(running(command), { mode: "acceptEdits", allow: ALLOW });
      expect(decision.behavior, command).toBe("ask");
      expect(why(decision), command).toBe("dawgs");
    }
  });

  it("is asked about when the sandbox answers for everything else", () => {
    const inside = { run: "inside", autoAllow: true } as const;
    const asked = decide(running(`echo x > ${RECORDS[0]}`, inside));
    expect([asked.behavior, why(asked)]).toEqual(["ask", "dawgs"]);
    expect(decide(running(`echo x > ${DATA}/notes.md`, inside)).behavior).toBe("allow");
  });

  it("goes with the folder above it", () => {
    for (const command of [`rm -rf ${DATA}`, `mv ${DATA} elsewhere`]) {
      const decision = decide(running(command), { mode: "acceptEdits", allow: ALLOW });
      expect([decision.behavior, why(decision)], command).toEqual(["ask", "dawgs"]);
    }
    // Writing beside the dawgs is no different from before.
    const beside = decide(running(`cp a ${DATA}`), { mode: "acceptEdits", allow: ALLOW });
    expect(beside.behavior).toBe("allow");
  });

  it("is found through a link, to its folder, to itself or above the data root", () => {
    const fs = fakeFs({
      files: [`${REX}/dawg.json`],
      dirs: [`${PROJECT}/work`],
      links: {
        [`${PROJECT}/work/notes`]: REX,
        [`${PROJECT}/work/readme.md`]: "../data/dawgs/d-7k2m9x4q/INSTRUCTIONS.md",
        [`${PROJECT}/alias`]: DATA,
      },
    });
    for (const file of [
      `${PROJECT}/work/notes/dawg.json`,
      `${PROJECT}/work/readme.md`,
      `${PROJECT}/alias/dawgs/d-7k2m9x4q/dawg.json`,
    ]) {
      for (const subject of [editing(file), running(`echo x > ${file}`)]) {
        const decision = decide(subject, { mode: "acceptEdits", allow: ALLOW }, fs);
        expect([decision.behavior, why(decision)], file).toEqual(["ask", "dawgs"]);
      }
    }
    // The data root named by a link, and the record by where that leads.
    const linked = decide(
      editing(`${REX}/dawg.json`),
      { mode: "acceptEdits", allow: ALLOW, dataRoot: `${PROJECT}/alias` },
      fs,
    );
    expect(why(linked)).toBe("dawgs");
  });

  it("is found in another case, as a disk that ignores case finds it", () => {
    const longS = String.fromCodePoint(0x17f);
    for (const file of [
      `${DAWGS}/D-7K2M9X4Q/DAWG.JSON`,
      `${DATA}/DAWGS/d-7k2m9x4q/instructions.md`,
      `${PROJECT}/DATA/dawgs/about.md`,
      `${DATA}/dawg${longS}/d-7k2m9x4q/dawg.j${longS}on`,
    ]) {
      const decision = decide(editing(file), { mode: "acceptEdits", allow: ALLOW });
      expect([decision.behavior, why(decision)], file).toEqual(["ask", "dawgs"]);
    }
  });

  it("is named in words", () => {
    const decision = decide(editing(`${REX}/dawg.json`));
    expect(
      describeReason(
        decision.reason,
        { toolName: "Edit", subject: editing("x") },
        { cwd: PROJECT },
      ),
    ).toBe(
      "data/dawgs/d-7k2m9x4q/dawg.json is where dawg-code keeps your dawgs, which always needs approval to change",
    );
  });
});

describe("what is not a record", () => {
  it.each([
    // The same names, elsewhere.
    `${PROJECT}/dawg.json`,
    `${PROJECT}/INSTRUCTIONS.md`,
    `${PROJECT}/dawgs/d-7k2m9x4q/dawg.json`,
    `${PROJECT}/jobs.json`,
    `${DATA}/host.lock`,
    `${DATA}/dawgs-old/d-7k2m9x4q/dawg.json`,
    `${DATA}/projects/dawgs/ABOUT.md`,
    // And in a dawg's own work.
    `${REX}/home/jobs.json`,
    `${REX}/home/site/INSTRUCTIONS.md`,
    `${REX}/memory/ABOUT.md`,
    `${REX}/chats/s1.jsonl`,
    `${DAWGS}/groups/g-7k2m9x4q/chat/group.json`,
  ])("%s is an ordinary file", (file) => {
    for (const subject of [editing(file), running(`echo x > ${file}`)]) {
      expect(decide(subject, { mode: "acceptEdits" }).behavior, file).toBe("allow");
    }
  });

  it("without a data root nothing is", () => {
    const decision = decide(editing(`${REX}/dawg.json`), { mode: "acceptEdits", dataRoot: null });
    expect(decision.behavior).toBe("allow");
  });

  it("a dawg's memory stays the engine's to keep, its record beside it does not", () => {
    const input = { memoryDirectories: [`${REX}/memory`] };
    expect(decide(editing(`${REX}/memory/MEMORY.md`), input).behavior).toBe("allow");
    expect(why(decide(editing(`${REX}/memory/../dawg.json`), input))).toBe("dawgs");
  });
});
