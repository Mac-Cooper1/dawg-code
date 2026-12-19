/**
 * The limits on runs (Phase 6, milestone 13; the spec's "Budgets"), from the approved design: in
 * Settings → Dawgs the defaults for every dawg, and in About a dawg's own, each with what it is
 * now, "The default" or its own, and a way back to the default. A limit is saved when the person
 * leaves its field or presses Return; Escape puts it back. The engine checks what it is given, and
 * a refusal stands under its row in its words.
 *
 * Room in the home is shown in GB and kept in bytes; tokens are shown with their thousands.
 */
import {
  DAWG_RUN_BUDGETS,
  type Dawg,
  type DawgRunBudget,
  type DawgRunBudgets,
  type DawgRunBudgetsChange,
} from "@dawg/protocol";
import { type KeyboardEvent, useEffect, useId, useState } from "react";
import { run } from "../app/run.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Button } from "../ui/index.ts";
import styles from "./Limits.module.css";
import { LIMIT_WORDS, REPORT_WORDS } from "./report-words.ts";

export const LIMITS = Object.keys(DAWG_RUN_BUDGETS) as DawgRunBudget[];

const GB = 1024 ** 3;

/** A limit as its field shows it. */
export function shownLimit(key: DawgRunBudget, value: number): string {
  if (key === "homeBytes") {
    const gb = value / GB;
    return Number.isInteger(gb) ? String(gb) : String(Math.round(gb * 10) / 10);
  }
  return key === "tokensPerRun" ? value.toLocaleString("en-US") : String(value);
}

/** What a field holds, as the engine keeps it; null when it is not a whole number above 0. */
export function keptLimit(key: DawgRunBudget, text: string): number | null {
  const plain = text.replace(/[,\s_]/g, "");
  if (!/^\d+(\.\d+)?$/.test(plain)) return null;
  const number = Number(plain);
  const value = key === "homeBytes" ? Math.round(number * GB) : number;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export interface LimitRowsProps {
  /** For each field's name. */
  idPrefix: string;
  /** The values that hold now: the dawg's, or the defaults. */
  values: Readonly<Record<DawgRunBudget, number>>;
  /** About: which limits are the dawg's own, and what the default of each is. */
  own?: { set: DawgRunBudgets; defaults: Readonly<Record<DawgRunBudget, number>> };
  /** Saves one limit (null: back to the default); resolves with the engine's words on refusal. */
  onSave(key: DawgRunBudget, value: number | null): Promise<string | null>;
}

export function LimitRows(props: LimitRowsProps) {
  return (
    <div className={styles.rows}>
      {LIMITS.map((key) => (
        <LimitRow key={key} name={key} {...props} />
      ))}
    </div>
  );
}

function LimitRow(props: LimitRowsProps & { name: DawgRunBudget }) {
  const { name, values, own } = props;
  const { label, unit } = LIMIT_WORDS[name];
  const id = `${props.idPrefix}-${name}`;
  const noteId = useId();
  const value = values[name];
  const [text, setText] = useState(shownLimit(name, value));
  const [shown, setShown] = useState(value);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // What holds changed elsewhere (another window, a default put back): the field follows, in this
  // render. An effect would run after it, and could put the old value over what was just typed.
  if (value !== shown) {
    setShown(value);
    setText(shownLimit(name, value));
  }
  const isOwn = own !== undefined && own.set[name] !== undefined;

  const save = async (next: number | null) => {
    setSaving(true);
    const refused = await props.onSave(name, next);
    setSaving(false);
    setProblem(refused === null ? null : REPORT_WORDS.limitProblem(refused));
    if (refused !== null) setText(shownLimit(name, value));
  };
  const commit = () => {
    // The field is off while it saves, which can take focus from it: that leaves nothing to save.
    if (saving) return;
    const next = keptLimit(name, text);
    if (next === null) {
      setText(shownLimit(name, value));
      return;
    }
    if (next === value) {
      setText(shownLimit(name, value));
      return;
    }
    run(save(next));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") commit();
    if (event.key === "Escape") {
      event.preventDefault();
      setText(shownLimit(name, value));
    }
  };
  const note =
    own === undefined
      ? null
      : isOwn
        ? REPORT_WORDS.ownLimit(shownLimit(name, own.defaults[name]))
        : REPORT_WORDS.theDefault;
  return (
    <div className={styles.row} data-own={isOwn ? "true" : undefined}>
      <span className={styles.label}>
        <label className={styles.name} htmlFor={id}>
          {label}
        </label>
        {note !== null && (
          <span id={noteId} className={styles.note}>
            {note}
          </span>
        )}
      </span>
      <span className={styles.value}>
        <input
          id={id}
          className={styles.input}
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          aria-describedby={note === null ? undefined : noteId}
          disabled={saving}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onBlur={commit}
          onKeyDown={onKeyDown}
        />
        <span className={styles.unit}>{unit}</span>
      </span>
      {own !== undefined && (
        <span className={styles.reset}>
          {isOwn && (
            <Button
              size="sm"
              variant="ghost"
              aria-label={REPORT_WORDS.defaultFor(label)}
              disabled={saving}
              onClick={() => run(save(null))}
            >
              {REPORT_WORDS.useDefault}
            </Button>
          )}
        </span>
      )}
      {problem !== null && (
        <p className={styles.problem} role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}

/** The limits that hold: each one given, else dawg-code's. */
export function withDefaults(given: DawgRunBudgets): Record<DawgRunBudget, number> {
  return Object.fromEntries(
    LIMITS.map((key) => [key, given[key] ?? DAWG_RUN_BUDGETS[key]]),
  ) as Record<DawgRunBudget, number>;
}

/**
 * About's own limits for one dawg: its own, else the Dawgs settings' defaults, which are read when
 * it shows.
 */
export function DawgLimits(props: { dawg: Dawg }) {
  const { dawg } = props;
  const actions = useActions();
  const set = useAppStore((state) => state.dawgs.details[dawg.id]?.budgets);
  const [defaults, setDefaults] = useState<DawgRunBudgets | null>(null);
  useEffect(() => {
    let live = true;
    void actions.readDawgSettings().then((read) => {
      if (live) setDefaults("error" in read ? {} : (read.settings.budgets ?? {}));
    });
    return () => {
      live = false;
    };
  }, [actions]);
  const headingId = useId();
  if (set === undefined || defaults === null) return null;
  const shownDefaults = withDefaults(defaults);
  const values = { ...shownDefaults, ...set } as Record<DawgRunBudget, number>;
  const onSave = (key: DawgRunBudget, value: number | null) =>
    actions.setDawgBudgets(dawg.id, { [key]: value } as DawgRunBudgetsChange);
  return (
    <section className={styles.about} aria-labelledby={headingId}>
      <h3 id={headingId} className={styles.heading}>
        {REPORT_WORDS.aboutLimits}
      </h3>
      <p className={styles.lead}>{REPORT_WORDS.aboutLimitsText}</p>
      <LimitRows
        idPrefix={`lim-${dawg.id}`}
        values={values}
        own={{ set, defaults: shownDefaults }}
        onSave={onSave}
      />
      <p className={styles.foot}>
        {REPORT_WORDS.defaultsIn}{" "}
        <button
          type="button"
          className={styles.link}
          onClick={() => {
            actions.setSettingsPage("dawgs");
            actions.setView("settings");
          }}
        >
          {REPORT_WORDS.settingsDawgs}
        </button>
        .
      </p>
    </section>
  );
}
