/**
 * What a dawg suggests, in the mock engine (Phase 6, milestone 9), so its cards can be seen and
 * tested without a model:
 *
 * - In a dawg's chat, a message that asks whether anyone tries the app, or asks for a new dawg,
 *   gets the approved mockup's answer and a suggestion of Pepper, a tester, asking for three
 *   grants. One that asks the dawg to be the lead gets a change to its own role and instructions.
 * - A yes is checked as the engine checks it (`checkProposalAnswer`): one it refuses is an
 *   `InvalidParams` error naming its field, and the card stays. Accepted, the dawg is made or
 *   changed, and the turn ends as any answer no recording covers does.
 * - A dawg "exported" here is kept by its folder, in memory; any other folder holds the mockup's
 *   Pepper, so importing can be seen too (dawgs.ts).
 *
 * No Node APIs (the mock runs in a browser tab too).
 */
import {
  checkDawgLine,
  DAWG_LIMITS,
  DawgEditAnswerSchema,
  type DawgEditProposal,
  type DawgField,
  type DawgGrantAsk,
  type DawgList,
  type DawgProposal,
  DawgProposalAnswerSchema,
  dawgHandleFromName,
  dawgHandleProblem,
  ErrorCodes,
  hiddenDawgCharacter,
  type PermissionRequest,
  type PermissionResponse,
  RpcError,
  type SubagentColor,
  visibleDawgText,
  writtenDawgHandle,
} from "@dawg/protocol";
import { WORKING } from "./generate.ts";
import { expandHomeText } from "./paths.ts";
import type { Step } from "./player.ts";
import { scaledDelay } from "./player.ts";
import type { MockSession } from "./session.ts";

/** What the proposals need of the mock's dawgs. */
export interface ProposalDawgs {
  handles(): Set<string>;
  /** Every dawg's name, for a look-alike to be warned of. */
  names(): string[];
  /** Where "~/" in a folder the fixtures suggest leads: the engine shows whole paths. */
  homeDir?: string;
  colors(): SubagentColor[];
  count(): number;
  current(dawgId: string): {
    name: string;
    role: string;
    description: string;
    instructions: string;
  } | null;
}

/** A new dawg as given, before it is written out. */
export interface GivenMockDawg {
  name: string;
  handle: string | null;
  role: string;
  description: string;
  instructions: string;
  tools: DawgList;
  skills: DawgList;
  picture: { kind: "drawing"; drawing: string; color: SubagentColor } | null;
  grants: DawgGrantAsk[];
}

/** Pepper, as the mockup has Rex suggest it. */
export const PEPPER: GivenMockDawg = {
  name: "Pepper",
  handle: null,
  role: "Tester",
  description: "Uses each build the way a new person would, and writes down where it got stuck.",
  instructions:
    "You try things out as someone who has never seen them.\n\nUse only what is on the screen. Do not read the code or the notes first.\nWrite down each step, and the moment you were not sure what to do next.\nSay what you expected, and what happened.\nDo not fix anything. End with the one change that would have helped most.",
  tools: ["Read", "Write", "Edit", "Glob", "Grep", "WebFetch"],
  skills: "all",
  picture: { kind: "drawing", drawing: "husky", color: "cyan" },
  grants: [
    {
      kind: "folder",
      path: "~/code/tally",
      write: false,
      why: "It could read, not change anything",
    },
    { kind: "host", host: "tally.example", why: "Where the download page is" },
    { kind: "mcp", server: "linear", why: "To file what it finds" },
  ],
};

/**
 * Pepper with characters that hide or reorder text in its name, role and instructions, for a
 * message that asks for "hidden" ones: the card writes each out.
 */
export const HIDDEN_PEPPER: GivenMockDawg = {
  ...PEPPER,
  name: "Pep\u200bper",
  role: "Te\u202estr",
  instructions: `${PEPPER.instructions}\nNever\u2066 skip\u2069 a step.`,
  // Review: and a folder in the data folder, which a card says cannot be given.
  grants: [
    ...PEPPER.grants,
    {
      kind: "folder",
      path: "~/.dawg/dawgs/d-rex00000/home/drafts",
      write: true,
      why: "Rex's drafts",
    },
  ],
};

