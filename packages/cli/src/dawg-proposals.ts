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

function problemsOf(request: PermissionRequest): [string, string][] {
  return Object.entries(request.dawg?.problems ?? request.dawgEdit?.problems ?? {});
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
    // As shown, with no grant ticked: what is not shown here cannot be chosen here.
    return problemsOf(request).length > 0 ? null : { behavior: "allow", scope: "once" };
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
