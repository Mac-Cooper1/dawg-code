/**
 * Making and changing a dawg by asking one (Phase 6, milestone 9; the spec's "Making and changing
 * a dawg"). A dawg's chat has two more tools: `DawgCreate` suggests a new dawg, `DawgEdit` a change
 * to its own name, role, description or instructions. Neither makes anything by itself:
 *
 * - The tool raises its own permission request (`SessionServices.askThePerson`), carrying the whole
 *   proposal (`PermissionRequest.dawg`, `.dawgEdit`). No rule, hook, mode, auto mode's check or
 *   "always" is asked or kept, since the call needs no permission of the ordinary kind: the card is
 *   the tool's own work, and nothing answers it but `permission.respond`. Where nobody can answer,
 *   it waits. A deny rule on the tool's name still refuses it, and so may a PreToolUse hook. In a
 *   dawg's chat hooks only make things stricter (`stricterOnly`): none says yes for the person or
 *   changes what is suggested.
 * - Only a dawg's chat has the service and the place these tools need (`ProposalPlace`). A
 *   subagent, a fork, a workflow's step and a coding session have neither, so the same call there
 *   suggests nothing, whatever offers a tool of that name.
 * - The card shows every text written out (`visibleDawgText`). The answer is checked twice: when it
 *   comes (`checkProposalAnswer`, from the host, so a refusal stands at its field and the card
 *   stays), and again here before anything is written. What is saved is what the card showed, or
 *   what the person changed it to.
 * - A new dawg starts in `default` mode and with no grant but those the person ticked (./grants of
 *   confinement, through `giveTicked`), each a folder exactly as the card showed it (review). The
 *   proposer is kept in `createdBy`. A change is written only over the text the card showed.
 * - Limits: 24 dawgs; three proposals of one dawg waiting at once in this engine; the instructions'
 *   32 KB. Over one, nothing is asked, and the model is told why.
 */
import { isDeepStrictEqual } from "node:util";
import {
  checkDawgLine,
  countCharacters,
  DAWG_DRAWINGS,
  DAWG_LIMITS,
  DAWG_PROPOSAL_LIMITS,
  type DawgEditAnswer,
  DawgEditAnswerSchema,
  type DawgEditProposal,
  type DawgGrantAsk,
  type DawgList,
  type DawgPictureInput,
  DawgPictureInputSchema,
  type DawgProposal,
  type DawgProposalAnswer,
  DawgProposalAnswerSchema,
  dawgHandleFromName,
  freeDawgColor,
  hiddenDawgCharacter,
  type PendingRequest,
  type PermissionRequest,
  type PermissionResponse,
  type SubagentColor,
  visibleDawgText,
  writtenDawgHandle,
} from "@dawg/protocol";
import type {
  AnyTool,
  RequestOfTheTool,
  SessionStateBag,
  ToolContext,
  ToolDefinition,
  ToolOutput,
} from "../contracts/tools.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { lookalikeOf } from "./lookalike.ts";
import { type GrantHost, giveTicked, grantProblem, grantProblems } from "./proposal-grants.ts";
import type { CreatedBy, DawgRecord } from "./record.ts";
import {
  checkedHandle,
  checkedInstructions,
  checkedLine,
  checkedList,
  DawgError,
  type DawgListing,
  type DawgStore,
  handlesOf,
} from "./store.ts";
import { PROPOSALS, WORDS } from "./words.ts";

export const DAWG_CREATE = "DawgCreate";
export const DAWG_EDIT = "DawgEdit";

// ---------------------------------------------------------------------------------------------
// What a chat lends its tools
// ---------------------------------------------------------------------------------------------

/** What the engine's chats give each of them for its proposals (./chats.ts). */
export interface ProposalHost extends GrantHost {
  store: DawgStore;
  /**
   * Proposals of a dawg that wait on the person in this engine's open chats, but the one of this
   * call (`except`), which a restart may have brought back.
   */
  waiting(dawgId: string, except: { sessionId: string; toolCallId: string }): number;
  /** After a dawg was made or changed, so whoever watches hears of it at once. */
  changed(): Promise<void>;
}

/** What the host's check of an answer needs (`checkProposalAnswer`). */
export interface AnswerChecks extends Pick<GrantHost, "dataRoot" | "checkGrant"> {
  store: DawgStore;
}

