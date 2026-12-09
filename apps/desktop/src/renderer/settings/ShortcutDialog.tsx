/**
 * Settings → Shortcuts' dialog for one action's keys (round 8): records a new shortcut, shows
 * what it would clash with, and saves it into `~/.dawg/keybindings.json` once the person
 * chooses to.
 *
 * Recording. The shortcut field records while it has focus, from the moment the dialog opens:
 * the next key press (with its modifiers) is the shortcut, and a second one within the
 * documented wait (3 seconds) makes it a chord. Esc cancels the recording, and Tab is never
 * taken: it moves on, as everywhere. So Esc and Tab can be bound only by writing them in the
 * file. Each step is announced.
 *
 * It is a dialog, so the window's shortcuts and the keybindings files leave its keys alone
 * (dispatch.ts, `isInOverlay`), and a ⌘-key the field records is kept from the menus too.
 */
import { Dialog } from "radix-ui";
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  chordText,
  type EditContext,
  type KeybindingEdit,
  type KeybindingsState,
  type KeystrokeInfo,
} from "../../shared/keybindings.ts";
import { CHORD_TIMEOUT_MS, type Keymap, strokeShortcut } from "../app/commands/keymap.ts";
import {
  type ActionKey,
  actionKeys,
  type BindTarget,
  blocksSaving,
  COMMAND_NAME,
  type Conflict,
  changeEdits,
  commandTarget,
  keyConflicts,
  lossNote,
  recordKey,
  targetTitle,
} from "../app/commands/keymap-edit.ts";
import { isComposing, type Shortcut, shortcutKeys, spokenShortcut } from "../app/commands/keys.ts";
import { commandById } from "../app/commands/registry.ts";
import type { PlatformOs } from "../app/platform.tsx";
import { Button, Icon, Kbd } from "../ui/index.ts";
import ui from "../ui/ui.module.css";
import page from "./ShortcutsPage.module.css";

/** change: the new keys replace the action's; add: as well as them; command: a slash command. */
export type ShortcutDialogMode = "change" | "add" | "command";

export interface ShortcutDialogProps {
  mode: ShortcutDialogMode;
  /** The action; for a new slash command, null until it is named. */
  target: BindTarget | null;
  state: KeybindingsState;
  keymap: Keymap;
  os: PlatformOs;
  /** Slash commands to suggest for `command`. */
  slashCommands: readonly string[];
  /** How long a chord waits for its second key; the documented 3 s by default. */
  chordWaitMs?: number;
  /**
   * Saves the changes; answers why nothing was saved, or null when they were. `spoken` says the
   * new keys for the page's announcement.
   */
  onSave(edits: KeybindingEdit[], target: BindTarget, spoken: string): Promise<string | null>;
  onOpenFile?(): void;
  onClose(): void;
  /** Where focus goes when the dialog closes: the row's button. */
  returnFocus: HTMLElement | null;
}

function spokenChord(chord: readonly KeystrokeInfo[], os: PlatformOs): string {
  return chord
    .map((stroke) => {
      const shortcut = strokeShortcut(stroke, os);
      return shortcut ? spokenShortcut(shortcut, os) : chordText([stroke]);
    })
    .join(" then ");
}

/** Keycaps for keystrokes, read out as words. */
export function KeyCaps(props: { chord: readonly Shortcut[]; os: PlatformOs }) {
  return (
    <span className={page.alternative}>
      <span className="vh">
        {props.chord.map((stroke) => spokenShortcut(stroke, props.os)).join(" then ")}
      </span>
      {props.chord.map((stroke, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a chord never changes its keys, and may repeat one
        <span key={index} className={page.alternative} aria-hidden="true">
          {index > 0 && <span className={page.or}>then</span>}
          <span className={page.caps}>
            {shortcutKeys(stroke, props.os).map((cap, capIndex) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a combination never changes its keys
              <Kbd key={capIndex} className={page.cap}>
                {cap}
              </Kbd>
            ))}
          </span>
        </span>
      ))}
    </span>
  );
}

function shortcutsOf(chord: readonly KeystrokeInfo[], os: PlatformOs): Shortcut[] | null {
  const shortcuts = chord.map((stroke) => strokeShortcut(stroke, os));
  return shortcuts.every((stroke) => stroke !== null) ? (shortcuts as Shortcut[]) : null;
}

/** The action's keys now, in a sentence. */
function nowText(current: readonly ActionKey[], os: PlatformOs): string {
  if (current.length === 0) return "It has no shortcut now.";
  const keys = current.map((key) => {
    const spoken = key.chord.map((stroke) => spokenShortcut(stroke, os)).join(" then ");
    return key.context === "Chat" && key.from !== "default"
      ? `${spoken} in the message field`
      : spoken;
  });
  return `Now: ${keys.join(", or ")}.`;
}

