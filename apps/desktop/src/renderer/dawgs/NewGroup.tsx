/**
 * Phase 6, milestone 8: "New group chat" (mockup .fm with .picks, .opts and .seg): a name, the
 * dawgs in it (the first picked leads, and another can be made the lead), who answers when nobody
 * is named, and how many rounds go by without the person before it pauses. Only the person makes
 * one; no dawg can.
 */
import { DAWG_GROUP_LIMITS } from "@dawg/protocol";
import { RadioGroup } from "radix-ui";
import { type FormEvent, useEffect, useId } from "react";
import { run } from "../app/run.ts";
import { canStartGroup } from "../state/dawg-groups.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Button } from "../ui/index.ts";
import { DawgPicture } from "./DawgPicture.tsx";
import { TextField } from "./Fields.tsx";
import styles from "./Form.module.css";
import group from "./Group.module.css";
import { GROUP_WORDS } from "./group-words.ts";
import { selectRoster } from "./select.ts";

export function NewGroup() {
  const form = useAppStore((state) => state.dawgs.groups.form);
  const entries = useAppStore(selectRoster);
  const actions = useActions();
  const titleId = useId();
  const whoId = useId();
  const whoNoteId = useId();
  const answersId = useId();
  const roundsId = useId();
  // The window opened on a form that was never started (a relaunch): start one.
  const missing = form === null;
  useEffect(() => {
    if (missing) actions.newGroup();
  }, [missing, actions]);
  if (form === null) return null;

  const dawgs = entries.flatMap((entry) => (entry.kind === "dawg" ? [entry.dawg] : []));
  const { refusal, busy } = form;
  const name = form.name.trim();
  const lead = dawgs.find((dawg) => dawg.id === form.members[0]) ?? null;
  const full = form.members.length >= DAWG_GROUP_LIMITS.members;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (canStartGroup(form)) run(actions.makeGroup());
  };
  return (
    <div className={styles.page}>
      <form className={styles.form} aria-labelledby={titleId} onSubmit={submit}>
        <h2 id={titleId} className={styles.title}>
          {GROUP_WORDS.newGroup}
        </h2>
        <div className={styles.section}>
          <TextField
            label={GROUP_WORDS.name}
            placeholder={GROUP_WORDS.namePlaceholder}
            value={form.name}
            problem={refusal?.field === "name" ? refusal.message : null}
            autoFocus
            onChange={(value) => actions.changeNewGroup({ name: value })}
          />
        </div>
        <div className={styles.section}>
          <span className={styles.label} id={whoId}>
            {GROUP_WORDS.who}
          </span>
          {/* biome-ignore lint/a11y/useSemanticElements: a fieldset would draw a box of its own */}
          <div
            className={group.picks}
            role="group"
            aria-labelledby={whoId}
            aria-describedby={whoNoteId}
          >
            {dawgs.map((dawg) => {
              const at = form.members.indexOf(dawg.id);
              const picked = at !== -1;
              return (
                <div key={dawg.id} className={group.pick} data-on={picked ? "true" : undefined}>
                  <button
                    type="button"
                    className={group.pickButton}
                    aria-pressed={picked}
                    disabled={busy || (!picked && full)}
                    onClick={() => actions.pickGroupMember(dawg.id)}
                  >
                    <DawgPicture picture={dawg.picture} size={36} dawgId={dawg.id} />
                    <span className={group.pickText}>
                      <b className={group.pickName}>{dawg.name}</b>
                      <small className={group.pickRole}>{dawg.role}</small>
                    </span>
                  </button>
                  <span className={group.pickEnd}>
                    {at === 0 && <span className={group.tag}>{GROUP_WORDS.lead}</span>}
                    {at > 0 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        aria-label={GROUP_WORDS.makeLeadOf(dawg.name)}
                        onClick={() => actions.leadNewGroup(dawg.id)}
                      >
                        {GROUP_WORDS.makeLead}
                      </Button>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
          <p id={whoNoteId} className={styles.note}>
            {GROUP_WORDS.whoHint}
          </p>
          {refusal?.field === "members" && (
            <p className={styles.problem} role="alert">
              {refusal.message}
            </p>
          )}
        </div>
        <div className={styles.section}>
          <span className={styles.label} id={answersId}>
            {GROUP_WORDS.answersLabel}
          </span>
          <RadioGroup.Root
            className={group.options}
            aria-labelledby={answersId}
            value={form.answers}
            disabled={busy}
            onValueChange={(value) =>
              actions.changeNewGroup({ answers: value === "everyone" ? "everyone" : "lead" })
            }
          >
            <RadioGroup.Item value="lead" className={group.option}>
              <span className={group.radio} aria-hidden="true" />
              <span className={group.optionText}>
                <b>{GROUP_WORDS.leadAnswers(lead?.name ?? null)}</b>
                <small>{GROUP_WORDS.leadAnswersHint}</small>
              </span>
            </RadioGroup.Item>
            <RadioGroup.Item value="everyone" className={group.option}>
              <span className={group.radio} aria-hidden="true" />
              <span className={group.optionText}>
                <b>{GROUP_WORDS.everyone}</b>
                <small>{GROUP_WORDS.everyoneHint}</small>
              </span>
            </RadioGroup.Item>
          </RadioGroup.Root>
        </div>
        <div className={`${styles.section} ${group.roundsLine}`}>
          <span id={roundsId}>{GROUP_WORDS.pauseAfter}</span>
          <Rounds
            rounds={form.rounds}
            disabled={busy}
            onChange={(rounds) => actions.changeNewGroup({ rounds })}
          />
          <span>{GROUP_WORDS.roundsWithoutYou}</span>
        </div>
        {refusal !== null && refusal.field === null && (
          <p className={`${styles.problem} ${styles.section}`} role="alert">
            {refusal.message}
          </p>
        )}
        <div className={styles.actions}>
          <Button type="submit" variant="primary" disabled={!canStartGroup(form) || busy}>
            {busy ? GROUP_WORDS.starting(name) : GROUP_WORDS.start(name)}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => actions.cancelNewGroup()}>
            {GROUP_WORDS.cancel}
          </Button>
        </div>
      </form>
    </div>
  );
}

/** "− 3 +": the rounds after one message before it pauses. */
export function Rounds(props: {
  rounds: number;
  disabled?: boolean;
  onChange(rounds: number): void;
}) {
  const { rounds } = props;
  return (
    <span className={group.stepper}>
      <button
        type="button"
        aria-label={GROUP_WORDS.fewer}
        disabled={props.disabled === true || rounds <= 1}
        onClick={() => props.onChange(rounds - 1)}
      >
        <span aria-hidden="true">−</span>
      </button>
      <output className={group.count} aria-label={GROUP_WORDS.rounds} aria-live="polite">
        {rounds}
      </output>
      <button
        type="button"
        aria-label={GROUP_WORDS.more}
        disabled={props.disabled === true || rounds >= DAWG_GROUP_LIMITS.maxRounds}
        onClick={() => props.onChange(rounds + 1)}
      >
        <span aria-hidden="true">+</span>
      </button>
    </span>
  );
}
