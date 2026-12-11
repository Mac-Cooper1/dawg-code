/**
 * Round 8: saving a workflow run's script as a saved workflow (`workflow.save`), so it runs again
 * as `/<name>`. The person names it and picks where it goes: the project's `.dawg/workflows`
 * (the default) or their own `~/.dawg/workflows`, for every project. dawg never writes it under
 * `.claude/`. A file of that name already there is never replaced without asking: the dialog asks
 * first, with Back focused, so Enter and Esc leave the file as it is.
 *
 * Its content mounts when it opens, so each opening starts from the run's own name.
 */
import {
  type MethodResult,
  visibleText,
  type WorkflowRun,
  type WorkflowSaveLocation,
} from "@dawg/protocol";
import { Dialog } from "radix-ui";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { shortenPath } from "../../lib/format.ts";
import { useAppStore } from "../../state/store.ts";
import { Button, Spinner } from "../../ui/index.ts";
import styles from "./SaveWorkflowDialog.module.css";
import { saveNameProblem, suggestedSaveName } from "./workflows.ts";

export interface SaveWorkflowOptions {
  name: string;
  location: WorkflowSaveLocation;
  overwrite?: boolean;
}

export type SaveWorkflowResult = MethodResult<"workflow.save"> | null;

export interface SaveWorkflowDialogProps {
  run: WorkflowRun;
  open: boolean;
  onOpenChange(open: boolean): void;
  /** Sends `workflow.save`; null when the request failed (a notice says why). */
  onSave(options: SaveWorkflowOptions): Promise<SaveWorkflowResult>;
  /**
   * Where focus goes once it has closed: the button that opened it. The dialog has no Radix
   * trigger of its own, so without this focus would be left on the page.
   */
  returnFocus(): void;
}

type Phase =
  | { kind: "form"; error: string | null }
  | { kind: "saving" }
  | { kind: "replace"; name: string; path: string | null; replacing: boolean };

const LOCATIONS: readonly { value: WorkflowSaveLocation; title: string; hint: string }[] = [
  {
    value: "project",
    title: "This project",
    hint: "In the project’s .dawg/workflows, for everyone who works on it.",
  },
  {
    value: "user",
    title: "All your projects",
    hint: "In ~/.dawg/workflows, for you alone.",
  },
];