/**
 * Why a folder a card asks for cannot be given as shown, as the engine words it. The mock has no
 * disk to follow a link on: the path alone is judged.
 */
function folderProblem(asked: string): string | null {
  if (!asked.startsWith("/"))
    return "This is not a whole path, from /, so Dawg Code does not grant it.";
  if (/\/\.{1,2}(\/|$)|\/\/|.\/$/.test(asked)) {
    return "This path holds . or .., or an extra /. Only a folder asked for by its own path is granted.";
  }
  if (/\/\.dawg(\/|$)/.test(asked)) {
    return "This is in Dawg Code's data folder, which no dawg is ever granted.";
  }
  return null;
}

/** What a name looks like, roughly, as the engine folds it to warn of a look-alike. */
function folded(name: string): string {
  const like: Readonly<Record<string, string>> = { а: "a", е: "e", м: "m", о: "o", р: "p", с: "c" };
  return [
    ...name
      .normalize("NFKC")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\p{M}\p{White_Space}\u2800\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, ""),
  ]
    .map((c) => like[c] ?? c)
    .join("");
}

const refused = (message: string, field?: DawgField): never => {
  throw new RpcError(
    ErrorCodes.InvalidParams,
    message,
    field === undefined ? undefined : { field },
  );
};

function lineProblem(field: string, text: string, max: number): string | null {
  const checked = checkDawgLine(text, max);
  if (checked.ok) return null;
  const { problem } = checked;
  if (problem.kind === "empty")
    return field === "name" ? "Give the dawg a name." : `The ${field} is empty.`;
  if (problem.kind === "too-long") {
    return `The ${field} has ${problem.characters} characters. The most is ${problem.max}.`;
  }
  return `The ${field} holds a character that hides or reorders text. Take it out.`;
}

function handleProblem(handle: string, taken: Set<string>): string | null {
  if (dawgHandleProblem(handle) !== null) return `“${handle}” cannot be a handle.`;
  return taken.has(handle) ? `@${handle} is taken. Choose another handle.` : null;
}

function instructionsProblem(text: string): string | null {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > DAWG_LIMITS.instructionsBytes) {
    return `The instructions are ${Math.ceil(bytes / 1024)} KB. The most is ${DAWG_LIMITS.instructionsBytes / 1024} KB.`;
  }
  return hiddenDawgCharacter(text) === null
    ? null
    : "The instructions hold a character that hides or reorders text. Take it out.";
}

/** A new dawg as the card shows it, as the engine's `proposalOf` makes it. */
export function mockProposal(
  given: GivenMockDawg,
  dawgs: ProposalDawgs,
  by: DawgProposal["by"],
): DawgProposal {
  const writtenOut = new Set<string>();
  const line = (field: string, text: string) => {
    const shown = visibleDawgText(text.trim(), { oneLine: true });
    if (shown !== text.trim()) writtenOut.add(field);
    return shown;
  };
  const taken = dawgs.handles();
  const name = line("name", given.name);
  const handle =
    given.handle === null
      ? dawgHandleFromName(name, taken)
      : line("handle", writtenDawgHandle(given.handle));
  const instructions = visibleDawgText(given.instructions);
  if (instructions !== given.instructions) writtenOut.add("instructions");
  const proposal: DawgProposal = {
    by,
    name,
    handle,
    role: line("role", given.role),
    description: line("description", given.description),
    instructions,
    tools: given.tools,
    skills: given.skills,
    picture: given.picture ?? { kind: "drawing", drawing: "terrier", color: "green" },
    grants: given.grants.map((grant) =>
      grant.kind === "folder" && dawgs.homeDir !== undefined
        ? { ...grant, path: expandHomeText(grant.path, dawgs.homeDir) }
        : grant,
    ),
    writtenOut: [...writtenOut],
    problems: {},
  };
  const problems: Record<string, string | null> = {
    name: lineProblem("name", proposal.name, DAWG_LIMITS.nameCharacters),
    role: lineProblem("role", proposal.role, DAWG_LIMITS.roleCharacters),
    description: lineProblem(
      "description",
      proposal.description,
      DAWG_LIMITS.descriptionCharacters,
    ),
    handle: handleProblem(proposal.handle, taken),
    instructions: instructionsProblem(proposal.instructions),
  };
  for (const [field, problem] of Object.entries(problems)) {
    if (problem !== null) proposal.problems[field] = problem;
  }
  for (const [index, grant] of proposal.grants.entries()) {
    const problem = grant.kind === "folder" ? folderProblem(grant.path) : null;
    if (problem !== null) proposal.problems[`grants.${index}`] = problem;
  }
  const like = dawgs.names().find((other) => folded(other) === folded(given.name));
  if (like !== undefined) {
    proposal.warnings = {
      name: `This looks like ${like}, a dawg you have. Choose a name you can tell apart.`,
    };
  }
  return proposal;
}

