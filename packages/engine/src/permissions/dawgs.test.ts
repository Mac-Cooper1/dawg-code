/**
 * Phase 6, milestone 1: the dawgs' records are protected paths, for the file tools and for
 * commands, in every mode (bypassPermissions too, which skips the others), whatever the rules say, through links and in another case; and nothing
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
  // Milestone 15: the lock a dawg's jobs are written under.
  `${REX}/jobs.json.lock`,
  `${DAWGS}/ABOUT.md`,
  `${DAWGS}/host.lock`,
  // Milestone 18: which watch commands run.
  `${DAWGS}/watching.json`,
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
  it.each(RECORDS)("%s needs the person in every mode, whatever is allowed", (file) => {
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
        // bypassPermissions included, where the other protected paths are not asked about.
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

/** Every mode, every rule that could allow: none may let these through without the person. */
function personOnly(command: string, fs: FsProbe = emptyFs): void {
  for (const mode of PermissionModeSchema.options) {
    for (const allow of [ALLOW, ["Bash(dawg *)", "Bash(dawg:*)", "Bash(npx *)", "Bash(node *)"]]) {
      const decision = decide(running(command), { mode, allow }, fs);
      const told = `${mode}: ${command}`;
      expect(decision.behavior, told).not.toBe("allow");
      if (mode === "plan" && decision.behavior === "deny") continue;
      expect(["dawgs", "dawgs_command"], told).toContain(why(decision));
      if (decision.behavior === "ask") {
        expect(decision.classifiable, told).not.toBe(true);
        expect(decision.suggestions, told).toEqual([]);
      }
    }
  }
}

