/**
 * `dawg dawgs groups [show|new|edit|rm]` (Phase 6, milestone 19): the group chats of this data root,
 * with no engine, through the store the app uses. `show` prints what was said as text, each message
 * under its member's name; `rm` asks first, in a terminal, or takes `--yes`. Talking in one from a
 * terminal is not here: that is the app's.
 */
import { type DawgDesk, DawgError, DESK, GROUPS_HELP, TERMINAL } from "@dawg/engine";
import { DAWG_GROUP_LIMITS, type DawgGroup, visibleLine } from "@dawg/protocol";
import { type Ask, jsonText, terminalAsk, UsageError } from "./dawgs.ts";
import { block, deskOf, failed, printer, timeText, type Words, wordsOf } from "./dawgs-common.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";

type GroupSettings = Parameters<DawgDesk["changeGroup"]>[1];

const OF_BOTH = ["--members", "--lead", "--answers", "--rounds", "--turns"];
/** The options each takes, `--json` and `--help` apart. */
const TAKES: Readonly<Record<string, { values?: readonly string[]; flags?: readonly string[] }>> = {
  list: {},
  show: {},
  new: { values: OF_BOTH },
  edit: { values: [...OF_BOTH, "--name", "--add", "--remove"] },
  rm: { flags: ["--yes"] },
};

/** The dawgs named in a list: `rex,@scout`. Each must be one that can be used. */
async function named(desk: DawgDesk, list: string): Promise<{ id: string; name: string }[]> {
  const found: { id: string; name: string }[] = [];
  for (const handle of list.split(",").map((word) => word.trim())) {
    if (handle === "") continue;
    const { record } = await desk.usable(handle);
    found.push({ id: record.id, name: visibleLine(record.name) });
  }
  return found;
}

function count(values: Words["values"], option: string, most: number): number | undefined {
  const text = values[option];
  if (text === undefined) return undefined;
  const value = /^\d{1,6}$/.test(text.trim()) ? Number(text) : 0;
  if (value < 1 || value > most) throw new UsageError(DESK.number(option, most));
  return value;
}

/** The options `new` and `edit` share, checked. */
async function settings(
  desk: DawgDesk,
  values: Words["values"],
): Promise<Pick<GroupSettings, "lead" | "answers" | "limits">> {
  const answers = values["--answers"];
  if (answers !== undefined && answers !== "lead" && answers !== "everyone") {
    throw new UsageError(DESK.answers);
  }
  const rounds = count(values, "--rounds", DAWG_GROUP_LIMITS.maxRounds);
  const turns = count(values, "--turns", DAWG_GROUP_LIMITS.maxTurns);
  const wanted = values["--lead"];
  const lead = wanted === undefined ? undefined : (await desk.usable(wanted)).record.id;
  return {
    ...(lead === undefined ? {} : { lead }),
    ...(answers === undefined ? {} : { answers }),
    ...(rounds === undefined && turns === undefined
      ? {}
      : {
          limits: {
            ...(rounds === undefined ? {} : { rounds }),
            ...(turns === undefined ? {} : { turns }),
          },
        }),
  };
}

/** The members an edit leaves, or undefined when it names none. */
async function members(
  desk: DawgDesk,
  group: DawgGroup,
  values: Words["values"],
): Promise<string[] | undefined> {
  const whole = values["--members"];
  const add = values["--add"];
  const remove = values["--remove"];
  if (whole === undefined && add === undefined && remove === undefined) return undefined;
  if (whole !== undefined) {
    if (add !== undefined || remove !== undefined) throw new UsageError(DESK.membersOrChange);
    return (await named(desk, whole)).map(({ id }) => id);
  }
  let kept = [...group.members];
  for (const { id, name } of remove === undefined ? [] : await named(desk, remove)) {
    if (!kept.includes(id)) throw new UsageError(DESK.notAMember(name));
    kept = kept.filter((member) => member !== id);
  }
  for (const { id, name } of add === undefined ? [] : await named(desk, add)) {
    if (kept.includes(id)) throw new UsageError(DESK.alreadyMember(name));
    kept.push(id);
  }
  return kept;
}