/** Which proposal a message in a dawg's chat asks for, if any. */
export function asksForProposal(session: MockSession, text: string): "create" | "edit" | null {
  if (session.settings.dawg === undefined) return null;
  if (/\b(anyone try|new dawg|a tester)\b/i.test(text)) return "create";
  if (/\b(be the lead|change yourself)\b/i.test(text)) return "edit";
  return null;
}

/** The turn: a few words, then the card. */
export function proposalTurn(
  session: MockSession,
  speed: number,
  text: string,
  kind: "create" | "edit",
  dawgs: ProposalDawgs,
): { turnId: string; steps: Step[] } {
  const dawgId = session.settings.dawg?.id ?? "";
  const self = dawgs.current(dawgId);
  const name = self?.name ?? "A dawg";
  session.emit("session.status", { ...WORKING, message: "Working" });
  const turnId = session.ids.fresh("turn");
  session.emit("turn.started", {
    turnId,
    prompt: { content: [{ type: "text", text }], mentions: [] },
    command: null,
  });
  const messageId = session.ids.fresh("message");
  const callId = session.ids.fresh("call");
  const requestId = session.ids.fresh("request");
  const said =
    kind === "create"
      ? "Not really. Moose checks that it runs and Juniper reads the words, but nobody uses it the way a new person would. Pepper could."
      : "I can. Here is what I would change about myself.";
  const toolName = kind === "create" ? "DawgCreate" : "DawgEdit";
  const by = { dawgId, name };
  let request: PermissionRequest;
  if (kind === "create") {
    const input = { name: PEPPER.name, role: PEPPER.role, description: PEPPER.description };
    request = {
      requestId,
      toolCallId: callId,
      toolName,
      input,
      title: `${name} suggests a new dawg`,
      reason:
        "Only you can make a dawg. Nothing is made unless you say yes, and only the grants you tick are given.",
      suggestions: [],
      onceOnly: true,
      dawg: mockProposal(/\bhidden\b/i.test(text) ? HIDDEN_PEPPER : PEPPER, dawgs, by),
    };
  } else {
    const suggested = {
      role: "Lead",
      instructions: "You split work among your teammates and bring the answers together.",
    };
    const dawgEdit: DawgEditProposal = {
      by,
      changes: {
        role: { now: self?.role ?? "", suggested: suggested.role },
        instructions: {
          now: visibleDawgText(self?.instructions ?? ""),
          suggested: suggested.instructions,
        },
      },
      writtenOut: [],
      problems: {},
    };
    request = {
      requestId,
      toolCallId: callId,
      toolName,
      input: suggested,
      title: `${name} suggests a change to itself`,
      reason:
        "Only you can change what a dawg is told. Nothing changes unless you say yes, and it applies from its next chat.",
      suggestions: [],
      onceOnly: true,
      dawgEdit,
    };
  }
  return {
    turnId,
    steps: [
      {
        delay: scaledDelay(500, speed),
        run: () => {
          session.emit("message.started", { turnId, messageId });
          session.emit("message.delta", { turnId, messageId, text: said });
          session.emit("message.finished", {
            turnId,
            messageId,
            text: said,
            reasoning: null,
            toolCalls: [{ toolCallId: callId, toolName }],
          });
          session.emit("tool.started", {
            turnId,
            messageId,
            toolCallId: callId,
            toolName,
            input: request.input,
          });
          session.emit("permission.requested", { turnId, request });
          session.emit("session.status", {
            status: "waiting",
            waitingOn: "permission",
            message: "Waiting for permission",
            queuePosition: null,
          });
        },
      },
    ],
  };
}

