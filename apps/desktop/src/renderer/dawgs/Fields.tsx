/** The parts of a dawg's form that New dawg and About share (Phase 6, milestone 4). */
import {
  type DawgField,
  type DawgList,
  freeDawgColor,
  type SubagentColor,
  SubagentColorSchema,
} from "@dawg/protocol";
import { ToggleGroup } from "radix-ui";
import { type CSSProperties, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { agentColorValue } from "../lib/agents.ts";
import type { FormPicture, Refusal } from "../state/dawgs.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Button, Icon } from "../ui/index.ts";
import { DawgPicture } from "./DawgPicture.tsx";
import styles from "./Form.module.css";
import { HEAD_NAMES, type HeadName, headName } from "./heads.ts";
import { PICTURE_ACCEPT, PictureRefused, preparePicture } from "./own-picture.ts";
import { isGroupOn, TOOL_GROUPS, withGroup } from "./tools.ts";
import { COLOR_NAMES, DRAWING_NAMES, WORDS } from "./words.ts";

/** In the order of the rainbow, as the approved form has them. */
const COLORS: readonly SubagentColor[] = [
  "red",
  "orange",
  "yellow",
  "green",
  "cyan",
  "blue",
  "purple",
  "pink",
];

/** What was refused about one field, where it is about that one. */
export function problemOf(refusal: Refusal | null, field: DawgField): string | null {
  return refusal !== null && refusal.field === field ? refusal.message : null;
}

export interface TextFieldProps {
  label: string;
  value: string;
  onChange(value: string): void;
  /** Why the engine refused it, in its words. */
  problem?: string | null;
  placeholder?: string;
  /** More than one line, this many high. */
  rows?: number;
  mono?: boolean;
  /** Takes the focus when it appears. */
  autoFocus?: boolean;
  /** A line under it, about the field and not about what is wrong. */
  note?: string | null;
}

export function TextField(props: TextFieldProps) {
  const { problem = null, note = null } = props;
  const id = useId();
  const problemId = useId();
  const noteId = useId();
  const field = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  useEffect(() => {
    if (props.autoFocus) field.current?.focus();
  }, [props.autoFocus]);
  // Refused: the person is taken to it, with what they typed still there.
  useEffect(() => {
    if (problem !== null) field.current?.focus();
  }, [problem]);
  const described = [problem === null ? null : problemId, note === null ? null : noteId].filter(
    (one) => one !== null,
  );
  const shared = {
    ref: field,
    id,
    value: props.value,
    placeholder: props.placeholder,
    "aria-invalid": problem === null ? undefined : true,
    "aria-describedby": described.length === 0 ? undefined : described.join(" "),
    onChange: (event: { target: { value: string } }) => props.onChange(event.target.value),
  } as const;
  const mono = props.mono ? ` ${styles.mono}` : "";
  return (
    <div>
      <label className={styles.label} htmlFor={id}>
        {props.label}
      </label>
      {props.rows === undefined ? (
        <input {...shared} type="text" autoComplete="off" className={`${styles.input}${mono}`} />
      ) : (
        <textarea {...shared} rows={props.rows} className={`${styles.area}${mono}`} />
      )}
      {problem !== null && (
        <p id={problemId} className={styles.problem} role="alert">
          {problem}
        </p>
      )}
      {note !== null && (
        <p id={noteId} className={styles.note}>
          {note}
        </p>
      )}
    </div>
  );
}

/** One of the eight drawings in one of eight colours, or a picture of the person's own. */
export function PictureChoice(props: {
  picture: FormPicture;
  onChange(picture: FormPicture): void;
  problem?: string | null;
}) {
  const { picture, onChange } = props;
  const labelId = useId();
  const file = useRef<HTMLInputElement>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const dawgs = useAppStore((state) => state.dawgs.dawgs);
  const drawn = picture.kind === "drawing" ? picture : null;
  const color =
    drawn?.color ??
    freeDawgColor(
      Object.values(dawgs).flatMap((dawg) =>
        dawg.picture.kind === "drawing" ? [dawg.picture.color] : [],
      ),
    );
  const choose = async (chosen: File | undefined) => {
    if (chosen === undefined) return;
    setRefused(null);
    try {
      onChange({ kind: "chosen", image: await preparePicture(chosen) });
    } catch (error) {
      setRefused(error instanceof PictureRefused ? error.message : WORDS.pictureBroken);
    }
  };
  const problem = refused ?? props.problem ?? null;
  return (
    <div>
      <span className={styles.label} id={labelId}>
        {WORDS.picture}
      </span>
      <ToggleGroup.Root
        type="single"
        className={styles.heads}
        aria-labelledby={labelId}
        value={drawn === null ? "" : headName(drawn.drawing)}
        onValueChange={(drawing) => {
          // Choosing the chosen one again leaves it chosen.
          if (drawing !== "") onChange({ kind: "drawing", drawing: drawing as HeadName, color });
        }}
      >
        {HEAD_NAMES.map((name) => (
          <ToggleGroup.Item key={name} value={name} className={styles.head}>
            <DawgPicture picture={{ kind: "drawing", drawing: name, color }} size={40} />
            {DRAWING_NAMES[name]}
          </ToggleGroup.Item>
        ))}
      </ToggleGroup.Root>
      <div className={styles.colors}>
        {drawn !== null && (
          <ToggleGroup.Root
            type="single"
            className={styles.chips}
            aria-label={WORDS.color}
            value={drawn.color}
            onValueChange={(value) => {
              const next = SubagentColorSchema.safeParse(value);
              if (next.success) onChange({ ...drawn, color: next.data });
            }}
          >
            {COLORS.map((name) => (
              <ToggleGroup.Item
                key={name}
                value={name}
                className={styles.color}
                style={{ "--c": agentColorValue(name) } as CSSProperties}
                aria-label={COLOR_NAMES[name]}
                title={COLOR_NAMES[name]}
              />
            ))}
          </ToggleGroup.Root>
        )}
        <Button
          size="sm"
          variant="ghost"
          className={styles.own ?? ""}
          onClick={() => file.current?.click()}
        >
          {drawn === null ? WORDS.chooseAnother : WORDS.choosePicture}
        </Button>
        <input
          ref={file}
          type="file"
          accept={PICTURE_ACCEPT}
          hidden
          aria-label={WORDS.ownPicture}
          onChange={(event) => {
            void choose(event.target.files?.[0]);
            // The same file can be chosen again after it was changed.
            event.target.value = "";
          }}
        />
      </div>
      {problem !== null && (
        <p className={styles.problem} role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}

/** A small switch: on with a tick. One that is always on says why when it is pointed at. */
export function ToggleChip(props: {
  name: string;
  on: boolean;
  /** Always on, because of this. */
  fixed?: string;
  before?: ReactNode;
  onToggle(on: boolean): void;
}) {
  const { name, on, fixed } = props;
  return (
    <button
      type="button"
      className={styles.chip}
      aria-pressed={on}
      aria-disabled={fixed === undefined ? undefined : true}
      title={fixed}
      aria-description={fixed}
      onClick={() => {
        if (fixed === undefined) props.onToggle(!on);
      }}
    >
      {on && <Icon name="check" size={12} className={styles.check ?? ""} />}
      {props.before}
      <span className={styles.chipName}>{name}</span>
    </button>
  );
}

export function ChipGroup(props: {
  label: string;
  problem?: string | null;
  empty?: string | null;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div>
      <span className={styles.label} id={id}>
        {props.label}
      </span>
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset would draw a frame of its own. */}
      <div className={styles.chips} role="group" aria-labelledby={id}>
        {props.children}
      </div>
      {props.empty && <p className={styles.note}>{props.empty}</p>}
      {props.problem && (
        <p className={styles.problem} role="alert">
          {props.problem}
        </p>
      )}
    </div>
  );
}

export function ToolChips(props: {
  tools: DawgList;
  onChange(tools: DawgList): void;
  problem?: string | null;
}) {
  return (
    <ChipGroup label={WORDS.tools} problem={props.problem ?? null}>
      {TOOL_GROUPS.map((group) => (
        <ToggleChip
          key={group.id}
          name={group.name}
          on={isGroupOn(group, props.tools)}
          {...(group.fixed ? { fixed: WORDS.alwaysOn } : {})}
          onToggle={(on) => props.onChange(withGroup(group, props.tools, on))}
        />
      ))}
    </ChipGroup>
  );
}

/** The person's skills by name; null until they are read. Read when a form shows, and only then. */
export function useSkillNames(): readonly string[] | null {
  const actions = useActions();
  const [names, setNames] = useState<readonly string[] | null>(null);
  useEffect(() => {
    let live = true;
    void actions.listSkills(null).then((listing) => {
      if (!live) return;
      const usable =
        "error" in listing
          ? []
          : listing.skills.filter((skill) => skill.status !== "invalid" && skill.modelInvocable);
      setNames([...new Set(usable.map((skill) => skill.name))].sort((a, b) => a.localeCompare(b)));
    });
    return () => {
      live = false;
    };
  }, [actions]);
  return names;
}

export function SkillChips(props: {
  skills: DawgList;
  onChange(skills: DawgList): void;
  problem?: string | null;
}) {
  const { skills } = props;
  const known = useSkillNames();
  // Nothing is said until they are read, so "You have no skills" never flashes by.
  if (known === null) return null;
  // One named in the list and not here any more (a plugin turned off) can still be taken out.
  const gone = skills === "all" ? [] : skills.filter((name) => !known.includes(name));
  const names = [...known, ...gone];
  return (
    <ChipGroup
      label={WORDS.skills}
      problem={props.problem ?? null}
      empty={names.length === 0 ? WORDS.noSkills : null}
    >
      {names.map((name) => (
        <ToggleChip
          key={name}
          name={name}
          on={skills === "all" || skills.includes(name)}
          onToggle={(on) => {
            const before = skills === "all" ? names : skills;
            const next = on ? [...before, name] : before.filter((other) => other !== name);
            props.onChange(names.every((other) => next.includes(other)) ? "all" : next);
          }}
        />
      ))}
    </ChipGroup>
  );
}
