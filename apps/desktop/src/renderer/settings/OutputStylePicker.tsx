/**
 * Settings → General → Output style (Phase 5, Part B): the styles a project's sessions can use,
 * dawg's built-ins and the person's and the project's own (from `output-styles` folders of
 * `.claude` and `.dawg`, or a plugin), each with where it comes from. Choosing one saves it at
 * once in one of dawg's own files: the project's `.dawg/settings.local.json`, or with no project,
 * `~/.dawg/settings.json`. Claude Code's files are never written.
 *
 * A session keeps the style it opened with until its next compaction, so its prompt stays the
 * same; the page says so.
 */
import type { OutputStyleInfo } from "@dawg/protocol";
import { RadioGroup } from "radix-ui";
import { useEffect, useId, useState } from "react";
import { shortenPath } from "../lib/format.ts";
import {
  type OutputStyleActions,
  type OutputStylesListing,
  STYLE_TAKES_EFFECT,
} from "../state/output-styles.ts";
import page from "./OutputStylePicker.module.css";
import styles from "./Settings.module.css";

export interface OutputStylePickerProps {
  projects: readonly { dir: string; name: string }[];
  /** The selected session's project, else the first; null for only the person's own. */
  initialProject: string | null;
  homeDir: string;
  /** False while the window is not connected to the engine: the list waits for it. */
  ready?: boolean;
  listOutputStyles: OutputStyleActions["listOutputStyles"];
  selectOutputStyle: OutputStyleActions["selectOutputStyle"];
}

/** Where a style comes from, in words: "Built in", "~/.claude/output-styles/teacher.md". */
export function styleSource(style: OutputStyleInfo, homeDir: string): string {
  if (style.builtIn) return "Built in";
  const where = style.source ? shortenPath(style.source.path, homeDir) : "";
  if (style.label !== null) return where === "" ? style.label : `${style.label}: ${where}`;
  return where;
}

/** The styles a person can choose: the ones that load. */
function choosable(styles: readonly OutputStyleInfo[]): OutputStyleInfo[] {
  return styles.filter((style) => style.status === "loaded" || style.status === "partly-supported");
}

function StyleOption(props: { style: OutputStyleInfo; homeDir: string }) {
  const titleId = useId();
  const descriptionId = useId();
  const { style } = props;
  const description = [style.description, styleSource(style, props.homeDir)]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ");
  return (
    <RadioGroup.Item
      value={style.name}
      className={styles.option}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      <span className={styles.radio} aria-hidden="true" />
      <span className={styles.optionText}>
        <span id={titleId} className={styles.optionTitle}>
          {style.name === "default" ? "Default" : style.name}
        </span>
        <span id={descriptionId} className={styles.optionDescription}>
          {description}
        </span>
      </span>
    </RadioGroup.Item>
  );
}

export function OutputStylePicker(props: OutputStylePickerProps) {
  const { listOutputStyles, homeDir } = props;
  const ready = props.ready ?? true;
  const projectId = useId();
  const [projectDir, setProjectDir] = useState<string | null>(props.initialProject);
  const [listing, setListing] = useState<OutputStylesListing | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setListing(null);
    setProblem(null);
    if (!ready) return;
    void listOutputStyles(projectDir).then((answer) => {
      if (!current) return;
      if ("error" in answer) setProblem(answer.error);
      else setListing(answer);
    });
    return () => {
      current = false;
    };
  }, [listOutputStyles, projectDir, ready]);

  async function choose(name: string) {
    setSaved(null);
    setProblem(null);
    const answer = await props.selectOutputStyle(projectDir, name, projectDir ? "local" : "user");
    if ("error" in answer) {
      setProblem(answer.error);
      return;
    }
    setSaved(`Saved in ${shortenPath(answer.path, homeDir)}.`);
    const again = await listOutputStyles(projectDir);
    if ("error" in again) setProblem(again.error);
    else setListing(again);
  }

  const offered = listing ? choosable(listing.styles) : [];
  const selected = listing?.selected ?? null;
  const notOffered = listing
    ? listing.styles.filter((style) => !offered.includes(style) && !style.builtIn)
    : [];

  return (
    <div className={page.picker}>
      <div className={page.projectRow}>
        <label className={page.fieldLabel} htmlFor={projectId}>
          Project
        </label>
        <select
          id={projectId}
          className={page.select}
          value={projectDir ?? ""}
          onChange={(event) => {
            setSaved(null);
            setProjectDir(event.target.value === "" ? null : event.target.value);
          }}
        >
          {props.projects.map((project) => (
            <option key={project.dir} value={project.dir}>
              {project.name} ({shortenPath(project.dir, homeDir)})
            </option>
          ))}
          <option value="">No project: every project</option>
        </select>
      </div>

      {problem !== null && (
        <p className={page.problem} role="alert">
          {problem}
        </p>
      )}
      {listing === null && problem === null && (
        <p className={styles.note} aria-live="polite">
          Reading the output styles…
        </p>
      )}
      {listing !== null && (
        <RadioGroup.Root
          className={styles.options}
          value={selected?.name ?? "default"}
          aria-label="Output style"
          onValueChange={(name) => void choose(name)}
        >
          {offered.map((style) => (
            <StyleOption key={style.name} style={style} homeDir={homeDir} />
          ))}
        </RadioGroup.Root>
      )}
      {selected?.unknown && (
        <p className={styles.note}>
          The settings name “{selected.value}”, which no style has, so sessions use the default.
        </p>
      )}
      {notOffered.length > 0 && (
        <ul className={page.notOffered} aria-label="Styles not offered">
          {notOffered.map((style) => (
            <li key={style.source?.path ?? style.name}>
              {style.name} ({styleSource(style, homeDir)}):{" "}
              {style.status === "overridden"
                ? `another style of that name takes its place${style.overriddenBy ? ` (${shortenPath(style.overriddenBy, homeDir)})` : ""}.`
                : (style.notes[0] ?? "it cannot be read.")}
            </li>
          ))}
        </ul>
      )}
      <p className={styles.note} aria-live="polite">
        {saved !== null ? `${saved} ` : ""}
        {STYLE_TAKES_EFFECT}{" "}
        {projectDir === null
          ? "With no project, the choice is saved for every project in ~/.dawg/settings.json."
          : "The choice is saved for you in this project, in .dawg/settings.local.json."}
      </p>
    </div>
  );
}
