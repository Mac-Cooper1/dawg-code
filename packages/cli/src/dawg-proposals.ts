/**
 * A dawg's proposal in a terminal chat (Phase 6, milestone 9): a new dawg it suggests, or a change
 * it suggests to itself, raised as a permission request that carries it (`request.dawg`,
 * `request.dawgEdit`). Shown whole and written out, as the card in the app shows it, and answered
 * yes or not now. Nothing on it can be changed here: a yes takes it as shown, with no grant ticked,
 * and one that dawg-code would refuse as it stands can only be answered not now. "Always" is never
 * offered. Every word is the engine's (dawgs/words.ts).
 */
import { TERMINAL } from "@dawg/engine";
import {
  type PermissionRequest,
  type PermissionResponse,
  RpcError,
  visibleLine,
} from "@dawg/protocol";

/**
 * Whether the request carries a proposal: the card is this file's, whatever the tool is called.
 * Milestone 15: or a job a dawg asks for, shown whole and answered yes or no as these are.
 */
export function isProposal(request: PermissionRequest): boolean {
  return (
    request.dawg !== undefined || request.dawgEdit !== undefined || request.dawgJob !== undefined
  );
}

/**
 * What keeps a yes from being given here. A grant that cannot be given is said beside it on the
 * card, and blocks nothing: a yes here ticks no box.
 */
function problemsOf(request: PermissionRequest): [string, string][] {
  const all = Object.entries(
    request.dawg?.problems ?? request.dawgEdit?.problems ?? request.dawgJob?.problems ?? {},
  );
  return all.filter(([field]) => !field.startsWith("grants."));
}

/** The proposal as the terminal shows it, or null for any other request. */
export function proposalLines(request: PermissionRequest): string[] | null {
  const { dawg, dawgEdit, dawgJob } = request;
  let lines: string[];
  if (dawgJob !== undefined) {
    const by = visibleLine(dawgJob.by.name, 64);
    lines = [
      dawgJob.replaces === null
        ? TERMINAL.jobAsked(by)
        : TERMINAL.jobChange(by, visibleLine(dawgJob.replaces.name, 64)),
      "",
      ...TERMINAL.jobCard(dawgJob),
    ];
  } else if (dawg !== undefined) {
    lines = [
      TERMINAL.proposed(visibleLine(dawg.by?.name ?? "A dawg", 64)),
      "",
      ...TERMINAL.proposalCard(dawg),
    ];
  } else if (dawgEdit !== undefined) {
    lines = [
      TERMINAL.proposedChange(visibleLine(dawgEdit.by.name, 64)),
      "",
      ...TERMINAL.changeCard(dawgEdit),
    ];
  } else {
    return null;
  }
  if ((dawg?.writtenOut ?? dawgEdit?.writtenOut ?? dawgJob?.writtenOut ?? []).length > 0) {
    lines.push(TERMINAL.writtenOut);
  }
  const problems = problemsOf(request);
  if (problems.length > 0) {
    lines.push(dawgEdit !== undefined ? TERMINAL.mendChangeFirst : TERMINAL.mendFirst);
    for (const [field, problem] of problems) lines.push(TERMINAL.problemAt(field, problem));
  }
  return lines;
}

/**
 * Milestone 15 (review): what is said of a card only the person answers where input is not a
 * terminal: that it waits for them, and where. A workflow's step (milestone 14) waits for nobody:
 * its workflow ends with the session.
 */
export function leftToThePerson(request: PermissionRequest): string {
  return request.dawgStep === undefined ? TERMINAL.onlyYouCanAnswer : TERMINAL.onlyYouCanAnswerStep;
}

/** What is asked: yes or not now, or only not now when it cannot be made as it stands. */
export function proposalQuestion(request: PermissionRequest): string {
  const blocked = problemsOf(request).length > 0;
  // Milestone 15: a job, under the name it shows; its name is changed in the app.
  if (request.dawgJob !== undefined) {
    return blocked
      ? TERMINAL.cannotMakeJob
      : TERMINAL.askJob(visibleLine(request.dawgJob.name, 64));
  }
  if (request.dawg !== undefined) {
    return blocked
      ? TERMINAL.cannotMakeHere
      : TERMINAL.askProposal(visibleLine(request.dawg.name, 64));
  }
  const name = visibleLine(request.dawgEdit?.by.name ?? "", 64);
  return blocked ? TERMINAL.cannotChangeHere : TERMINAL.askChange(name);
}

