/**
 * Round 8: what shapes the workflows the model writes (workflows page, "Have Claude write a
 * workflow", "Set a size guideline"; model configuration, ultracode), in dawg's words.
 *
 * - Size guideline (`workflowSizeGuideline`): how many agents the model aims for when it writes a
 *   workflow, as advice it may set aside when the task plainly needs another scale. The Workflow
 *   tool's description carries the guideline in force when the session's prompt was built; a
 *   change after that reaches the model as a note at the next prompt, so the prompt's cache holds.
 * - Ultracode: while it is on (the `ultracode` setting for every session, `/effort ultracode` and
 *   `/effort ultracode off` for this one), each prompt comes with a note asking the model to plan
 *   a substantive task as a workflow. It leaves the effort level as it is, and turns the
 *   large-workflow warning off. Unavailable while workflows are off. dawg's models choose their
 *   own effort levels, so the documented "model must support xhigh" condition does not apply.
 * - The keyword: `ultracode` as a word of a prompt the person typed (not inside backticks, with
 *   `workflowKeywordTriggerEnabled` not false) asks for that one task to be run as a workflow.
 */
import type { PromptInput, WorkflowSizeGuideline } from "@dawg/protocol";
import { GUIDELINE_AGENTS } from "./run.ts";

/**
 * Review (round 8): the words of a prompt that are the person's own, where the keyword may be:
 * its text parts but a failing check's log (`checkLogParts`) and content attached rather than
 * typed (`attachedParts`: an editor's embedded file, a review comment's file and quoted lines).
 */
export function personWords(
  prompt: Pick<PromptInput, "content" | "checkLogParts" | "attachedParts">,
): string {
  const attached = new Set([...(prompt.checkLogParts ?? []), ...(prompt.attachedParts ?? [])]);
  const words: string[] = [];
  prompt.content.forEach((part, index) => {
    if (part.type === "text" && !attached.has(index)) words.push(part.text);
  });
  return words.join("\n").trim();
}

/** Whether a typed prompt uses the keyword: the word itself, outside inline code and code blocks. */
export function mentionsUltracode(text: string): boolean {
  const plain = text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, " ")
    .replace(/(`+)[\s\S]*?\1/g, " ");
  return /(?<![\p{L}\p{N}_-])ultracode(?![\p{L}\p{N}_-])/iu.test(plain);
}

/** The guideline as advice, for the tool's description and the note when it changes. */
export function guidelineAdvice(value: WorkflowSizeGuideline): string {
  const most = GUIDELINE_AGENTS[value];
  return most === null
    ? "Workflow size guideline: unrestricted. Size each workflow to its task."
    : `Workflow size guideline: ${value}. When you write a workflow, aim for fewer than ${most} agents, unless the person's request plainly calls for another scale.`;
}

export function guidelineChangedNote(value: WorkflowSizeGuideline): string {
  return `The person changed the workflow size guideline. ${guidelineAdvice(value)}`;
}

export const ULTRACODE_NOTE =
  "Ultracode is on in this session: for a substantive task, plan the work as a workflow and run it with the Workflow tool rather than working through it turn by turn. A task can take more than one workflow in a row (one to understand the code, one to make the change, one to check it). Answer quick questions and small requests directly.";

export const ULTRACODE_KEYWORD_NOTE =
  "The person's prompt says ultracode: they ask for this task to be run as a workflow. Write a workflow script for it and run it with the Workflow tool, rather than working through it turn by turn.";

/** What `/effort ultracode` and `/effort ultracode off` answer. */
export function ultracodeAnswer(on: boolean, off: string | null): string {
  if (off !== null) return `Ultracode is not available: ${off}`;
  return on
    ? "Ultracode is on for this session: dawg will plan substantive tasks as workflows. The effort level stays as it was. Use /effort ultracode off to turn it off."
    : "Ultracode is off for this session.";
}
