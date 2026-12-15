/**
 * Making and changing a dawg by asking one (Phase 6, milestone 9; the spec's "Making and changing
 * a dawg"). Additive to protocol version 3: two optional fields of a permission request
 * (`PermissionRequest.dawg` and `.dawgEdit`, common.ts), and the shapes of their answers.
 *
 * A dawg may suggest a new dawg (its tool `DawgCreate`) or a change to its own instructions, role,
 * description or name (`DawgEdit`). Neither makes anything. The engine raises a permission request
 * that carries the whole proposal, and only the person's answer to it makes it so:
 *
 * - No rule, hook, mode or check answers it, and where nobody can answer, it waits. It is asked
 *   one at a time (`onceOnly`): an "always" answer counts as once, and no rule is saved.
 * - `permission.respond` with "allow" and `updatedInput` gives the fields as the person left them
 *   on the card (`DawgProposalAnswer`, `DawgEditAnswer`). The engine checks them again as
 *   `dawg.create` checks its own. One it refuses is an `InvalidParams` error whose `data` names the
 *   field (`field`, as `refusedDawgField` reads it) or the grant (`grant`, its place in the
 *   proposal's list), and the request stays open for another answer.
 * - "allow" without `updatedInput` takes the proposal as it was shown, with no grant ticked: each
 *   grant asked for is a box that starts unticked.
 * - Every text is sent as a card shows it, with whatever hides or reorders text written out
 *   (`visibleDawgText`). That is what is saved, unless the person changes it.
 *
 * This file imports nothing of the protocol but visible-text.ts, since common.ts reads it.
 */
import { z } from "zod";
import { hiddenCharacter, visibleText } from "./visible-text.ts";

/** What one dawg may have waiting, and what one proposal may hold. */
export const DAWG_PROPOSAL_LIMITS = {
  /** Proposals of one dawg waiting on the person at once. */
  waiting: 3,
  /** Grants one proposal asks for. */
  grants: 20,
  /** The reason given beside a grant, in characters. */
  whyCharacters: 200,
} as const;

/** "all", or the names it is narrowed to: the record's `tools` and `skills` (dawgs.ts). */
const ListSchema = z.union([z.literal("all"), z.array(z.string())]);

/** A drawing and a colour, as the record has them (dawgs.ts, `DawgDrawingSchema`). */
const DrawingSchema = z.object({
  kind: z.literal("drawing"),
  drawing: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  color: z.enum(["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"]),
});

/**
 * A grant a proposed dawg asks for, with the reason it gives. A folder is for reading, or for
 * reading and writing (`write`); a host is one its commands may reach; an MCP server is one the
 * person set up. Only the ones the person ticks are given.
 */
export const DawgGrantAskSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("folder"), path: z.string(), write: z.boolean(), why: z.string() }),
  z.object({ kind: z.literal("host"), host: z.string(), why: z.string() }),
  z.object({ kind: z.literal("mcp"), server: z.string(), why: z.string() }),
]);
export type DawgGrantAsk = z.infer<typeof DawgGrantAskSchema>;

/** The dawg that asks. */
const ProposerSchema = z.object({ dawgId: z.string(), name: z.string() });

/**
 * A new dawg, whole, as the card shows it: from a dawg's `DawgCreate`, or read from a folder
 * (`dawg.importPreview`, dawg-transfer.ts). It starts in `default` mode whatever was asked.
 */
export const DawgProposalSchema = z.object({
  /** The dawg that suggests it. Null for one read from a folder. */
  by: ProposerSchema.nullable(),
  name: z.string(),
  /** Made from the name when none was given. */
  handle: z.string(),
  role: z.string(),
  description: z.string(),
  /** The whole of them. */
  instructions: z.string(),
  tools: ListSchema,
  skills: ListSchema,
  /** The one it would get. The person may choose another. */
  picture: DrawingSchema,
  /** What it asks for beside its own folder. Never any from a folder. */
  grants: z.array(DawgGrantAskSchema).max(DAWG_PROPOSAL_LIMITS.grants),
  /**
   * The fields in which something that hides or reorders text was written out: `name`, `handle`,
   * `role`, `description`, `instructions`, `tools`, `skills`, `grants`. The card says so there.
   */
  writtenOut: z.array(z.string()),
  /**
   * What the engine would refuse as it stands, by field (`DawgField` names), in its words for the
   * person. The card shows each at its field; the answer must mend it. `grants.N` is about the
   * grant at N (a folder that leads elsewhere, one confinement never grants): its box cannot be
   * ticked.
   */
  problems: z.record(z.string(), z.string()),
  /**
   * Review: what the person should know and need not mend, by field, in the engine's words: a name
   * that looks like a dawg's they have. Absent: none.
   */
  warnings: z.record(z.string(), z.string()).optional(),
});
export type DawgProposal = z.infer<typeof DawgProposalSchema>;

