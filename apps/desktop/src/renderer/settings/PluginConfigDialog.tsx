/**
 * Round 9: the values a plugin asks for (its manifest's `userConfig`, and a bundled MCP server's
 * `user_config`), in a dialog: opened when turning on a plugin that still needs some, after
 * installing one, and from "Values…" on its row to change them later.
 *
 * Each value gets a field that fits it: text, a number with its bounds, a checkbox, a list of
 * choices, several lines for a list. A sensitive one is a password field that is never filled
 * in: dawg keeps it in the Keychain and never sends it back, so the field says whether one is
 * saved, and leaving it empty keeps it. Nothing is saved until "Save"; the engine checks every
 * value and says what is wrong.
 */
import type {
  PluginConfig,
  PluginConfigGroup,
  PluginConfigOption,
  PluginConfigValue,
} from "@dawg/protocol";
import { Dialog } from "radix-ui";
import { type FormEvent, type ReactNode, useId, useMemo, useState } from "react";
import { Button, Spinner } from "../ui/index.ts";
import styles from "./PluginConfigDialog.module.css";

/** One group's change, as `plugins.configure` takes it. */
export interface PluginConfigChange {
  server?: string;
  values: Record<string, PluginConfigValue>;
  clear?: string[];
}

export interface PluginConfigDialogProps {
  config: PluginConfig;
  /** Why it opened: to turn the plugin on, after installing it, or to change values. */
  purpose: "enable" | "install" | "change";
  /** Saves the changes, in order; answers a sentence when the engine refused one. */
  onSave(changes: PluginConfigChange[]): Promise<string | null>;
  onClose(): void;
}

type Fields = Record<string, string | boolean>;

/** A field's name: `key`, or `server.key` for a bundle's. */
function fieldKey(group: PluginConfigGroup, option: PluginConfigOption): string {
  return group.server === null ? option.key : `${group.server}.${option.key}`;
}

/** What a field starts with: the saved value, else the default; empty for a sensitive one. */
export function startingValue(option: PluginConfigOption): string | boolean {
  const value = option.sensitive ? null : (option.value ?? option.default);
  if (option.type === "boolean") return value === true;
  if (value === null) return "";
  if (Array.isArray(value)) return value.join("\n");
  return String(value);
}

/**
 * The changes from `start` to `fields`, per group: an edited field is set, an emptied optional one
 * goes back to its default, an empty sensitive one keeps what is saved. Also the required values
 * still missing, by title.
 */
export function changesOf(
  config: PluginConfig,
  start: Fields,
  fields: Fields,
): { changes: PluginConfigChange[]; missing: string[] } {
  const changes: PluginConfigChange[] = [];
  const missing: string[] = [];
  for (const group of config.groups) {
    const values: Record<string, PluginConfigValue> = {};
    const clear: string[] = [];
    for (const option of group.options) {
      const key = fieldKey(group, option);
      const now = fields[key] ?? "";
      const was = start[key] ?? "";
      const empty = typeof now === "string" && now.trim() === "";
      if (option.sensitive) {
        if (!empty) values[option.key] = now as string;
        else if (option.required && !option.set) missing.push(option.title);
        continue;
      }
      if (empty) {
        // A required value with no default cannot be emptied; an optional one goes back to its
        // default.
        if (option.required && option.default === null) missing.push(option.title);
        else if (option.set) clear.push(option.key);
        continue;
      }
      // Unchanged: saved already, or the default, which applies without being saved.
      if (now === was) continue;
      if (option.type === "boolean") values[option.key] = now === true;
      else if (option.multiple)
        values[option.key] = String(now)
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "");
      else values[option.key] = String(now);
    }
    if (Object.keys(values).length > 0 || clear.length > 0) {
      changes.push({
        ...(group.server === null ? {} : { server: group.server }),
        values,
        ...(clear.length === 0 ? {} : { clear }),
      });
    }
  }
  return { changes, missing };
}

const LEADS: Record<PluginConfigDialogProps["purpose"], string> = {
  enable: "It needs these values before it runs. It turns on once they are saved.",
  install: "It needs these values before it runs. Until they are saved, none of its parts run.",
  change:
    "Sessions opened from now on use what you save here; /reload-plugins brings it into an open one.",
};