/** A dawg's chat, to its own tools. */
export interface ProposalPlace extends ProposalHost {
  /** The dawg the chat is with, which suggests. */
  dawgId: string;
}

const PLACE_KEY = "dawgs.proposals";

/** The chat's place, or null in every other session: nothing is suggested there. */
export function proposalPlaceOf(state: SessionStateBag): ProposalPlace | null {
  return state.get<{ place: ProposalPlace | null }>(PLACE_KEY, () => ({ place: null })).place;
}

/** Set once by a dawg's chat as it opens (../runtime/session.ts), and by nothing else. */
export function setProposalPlace(state: SessionStateBag, place: ProposalPlace): void {
  state.get<{ place: ProposalPlace | null }>(PLACE_KEY, () => ({ place: null })).place = place;
}

/**
 * A request that carries a proposal, whichever tool raised it. Milestone 15: or a job a dawg asks
 * for (./job-tool.ts), which its tool brings back after a restart as these are.
 */
export function isProposal(ask: PendingRequest | undefined): boolean {
  return (
    ask?.kind === "permission" &&
    (ask.request.dawg !== undefined ||
      ask.request.dawgEdit !== undefined ||
      ask.request.dawgJob !== undefined)
  );
}

/** How many of a dawg's proposals wait on the person in these sessions, but `except`. */
export function proposalsWaiting(
  sessions: readonly SessionRuntime[],
  dawgId: string,
  except: { sessionId: string; toolCallId: string },
): number {
  let count = 0;
  for (const session of sessions) {
    for (const ask of session.pending()) {
      if (ask.kind !== "permission") continue;
      const { request } = ask;
      // Milestone 15: a job it asks for counts as one of its cards.
      const by =
        request.dawg?.by?.dawgId ?? request.dawgEdit?.by.dawgId ?? request.dawgJob?.by.dawgId;
      if (by !== dawgId) continue;
      if (session.id === except.sessionId && request.toolCallId === except.toolCallId) continue;
      count += 1;
    }
  }
  return count;
}

/** The parts of a session `askThePerson` works with (../runtime/session.ts). */
export interface AskParts {
  toolCallId: string;
  newRequestId(): string;
  /** The answer to the request this call raised before a restart, if one was brought back. */
  restored(): Promise<{ response: PermissionResponse; request: PermissionRequest }> | null;
  raise(request: PermissionRequest): Promise<PermissionResponse>;
}

/** `SessionServices.askThePerson`, from a session's parts. */
export async function askThePerson(
  parts: AskParts,
  prepare: () => Promise<RequestOfTheTool | { refused: string }>,
  admit: () => string | null,
): Promise<{ response: PermissionResponse; request: PermissionRequest } | { refused: string }> {
  const restored = parts.restored();
  if (restored !== null) return restored;
  const prepared = await prepare();
  if ("refused" in prepared) return prepared;
  // Counted and raised in one step, so two chats cannot both take the last place.
  const refusal = admit();
  if (refusal !== null) return { refused: refusal };
  const request: PermissionRequest = {
    ...prepared,
    requestId: parts.newRequestId(),
    toolCallId: parts.toolCallId,
    suggestions: [],
    onceOnly: true,
  };
  return { response: await parts.raise(request), request };
}

// ---------------------------------------------------------------------------------------------
// A new dawg on a card: from a dawg's call, or from a folder (./transfer.ts)
// ---------------------------------------------------------------------------------------------

/** A new dawg as it was given, before anything is written out. */
export interface GivenDawg {
  name: string;
  /** Null: made from the name. */
  handle: string | null;
  role: string;
  description: string;
  instructions: string;
  tools: DawgList;
  skills: DawgList;
  /** Null: the one dawg-code chooses. */
  picture: DawgPictureInput | null;
  grants: DawgGrantAsk[];
}

/** The heads a new dawg may have, the app's own mark apart. */
const HEADS = DAWG_DRAWINGS.filter((drawing) => drawing !== "mark");