export function ShortcutDialog(props: ShortcutDialogProps) {
  const { os, state, keymap, mode } = props;
  const wait = props.chordWaitMs ?? CHORD_TIMEOUT_MS;
  const titleId = useId();
  const hintId = useId();
  const nameId = useId();
  const listId = useId();
  const recorderRef = useRef<HTMLButtonElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const [name, setName] = useState(props.target?.name ?? "");
  const [context, setContext] = useState<EditContext>(() => {
    if (props.target?.command) return props.target.context;
    // A slash command's keys go where its first key is, or anywhere in the window.
    const first = props.target ? actionKeys(props.target, keymap, os)[0] : undefined;
    return first?.context ?? "Global";
  });
  const [chord, setChord] = useState<KeystrokeInfo[]>([]);
  const [draft, setDraft] = useState<KeystrokeInfo[]>([]);
  const [recording, setRecording] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Read by the key handler and the timer, which outlive a render.
  const live = useRef({
    recording: false,
    draft: [] as KeystrokeInfo[],
    before: [] as KeystrokeInfo[],
  });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** A key the field recorded: its key-up must not press the field (Space does on key-up). */
  const recorded = useRef(false);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const cleanName = name.trim().replace(/^\//, "");
  const forCommand = mode === "command" || props.target?.command === null;
  const given = props.target;
  const target = useMemo<BindTarget | null>(() => {
    if (!forCommand) return given;
    return COMMAND_NAME.test(cleanName) ? commandTarget(cleanName, context) : null;
  }, [forCommand, given, cleanName, context]);
  const current = useMemo(
    () => (target ? actionKeys(target, keymap, os) : []),
    [target, keymap, os],
  );
  const conflicts = useMemo(
    () =>
      target && chord.length > 0 && !recording
        ? keyConflicts({
            target,
            chord,
            context,
            keymap,
            state,
            os,
            titleOf: (id) => commandById(id)?.title,
          })
        : [],
    [target, chord, context, keymap, state, os, recording],
  );
  const edits =
    target && chord.length > 0
      ? changeEdits(target, current, chordText(chord), context, mode === "add", state)
      : [];
  // Round 8 (review): a key the action loses that the person may count on (Esc for Stop).
  const loss = target && chord.length > 0 && !recording ? lossNote(target, edits) : null;
  const notes: Conflict[] =
    loss === null ? conflicts : [...conflicts, { kind: "loses", message: loss }];
  const already = target !== null && chord.length > 0 && edits.length === 0;
  const blocked = blocksSaving(notes);
  const canSave = !recording && !saving && edits.length > 0 && !blocked;

  function stopTimer() {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }

  function start() {
    if (live.current.recording) return;
    live.current = { recording: true, draft: [], before: chord };
    setRecording(true);
    setDraft([]);
    setError(null);
    setAnnouncement("Recording. Press the new shortcut.");
  }

  function commit(keys: KeystrokeInfo[]) {
    stopTimer();
    live.current = { recording: false, draft: [], before: keys };
    setRecording(false);
    setDraft([]);
    setChord(keys);
    setAnnouncement(`Recorded ${spokenChord(keys, os)}.`);
  }

  function cancel(say: boolean) {
    stopTimer();
    const before = live.current.before;
    live.current = { recording: false, draft: [], before };
    setRecording(false);
    setDraft([]);
    setChord(before);
    if (say) setAnnouncement("Recording cancelled.");
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (!live.current.recording || isComposing(event.nativeEvent)) return;
    // Tab is never taken: it moves on, and the recording ends with what it has.
    if (event.key === "Tab") return;
    event.preventDefault();
    event.stopPropagation();
    recorded.current = true;
    if (event.key === "Escape") {
      cancel(true);
      return;
    }
    const pressed = recordKey(event, os);
    if (pressed.kind === "wait") return;
    if (pressed.kind === "unknown") {
      setAnnouncement(pressed.message);
      return;
    }
    const keys = [...live.current.draft, pressed.stroke];
    if (keys.length >= 2) {
      commit(keys);
      return;
    }
    live.current = { ...live.current, draft: keys };
    setDraft(keys);
    setAnnouncement(
      `${spokenChord(keys, os)}. Press a second key within ${Math.round(wait / 1000)} seconds for a chord.`,
    );
    stopTimer();
    timer.current = setTimeout(() => commit(live.current.draft), wait);
  }

  function onKeyUp(event: KeyboardEvent<HTMLButtonElement>) {
    if (!recorded.current) return;
    recorded.current = false;
    event.preventDefault();
  }

  function onBlur() {
    if (!live.current.recording) return;
    if (live.current.draft.length > 0) commit(live.current.draft);
    else cancel(false);
  }

  async function save() {
    if (!target || !canSave) return;
    setSaving(true);
    setError(null);
    try {
      const failure = await props.onSave(edits, target, spokenChord(chord, os));
      if (failure === null) {
        props.onClose();
        return;
      }
      setError(failure);
    } catch (thrown) {
      setError(thrown instanceof Error ? thrown.message : String(thrown));
    } finally {
      setSaving(false);
    }
  }

  const draftShortcuts = shortcutsOf(recording ? draft : chord, os);
  const shownKeys = recording ? draft : chord;
  const recorderLabel = recording
    ? draft.length === 0
      ? "New shortcut: recording, press the keys"
      : `New shortcut: ${spokenChord(draft, os)}, then`
    : chord.length > 0
      ? `New shortcut: ${spokenChord(chord, os)}`
      : "New shortcut: none. Press Return to record";
  const heading =
    mode === "command" && props.target === null
      ? "Add a shortcut for a slash command"
      : `${mode === "add" ? "Add a shortcut for" : "Change the shortcut for"} ${
          props.target ? targetTitle(props.target) : "a slash command"
        }`;

  return (
    <Dialog.Root open onOpenChange={(open) => !open && props.onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className={ui.dialogOverlay} />
        <Dialog.Content
          className={`${ui.dialog} ${page.editor}`}
          aria-describedby={hintId}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (mode === "command" && props.target === null ? nameRef : recorderRef).current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            props.returnFocus?.focus();
          }}
          // Esc while recording only stops the recording; the dialog stays.
          onEscapeKeyDown={(event) => {
            if (live.current.recording) event.preventDefault();
          }}
        >
          <Dialog.Title className={ui.dialogTitle}>{heading}</Dialog.Title>
          <p className={page.now}>
            {target ? nowText(current, os) : "Name the command, then record its shortcut."}
          </p>

          {forCommand && (
            <>
              {props.target === null && (
                <div className={page.field}>
                  <label htmlFor={nameId} className={page.fieldLabel}>
                    Slash command
                  </label>
                  <input
                    ref={nameRef}
                    id={nameId}
                    className={page.textInput}
                    type="text"
                    list={listId}
                    placeholder="compact"
                    autoComplete="off"
                    spellCheck={false}
                    value={name}
                    aria-invalid={name !== "" && target === null}
                    onChange={(event) => setName(event.target.value)}
                  />
                  <datalist id={listId}>
                    {props.slashCommands.map((command) => (
                      <option key={command} value={command} />
                    ))}
                  </datalist>
                </div>
              )}
              <fieldset className={page.where}>
                <legend className={page.fieldLabel}>Where it works</legend>
                {(
                  [
                    ["Global", "Anywhere in the window"],
                    ["Chat", "In the message field"],
                  ] as const
                ).map(([value, label]) => (
                  <label key={value} className={page.choice}>
                    <input
                      type="radio"
                      name={`${titleId}-where`}
                      value={value}
                      checked={context === value}
                      onChange={() => setContext(value)}
                    />
                    {label}
                  </label>
                ))}
              </fieldset>
            </>
          )}

          <div className={page.field}>
            <span className={page.fieldLabel} aria-hidden="true">
              New shortcut
            </span>
            <button
              ref={recorderRef}
              type="button"
              className={page.recorder}
              data-recording={recording ? "true" : undefined}
              aria-label={recorderLabel}
              aria-describedby={hintId}
              onFocus={start}
              onClick={start}
              onBlur={onBlur}
              onKeyDown={onKeyDown}
              onKeyUp={onKeyUp}
            >
              {shownKeys.length === 0 ? (
                <span className={page.placeholder}>
                  {recording ? "Press the new shortcut…" : "Record a shortcut"}
                </span>
              ) : draftShortcuts ? (
                <>
                  <KeyCaps chord={draftShortcuts} os={os} />
                  {recording && <span className={page.or}>then…</span>}
                </>
              ) : (
                <code>{chordText(shownKeys)}</code>
              )}
            </button>
          </div>
          <p id={hintId} className={page.hint}>
            Press the keys, and a second key within {Math.round(wait / 1000)} seconds for a chord.
            Esc cancels and Tab moves on, so those two can be bound only in the file.
          </p>
          <p className="vh" role="status">
            {announcement}
          </p>

          {already && <p className={page.hint}>That is already one of its shortcuts.</p>}
          {notes.length > 0 && (
            <section className={page.conflicts} aria-labelledby={`${titleId}-conflicts`}>
              <h3 id={`${titleId}-conflicts`} className={page.h3}>
                {blocked ? "This key cannot be bound" : "Before you save"}
              </h3>
              <ul className={page.problems}>
                {notes.map((conflict) => (
                  <li key={conflict.message} data-kind={conflict.kind}>
                    {conflict.message}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {error !== null && (
            <div className={page.error} role="alert">
              <Icon name="alert" size={14} />
              <span>{error}</span>
              {props.onOpenFile && (
                <Button size="sm" onClick={props.onOpenFile}>
                  Open keybindings file
                </Button>
              )}
            </div>
          )}

          <div className={ui.dialogActions}>
            <Dialog.Close asChild>
              <Button>Cancel</Button>
            </Dialog.Close>
            <Button variant="primary" disabled={!canSave} onClick={() => void save()}>
              {notes.length > 0 && !blocked ? "Save anyway" : "Save"}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