function SaveForm({
  run,
  onDone,
  onSave,
}: {
  run: WorkflowRun;
  onDone(): void;
  onSave(options: SaveWorkflowOptions): Promise<SaveWorkflowResult>;
}) {
  const [name, setName] = useState(() => suggestedSaveName(run));
  const [location, setLocation] = useState<WorkflowSaveLocation>("project");
  const [touched, setTouched] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "form", error: null });
  const homeDir = useAppStore((state) => state.homeDir);
  const nameId = useId();
  const hintId = useId();
  const legendId = useId();
  const textId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );

  const trimmed = name.trim();
  const problem = saveNameProblem(trimmed);
  const shownProblem = touched ? problem : null;

  // The question takes focus on its safe answer; going back, or a refusal, returns it to the
  // name (it was disabled while saving, which loses focus).
  const step = phase.kind;
  useEffect(() => {
    if (step === "replace") backRef.current?.focus();
    else if (step === "form") inputRef.current?.focus();
  }, [step]);

  const save = async (overwrite: boolean) => {
    const result = await onSave({ name: trimmed, location, ...(overwrite ? { overwrite } : {}) });
    if (!live.current) return;
    if (result === null || result.saved) {
      onDone();
      return;
    }
    if (result.exists) {
      setPhase({
        kind: "replace",
        name: result.name ?? trimmed,
        path: result.path,
        replacing: false,
      });
      return;
    }
    setPhase({ kind: "form", error: result.reason ?? "The workflow could not be saved." });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (problem !== null || phase.kind !== "form") return;
    setPhase({ kind: "saving" });
    void save(false);
  };

  if (phase.kind === "replace") {
    return (
      <>
        <Dialog.Title className={styles.title}>
          Replace the saved workflow “{phase.name}”?
        </Dialog.Title>
        <Dialog.Description asChild>
          <div id={textId} className={styles.text}>
            <p>
              {phase.path === null ? (
                "A saved workflow of that name is already there."
              ) : (
                <>
                  A saved workflow is already at{" "}
                  <code className={styles.path}>{shortenPath(phase.path, homeDir)}</code>.
                </>
              )}{" "}
              Replacing it writes this run’s script over that file.
            </p>
          </div>
        </Dialog.Description>
        <div className={styles.actions}>
          <Button
            ref={backRef}
            disabled={phase.replacing}
            onClick={() => setPhase({ kind: "form", error: null })}
          >
            Back
          </Button>
          <Button
            variant="destructive"
            disabled={phase.replacing}
            onClick={() => {
              setPhase({ ...phase, replacing: true });
              void save(true);
            }}
          >
            {phase.replacing ? (
              <>
                <Spinner size={12} />
                Replacing…
              </>
            ) : (
              "Replace"
            )}
          </Button>
        </div>
      </>
    );
  }

  const saving = phase.kind === "saving";
  return (
    <>
      <Dialog.Title className={styles.title}>
        Save the workflow “{visibleText(run.name)}”
      </Dialog.Title>
      <Dialog.Description asChild>
        <div id={textId} className={styles.text}>
          <p>
            Its script becomes a saved workflow you can run again by name. The file is yours from
            then on: dawg does not change it.
          </p>
        </div>
      </Dialog.Description>
      <form className={styles.form} onSubmit={submit} noValidate>
        <div className={styles.field}>
          <label className={styles.label} htmlFor={nameId}>
            Name
          </label>
          <input
            ref={inputRef}
            id={nameId}
            className={styles.input}
            value={name}
            disabled={saving}
            spellCheck={false}
            autoComplete="off"
            maxLength={64}
            aria-invalid={shownProblem !== null}
            aria-describedby={hintId}
            onChange={(event) => setName(event.target.value)}
            onBlur={() => setTouched(true)}
          />
          <p id={hintId} className={styles.hint}>
            {shownProblem !== null ? (
              <span className={styles.problem}>{shownProblem}</span>
            ) : (
              <>
                Runs as <code>/{trimmed === "" ? "…" : trimmed.toLowerCase()}</code>
              </>
            )}
          </p>
        </div>
        <fieldset className={styles.choices} aria-labelledby={legendId} disabled={saving}>
          <legend id={legendId} className={styles.label}>
            Save to
          </legend>
          {LOCATIONS.map((choice) => (
            <label key={choice.value} className={styles.choice}>
              <input
                type="radio"
                name="location"
                value={choice.value}
                checked={location === choice.value}
                onChange={() => setLocation(choice.value)}
              />
              <span className={styles.choiceText}>
                <span className={styles.choiceTitle}>{choice.title}</span>
                <span className={styles.choiceHint}>{choice.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {phase.kind === "form" && phase.error !== null && (
          <p className={styles.error} role="alert">
            {phase.error}
          </p>
        )}
        <div className={styles.actions}>
          <Dialog.Close asChild>
            <Button disabled={saving}>Cancel</Button>
          </Dialog.Close>
          <Button type="submit" variant="primary" disabled={saving} kbd="⏎">
            {saving ? (
              <>
                <Spinner size={12} />
                Saving…
              </>
            ) : (
              "Save"
            )}
          </Button>
        </div>
      </form>
    </>
  );
}

/** The dialog Save on a workflow run opens. */
export function SaveWorkflowDialog({
  run,
  open,
  onOpenChange,
  onSave,
  returnFocus,
}: SaveWorkflowDialogProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          className={styles.dialog}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            returnFocus();
          }}
        >
          <SaveForm run={run} onDone={() => onOpenChange(false)} onSave={onSave} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