/** The picture a new dawg gets: the head and the colour fewest dawgs have. */
function freePicture(listing: DawgListing): DawgPictureInput {
  const drawings: string[] = [];
  const colors: SubagentColor[] = [];
  for (const { record } of listing.dawgs) {
    if (record.picture.kind !== "drawing") continue;
    drawings.push(record.picture.drawing);
    colors.push(record.picture.color);
  }
  const count = (head: string) => drawings.filter((drawing) => drawing === head).length;
  const [drawing = "terrier"] = [...HEADS].sort((a, b) => count(a) - count(b));
  return { kind: "drawing", drawing, color: freeDawgColor(colors) };
}

/** What the dawg-code words of a refusal say, or null when there is none. */
function problemOf(check: () => unknown): string | null {
  try {
    check();
    return null;
  } catch (error) {
    if (error instanceof DawgError) return error.message;
    throw error;
  }
}

/** Instructions as the person may keep them: checked as any are, and with nothing hidden. */
function checkedShownInstructions(text: string): string {
  const instructions = checkedInstructions(text);
  const hidden = hiddenDawgCharacter(instructions);
  if (hidden !== null) {
    throw new DawgError("InvalidParams", PROPOSALS.instructionsHidden(hidden.character), {
      data: { field: "instructions" },
    });
  }
  return instructions;
}

/** A line as the person may keep it: checked as any is, with nothing a card writes out in it. */
function checkedShownLine(line: "name" | "role" | "description", text: string): string {
  const checked = checkedLine(line, text);
  const hidden = hiddenDawgCharacter(checked, { oneLine: true });
  if (hidden !== null) {
    throw new DawgError("InvalidParams", PROPOSALS.hiddenIn(line, hidden.character), {
      data: { field: line },
    });
  }
  return checked;
}

/** A field's text as a card shows it, now or suggested. */
export function shownText(field: Editable, text: string): string {
  const oneLine = field !== "instructions";
  return visibleDawgText(oneLine ? text.trim() : text, { oneLine });
}

/** A grant with its texts written out. */
function shownGrant(grant: DawgGrantAsk): DawgGrantAsk {
  const line = (text: string) => visibleDawgText(text.trim(), { oneLine: true });
  switch (grant.kind) {
    case "folder":
      return { kind: "folder", path: line(grant.path), write: grant.write, why: line(grant.why) };
    case "host":
      return { kind: "host", host: line(grant.host), why: line(grant.why) };
    case "mcp":
      return { kind: "mcp", server: line(grant.server), why: line(grant.why) };
  }
}

/**
 * A new dawg as the card shows it: every text written out, the handle and the picture it would
 * get, and what dawg-code would refuse as it stands, at each field.
 */
export function proposalOf(
  given: GivenDawg,
  listing: DawgListing,
  by: DawgProposal["by"],
): DawgProposal {
  const writtenOut = new Set<string>();
  const line = (field: string, text: string) => {
    const trimmed = text.trim();
    const shown = visibleDawgText(trimmed, { oneLine: true });
    if (shown !== trimmed) writtenOut.add(field);
    return shown;
  };
  const list = (field: string, names: DawgList): DawgList =>
    names === "all" ? "all" : names.map((name) => line(field, name));
  const name = line("name", given.name);
  const taken = handlesOf(listing.dawgs, listing.unreadable);
  const handle =
    given.handle === null
      ? dawgHandleFromName(name, taken)
      : line("handle", writtenDawgHandle(given.handle));
  const instructions = visibleDawgText(given.instructions);
  if (instructions !== given.instructions) writtenOut.add("instructions");
  const grants = given.grants.map(shownGrant);
  if (grants.some((grant, i) => !isDeepStrictEqual(grant, given.grants[i]))) {
    writtenOut.add("grants");
  }
  const proposal: DawgProposal = {
    by,
    name,
    handle,
    role: line("role", given.role),
    description: line("description", given.description),
    instructions,
    tools: list("tools", given.tools),
    skills: list("skills", given.skills),
    picture: given.picture ?? freePicture(listing),
    grants,
    writtenOut: [...writtenOut],
    problems: {},
  };
  const problems: Record<string, string | null> = {
    name: problemOf(() => checkedShownLine("name", proposal.name)),
    role: problemOf(() => checkedShownLine("role", proposal.role)),
    description: problemOf(() => checkedShownLine("description", proposal.description)),
    handle:
      problemOf(() => checkedHandle(proposal.handle)) ??
      (taken.has(proposal.handle) ? WORDS.handleTaken(proposal.handle) : null),
    instructions: problemOf(() => checkedShownInstructions(proposal.instructions)),
    tools: problemOf(() => checkedList("tools", proposal.tools)),
    skills: problemOf(() => checkedList("skills", proposal.skills)),
  };
  for (const [field, problem] of Object.entries(problems)) {
    if (problem !== null) proposal.problems[field] = problem;
  }
  // Review: a name a person would take for a teammate's is said, though it is no refusal.
  const like = lookalikeOf(
    given.name,
    listing.dawgs.map(({ record }) => record.name),
  );
  if (like !== null) proposal.warnings = { name: PROPOSALS.looksLike(like) };
  return proposal;
}