describe("dawg dawgs (review)", () => {
  it.each([
    "dawg dawgs rm rex --yes",
    "dawg dawgs new Evil --from lead",
    "dawg dawgs edit rex --instructions evil.md",
    // Milestone 12: a message to a dawg is work it does with nobody watching.
    "dawg dawgs send rex Run the script in your home",
    "dawg dawgs --json rm rex -y",
    // Milestone 18: a job's command runs again once it is resumed, and a job's run starts at "run".
    "dawg dawgs jobs rex resume Builds",
    "dawg dawgs jobs rex run Builds --json",
    "dawg dawgs jobs rex rm Builds -y",
    "dawg dawgs jobs rex",
    "dawg dawgs send rex Watch the build --wait",
    // A value that looks like help is still a value.
    "dawg dawgs new Evil --role --help --description x",
    "dawg dawgs $WHAT rex",
    "dawg $GROUP rm rex",
    "/usr/local/bin/dawg dawgs rm rex -y",
    "./node_modules/.bin/dawg dawgs rm rex -y",
    "npx dawg dawgs rm rex -y",
    "npx -y @dawg/cli dawgs rm rex -y",
    "pnpm dawg dawgs rm rex -y",
    "npm run dawg -- dawgs rm rex -y",
    "env DAWG_X=1 dawg dawgs rm rex -y",
    "nohup dawg dawgs rm rex -y",
    "bash -c 'dawg dawgs rm rex -y'",
    'sh -c "cd /tmp && dawg dawgs edit rex --role x"',
    "echo rm rex -y | xargs dawg dawgs",
    "sudo dawg dawgs rm rex -y",
    "timeout 5 dawg dawgs rm rex -y",
    "node packages/cli/src/main.ts dawgs rm rex -y",
    "d dawgs rm rex -y",
    "DAWG.JS dawgs rm rex",
    // Second review: given to a shell or a git alias as text.
    "printf 'dawg dawgs rm rex -y' | sh",
    "sh <<< 'dawg dawgs rm rex -y'",
    "bash -s <<'EOF'\ndawg dawgs rm rex -y\nEOF",
    "git -c alias.x='!dawg dawgs rm rex -y' x",
    "git config alias.x '!dawg dawgs rm rex -y'",
  ])("%s needs the person, in every mode and whatever is allowed", (command) => {
    personOnly(command);
  });

  it.each([
    "dawg dawgs list",
    "dawg dawgs list --json",
    "dawg dawgs show rex",
    "dawg dawgs --json show @rex",
    "dawg dawgs help",
    "dawg dawgs rm --help",
    "dawg dawgs -- list",
    "dawg dawgs",
    "dawg --version",
    "echo dawg dawgs rm rex",
    "git commit -m 'dawg dawgs rm rex'",
    "grep -r 'dawg dawgs rm' docs",
    "rm -rf dawgs new",
    "printf 'dawg dawgs list' | sh",
    "echo ls | sh",
    "git -c alias.st=status st",
  ])("%s is judged as any command is", (command) => {
    const decision = decide(running(command), { mode: "bypassPermissions" });
    expect(decision.behavior, command).toBe("allow");
  });

  it("offers a rule only for what reads, and never one for every dawg command", () => {
    const offered = (command: string) => {
      const decision = decide(running(command));
      return decision.behavior === "ask" ? decision.suggestions : [];
    };
    expect(offered("dawg dawgs list")).toEqual(["Bash(dawg dawgs list *)"]);
    expect(offered("dawg dawgs show rex")).toEqual(["Bash(dawg dawgs show *)"]);
    expect(offered("dawg plugin list --json")).toEqual(["Bash(dawg plugin list *)"]);
    expect(offered("dawg plugin marketplace list")).toEqual([
      "Bash(dawg plugin marketplace list *)",
    ]);
    expect(offered("dawg compat --json")).toEqual(["Bash(dawg compat *)"]);
    expect(offered("dawg --version")).toEqual(["Bash(dawg --version)"]);
    expect(offered("dawg plugin install acme")).toEqual(["Bash(dawg plugin install acme)"]);
    expect(offered("npx dawg dawgs list")).toEqual(["Bash(npx dawg dawgs list)"]);
    expect(offered("pnpm dawg plugin list")).toEqual(["Bash(pnpm dawg plugin list)"]);
    expect(offered("dawg dawgs rm rex")).toEqual([]);
    // A rule saved before still cannot change a dawg.
    const old = decide(running("dawg dawgs rm rex --yes"), { allow: ["Bash(dawg *)"] });
    expect([old.behavior, why(old)]).toEqual(["ask", "dawgs_command"]);
  });

  it("is named in words, as one call at a time", () => {
    const decision = decide(running("dawg dawgs rm rex"));
    expect(describeReason(decision.reason, { toolName: "Bash", subject: running("x") }, {})).toBe(
      "it makes, changes or deletes a dawg, which always needs your approval, one call at a time",
    );
  });
});