export async function runDawgsGroups(
  argv: readonly string[],
  io: Io,
  deps: { ask?: Ask | null } = {},
): Promise<number> {
  const out = printer(io.stdout);
  const raw = (text: string) => void io.stdout.write(`${text}\n`);
  let closeTerminal = () => {};
  try {
    // The action is the first word, wherever the options stand.
    const everything = { values: TAKES.edit?.values ?? [], flags: ["--yes"] };
    const all = wordsOf(argv, everything);
    if (all.flags.has("--help")) {
      io.stdout.write(GROUPS_HELP);
      return EXIT.ok;
    }
    const [action = "list", ...words] = all.words;
    const takes = Object.hasOwn(TAKES, action) ? TAKES[action] : undefined;
    if (takes === undefined) throw new UsageError(DESK.groupAction(visibleLine(action, 40)));
    for (const option of [...Object.keys(all.values), ...all.flags]) {
      if (option === "--json") continue;
      if (takes.values?.includes(option) === true || takes.flags?.includes(option) === true)
        continue;
      throw new UsageError(TERMINAL.optionNotHere(option, `groups ${action}`));
    }
    const { values, flags } = all;
    const json = flags.has("--json");
    const desk = deskOf(io);
    /** Names of the dawgs, for the members' lines. */
    const roster = new Map(
      (await desk.store.list()).dawgs.map(({ record }) => [record.id, record] as const),
    );
    const one = (): string => {
      const [text, ...more] = words;
      if (text === undefined) throw new UsageError(DESK.nameGroup(action));
      if (more.length > 0) throw new UsageError(DESK.oneGroup);
      return text;
    };
    const readable = async () => {
      const found = await desk.findGroup(one());
      if (found.kind === "unreadable") throw new DawgError("InvalidState", found.message);
      return found.group;
    };

    switch (action) {
      case "list": {
        if (words.length > 0) throw new UsageError(DESK.groupAction(visibleLine(words[0] ?? "")));
        const listing = await desk.groupList();
        if (json) {
          raw(jsonText(listing));
          return EXIT.ok;
        }
        const { groups, unreadable } = listing;
        if (groups.length === 0 && unreadable.length === 0) out(DESK.noGroups);
        for (const group of groups) {
          const handles = group.members.map((id) => {
            const handle = roster.get(id)?.handle ?? id;
            return id === group.lead ? DESK.leads(handle) : `@${handle}`;
          });
          const who = handles.length === 0 ? DESK.noMembers : handles.join(", ");
          out(DESK.groupRow(group.id, visibleLine(group.name), who, DESK.groupState(group)));
        }
        if (unreadable.length > 0) {
          if (groups.length > 0) out("");
          out(TERMINAL.unusable);
          for (const group of unreadable) out(`${group.id}  ${visibleLine(group.message, 400)}`);
        }
        return EXIT.ok;
      }

      case "show": {
        const stored = await readable();
        const group = await desk.group(stored);
        const { messages, cut, problem } = await desk.groupMessages(stored);
        if (json) {
          raw(jsonText({ group, messages, messagesCut: cut, messagesProblem: problem }));
          return EXIT.ok;
        }
        out(DESK.groupTitle(visibleLine(group.name), group.id));
        const lines = group.members.map((id) => {
          const dawg = roster.get(id);
          const name = visibleLine(dawg?.name ?? id);
          return DESK.memberOf(name, dawg?.handle ?? id, id === group.lead);
        });
        out(DESK.members(lines.length === 0 ? DESK.noMembers : lines.join(", ")));
        out(DESK.whoAnswers(group.answers === "everyone"));
        out(DESK.groupLimits(group.limits.rounds, group.limits.turns));
        out(DESK.groupNow(DESK.groupState(group)));
        if (problem !== null) out(`\n${problem}`);
        else if (messages.length === 0) out(`\n${DESK.nothingSaid}`);
        for (const { from, text, time } of messages) {
          const who =
            from === null
              ? DESK.you
              : `${visibleLine(from.name, 64)} (@${visibleLine(from.handle, 40)})`;
          out(`\n${DESK.said(who, timeText(time))}\n${block(text)}`);
        }
        if (cut) out(`\n${DESK.transcriptCut}`);
        return EXIT.ok;
      }

      case "new": {
        const [name, ...more] = words;
        if (name === undefined) throw new UsageError(DESK.newGroup);
        if (more.length > 0) throw new UsageError(TERMINAL.oneName);
        const who = values["--members"];
        if (who === undefined) throw new UsageError(DESK.needsMembers);
        const group = await desk.makeGroup({
          name,
          members: (await named(desk, who)).map(({ id }) => id),
          ...(await settings(desk, values)),
        });
        if (json) raw(jsonText({ group }));
        else out(DESK.groupMade(visibleLine(group.name), group.id));
        return EXIT.ok;
      }

      case "edit": {
        const stored = await readable();
        if (Object.keys(values).length === 0) throw new UsageError(DESK.nothingToChange);
        const kept = await members(desk, await desk.group(stored), values);
        const name = values["--name"];
        const group = await desk.changeGroup(stored, {
          ...(name === undefined ? {} : { name }),
          ...(kept === undefined ? {} : { members: kept }),
          ...(await settings(desk, values)),
        });
        if (json) raw(jsonText({ group }));
        else out(DESK.groupChanged(visibleLine(group.name), group.id));
        return EXIT.ok;
      }

      default: {
        // `rm`. One that cannot be read can be deleted all the same, by its id.
        const found = await desk.findGroup(one());
        const id = found.kind === "ok" ? found.group.record.id : found.id;
        const name = found.kind === "ok" ? visibleLine(found.group.record.name) : null;
        const who = name === null ? id : DESK.groupTitle(name, id);
        if (!json) out(DESK.willDeleteGroup(who));
        if (!flags.has("--yes")) {
          const terminal = json || deps.ask !== undefined ? null : terminalAsk(io);
          closeTerminal = terminal?.close ?? closeTerminal;
          const ask = json ? null : deps.ask === undefined ? (terminal?.ask ?? null) : deps.ask;
          if (ask === null) throw new UsageError(DESK.needsYes);
          const answer = await ask(DESK.askDeleteGroup(who));
          if (answer === null || !/^y(es)?$/i.test(answer.trim())) {
            out(TERMINAL.notDeleted);
            return EXIT.ok;
          }
        }
        await desk.deleteGroup(id);
        if (json) raw(jsonText({ deleted: { id, name } }));
        else out(DESK.groupDeleted(who));
        return EXIT.ok;
      }
    }
  } catch (error) {
    return failed("groups", io, error);
  } finally {
    closeTerminal();
  }
}