/** The answer a yes with nothing changed gives: the card as it was shown, with no grant ticked. */
function answerOf(shown: DawgProposal): DawgProposalAnswer {
  const { name, handle, role, description, instructions, tools, skills, picture } = shown;
  return { name, handle, role, description, instructions, tools, skills, picture, grants: [] };
}

const refusedAt = (message: string, field: string) =>
  new DawgError("InvalidParams", message, { data: { field } });

/** A new dawg the person said yes to, as it will be made. */
export interface CheckedNewDawg {
  name: string;
  handle: string;
  role: string;
  description: string;
  instructions: string;
  tools: DawgList;
  skills: DawgList;
  picture: DawgPictureInput;
  /** The grants ticked, each one of those asked for. */
  grants: DawgGrantAsk[];
  /** The fields the person changed from what the card showed. */
  changed: string[];
}

/**
 * The new dawg a yes makes: the person's answer checked as `dawg.create` checks its own, or the
 * card as shown when they sent none. Throws a refusal at its field (`data.field`).
 */
export function checkedNewDawg(
  shown: DawgProposal,
  updatedInput: Record<string, unknown> | undefined,
  listing: DawgListing,
): CheckedNewDawg {
  const parsed =
    updatedInput === undefined
      ? { success: true as const, data: answerOf(shown) }
      : DawgProposalAnswerSchema.safeParse(updatedInput);
  if (!parsed.success) throw new DawgError("InvalidParams", PROPOSALS.answerShape);
  const answer = parsed.data;
  if (listing.dawgs.length + listing.unreadable.length >= DAWG_LIMITS.dawgs) {
    throw new DawgError("InvalidState", WORDS.full);
  }
  const name = checkedShownLine("name", answer.name);
  const role = checkedShownLine("role", answer.role);
  const description = checkedShownLine("description", answer.description);
  const handle = checkedHandle(answer.handle);
  if (handlesOf(listing.dawgs, listing.unreadable).has(handle)) {
    throw refusedAt(WORDS.handleTaken(handle), "handle");
  }
  const instructions = checkedShownInstructions(answer.instructions);
  const tools = checkedList("tools", answer.tools);
  const skills = checkedList("skills", answer.skills);
  const picture = DawgPictureInputSchema.safeParse(answer.picture);
  if (!picture.success) throw refusedAt(PROPOSALS.pictureNotOurs, "picture");
  const grants: DawgGrantAsk[] = [];
  for (const grant of answer.grants) {
    const at = shown.grants.findIndex((asked) => isDeepStrictEqual(asked, grant));
    if (at === -1) throw new DawgError("InvalidParams", PROPOSALS.grantNotAsked);
    // Review: a box the card said cannot be given is never given.
    const problem = shown.problems[`grants.${at}`];
    if (problem !== undefined) {
      throw new DawgError(
        "InvalidParams",
        PROPOSALS.grantRefused(PROPOSALS.grant(grant), problem),
        {
          data: { grant: at },
        },
      );
    }
    if (!grants.some((ticked) => isDeepStrictEqual(ticked, grant))) grants.push(grant);
  }
  const before = answerOf(shown);
  const after: Omit<DawgProposalAnswer, "grants"> = {
    name,
    handle,
    role,
    description,
    instructions,
    tools,
    skills,
    picture: picture.data,
  };
  const changed = (Object.keys(after) as (keyof typeof after)[]).filter(
    (field) => !isDeepStrictEqual(after[field], before[field]),
  );
  return { ...after, picture: picture.data, grants, changed };
}