export function PluginConfigDialog(props: PluginConfigDialogProps) {
  const { config } = props;
  const descriptionId = useId();
  const start = useMemo(() => {
    const out: Fields = {};
    for (const group of config.groups) {
      for (const option of group.options) out[fieldKey(group, option)] = startingValue(option);
    }
    return out;
  }, [config]);
  const [fields, setFields] = useState<Fields>(start);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const { changes, missing } = changesOf(config, start, fields);
    if (missing.length > 0) {
      setProblem(
        `Fill in ${missing.join(", ")}: ${config.name} needs ${missing.length === 1 ? "it" : "them"}.`,
      );
      return;
    }
    if (changes.length === 0) {
      props.onClose();
      return;
    }
    setBusy(true);
    setProblem(null);
    const error = await props.onSave(changes);
    setBusy(false);
    if (error !== null) setProblem(error);
  };

  const title =
    props.purpose === "change" ? `Values for ${config.name}` : `${config.name} needs values`;
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) props.onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content className={styles.dialog} aria-describedby={descriptionId}>
          <Dialog.Title className={styles.title}>{title}</Dialog.Title>
          <p id={descriptionId} className={styles.lead}>
            {LEADS[props.purpose]} Sensitive values are kept in the Keychain; the rest in dawg’s
            data folder, never in the project.
          </p>
          <form className={styles.form} onSubmit={(event) => void save(event)}>
            <div className={styles.body}>
              {config.groups.map((group) => (
                <fieldset key={group.server ?? ""} className={styles.group}>
                  {config.groups.length > 1 && (
                    <legend className={styles.groupTitle}>
                      {group.server === null ? `${config.name} itself` : group.title}
                    </legend>
                  )}
                  {group.options.map((option) => {
                    const key = fieldKey(group, option);
                    return (
                      <Field
                        key={key}
                        option={option}
                        value={fields[key] ?? ""}
                        disabled={busy}
                        onChange={(value) => setFields((current) => ({ ...current, [key]: value }))}
                      />
                    );
                  })}
                </fieldset>
              ))}
            </div>
            {problem !== null && (
              <p className={styles.error} role="alert">
                {problem}
              </p>
            )}
            <div className={styles.actions}>
              <Dialog.Close asChild>
                <Button disabled={busy}>Cancel</Button>
              </Dialog.Close>
              <Button type="submit" variant="primary" disabled={busy}>
                {busy ? (
                  <>
                    <Spinner size={12} />
                    Saving…
                  </>
                ) : props.purpose === "enable" ? (
                  "Save and turn on"
                ) : (
                  "Save"
                )}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Field(props: {
  option: PluginConfigOption;
  value: string | boolean;
  disabled: boolean;
  onChange(value: string | boolean): void;
}) {
  const { option } = props;
  const id = useId();
  const hintId = useId();
  const hints: string[] = [];
  if (option.description !== "") hints.push(option.description);
  if (option.type === "directory") hints.push("A folder’s path.");
  if (option.type === "file") hints.push("A file’s path.");
  if (option.multiple) hints.push("One per line.");
  if (option.min !== null || option.max !== null) {
    hints.push(
      option.min !== null && option.max !== null
        ? `From ${option.min} to ${option.max}.`
        : option.min !== null
          ? `At least ${option.min}.`
          : `At most ${option.max}.`,
    );
  }
  if (option.sensitive) {
    hints.push(
      option.set
        ? "A value is saved. Leave this empty to keep it, or type a new one."
        : "Kept in the Keychain, and never shown again.",
    );
  }
  const label = (
    <span className={styles.labelText}>
      {option.title}
      {option.required ? (
        <span className={styles.required}> (required)</span>
      ) : (
        <span className={styles.optional}> (optional)</span>
      )}
    </span>
  );
  const hint =
    hints.length === 0 ? null : (
      <span id={hintId} className={styles.hint}>
        {hints.join(" ")}
      </span>
    );
  const described = hints.length === 0 ? {} : { "aria-describedby": hintId };

  if (option.type === "boolean") {
    return (
      <div className={styles.checkRow}>
        <input
          id={id}
          type="checkbox"
          className={styles.checkbox}
          checked={props.value === true}
          disabled={props.disabled}
          onChange={(event) => props.onChange(event.target.checked)}
          {...described}
        />
        <label htmlFor={id} className={styles.checkLabel}>
          {label}
          {hint}
        </label>
      </div>
    );
  }

  let input: ReactNode;
  const text = typeof props.value === "string" ? props.value : "";
  if (option.choices !== null && !option.multiple) {
    input = (
      <select
        id={id}
        className={styles.input}
        value={text}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.value)}
        {...described}
      >
        {(!option.required || text === "") && (
          <option value="">{option.required ? "Choose one" : "None"}</option>
        )}
        {option.choices.map((choice) => (
          <option key={choice} value={choice}>
            {choice}
          </option>
        ))}
      </select>
    );
  } else if (option.multiple) {
    input = (
      <textarea
        id={id}
        className={styles.textarea}
        rows={3}
        value={text}
        disabled={props.disabled}
        spellCheck={false}
        onChange={(event) => props.onChange(event.target.value)}
        {...described}
      />
    );
  } else {
    input = (
      <input
        id={id}
        className={styles.input}
        type={option.sensitive ? "password" : option.type === "number" ? "number" : "text"}
        value={text}
        disabled={props.disabled}
        autoComplete="off"
        spellCheck={false}
        {...(option.min === null ? {} : { min: option.min })}
        {...(option.max === null ? {} : { max: option.max })}
        {...(option.sensitive && option.set ? { placeholder: "Saved" } : {})}
        onChange={(event) => props.onChange(event.target.value)}
        {...described}
      />
    );
  }
  return (
    <div className={styles.field}>
      <label htmlFor={id} className={styles.label}>
        {label}
      </label>
      {input}
      {hint}
    </div>
  );
}