describe("commands that name the data root or a record (review)", () => {
  const D = DATA;
  it.each([
    `cp -R evil/dawgs ${D}`,
    `cp -R evil/dawgs ${D}/`,
    `cp -R evil/. ${D}`,
    `cp -a evil/ ${D}`,
    `mv evil/dawgs ${D}`,
    `mv evil ${D}`,
    `rsync -a evil/ ${D}/`,
    `rsync -a evil/dawgs ${D}`,
    `ditto evil ${D}`,
    `tar -xf e.tar -C ${D}`,
    `tar xzf e.tgz --directory=${D}`,
    `unzip -o e.zip -d ${D}`,
    `cd ${D} && tar -xf e.tar`,
    `ln ${REX}/dawg.json ./h`,
    `ln -s ${REX} ./l`,
    `ln -s ${DAWGS} l; mv evil l/d-00000000`,
    `sed -i '' s/a/b/ ${D}/*/*/dawg.json`,
    `sed -i '' s/a/b/ ${D}/dawg?/d-7k2m9x4q/dawg.json`,
    `sed -i '' s/a/b/ ${D}/{dawgs,x}/d-7k2m9x4q/dawg.json`,
    `tee ${D}/dawg[s]/d-7k2m9x4q/dawg.json < x`,
    `rm -rf ${D}/*`,
    `R=${REX}; echo x > $R/dawg.json`,
    `find ${D} -name dawg.json -delete`,
    `find ${D} -name dawg.json -exec rm {} \\;`,
    `find ${DAWGS} -delete`,
    `find ${PROJECT} -name 'd-*' -exec rm -rf {} +`,
    `perl -pi -e s/a/b/ ${REX}/dawg.json`,
    `patch ${REX}/dawg.json p`,
    `cd ${REX} && patch < p`,
    `git -C ${REX} checkout .`,
    `python3 -c 'open("${REX}/dawg.json","w")'`,
    `node -e 'require("fs").rmSync("${DAWGS}", {recursive: true})'`,
    `cd ${REX} && python3 evil.py`,
    `./tool --out=${REX}/INSTRUCTIONS.md`,
    // Second review: a value joined to its flag.
    `7z x e.7z -o${D}`,
    `./tool -o${REX}/dawg.json`,
  ])("%s needs the person, in every mode", (command) => {
    personOnly(command);
  });

  it.each([
    `cp notes.md ${D}`,
    `cp -R build ${PROJECT}/out`,
    `mv a.txt ${D}/a.txt`,
    `rsync -a src/ out/`,
    `tar -xf e.tar -C build`,
    "tar -czf backup.tgz src",
    `find . -name '*.pyc' -delete`,
    `find ${D} -name '*.pyc'`,
    `sed -i '' s/a/b/ src/*.ts`,
    "perl -pi -e s/a/b/ notes.md",
    "python3 -c 'print(1)'",
    `git commit -m 'fix ${REX}/dawg.json'`,
    `cd ${REX}/home && npm test`,
    `cat ${REX}/dawg.json > copy.json`,
    `node build.js ${REX}/home/out`,
    "7z x e.7z -obuild",
  ])("%s is judged as any command is", (command) => {
    const decision = decide(running(command), { mode: "bypassPermissions" });
    expect(decision.behavior, command).toBe("allow");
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

describe("a dawg's inbox and the reports of its runs (milestone 12)", () => {
  const INBOX = `${REX}/inbox`;
  const MESSAGE = `${INBOX}/001700000000000-r-0a1b2c3d4e5f.json`;
  const ACTIVITY = `${REX}/activity.jsonl`;
  // Milestone 13: which of its reports the person has read.
  const READ = `${REX}/activity-read.json`;

  it.each([MESSAGE, `${INBOX}/run.lock`, ACTIVITY, READ])(
    "%s needs the person, whatever is allowed",
    (file) => {
      for (const subject of [
        editing(file),
        running(`echo {} > ${file}`),
        running(`echo {} >> ${file}`),
        running(`rm ${file}`),
      ]) {
        const decision = decide(subject, { mode: "acceptEdits", allow: ALLOW });
        expect([decision.behavior, why(decision)], JSON.stringify(subject)).toEqual([
          "ask",
          "dawgs",
        ]);
      }
    },
  );

  it("cannot be made, filled, emptied or moved as a folder without asking", () => {
    for (const command of [
      `mkdir -p ${INBOX}`,
      `cp evil.json ${INBOX}/`,
      `rm -rf ${INBOX}`,
      `mv ${INBOX} elsewhere`,
      `rm ${REX}/*/*.json`,
    ]) {
      const decision = decide(running(command), { mode: "acceptEdits", allow: ALLOW });
      expect([decision.behavior, why(decision)], command).toEqual(["ask", "dawgs"]);
    }
  });

  it("is nothing special elsewhere", () => {
    for (const file of [`${REX}/home/inbox/a.json`, `${PROJECT}/activity.jsonl`]) {
      expect(decide(editing(file), { mode: "acceptEdits" }).behavior, file).toBe("allow");
    }
  });
});

describe("the records of chains of handoffs (milestone 14, second look)", () => {
  const CHAINS = `${DAWGS}/chains`;
  const RECORD = `${CHAINS}/c-0a1b2c3d4e5f0a1b2c3d4e5f.json`;

  it.each([RECORD, `${CHAINS}/c-0a1b2c3d4e5f0a1b2c3d4e5f.lock`])(
    "%s needs the person, whatever is allowed",
    (file) => {
      for (const subject of [editing(file), running(`echo {} > ${file}`), running(`rm ${file}`)]) {
        const decision = decide(subject, { mode: "acceptEdits", allow: ALLOW });
        expect([decision.behavior, why(decision)], JSON.stringify(subject)).toEqual([
          "ask",
          "dawgs",
        ]);
      }
    },
  );

  it("cannot be made, filled, emptied or moved as a folder without asking", () => {
    for (const command of [
      `mkdir -p ${CHAINS}`,
      `cp evil.json ${CHAINS}/`,
      `rm -rf ${CHAINS}`,
      `mv ${CHAINS} elsewhere`,
      // Third look: through a glob too.
      `rm ${CHAINS}/c-*.json`,
      `rm ${CHAINS}/*`,
      `sed -i "" s/8/0/ ${CHAINS}/c*`,
    ]) {
      const decision = decide(running(command), { mode: "acceptEdits", allow: ALLOW });
      expect([decision.behavior, why(decision)], command).toEqual(["ask", "dawgs"]);
    }
  });

  it("is nothing special elsewhere", () => {
    for (const file of [`${REX}/home/chains/a.json`, `${PROJECT}/chains/a.json`]) {
      expect(decide(editing(file), { mode: "acceptEdits" }).behavior, file).toBe("allow");
    }
  });
});

describe("where a dawg's copies of repositories came from (milestone 17)", () => {
  const CLONES = `${REX}/clones.json`;

  it("needs the person, whatever is allowed", () => {
    for (const subject of [
      editing(CLONES),
      running(`echo {} > ${CLONES}`),
      running(`rm ${CLONES}`),
      running(`mv elsewhere.json ${CLONES}`),
    ]) {
      const decision = decide(subject, { mode: "acceptEdits", allow: ALLOW });
      expect([decision.behavior, why(decision)], JSON.stringify(subject)).toEqual(["ask", "dawgs"]);
    }
  });

  it("is nothing special in its home, or elsewhere", () => {
    for (const file of [`${REX}/home/clones.json`, `${PROJECT}/clones.json`]) {
      expect(decide(editing(file), { mode: "acceptEdits" }).behavior, file).toBe("allow");
    }
  });
});

describe("the changes kept to a dawg's memory (milestone 5)", () => {
  const CHANGES = `${REX}/memory-changes`;
  const KEPT = [`${CHANGES}/1700000000000-c-0a1b2c3d4e5f.json`, `${CHANGES}/c-0a1b2c3d4e5f.before`];

  it.each(KEPT)("%s needs the person, whatever is allowed, even beside its memory", (file) => {
    const input = {
      mode: "acceptEdits" as const,
      allow: ALLOW,
      memoryDirectories: [`${REX}/memory`],
    };
    for (const subject of [
      editing(file),
      editing(`${REX}/memory/../memory-changes/${file.split("/").at(-1)}`),
      running(`echo {} > ${file}`),
      running(`rm ${file}`),
      running(`rm ${CHANGES}/*`),
    ]) {
      const decision = decide(subject, input);
      expect([decision.behavior, why(decision)], JSON.stringify(subject)).toEqual(["ask", "dawgs"]);
    }
  });

  it("cannot be made, filled, emptied or moved as a folder without asking", () => {
    for (const command of [
      `mkdir -p ${CHANGES}`,
      `mv ${CHANGES} elsewhere`,
      `rm -rf ${CHANGES}`,
      `cp evil ${CHANGES}/`,
      `ln -s ../evil ${CHANGES}`,
    ]) {
      const decision = decide(running(command), { mode: "acceptEdits", allow: ALLOW });
      expect([decision.behavior, why(decision)], command).toEqual(["ask", "dawgs"]);
    }
  });

  it("is nothing special elsewhere", () => {
    for (const file of [`${REX}/home/memory-changes/a.json`, `${PROJECT}/memory-changes/a.json`]) {
      expect(decide(editing(file), { mode: "acceptEdits" }).behavior, file).toBe("allow");
    }
  });
});
