/**
 * What a dawg suggests, as cards (Phase 6, milestone 9; the approved mockup's `start=suggest`): a
 * new dawg, every field editable, the whole instructions, and what it asks for as boxes that start
 * unticked; and a change it suggests to itself, the text now beside the text suggested.
 *
 * - Every text is shown written out: the engine sends it so (`visibleDawgText`), and what the
 *   person types is written out as it is typed, so what shows is what is sent and saved.
 * - Only the person answers. A yes is checked by the engine as it comes; one it refuses stands at
 *   its field, and the card stays open. "Not now" is the no.
 * - The same card shows a dawg read from a folder (ImportDawg.tsx), which asks for nothing.
 */
import {
  type DawgEditAnswer,
  type DawgEditProposal,
  type DawgGrantAsk,
  type DawgList,
  type DawgProposal,
  type DawgProposalAnswer,
  type PermissionResponse,
  type SubagentColor,
  visibleDawgText,
} from "@dawg/protocol";
import { memo, useEffect, useRef, useState } from "react";
import card from "../cards/DecisionCard.module.css";
import { DecisionFrame, DecisionRecord, useFocusOnAppear } from "../cards/DecisionFrame.tsx";
import { CANCELLED_RECORD } from "../cards/records.ts";
import type { Refusal } from "../state/dawgs.ts";
import { useActions, useAppStore } from "../state/store.ts";
import type { PermissionItem } from "../state/types.ts";
import type { TranscriptEnv } from "../transcript/env.ts";
import { Button, Icon } from "../ui/index.ts";
import { DawgPicture } from "./DawgPicture.tsx";
import { SkillChips, TextField, ToolChips, useSkillNames } from "./Fields.tsx";
import form from "./Form.module.css";
import { HEAD_NAMES, headName } from "./heads.ts";
import styles from "./Proposal.module.css";
import { WORDS } from "./words.ts";

type Drawing = { kind: "drawing"; drawing: string; color: SubagentColor };

/** Text as the person types it, with whatever hides or reorders it written out at once. */
const typed = (text: string, oneLine = true) => visibleDawgText(text, { oneLine });

/** The notes under a field, said together: written out, and looks like a teammate's name. */
function noteOf(...notes: (string | null | undefined)[]): string | null {
  const said = notes.filter((note) => typeof note === "string" && note !== "");
  return said.length === 0 ? null : said.join(" ");
}

/** A grant as the card words it. */
export function grantWords(grant: DawgGrantAsk): string {
  switch (grant.kind) {
    case "folder":
      return WORDS.grantFolder(grant.path, grant.write);
    case "host":
      return WORDS.grantHost(grant.host);
    case "mcp":
      return WORDS.grantMcp(grant.server);
  }
}

/** Where a refusal or a problem stands: the engine's refusal of the answer, else the card's own. */
function useProblems(problems: Readonly<Record<string, string>>, refusal: Refusal | null) {
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  // A refusal stands until its field changes; the next one stands anew.
  const [answered, setAnswered] = useState<Refusal | null>(null);
  // A field's, or a grant's (`grants.N`, as the card's own problems name them).
  const at =
    refusal === null
      ? null
      : (refusal.field ?? (refusal.grant === undefined ? null : `grants.${refusal.grant}`));
  const touch = (field: string) => {
    if (refusal !== null && at === field) setAnswered(refusal);
    if (!touched.has(field)) setTouched(new Set([...touched, field]));
  };
  const problem = (field: string): string | null => {
    if (refusal !== null && at === field && refusal !== answered) return refusal.message;
    return touched.has(field) ? null : (problems[field] ?? null);
  };
  const general = refusal !== null && at === null ? refusal.message : null;
  return { touch, problem, general };
}

// ---------------------------------------------------------------------------------------------
// A new dawg
// ---------------------------------------------------------------------------------------------

export interface NewDawgCardProps {
  proposal: DawgProposal;
  heading: string;
  /** The card's accessible name. */
  label: string;
  refusal: Refusal | null;
  busy: boolean;
  notNow: string;
  autoFocus: boolean;
  onMake(answer: DawgProposalAnswer): void;
  onNotNow(): void;
}