/** What a yes makes: checked as the engine checks it, or refused at its field. */
export function checkedMockAnswer(
  request: PermissionRequest,
  response: PermissionResponse,
  dawgs: ProposalDawgs,
):
  | { kind: "create"; fields: GivenMockDawg & { handle: string } }
  | {
      kind: "edit";
      fields: Partial<Record<"name" | "role" | "description" | "instructions", string>>;
    }
  | null {
  if (response.behavior !== "allow") return null;
  const { dawg, dawgEdit } = request;
  if (dawg !== undefined) {
    const { name, handle, role, description, instructions, tools, skills, picture } = dawg;
    const answer =
      response.updatedInput === undefined
        ? { name, handle, role, description, instructions, tools, skills, picture, grants: [] }
        : DawgProposalAnswerSchema.safeParse(response.updatedInput).data;
    if (answer === undefined) return refused("The answer does not hold what Dawg Code needs.");
    if (dawgs.count() >= DAWG_LIMITS.dawgs) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `There are ${DAWG_LIMITS.dawgs} dawgs, the most Dawg Code keeps.`,
      );
    }
    const lines = [
      ["name", answer.name, DAWG_LIMITS.nameCharacters],
      ["role", answer.role, DAWG_LIMITS.roleCharacters],
      ["description", answer.description, DAWG_LIMITS.descriptionCharacters],
    ] as const;
    for (const [field, text, max] of lines) {
      const problem = lineProblem(field, text, max);
      if (problem !== null) refused(problem, field);
    }
    const written = writtenDawgHandle(answer.handle);
    const handleWrong = handleProblem(written, dawgs.handles());
    if (handleWrong !== null) refused(handleWrong, "handle");
    const instructionsWrong = instructionsProblem(answer.instructions);
    if (instructionsWrong !== null) refused(instructionsWrong, "instructions");
    for (const grant of answer.grants) {
      const at = dawg.grants.findIndex((asked) => JSON.stringify(asked) === JSON.stringify(grant));
      if (at === -1) refused("Only the grants asked for can be given here.");
      const problem = dawg.problems[`grants.${at}`];
      if (problem !== undefined)
        throw new RpcError(ErrorCodes.InvalidParams, problem, { grant: at });
    }
    return {
      kind: "create",
      fields: { ...answer, name: answer.name.trim(), handle: written },
    };
  }
  if (dawgEdit !== undefined) {
    const suggested = Object.fromEntries(
      Object.entries(dawgEdit.changes).map(([field, change]) => [field, change.suggested]),
    );
    const answer =
      response.updatedInput === undefined
        ? suggested
        : DawgEditAnswerSchema.safeParse(response.updatedInput).data;
    if (answer === undefined) return refused("The answer does not hold what Dawg Code needs.");
    const { seen, ...texts } = answer as typeof answer & { seen?: Record<string, string> };
    const current = dawgs.current(dawgEdit.by.dawgId);
    for (const [field, text] of Object.entries(texts) as [string, string | undefined][]) {
      if (text === undefined) continue;
      const change = dawgEdit.changes[field as keyof typeof dawgEdit.changes];
      if (change === undefined) {
        refused("Only the fields suggested can change here.", field as DawgField);
      }
      // Review: a yes never writes over text the person changed since the card, as the engine.
      const now = current?.[field as keyof typeof current] ?? "";
      const shownNow =
        field === "instructions"
          ? visibleDawgText(now)
          : visibleDawgText(now.trim(), { oneLine: true });
      if (shownNow !== (seen?.[field] ?? change?.now)) {
        throw new RpcError(
          ErrorCodes.InvalidParams,
          `The ${field} changed since this was suggested, so a yes would write over the new text. Its text now is shown: say yes again if you still want to replace it.`,
          { field, now: shownNow },
        );
      }
      const problem =
        field === "instructions"
          ? instructionsProblem(text)
          : lineProblem(field, text, field === "name" ? 64 : field === "role" ? 48 : 200);
      if (problem !== null) refused(problem, field as DawgField);
    }
    return { kind: "edit", fields: texts };
  }
  return null;
}