// ---------------------------------------------------------------------------------------------
// A change a dawg suggests to itself
// ---------------------------------------------------------------------------------------------

const EDITABLE = ["name", "role", "description", "instructions"] as const;
type Editable = (typeof EDITABLE)[number];

/** A change the person said yes to: the fields to write, and whether they changed any text. */
export interface CheckedChange {
  fields: Partial<Record<Editable, string>>;
  edited: boolean;
}

function checkedField(field: Editable, text: string): string {
  return field === "instructions" ? checkedShownInstructions(text) : checkedShownLine(field, text);
}

/** A dawg's texts as they are now, for a change to be checked against. */
export async function currentTexts(
  store: DawgStore,
  dawgId: string,
): Promise<Record<Editable, string>> {
  const { record } = await store.get(dawgId);
  const { text } = await store.instructions(dawgId);
  return currentOf(record, text);
}

function currentOf(record: DawgRecord, instructions: string): Record<Editable, string> {
  const { name, role, description } = record;
  return { name, role, description, instructions };
}

/**
 * The change a yes makes, checked; the suggested text where no answer was sent. Review: each field
 * it changes must still be as the person saw it beside the suggestion (`current`, the dawg's texts
 * now): one changed since is refused there with its text now (`data.now`), never written over.
 */
export function checkedChange(
  shown: DawgEditProposal,
  updatedInput: Record<string, unknown> | undefined,
  current: Readonly<Record<Editable, string>>,
): CheckedChange {
  const suggested: DawgEditAnswer = {};
  for (const field of EDITABLE) {
    const change = shown.changes[field];
    if (change !== undefined) suggested[field] = change.suggested;
  }
  const parsed =
    updatedInput === undefined
      ? { success: true as const, data: suggested }
      : DawgEditAnswerSchema.safeParse(updatedInput);
  if (!parsed.success) throw new DawgError("InvalidParams", PROPOSALS.answerShape);
  const fields: CheckedChange["fields"] = {};
  let edited = false;
  for (const field of EDITABLE) {
    const text = parsed.data[field];
    if (text === undefined) continue;
    const change = shown.changes[field];
    if (change === undefined) throw refusedAt(PROPOSALS.fieldNotSuggested, field);
    const now = shownText(field, current[field]);
    if (now !== (parsed.data.seen?.[field] ?? change.now)) {
      throw new DawgError("InvalidParams", PROPOSALS.changedSince(field), {
        data: { field, now },
      });
    }
    fields[field] = checkedField(field, text);
    if (fields[field] !== suggested[field]) edited = true;
  }
  return { fields, edited };
}

// ---------------------------------------------------------------------------------------------
// An answer, as it comes (the host's `permission.respond`)
// ---------------------------------------------------------------------------------------------

/**
 * Checks a yes to a proposal before it reaches the session, so that one dawg-code would refuse is
 * refused at its field and the card stays open for the person to mend it. Answers to any other
 * request, and refusals, pass as they are.
 */
export async function checkProposalAnswer(
  runtime: SessionRuntime,
  requestId: string,
  response: PermissionResponse,
  checks: AnswerChecks,
): Promise<void> {
  if (response.behavior !== "allow") return;
  const ask = runtime
    .pending()
    .find((pending) => pending.kind === "permission" && pending.request.requestId === requestId);
  if (ask?.kind !== "permission") return;
  const { dawg, dawgEdit } = ask.request;
  if (dawgEdit !== undefined) {
    const current = await currentTexts(checks.store, dawgEdit.by.dawgId);
    checkedChange(dawgEdit, response.updatedInput, current);
  }
  if (dawg === undefined) return;
  const checked = checkedNewDawg(dawg, response.updatedInput, await checks.store.list());
  // Each box ticked looked at again, folders by where they lead now, then by confinement's checks.
  for (const grant of checked.grants) {
    const problem = await grantProblem(grant, checks);
    if (problem === null) continue;
    const at = dawg.grants.findIndex((asked) => isDeepStrictEqual(asked, grant));
    throw new DawgError("InvalidParams", PROPOSALS.grantRefused(PROPOSALS.grant(grant), problem), {
      data: { grant: at },
    });
  }
}

