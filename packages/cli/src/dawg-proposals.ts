/**
 * A dawg's proposal in a terminal chat (Phase 6, milestone 9): a new dawg it suggests, or a change
 * it suggests to itself, raised as a permission request that carries it (`request.dawg`,
 * `request.dawgEdit`). Shown whole and written out, as the card in the app shows it, and answered
 * yes or not now. Nothing on it can be changed here: a yes takes it as shown, with no grant ticked,
 * and one that dawg-code would refuse as it stands can only be answered not now. "Always" is never
 * offered. Every word is the engine's (dawgs/words.ts).
 */
import { TERMINAL } from "@dawg/engine";
import { type PermissionRequest, type PermissionResponse, visibleLine } from "@dawg/protocol";

/** Whether the request carries a proposal: the card is this file's, whatever the tool is called. */
export function isProposal(request: PermissionRequest): boolean {
  return request.dawg !== undefined || request.dawgEdit !== undefined;
}

/**
 * What keeps a yes from being given here. A grant that cannot be given is said beside it on the
 * card, and blocks nothing: a yes here ticks no box.
 */
function problemsOf(request: PermissionRequest): [string, string][] {
  const all = Object.entries(request.dawg?.problems ?? request.dawgEdit?.problems ?? {});
  return all.filter(([field]) => !field.startsWith("grants."));
}

/** The proposal as the terminal shows it, or null for any other request. */
export function proposalLines(request: PermissionRequest): string[] | null {
  const { dawg, dawgEdit } = request;
  let lines: string[];
  if (dawg !== undefined) {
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
  if ((dawg?.writtenOut ?? dawgEdit?.writtenOut ?? []).length > 0) lines.push(TERMINAL.writtenOut);
  const problems = problemsOf(request);
  if (problems.length > 0) {
    lines.push(dawg !== undefined ? TERMINAL.mendFirst : TERMINAL.mendChangeFirst);
    for (const [field, problem] of problems) lines.push(TERMINAL.problemAt(field, problem));
  }
  return lines;
}

/** What is asked: yes or not now, or only not now when it cannot be made as it stands. */
export function proposalQuestion(request: PermissionRequest): string {
  const blocked = problemsOf(request).length > 0;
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