/** The answer a line gives, or null when it is not one: never "always", never a yes it refuses. */
export function proposalAnswer(
  line: string,
  request: PermissionRequest,
): PermissionResponse | null {
  const text = line.trim();
  if (/^y(es)?$/i.test(text)) {
    if (problemsOf(request).length > 0) return null;
    const change = request.dawgEdit?.changes;
    if (change === undefined) {
      // As shown, with no grant ticked: what is not shown here cannot be chosen here.
      return { behavior: "allow", scope: "once" };
    }
    // Review: a change says what text it was seen beside, so none newer is written over.
    const suggested: Record<string, string> = {};
    const seen: Record<string, string> = {};
    for (const [field, texts] of Object.entries(change)) {
      if (texts === undefined) continue;
      suggested[field] = texts.suggested;
      seen[field] = texts.now;
    }
    return { behavior: "allow", scope: "once", updatedInput: { ...suggested, seen } };
  }
  const no = /^n(o)?(?:\s+(.*))?$/is.exec(text);
  if (no === null) return null;
  const message = no[2]?.trim();
  return message ? { behavior: "deny", message } : { behavior: "deny" };
}

/** A line after a yes to a new dawg that asked for something: it was not given here. */
export function proposalAfter(request: PermissionRequest, response: PermissionResponse): string[] {
  const asked = request.dawg?.grants.length ?? 0;
  return response.behavior === "allow" && asked > 0 ? [TERMINAL.grantsLater] : [];
}

/**
 * Review: the card after a yes was refused because a field changed since: that field's text now,
 * as the refusal gave it, so the person sees what a yes would write over. Null for anything else.
 */
export function refreshedProposal(
  request: PermissionRequest,
  refusal: unknown,
): PermissionRequest | null {
  const { field, now } = (refusal ?? {}) as { field?: unknown; now?: unknown };
  const changes = request.dawgEdit?.changes;
  if (changes === undefined || typeof field !== "string" || typeof now !== "string") return null;
  const texts = changes[field as keyof typeof changes];
  if (texts === undefined || request.dawgEdit === undefined) return null;
  return {
    ...request,
    dawgEdit: { ...request.dawgEdit, changes: { ...changes, [field]: { ...texts, now } } },
  };
}

/**
 * Second review: whether a card is asked again after the engine refused an answer to it. Only a
 * yes, and only one refused at something the person can mend here: a field (`data.field`), a text
 * changed since (`data.now`) or a grant's box (`data.grant`). Never a no, so an answer that ends
 * input gives (a no) cannot go round for ever if the engine keeps refusing.
 */
export function asksAgain(
  request: PermissionRequest,
  response: PermissionResponse,
  error: unknown,
): boolean {
  if (!isProposal(request) || response.behavior !== "allow" || !(error instanceof RpcError)) {
    return false;
  }
  const { field, now, grant } = (error.data ?? {}) as Record<string, unknown>;
  return typeof field === "string" || typeof now === "string" || typeof grant === "number";
}

/**
 * Milestone 9: answers a permission request, and a proposal's card again while `asksAgain` says
 * so: says why, shows the card as it is now, and asks. Anything else refused is thrown.
 */
export async function respondToCard(
  request: PermissionRequest,
  answerOnce: (request: PermissionRequest) => Promise<PermissionResponse>,
  respond: (response: PermissionResponse) => Promise<unknown>,
  say: (line: string) => void,
): Promise<void> {
  let shown = request;
  for (;;) {
    const response = await answerOnce(shown);
    try {
      await respond(response);
      return;
    } catch (error) {
      if (!asksAgain(shown, response, error)) throw error;
      say((error as RpcError).message);
      shown = refreshedProposal(shown, (error as RpcError).data) ?? shown;
    }
  }
}