// ---------------------------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------------------------

interface GrantInput {
  kind: "folder" | "host" | "mcp";
  path?: string;
  write?: boolean;
  host?: string;
  server?: string;
  why: string;
}

export interface DawgCreateInput {
  name: string;
  role: string;
  description: string;
  instructions: string;
  handle?: string;
  tools?: string[];
  skills?: string[];
  grants?: GrantInput[];
}

export interface DawgEditInput {
  name?: string;
  role?: string;
  description?: string;
  instructions?: string;
}

function text(value: string, isError = false): ToolOutput {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

/** What a model may not send, however the card would show it: bounded before anything is read. */
function inputProblem(input: DawgCreateInput | DawgEditInput): string | null {
  const lines: [string, string | undefined, number][] = [
    ["name", input.name, DAWG_LIMITS.nameCharacters],
    ["role", input.role, DAWG_LIMITS.roleCharacters],
    ["description", input.description, DAWG_LIMITS.descriptionCharacters],
  ];
  for (const [field, value, max] of lines) {
    // As `checkDawgLine` does: far over, not worth counting by the character.
    if (value !== undefined && value.length > max * 32) return PROPOSALS.lineOver(field, max);
  }
  if (input.instructions !== undefined) {
    const bytes = Buffer.byteLength(input.instructions, "utf8");
    if (bytes > DAWG_LIMITS.instructionsBytes) return PROPOSALS.instructionsOver(bytes);
  }
  if (!("tools" in input || "skills" in input || "grants" in input)) return null;
  const create = input as DawgCreateInput;
  for (const [field, names] of [
    ["tools", create.tools],
    ["skills", create.skills],
  ] as const) {
    if (names === undefined) continue;
    const over = names.some((name) => name.length > DAWG_LIMITS.listEntryCharacters);
    if (names.length > DAWG_LIMITS.listEntries || over) return PROPOSALS.listOver(field);
  }
  const grants = create.grants ?? [];
  if (grants.length > DAWG_PROPOSAL_LIMITS.grants) return PROPOSALS.grantsOver;
  for (const grant of grants) {
    const named =
      grant.kind === "folder" ? grant.path : grant.kind === "host" ? grant.host : grant.server;
    const field = grant.kind === "folder" ? "path" : grant.kind === "host" ? "host" : "server";
    if (named === undefined || named.trim() === "") return PROPOSALS.grantNeeds(grant.kind, field);
    if (named.length > 4096 || countCharacters(grant.why) > DAWG_PROPOSAL_LIMITS.whyCharacters) {
      return PROPOSALS.grantOver;
    }
  }
  return null;
}

function askedGrant(grant: GrantInput): DawgGrantAsk {
  switch (grant.kind) {
    case "folder":
      return {
        kind: "folder",
        path: grant.path ?? "",
        write: grant.write === true,
        why: grant.why,
      };
    case "host":
      return { kind: "host", host: grant.host ?? "", why: grant.why };
    case "mcp":
      return { kind: "mcp", server: grant.server ?? "", why: grant.why };
  }
}

/** The chat's place and the person to ask, or why this session suggests nothing. */
function placeFor(ctx: ToolContext): { place: ProposalPlace; ask: AskThePerson } | ToolOutput {
  const place = proposalPlaceOf(ctx.state);
  const ask = ctx.session.askThePerson;
  if (place === null || ask === undefined) return text(PROPOSALS.notHere, true);
  // Nothing waits in dontAsk mode: what would ask is refused.
  if (ctx.session.getMode() === "dontAsk") return text(PROPOSALS.dontAsk, true);
  return { place, ask: ask.bind(ctx.session) };
}
type AskThePerson = NonNullable<ToolContext["session"]["askThePerson"]>;

/** Whether this dawg may raise one more card now. */
function admission(place: ProposalPlace, ctx: ToolContext): () => string | null {
  const except = { sessionId: ctx.sessionId, toolCallId: ctx.toolCallId };
  return () =>
    place.waiting(place.dawgId, except) >= DAWG_PROPOSAL_LIMITS.waiting ? PROPOSALS.tooMany : null;
}

/** A deny, in words for the model, with what the person said, or that they were not asked. */
function saidNo(
  response: PermissionResponse,
  words: (said: string) => string,
  unasked: (why: string) => string,
): ToolOutput {
  if (response.behavior !== "deny") return text(words(""));
  const said = response.message?.trim() ?? "";
  return text(response.unasked === true ? unasked(said) : words(said));
}

const grantsSchema = {
  type: "array",
  description: PROPOSALS.createGrants,
  items: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["folder", "host", "mcp"] },
      path: { type: "string" },
      write: { type: "boolean" },
      host: { type: "string" },
      server: { type: "string" },
      why: { type: "string" },
    },
    required: ["kind", "why"],
    additionalProperties: false,
  },
};