/** One field's text now, and the text the dawg suggests in its place. */
const DawgChangeSchema = z.object({ now: z.string(), suggested: z.string() });

/**
 * A change a dawg suggests to itself: only the fields it would change, each with its text now and
 * the text suggested, written out as a card shows them. Approved, it applies from the dawg's next
 * chat or compaction, never to a conversation under way.
 */
export const DawgEditProposalSchema = z.object({
  by: ProposerSchema,
  changes: z.object({
    name: DawgChangeSchema.optional(),
    role: DawgChangeSchema.optional(),
    description: DawgChangeSchema.optional(),
    instructions: DawgChangeSchema.optional(),
  }),
  /** As `DawgProposal`'s, about the suggested texts. */
  writtenOut: z.array(z.string()),
  /** As `DawgProposal`'s, about the suggested texts. */
  problems: z.record(z.string(), z.string()),
});
export type DawgEditProposal = z.infer<typeof DawgEditProposalSchema>;

/** `updatedInput` of a yes to a new dawg: every field as the person left it. */
export const DawgProposalAnswerSchema = z
  .object({
    name: z.string(),
    handle: z.string(),
    role: z.string(),
    description: z.string(),
    instructions: z.string(),
    tools: ListSchema,
    skills: ListSchema,
    picture: DrawingSchema,
    /** The grants the person ticked, each one of the proposal's as it was shown. */
    grants: z.array(DawgGrantAskSchema).max(DAWG_PROPOSAL_LIMITS.grants),
  })
  .strict();
export type DawgProposalAnswer = z.infer<typeof DawgProposalAnswerSchema>;

/** `updatedInput` of a yes to a change: the suggested fields as the person left them. */
export const DawgEditAnswerSchema = z
  .object({
    name: z.string().optional(),
    role: z.string().optional(),
    description: z.string().optional(),
    instructions: z.string().optional(),
    /**
     * Review: the text now the person saw beside each field, where it is not the card's: a field
     * changed since the card was raised is refused with its text as it is now (`data.now`), and the
     * card shows that. A yes never writes over text the person has not seen.
     */
    seen: z
      .object({
        name: z.string().optional(),
        role: z.string().optional(),
        description: z.string().optional(),
        instructions: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type DawgEditAnswer = z.infer<typeof DawgEditAnswerSchema>;

/**
 * An emoji of the set Unicode recommends, whole: a name may hold one (dawgs.ts). Built from text:
 * the compiler's target is older than the `v` flag, which every runtime here has.
 */
// biome-ignore lint/complexity/useRegexLiterals: the literal needs a newer compiler target.
const EMOJI = new RegExp("\\p{RGI_Emoji}", "gv");

/** Review: what shows as nothing on a line, or as a space, though it is no space. */
const BLANK_IN_LINE = /[\t\n\u2800\p{Zs}]/gu;

/**
 * Text as a card about a dawg shows it: `visibleText`, except that an emoji is kept whole, though
 * many hold a joiner or a variation selector. The blank Braille pattern is written out too. `oneLine`
 * writes out tabs, line breaks and every space but the plain one, for a name, a role, a description
 * or a handle, so that "Moose" and "Moose" with a blank after it cannot pass for each other.
 */
export function visibleDawgText(text: string, options: { oneLine?: boolean } = {}): string {
  const spelled = (c: string) => `\\u{${c.codePointAt(0)?.toString(16)}}`;
  const shown = (part: string) => {
    const written = visibleText(part);
    return options.oneLine === true
      ? written.replace(BLANK_IN_LINE, (c) => (c === " " ? c : spelled(c)))
      : written.replace(/\u2800/g, spelled);
  };
  let out = "";
  let at = 0;
  for (const match of text.matchAll(EMOJI)) {
    out += shown(text.slice(at, match.index)) + match[0];
    at = match.index + match[0].length;
  }
  return out + shown(text.slice(at));
}

/**
 * The first character `visibleDawgText` would write out, and where it is, or null: for text a
 * person sends back from a card, which writes such characters out as it shows them.
 */
export function hiddenDawgCharacter(
  text: string,
  options: { oneLine?: boolean } = {},
): { character: string; index: number } | null {
  // Each emoji is covered by as many plain characters, so the places in the text stay theirs.
  const covered = text.replace(EMOJI, (emoji) => "_".repeat(emoji.length));
  const hidden = hiddenCharacter(covered, options);
  // Review: and what `visibleDawgText` writes out beside it, whichever comes first.
  const blank = (options.oneLine === true ? /[\u2800\p{Zs}]/gu : /\u2800/gu).exec(
    covered.replace(/ /g, "_"),
  );
  if (blank === null) return hidden;
  if (hidden !== null && hidden.index < blank.index) return hidden;
  return { character: blank[0], index: blank.index };
}