/** A new dawg on a card, every field the person's to change. */
export function NewDawgCard(props: NewDawgCardProps) {
  const { proposal, busy } = props;
  const [name, setName] = useState(proposal.name);
  const [handle, setHandle] = useState(proposal.handle);
  const [role, setRole] = useState(proposal.role);
  const [description, setDescription] = useState(proposal.description);
  const [instructions, setInstructions] = useState(proposal.instructions);
  const [tools, setTools] = useState<DawgList>(proposal.tools);
  const [skills, setSkills] = useState<DawgList>(proposal.skills);
  const [picture, setPicture] = useState<Drawing>(proposal.picture);
  const [ticked, setTicked] = useState<readonly boolean[]>(() => proposal.grants.map(() => false));
  const { touch, problem, general } = useProblems(proposal.problems, props.refusal);
  const nameField = useRef<HTMLDivElement>(null);
  const skillNames = useSkillNames();
  const nameRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    nameRef.current = nameField.current?.querySelector("input") ?? null;
  }, []);
  useFocusOnAppear(nameRef, props.autoFocus);

  const shown = name.trim();
  const make = () => {
    if (busy || shown === "") return;
    props.onMake({
      name,
      handle,
      role,
      description,
      instructions,
      tools,
      skills,
      picture,
      grants: proposal.grants.filter((_, i) => ticked[i] === true),
    });
  };
  const nextHead = () => {
    const at = HEAD_NAMES.indexOf(headName(picture.drawing));
    setPicture({ ...picture, drawing: HEAD_NAMES[(at + 1) % HEAD_NAMES.length] ?? "bulldog" });
    touch("picture");
  };
  const set =
    (field: string, write: (text: string) => void, oneLine = true) =>
    (text: string) => {
      write(typed(text, oneLine));
      touch(field);
    };
  const written = (field: string) =>
    proposal.writtenOut.includes(field) ? WORDS.writtenOutHere : null;

  return (
    <DecisionFrame
      icon="paw"
      heading={props.heading}
      label={props.label}
      shortcuts={busy ? null : { secondary: make }}
    >
      {proposal.writtenOut.length > 0 && (
        <p className={styles.written} role="note">
          <Icon name="alert" size={14} />
          {WORDS.writtenOut}
        </p>
      )}
      <div className={styles.who}>
        <button
          type="button"
          className={form.face}
          aria-label={WORDS.changePicture}
          title={WORDS.changePicture}
          onClick={nextHead}
        >
          <DawgPicture picture={picture} size={64} />
        </button>
        <div className={styles.trio} ref={nameField}>
          <TextField
            label={WORDS.name}
            value={name}
            onChange={set("name", setName)}
            problem={problem("name")}
            note={noteOf(written("name"), proposal.warnings?.name)}
          />
          <TextField
            label={WORDS.role}
            value={role}
            onChange={set("role", setRole)}
            problem={problem("role")}
            note={written("role")}
          />
          <TextField
            label={WORDS.handle}
            value={handle}
            mono
            onChange={set("handle", setHandle)}
            problem={problem("handle")}
            note={written("handle")}
          />
        </div>
      </div>
      <TextField
        label={WORDS.description}
        value={description}
        onChange={set("description", setDescription)}
        problem={problem("description")}
        note={written("description")}
      />
      <TextField
        label={WORDS.instructions}
        value={instructions}
        rows={5}
        onChange={set("instructions", setInstructions, false)}
        problem={problem("instructions")}
        note={written("instructions")}
      />
      <div className={styles.uses}>
        <ToolChips
          tools={tools}
          onChange={(next) => {
            setTools(next);
            touch("tools");
          }}
          problem={problem("tools")}
        />
        {tools !== "all" && <p className={styles.named}>{WORDS.namedTools(tools.join(", "))}</p>}
        {/* With no skills of the person's, and none named, there is nothing to choose. */}
        {(skills !== "all" || (skillNames?.length ?? 0) > 0) && (
          <SkillChips
            skills={skills}
            onChange={(next) => {
              setSkills(next);
              touch("skills");
            }}
            problem={problem("skills")}
          />
        )}
      </div>
      {proposal.grants.length > 0 && (
        <fieldset className={card.fieldset}>
          <legend className={form.label}>{WORDS.asksFor}</legend>
          <div className={styles.boxes}>
            {proposal.grants.map((grant, index) => {
              // Review: one the card says cannot be given as shown is never ticked.
              const no = proposal.problems[`grants.${index}`] === undefined ? undefined : "true";
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: the proposal's grants, in its order
                <label key={index} className={styles.box} data-refused={no}>
                  <input
                    type="checkbox"
                    className={card.nativeInput}
                    checked={ticked[index] === true}
                    disabled={no !== undefined}
                    onChange={(event) => {
                      setTicked(ticked.map((on, i) => (i === index ? event.target.checked : on)));
                      touch(`grants.${index}`);
                    }}
                  />
                  <span className={`${card.mark} ${card.markSquare}`} aria-hidden="true">
                    {ticked[index] === true && <Icon name="check" size={12} />}
                  </span>
                  <span className={styles.boxLine}>
                    <span className={styles.boxText}>{grantWords(grant)}</span>
                    {grant.why !== "" && <span className={styles.why}>{grant.why}</span>}
                    {problem(`grants.${index}`) !== null && (
                      <span className={styles.refused} role="alert">
                        {problem(`grants.${index}`)}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
          {proposal.writtenOut.includes("grants") && (
            <p className={form.note}>{WORDS.writtenOutHere}</p>
          )}
        </fieldset>
      )}
      {general !== null && (
        <p className={card.error} role="alert">
          {general}
        </p>
      )}
      <div className={card.actions}>
        <Button
          variant="primary"
          kbd="⌘⏎"
          aria-keyshortcuts="Meta+Enter"
          disabled={busy || shown === ""}
          onClick={make}
        >
          {WORDS.make(shown)}
        </Button>
        <Button disabled={busy} onClick={props.onNotNow}>
          {props.notNow}
        </Button>
        <span className={card.hint}>{WORDS.laterHint}</span>
      </div>
    </DecisionFrame>
  );
}

/** A new dawg as it was suggested, read-only, when its card is shown again. */
function NewDawgShown({ proposal, item }: { proposal: DawgProposal; item: PermissionItem }) {
  const answer = answerOf(item);
  const given = answer?.grants ?? [];
  return (
    <DecisionFrame
      icon="paw"
      heading={WORDS.suggests(proposal.by?.name ?? "")}
      label={WORDS.suggests(proposal.by?.name ?? "")}
      shortcuts={null}
      readOnly
    >
      <div className={styles.who}>
        <DawgPicture picture={answer?.picture ?? proposal.picture} size={64} />
        <dl className={styles.shown}>
          <dt>{WORDS.name}</dt>
          <dd>{answer?.name ?? proposal.name}</dd>
          <dt>{WORDS.role}</dt>
          <dd>{answer?.role ?? proposal.role}</dd>
          <dt>{WORDS.description}</dt>
          <dd>{answer?.description ?? proposal.description}</dd>
        </dl>
      </div>
      <pre className={styles.text}>{answer?.instructions ?? proposal.instructions}</pre>
      {proposal.grants.length > 0 && (
        <ul className={styles.boxes}>
          {proposal.grants.map((grant, index) => {
            const on = given.some((one) => JSON.stringify(one) === JSON.stringify(grant));
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: the proposal's grants, in its order
              <li key={index} className={styles.box} data-on={on ? "true" : undefined}>
                <span className={`${card.mark} ${card.markSquare}`} aria-hidden="true">
                  {on && <Icon name="check" size={12} />}
                </span>
                <span className={styles.boxLine}>
                  <span className={styles.boxText}>{grantWords(grant)}</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </DecisionFrame>
  );
}

/** What the person sent with their yes, when they changed or ticked anything. */
function answerOf(item: PermissionItem): DawgProposalAnswer | null {
  const response = item.response;
  if (response?.behavior !== "allow" || response.updatedInput === undefined) return null;
  return response.updatedInput as unknown as DawgProposalAnswer;
}

// ---------------------------------------------------------------------------------------------
// A change a dawg suggests to itself
// ---------------------------------------------------------------------------------------------

const CHANGE_FIELDS = ["name", "role", "description", "instructions"] as const;
type ChangeField = (typeof CHANGE_FIELDS)[number];

const CHANGE_LABELS: Readonly<Record<ChangeField, string>> = {
  name: WORDS.name,
  role: WORDS.role,
  description: WORDS.description,
  instructions: WORDS.instructions,
};

function ChangeCard(props: {
  proposal: DawgEditProposal;
  refusal: Refusal | null;
  busy: boolean;
  autoFocus: boolean;
  onChange(answer: DawgEditAnswer): void;
  onNotNow(): void;
}) {
  const { proposal, busy } = props;
  const fields = CHANGE_FIELDS.filter((field) => proposal.changes[field] !== undefined);
  const [texts, setTexts] = useState<Partial<Record<ChangeField, string>>>(() =>
    Object.fromEntries(fields.map((field) => [field, proposal.changes[field]?.suggested ?? ""])),
  );
  const { touch, problem, general } = useProblems(proposal.problems, props.refusal);
  // Review: the text now beside each field. A field changed since the card is refused with its
  // text as it is now, which is shown from then on and sent back, so a yes overwrites only what
  // the person saw.
  const [nows, setNows] = useState<Partial<Record<ChangeField, string>>>(() =>
    Object.fromEntries(fields.map((field) => [field, proposal.changes[field]?.now ?? ""])),
  );
  const [heard, setHeard] = useState<Refusal | null>(null);
  const { refusal } = props;
  if (refusal !== heard) {
    setHeard(refusal);
    const field = refusal?.field;
    if (refusal?.now !== undefined && field !== undefined && field !== null && field in nows) {
      setNows({ ...nows, [field]: refusal.now });
    }
  }
  const first = useRef<HTMLDivElement>(null);
  const firstInput = useRef<HTMLElement | null>(null);
  useEffect(() => {
    firstInput.current = first.current?.querySelector("input, textarea") ?? null;
  }, []);
  useFocusOnAppear(firstInput, props.autoFocus);
  const name = proposal.by.name;
  const change = () => {
    if (!busy) props.onChange({ ...texts, seen: nows });
  };
  return (
    <DecisionFrame
      icon="paw"
      heading={WORDS.suggestsChange(name)}
      label={WORDS.suggestsChange(name)}
      shortcuts={busy ? null : { secondary: change }}
    >
      {proposal.writtenOut.length > 0 && (
        <p className={styles.written} role="note">
          <Icon name="alert" size={14} />
          {WORDS.writtenOut}
        </p>
      )}
      {fields.map((field, index) => {
        const multi = field === "instructions";
        return (
          <section
            key={field}
            className={styles.change}
            aria-label={CHANGE_LABELS[field]}
            ref={index === 0 ? first : undefined}
          >
            <h3 className={styles.changeTitle}>{CHANGE_LABELS[field]}</h3>
            <div className={styles.sides}>
              <div>
                <span className={form.label}>{WORDS.now}</span>
                <p className={multi ? styles.textNow : styles.lineNow}>{nows[field] ?? ""}</p>
              </div>
              <TextField
                label={WORDS.suggested}
                value={texts[field] ?? ""}
                {...(multi ? { rows: 7 } : {})}
                onChange={(text) => {
                  setTexts({ ...texts, [field]: typed(text, !multi) });
                  touch(field);
                }}
                problem={problem(field)}
                note={proposal.writtenOut.includes(field) ? WORDS.writtenOutHere : null}
              />
            </div>
          </section>
        );
      })}
      {general !== null && (
        <p className={card.error} role="alert">
          {general}
        </p>
      )}
      <div className={card.actions}>
        <Button
          variant="primary"
          kbd="⌘⏎"
          aria-keyshortcuts="Meta+Enter"
          disabled={busy}
          onClick={change}
        >
          {WORDS.changeIt(name)}
        </Button>
        <Button disabled={busy} onClick={props.onNotNow}>
          {WORDS.notNow}
        </Button>
        <span className={card.hint}>{WORDS.appliesNext(name)}</span>
      </div>
    </DecisionFrame>
  );
}

// ---------------------------------------------------------------------------------------------
// In a chat
// ---------------------------------------------------------------------------------------------

/** The one-line record an answered proposal leaves. */
export function proposalRecord(item: PermissionItem): string {
  if (item.state === "cancelled") return CANCELLED_RECORD;
  const { response, request } = item;
  if (response === null) return "Answered";
  if (response.behavior === "deny") {
    return response.message ? WORDS.saidNotNowNote(response.message) : WORDS.saidNotNow;
  }
  const edited = response.updatedInput ?? {};
  if (request.dawg !== undefined) {
    const name = typeof edited.name === "string" ? edited.name : request.dawg.name;
    return WORDS.made(name.trim());
  }
  const changed = request.dawgEdit?.changes ?? {};
  const fields = CHANGE_FIELDS.filter((field) => changed[field] !== undefined);
  return WORDS.changedFields(request.dawgEdit?.by.name ?? "", listedFields(fields));
}

function listedFields(fields: readonly string[]): string {
  if (fields.length <= 1) return fields[0] ?? "";
  return `${fields.slice(0, -1).join(", ")} and ${fields.at(-1)}`;
}

export interface ProposalCardProps {
  item: PermissionItem;
  shownAgain: boolean;
  autoFocus: boolean;
  env: TranscriptEnv;
}

/** A permission request that carries a dawg's proposal, in its chat. */
export const ProposalCard = memo(function ProposalCard(props: ProposalCardProps) {
  const { item, env } = props;
  if (item.state === "pending") return <PendingProposal {...props} />;
  const handle = proposedHandle(item);
  return (
    <div className={card.answered}>
      <DecisionRecord
        icon="paw"
        text={proposalRecord(item)}
        shown={props.shownAgain}
        onShowAgain={(shown) => env.showCardAgain(item.requestId, shown)}
      />
      {handle !== null && <OpenMade handle={handle} />}
      {props.shownAgain && item.request.dawg !== undefined && (
        <NewDawgShown proposal={item.request.dawg} item={item} />
      )}
    </div>
  );
});

/** The handle a yes made a dawg with, or null when nothing was made. */
function proposedHandle(item: PermissionItem): string | null {
  const { response, request } = item;
  if (item.state === "cancelled" || response?.behavior !== "allow" || request.dawg === undefined) {
    return null;
  }
  const handle = response.updatedInput?.handle;
  return typeof handle === "string" ? handle.trim().replace(/^@/, "") : request.dawg.handle;
}

/** "Open the chat" of the dawg a yes made, once it is on the roster. */
function OpenMade({ handle }: { handle: string }) {
  const made = useAppStore((state) =>
    Object.values(state.dawgs.dawgs).find((dawg) => dawg.handle === handle.toLowerCase()),
  );
  const actions = useActions();
  if (made === undefined) return null;
  return (
    <button
      type="button"
      className={`${card.link} ${styles.open}`}
      onClick={() => actions.openDawg(made.id)}
    >
      {WORDS.openTheChat}
    </button>
  );
}

function PendingProposal({ item, env, autoFocus }: ProposalCardProps) {
  const actions = useActions();
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const answer = async (response: PermissionResponse) => {
    if (busy) return;
    setBusy(true);
    const refused = await actions.answerDawgProposal(env.sessionId, item.requestId, response);
    // Answered, the card leaves; refused, it stays with the refusal at its field.
    setRefusal(refused);
    setBusy(false);
  };
  const notNow = () => void answer({ behavior: "deny" });
  const { dawg, dawgEdit } = item.request;
  if (dawg !== undefined) {
    const by = dawg.by?.name ?? "";
    return (
      <NewDawgCard
        proposal={dawg}
        heading={WORDS.suggests(by)}
        label={WORDS.suggests(by)}
        refusal={refusal}
        busy={busy}
        notNow={WORDS.notNow}
        autoFocus={autoFocus}
        onMake={(fields) =>
          void answer({
            behavior: "allow",
            scope: "once",
            updatedInput: fields as unknown as Record<string, unknown>,
          })
        }
        onNotNow={notNow}
      />
    );
  }
  if (dawgEdit === undefined) return null;
  return (
    <ChangeCard
      proposal={dawgEdit}
      refusal={refusal}
      busy={busy}
      autoFocus={autoFocus}
      onChange={(fields) =>
        void answer({
          behavior: "allow",
          scope: "once",
          updatedInput: fields as Record<string, unknown>,
        })
      }
      onNotNow={notNow}
    />
  );
}