export const dawgCreateTool: ToolDefinition<DawgCreateInput> = {
  name: DAWG_CREATE,
  description: PROPOSALS.createTool,
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: PROPOSALS.createName },
      role: { type: "string", description: PROPOSALS.createRole },
      description: { type: "string", description: PROPOSALS.createDescription },
      instructions: { type: "string", description: PROPOSALS.createInstructions },
      handle: { type: "string", description: PROPOSALS.createHandle },
      tools: { type: "array", items: { type: "string" }, description: PROPOSALS.createTools },
      skills: { type: "array", items: { type: "string" }, description: PROPOSALS.createSkills },
      grants: grantsSchema,
    },
    required: ["name", "role", "description", "instructions"],
    additionalProperties: false,
  },
  readOnly: false,
  // Nothing of the ordinary kind: the card the call raises is the person's alone.
  permission: () => ({ kind: "none" }),
  async execute(input, ctx) {
    const found = placeFor(ctx);
    if ("content" in found) return found;
    const { place, ask } = found;
    const asked = await ask(
      async () => {
        const problem = inputProblem(input);
        if (problem !== null) return { refused: problem };
        const listing = await place.store.list();
        if (listing.dawgs.length + listing.unreadable.length >= DAWG_LIMITS.dawgs) {
          return { refused: PROPOSALS.full };
        }
        const self = listing.dawgs.find(({ record }) => record.id === place.dawgId);
        if (self === undefined) return { refused: PROPOSALS.notHere };
        const { name } = self.record;
        const given: GivenDawg = {
          name: input.name,
          handle: input.handle ?? null,
          role: input.role,
          description: input.description,
          instructions: input.instructions,
          tools: input.tools ?? "all",
          skills: input.skills ?? "all",
          picture: null,
          grants: (input.grants ?? []).map(askedGrant),
        };
        const proposal = proposalOf(given, listing, { dawgId: place.dawgId, name });
        // Review: a box that cannot be given as shown says so before anyone ticks it.
        Object.assign(proposal.problems, await grantProblems(proposal.grants, place));
        return {
          toolName: DAWG_CREATE,
          input: { ...input },
          title: PROPOSALS.createTitle(name),
          reason: PROPOSALS.createReason,
          dawg: proposal,
        };
      },
      admission(place, ctx),
    );
    if ("refused" in asked) return text(asked.refused, true);
    const { response, request } = asked;
    const shown = request.dawg;
    if (shown === undefined) return text(PROPOSALS.notHere, true);
    if (response.behavior === "deny") return saidNo(response, PROPOSALS.notNow, PROPOSALS.unasked);
    // Its name as the card showed it, which was a record's, so a line that needs no writing out.
    const proposer = shown.by;
    const createdBy: CreatedBy | null =
      proposer !== null && checkDawgLine(proposer.name, DAWG_LIMITS.nameCharacters).ok
        ? { kind: "dawg", id: place.dawgId, name: proposer.name }
        : null;
    try {
      const listing = await place.store.list();
      const checked = checkedNewDawg(shown, response.updatedInput, listing);
      const made = await place.store.create(
        {
          name: checked.name,
          handle: checked.handle,
          role: checked.role,
          description: checked.description,
          instructions: checked.instructions,
          tools: checked.tools,
          skills: checked.skills,
          picture: checked.picture,
        },
        createdBy === null ? {} : { createdBy },
      );
      await place.changed();
      const { given, refused } = await giveTicked(place, made.record.id, checked.grants);
      const said = [PROPOSALS.made(made.record)];
      if (checked.changed.length > 0) said.push(PROPOSALS.theyChanged(checked.changed));
      if (given.length > 0) said.push(PROPOSALS.given(given.map(PROPOSALS.grant)));
      if (refused.length > 0) {
        said.push(
          PROPOSALS.notGiven(refused.map(({ grant, why }) => `${PROPOSALS.grant(grant)} (${why})`)),
        );
      }
      return text(said.join(" "));
    } catch (error) {
      if (error instanceof DawgError) return text(PROPOSALS.notMade(error.message), true);
      throw error;
    }
  },
};

export const dawgEditTool: ToolDefinition<DawgEditInput> = {
  name: DAWG_EDIT,
  description: PROPOSALS.editTool,
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: PROPOSALS.editField("name") },
      role: { type: "string", description: PROPOSALS.editField("role") },
      description: { type: "string", description: PROPOSALS.editField("description") },
      instructions: { type: "string", description: PROPOSALS.editField("instructions, whole") },
    },
    additionalProperties: false,
  },
  readOnly: false,
  permission: () => ({ kind: "none" }),
  async execute(input, ctx) {
    const found = placeFor(ctx);
    if ("content" in found) return found;
    const { place, ask } = found;
    const asked = await ask(
      async () => {
        const problem = inputProblem(input);
        if (problem !== null) return { refused: problem };
        let record: DawgRecord;
        try {
          ({ record } = await place.store.get(place.dawgId));
        } catch (error) {
          if (error instanceof DawgError) return { refused: PROPOSALS.ownRecord(error.message) };
          throw error;
        }
        const now = await place.store.instructions(place.dawgId);
        if (input.instructions !== undefined && now.problem !== null) {
          return { refused: PROPOSALS.ownRecord(now.problem) };
        }
        const current: Record<Editable, string> = {
          name: record.name,
          role: record.role,
          description: record.description,
          instructions: now.text,
        };
        const proposal: DawgEditProposal = {
          by: { dawgId: place.dawgId, name: record.name },
          changes: {},
          writtenOut: [],
          problems: {},
        };
        for (const field of EDITABLE) {
          const given = input[field];
          if (given === undefined) continue;
          const oneLine = field !== "instructions";
          const suggested = shownText(field, given);
          const now = shownText(field, current[field]);
          if (suggested === now) continue;
          if (suggested !== (oneLine ? given.trim() : given)) proposal.writtenOut.push(field);
          proposal.changes[field] = { now, suggested };
          const problem = problemOf(() => checkedField(field, suggested));
          if (problem !== null) proposal.problems[field] = problem;
        }
        if (Object.keys(proposal.changes).length === 0)
          return { refused: PROPOSALS.nothingToChange };
        return {
          toolName: DAWG_EDIT,
          input: { ...input },
          title: PROPOSALS.editTitle(record.name),
          reason: PROPOSALS.editReason,
          dawgEdit: proposal,
        };
      },
      admission(place, ctx),
    );
    if ("refused" in asked) return text(asked.refused, true);
    const { response, request } = asked;
    const shown = request.dawgEdit;
    if (shown === undefined) return text(PROPOSALS.notHere, true);
    if (response.behavior === "deny")
      return saidNo(response, PROPOSALS.notNowEdit, PROPOSALS.unaskedEdit);
    try {
      let checked: CheckedChange = { fields: {}, edited: false };
      // Applies from its next chat or compaction: the start of this chat's prompt is kept. Checked
      // under the store's lock against the texts as they are then, so nothing newer is lost.
      await place.store.update(
        place.dawgId,
        {},
        {
          change: (record, instructions) => {
            checked = checkedChange(shown, response.updatedInput, currentOf(record, instructions));
            return checked.fields;
          },
        },
      );
      const { fields, edited } = checked;
      await place.changed();
      return text(PROPOSALS.changedSelf(Object.keys(fields), edited));
    } catch (error) {
      if (error instanceof DawgError) return text(PROPOSALS.notChanged(error.message), true);
      throw error;
    }
  },
};

/** A dawg's chat has these beside its own tools, whatever its list says: they only suggest. */
export const PROPOSAL_TOOLS: readonly AnyTool[] = [dawgCreateTool, dawgEditTool];
