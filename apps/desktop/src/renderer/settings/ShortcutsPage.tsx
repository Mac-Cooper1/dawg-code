/**
 * Settings → Shortcuts: the whole keymap, read from the action registry, under the same headings
 * as the command palette. A filter narrows it by action, key or place.
 *
 * Round 5: shortcuts change in `~/.dawg/keybindings.json` (Claude Code's `~/.claude/keybindings.json`
 * is read too; dawg's file wins key by key). Given the files' state, the page shows each action's
 * keys after them, every binding in the files with where it comes from and what it does here, the
 * ones the app does not apply and why, the problems, and the Claude Code bindings dawg's file
 * replaces; and a button opens dawg's file.
 *
 * Round 8: the page changes bindings too. Each action that runs something has a menu to change
 * its shortcut (recorded in a dialog, ShortcutDialog.tsx), add another, remove them, or reset
 * them to the defaults; slash commands get keys of their own. Every change is written into
 * dawg's file (app/commands/keymap-edit.ts says how), and what it would clash with is shown
 * before it is saved. A dawg file the page cannot change (it does not parse, or it is a link out
 * of `~/.dawg`) is said so, with a button to open it instead.
 */
import { DropdownMenu } from "radix-ui";
import { useId, useMemo, useRef, useState } from "react";
import type {
  AppKeybinding,
  KeybindingEdit,
  KeybindingsState,
  KeybindingsWriteResult,
} from "../../shared/keybindings.ts";
import {
  chordBindings,
  effectiveKeys,
  type Keymap,
  strokeShortcut,
} from "../app/commands/keymap.ts";
import {
  type ActionKey,
  actionKeys,
  actionTarget,
  type BindTarget,
  canBind,
  commandTarget,
  removeEdits,
  removeWarning,
  resetEdits,
  targetTitle,
} from "../app/commands/keymap-edit.ts";
import { keymapFor } from "../app/commands/keymap-state.ts";
import {
  formatShortcut,
  type Shortcut,
  shortcutKeys,
  spokenShortcut,
} from "../app/commands/keys.ts";
import { COMMANDS, commandById } from "../app/commands/registry.ts";
import { SHORTCUTS } from "../app/commands/shortcuts.ts";
import {
  COMMAND_GROUPS,
  type Command,
  type CommandGroup,
  SCOPE_LABELS,
} from "../app/commands/types.ts";
import menu from "../app/menu.module.css";
import { type PlatformOs, usePlatformOs } from "../app/platform.tsx";
import { shortenPath } from "../lib/format.ts";
import { Button, ConfirmDialog, Icon, IconButton, Kbd } from "../ui/index.ts";
import styles from "./Settings.module.css";
import { ShortcutDialog, type ShortcutDialogMode } from "./ShortcutDialog.tsx";
import page from "./ShortcutsPage.module.css";

interface KeymapGroup {
  name: CommandGroup;
  commands: Command[];
}

/** An action's keys on this page: after the keybindings files when they are known. */
function keysOf(command: Command, bindings: Keymap | null): readonly Shortcut[] {
  return bindings ? effectiveKeys(command, bindings) : (command.shortcut?.keys ?? []);
}

/** True when a keybindings file gives the action keys (it may have none of its own). */
function hasBoundKeys(command: Command, bindings: Keymap | null): boolean {
  return (
    bindings?.entries.some(
      (entry) => entry.target.kind === "action" && entry.target.id === command.id,
    ) ?? false
  );
}

export interface KeymapOptions {
  /** Round 8: list every action that runs something, keys or none. */
  all?: boolean;
  /** Round 8: actions listed whatever the filter and `all` say (one just changed keeps its row). */
  keep?: ReadonlySet<string>;
}

/**
 * Every action with a shortcut, by group, keeping those that match each word of `filter`. With
 * the keybindings files' keymap, an action's keys are the ones it has after them.
 */
export function keymap(
  filter: string,
  os: PlatformOs,
  bindings: Keymap | null = null,
  options: KeymapOptions = {},
): KeymapGroup[] {
  const words = filter.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = (command: Command) => {
    if (words.length === 0) return true;
    const shortcut = command.shortcut;
    const text = [
      command.title,
      command.group,
      shortcut ? (SCOPE_LABELS[shortcut.scope] ?? "") : "",
      ...(bindings
        ? actionKeys(actionTarget(command), bindings, os).map((key) => key.chord)
        : keysOf(command, bindings).map((key) => [key])
      ).flatMap((chord) => [
        chord.map((key) => formatShortcut(key, os)).join(" "),
        chord.map((key) => spokenShortcut(key, os)).join(" "),
      ]),
    ]
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  };
  const listed = (command: Command) =>
    options.keep?.has(command.id) === true ||
    ((command.shortcut !== undefined ||
      hasBoundKeys(command, bindings) ||
      (options.all === true && canBind(command))) &&
      matches(command));
  return COMMAND_GROUPS.map((name) => ({
    name,
    commands: COMMANDS.filter((command) => command.group === name && listed(command)),
  })).filter((group) => group.commands.length > 0);
}

/** One key combination as keycaps, read out as words ("Shift Command Right Bracket"). */
function Combo({ shortcut, os }: { shortcut: Shortcut; os: PlatformOs }) {
  return (
    <span className={page.combo}>
      <span className="vh">{spokenShortcut(shortcut, os)}</span>
      <span className={page.caps} aria-hidden="true">
        {shortcutKeys(shortcut, os).map((cap, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a combination never changes its keys
          <Kbd key={index} className={page.cap}>
            {cap}
          </Kbd>
        ))}
      </span>
    </span>
  );
}

function Keys({ keys, os }: { keys: readonly Shortcut[]; os: PlatformOs }) {
  return (
    <span className={page.keys}>
      {keys.map((shortcut, index) => (
        <span key={formatShortcut(shortcut, os)} className={page.alternative}>
          {index > 0 && <span className={page.or}>or</span>}
          <Combo shortcut={shortcut} os={os} />
        </span>
      ))}
    </span>
  );
}

/** A chord's keystrokes, one after another. */
function Chord({ chord, os }: { chord: readonly Shortcut[]; os: PlatformOs }) {
  return (
    <span className={page.alternative}>
      {chord.map((shortcut, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a chord never changes its keys, and may repeat one
        <span key={index} className={page.alternative}>
          {index > 0 && <span className={page.or}>then</span>}
          <Combo shortcut={shortcut} os={os} />
        </span>
      ))}
    </span>
  );
}

/** Round 8: an action's keys as the editor sees them, each said where it works when not anywhere. */
function ActionKeysView({ keys, os }: { keys: readonly ActionKey[]; os: PlatformOs }) {
  if (keys.length === 0) return <span className={page.or}>No keys</span>;
  return (
    <span className={page.keys}>
      {keys.map((key, index) => (
        <span key={`${key.context}:${key.keys}`} className={page.alternative}>
          {index > 0 && <span className={page.or}>or</span>}
          <Chord chord={key.chord} os={os} />
          {key.context === "Chat" && key.from !== "default" && (
            <span className={page.or}>in the message field</span>
          )}
        </span>
      ))}
    </span>
  );
}

/** What the edit menu of one action offers. */
interface RowEditing {
  target: BindTarget;
  keys: readonly ActionKey[];
  canReset: boolean;
  /** Round 8 (review): asked before Remove leaves it with no keys; null when it just removes. */
  removeWarning: string | null;
  open(mode: Exclude<ShortcutDialogMode, "command">, trigger: HTMLElement | null): void;
  remove(trigger: HTMLElement | null): void;
  reset(): void;
}

/** The menu beside an action's keys: change, add, remove, reset. */
function EditMenu({ editing, title }: { editing: RowEditing; title: string }) {
  const trigger = useRef<HTMLButtonElement>(null);
  /** A dialog opens from the menu: focus goes into it, not back to this button. */
  const toDialog = useRef(false);
  const removable = editing.keys.some((key) => !key.fixed);
  const items: { id: string; label: string; run(): void }[] = [
    {
      id: "change",
      label: removable ? "Change shortcut…" : "Add a shortcut…",
      run: () => {
        toDialog.current = true;
        editing.open("change", trigger.current);
      },
    },
    ...(removable
      ? [
          {
            id: "add",
            label: "Add another shortcut…",
            run: () => {
              toDialog.current = true;
              editing.open("add", trigger.current);
            },
          },
          {
            id: "remove",
            label:
              editing.keys.filter((key) => !key.fixed).length > 1
                ? "Remove shortcuts"
                : "Remove shortcut",
            run: () => {
              // A question first when it would leave no keys: focus goes into it.
              toDialog.current = editing.removeWarning !== null;
              editing.remove(trigger.current);
            },
          },
        ]
      : []),
    ...(editing.canReset ? [{ id: "reset", label: "Reset to default", run: editing.reset }] : []),
  ];
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <IconButton ref={trigger} icon="more" size="sm" label={`Edit the shortcut for ${title}`} />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className={`${menu.content} ${menu.narrow}`}
          align="end"
          sideOffset={4}
          onCloseAutoFocus={(event) => {
            if (toDialog.current) event.preventDefault();
            toDialog.current = false;
          }}
        >
          {items.map((item) => (
            <DropdownMenu.Item key={item.id} className={menu.item} onSelect={item.run}>
              {item.label}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function Group({
  group,
  os,
  bindings,
  editingFor,
}: {
  group: KeymapGroup;
  os: PlatformOs;
  bindings: Keymap | null;
  editingFor: ((command: Command) => RowEditing | null) | null;
}) {
  const headingId = useId();
  return (
    <section className={page.group} aria-labelledby={headingId}>
      <h2 id={headingId} className={styles.h2}>
        {group.name}
      </h2>
      <table className={page.table} aria-labelledby={headingId}>
        <thead className="vh">
          <tr>
            <th scope="col">Action</th>
            <th scope="col">Keys</th>
            {editingFor && <th scope="col">Edit</th>}
          </tr>
        </thead>
        <tbody>
          {group.commands.map((command) => {
            const shortcut = command.shortcut;
            const where = shortcut ? SCOPE_LABELS[shortcut.scope] : null;
            const editing = editingFor?.(command) ?? null;
            const keys = keysOf(command, bindings);
            const chords = bindings ? chordBindings(command, bindings) : [];
            return (
              <tr key={command.id} className={page.row}>
                <th scope="row" className={page.action}>
                  <span className={page.title}>{command.title}</span>
                  {where && <span className={page.where}>{where}</span>}
                </th>
                <td className={page.keysCell}>
                  {editing ? (
                    <ActionKeysView keys={editing.keys} os={os} />
                  ) : keys.length === 0 && chords.length === 0 ? (
                    <span className={page.or}>No keys</span>
                  ) : (
                    <span className={page.keys}>
                      {keys.length > 0 && <Keys keys={keys} os={os} />}
                      {chords.map((entry, index) => (
                        <span key={entry.binding.keys} className={page.alternative}>
                          {(index > 0 || keys.length > 0) && <span className={page.or}>or</span>}
                          <Chord chord={entry.chord} os={os} />
                        </span>
                      ))}
                    </span>
                  )}
                </td>
                {editingFor && (
                  <td className={page.editCell}>
                    {editing && <EditMenu editing={editing} title={command.title} />}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

/** Round 8: the slash commands the files give keys to, each with its menu, and a button to add one. */
function SlashCommands(props: {
  names: readonly string[];
  os: PlatformOs;
  editingFor: (name: string) => RowEditing;
  onAdd(trigger: HTMLElement | null): void;
}) {
  const headingId = useId();
  const add = useRef<HTMLButtonElement>(null);
  return (
    <section className={page.group} aria-labelledby={headingId}>
      <h2 id={headingId} className={styles.h2}>
        Slash commands
      </h2>
      {props.names.length === 0 ? (
        <p className={styles.note}>No slash command has a shortcut yet.</p>
      ) : (
        <table className={page.table} aria-labelledby={headingId}>
          <thead className="vh">
            <tr>
              <th scope="col">Command</th>
              <th scope="col">Keys</th>
              <th scope="col">Edit</th>
            </tr>
          </thead>
          <tbody>
            {props.names.map((name) => {
              const editing = props.editingFor(name);
              return (
                <tr key={name} className={page.row}>
                  <th scope="row" className={page.action}>
                    <span className={page.title}>/{name}</span>
                    <span className={page.where}>Sends it in the session that shows</span>
                  </th>
                  <td className={page.keysCell}>
                    <ActionKeysView keys={editing.keys} os={props.os} />
                  </td>
                  <td className={page.editCell}>
                    <EditMenu editing={editing} title={`/${name}`} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <div className={page.actions}>
        <Button ref={add} icon="plus" onClick={() => props.onAdd(add.current)}>
          Add a shortcut for a slash command…
        </Button>
      </div>
    </section>
  );
}

/** What a binding does here, in words. */
function bindingAction(binding: AppKeybinding): string {
  const target = binding.target;
  if (target === null) return binding.action ?? "Nothing";
  if (target.kind === "unbind") return "Nothing: the key is unbound";
  if (target.kind === "command") return `Sends /${target.name}`;
  return commandById(target.id)?.title ?? binding.action ?? target.id;
}

/** A binding's keys as keycaps, or as written when this window cannot show them. */
function BindingKeys({ binding, os }: { binding: AppKeybinding; os: PlatformOs }) {
  const chord = binding.chord.map((stroke) => strokeShortcut(stroke, os));
  if (chord.some((stroke) => stroke === null)) return <code>{binding.keys}</code>;
  return <Chord chord={chord as Shortcut[]} os={os} />;
}

function fileName(binding: { origin: "dawg" | "claude"; path: string }, homeDir: string): string {
  return shortenPath(binding.path, homeDir);
}

/**
 * The keybindings files' part of the page: every binding with where it comes from and what it
 * does here (or why it does nothing), the problems, and Claude Code's bindings dawg's replaces.
 */
function KeybindingsFiles(props: {
  state: KeybindingsState;
  keymap: Keymap;
  os: PlatformOs;
  homeDir: string;
  onOpen?(): void;
}) {
  const { state, os, homeDir } = props;
  const headingId = useId();
  const skipped = new Map(props.keymap.skipped.map((entry) => [entry.binding, entry.reason]));
  const files = state.files.filter((file) => file.status !== "missing");
  return (
    <section className={page.group} aria-labelledby={headingId}>
      <h2 id={headingId} className={styles.h2}>
        Keybindings files
      </h2>
      <p className={styles.note}>
        {files.length === 0
          ? "No keybindings file yet. dawg reads ~/.dawg/keybindings.json, and Claude Code’s ~/.claude/keybindings.json too; dawg’s wins key by key."
          : `Read from ${files.map((file) => shortenPath(file.path, homeDir)).join(" and ")}; dawg’s file wins key by key. Changes apply as soon as a file is saved.`}
      </p>
      {state.bindings.length > 0 && (
        <table className={page.table} aria-label="Bindings from the keybindings files">
          <thead className="vh">
            <tr>
              <th scope="col">Keys</th>
              <th scope="col">What they do</th>
            </tr>
          </thead>
          <tbody>
            {state.bindings.map((binding) => {
              const reason = skipped.get(binding) ?? null;
              return (
                <tr key={`${binding.path}:${binding.context}:${binding.keys}`} className={page.row}>
                  <th scope="row" className={page.action}>
                    <span className={page.title}>{bindingAction(binding)}</span>
                    <span className={page.where}>
                      {binding.context === "Chat" ? "In the message field" : binding.context}
                      {" · "}
                      {fileName(binding, homeDir)}
                      {reason !== null && ` · Not applied: ${reason}`}
                    </span>
                  </th>
                  <td className={page.keysCell}>
                    <BindingKeys binding={binding} os={os} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {state.problems.length > 0 && (
        <>
          <h3 className={page.h3}>Problems</h3>
          <ul className={page.problems}>
            {state.problems.map((problem, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: problems are listed as found, each once
              <li key={index}>
                {shortenPath(problem.path, homeDir)}
                {problem.keys !== null && `, ${problem.keys}`}: {problem.message}
              </li>
            ))}
          </ul>
        </>
      )}
      {state.overridden.length > 0 && (
        <>
          <h3 className={page.h3}>Replaced by dawg’s file</h3>
          <ul className={page.problems}>
            {state.overridden.map((binding) => (
              <li key={`${binding.context}:${binding.keys}`}>
                {binding.keys} in {binding.context}: {binding.action ?? "unbound"} (
                {fileName(binding, homeDir)})
              </li>
            ))}
          </ul>
        </>
      )}
      {props.onOpen && (
        <div className={page.actions}>
          <Button onClick={props.onOpen}>Open keybindings file</Button>
        </div>
      )}
    </section>
  );
}

export interface ShortcutsPageProps {
  /** The keybindings files as main read them; left out, the page shows the registry's keys. */
  keybindings?: KeybindingsState | null;
  homeDir?: string;
  /** Opens `~/.dawg/keybindings.json`, made from a template when missing. */
  onOpenKeybindings?(): void;
  /**
   * Round 8: saves changes into `~/.dawg/keybindings.json`. Left out, the page only shows the
   * keys. A thrown error is shown as the reason nothing was saved.
   */
  onSaveKeybindings?(edits: KeybindingEdit[]): Promise<KeybindingsWriteResult>;
  /** Round 8: slash commands to suggest when giving one a key. */
  slashCommands?: readonly string[];
  /** Round 8: how long the recorder waits for a chord's second key (tests shorten it). */
  chordWaitMs?: number;
}

interface DialogState {
  mode: ShortcutDialogMode;
  target: BindTarget | null;
  returnFocus: HTMLElement | null;
}

/** Round 8 (review): Remove waiting for the person to confirm it. */
interface RemoveQuestion {
  /** "Remove the shortcut for …?" */
  title: string;
  warning: string;
  confirm(): void;
  returnFocus: HTMLElement | null;
}

/** A failure as one sentence, without Electron's "Error invoking remote method…". */
function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const cleaned = text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, "").trim();
  return /[.!?]$/.test(cleaned) ? cleaned : `${cleaned}.`;
}

export function ShortcutsPage(props: ShortcutsPageProps = {}) {
  const os = usePlatformOs();
  const [filter, setFilter] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set());
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [question, setQuestion] = useState<RemoveQuestion | null>(null);
  // Kept mounted while it closes, so focus goes back to the row's menu button.
  const [asking, setAsking] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const allId = useId();
  const state = props.keybindings ?? null;
  const bindings = useMemo(() => (state ? keymapFor(state, os) : null), [state, os]);
  const groups = useMemo(
    () => keymap(filter, os, bindings, { all: showAll, keep: kept }),
    [filter, os, bindings, showAll, kept],
  );
  const trimmed = filter.trim();

  const save = props.onSaveKeybindings;
  const writeProblem = state?.files.find((file) => file.origin === "dawg")?.writeProblem ?? null;
  const canEdit =
    save !== undefined && state !== null && bindings !== null && writeProblem === null;

  /** Saves `edits`; answers why nothing was saved, or null. */
  async function write(edits: KeybindingEdit[], success: string): Promise<string | null> {
    if (!save) return "Shortcuts cannot be changed here.";
    try {
      const result = await save(edits);
      if (!result.saved) return result.message ?? "Nothing was saved.";
    } catch (error) {
      return errorText(error);
    }
    setAnnouncement(success);
    return null;
  }

  /** Saves from a row's menu, where there is no dialog to show a failure in. */
  function writeFromMenu(edits: KeybindingEdit[], success: string, keep: string): void {
    if (edits.length === 0) return;
    setKept((before) => new Set([...before, keep]));
    void write(edits, success).then((failure) => {
      setNotice(failure);
      if (failure !== null) setAnnouncement("");
    });
  }

  function editingOf(target: BindTarget, keepId: string): RowEditing | null {
    if (!canEdit || !state || !bindings) return null;
    const keys = actionKeys(target, bindings, os);
    const title = targetTitle(target);
    const warning = removeWarning(target, keys, state);
    const removeNow = () =>
      writeFromMenu(
        removeEdits(target, keys, state),
        `Removed the shortcuts for ${title}.`,
        keepId,
      );
    return {
      target,
      keys,
      canReset: resetEdits(target, state, os).length > 0,
      removeWarning: warning,
      open: (mode, trigger) => {
        setKept((before) => new Set([...before, keepId]));
        setDialog({ mode, target, returnFocus: trigger });
      },
      remove: (trigger) => {
        if (warning === null) {
          removeNow();
          return;
        }
        const many = keys.filter((key) => !key.fixed).length > 1;
        setQuestion({
          title: `Remove the ${many ? "shortcuts" : "shortcut"} for ${title}?`,
          warning,
          confirm: removeNow,
          returnFocus: trigger,
        });
        setAsking(true);
      },
      reset: () =>
        writeFromMenu(
          resetEdits(target, state, os),
          `${title} has its default shortcuts again.`,
          keepId,
        ),
    };
  }

  const editingFor = canEdit
    ? (command: Command) => (canBind(command) ? editingOf(actionTarget(command), command.id) : null)
    : null;

  // Slash commands with keys in the files, and any just changed here.
  const slashNames = useMemo(() => {
    const names = new Set<string>();
    for (const binding of state?.bindings ?? []) {
      if (
        binding.target?.kind === "command" &&
        (binding.context === "Global" || binding.context === "Chat")
      ) {
        names.add(binding.target.name);
      }
    }
    for (const id of kept) if (id.startsWith("/")) names.add(id.slice(1));
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [state, kept]);

  return (
    <>
      <h1 className={styles.h1}>Shortcuts</h1>
      <p className={styles.lead}>
        Every keyboard shortcut in dawg-code. <Kbd>{formatShortcut(SHORTCUTS.palette, os)}</Kbd>{" "}
        lists every action, with or without one.
        {canEdit &&
          " Change one from the menu beside it; changes are saved in ~/.dawg/keybindings.json."}
      </p>
      {save !== undefined && writeProblem !== null && (
        <div className={page.notice} role="alert">
          <Icon name="alert" size={14} />
          <span>
            dawg’s keybindings file cannot be changed here: {writeProblem} Open it to change
            shortcuts by hand.
          </span>
          {props.onOpenKeybindings && (
            <Button size="sm" onClick={props.onOpenKeybindings}>
              Open keybindings file
            </Button>
          )}
        </div>
      )}
      {notice !== null && (
        <div className={page.notice} role="alert">
          <Icon name="alert" size={14} />
          <span>{notice}</span>
          {props.onOpenKeybindings && (
            <Button size="sm" onClick={props.onOpenKeybindings}>
              Open keybindings file
            </Button>
          )}
          <IconButton icon="close" size="sm" label="Dismiss" onClick={() => setNotice(null)} />
        </div>
      )}
      {save !== undefined && (
        // What a change from a row's menu did; there from the start, so it is read when it changes.
        <p className="vh" role="status">
          {announcement}
        </p>
      )}
      <div className={page.toolbar}>
        <div className={page.filter}>
          <Icon name="search" size={14} />
          <input
            type="search"
            className={page.filterInput}
            placeholder="Filter shortcuts"
            aria-label="Filter shortcuts"
            autoComplete="off"
            spellCheck={false}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && filter !== "") {
                // Clears the filter; Esc must not also reach the window.
                event.preventDefault();
                event.stopPropagation();
                setFilter("");
              }
            }}
          />
        </div>
        {canEdit && (
          <label htmlFor={allId} className={page.showAll}>
            <input
              id={allId}
              type="checkbox"
              checked={showAll}
              onChange={(event) => setShowAll(event.target.checked)}
            />
            Show actions without shortcuts
          </label>
        )}
      </div>
      {groups.map((group) => (
        <Group key={group.name} group={group} os={os} bindings={bindings} editingFor={editingFor} />
      ))}
      {groups.length === 0 && (
        <p className={styles.note} role="status">
          No shortcuts match “{trimmed}”.
        </p>
      )}
      {canEdit && (
        <SlashCommands
          names={slashNames}
          os={os}
          editingFor={(name) => editingOf(commandTarget(name), `/${name}`) as RowEditing}
          onAdd={(trigger) => setDialog({ mode: "command", target: null, returnFocus: trigger })}
        />
      )}
      {state && bindings ? (
        <KeybindingsFiles
          state={state}
          keymap={bindings}
          os={os}
          homeDir={props.homeDir ?? ""}
          {...(props.onOpenKeybindings ? { onOpen: props.onOpenKeybindings } : {})}
        />
      ) : (
        <p className={styles.note}>
          Change shortcuts in ~/.dawg/keybindings.json, or with /keybindings.
        </p>
      )}
      {question && (
        <ConfirmDialog
          open={asking}
          onOpenChange={setAsking}
          title={question.title}
          confirmLabel="Remove"
          onConfirm={question.confirm}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            question.returnFocus?.focus();
          }}
        >
          <p>{question.warning}</p>
        </ConfirmDialog>
      )}
      {dialog && state && bindings && (
        <ShortcutDialog
          mode={dialog.mode}
          target={dialog.target}
          state={state}
          keymap={bindings}
          os={os}
          slashCommands={props.slashCommands ?? []}
          {...(props.chordWaitMs !== undefined ? { chordWaitMs: props.chordWaitMs } : {})}
          returnFocus={dialog.returnFocus}
          onClose={() => setDialog(null)}
          {...(props.onOpenKeybindings ? { onOpenFile: props.onOpenKeybindings } : {})}
          onSave={(edits, target, spoken) => {
            if (target.name !== null) setKept((before) => new Set([...before, `/${target.name}`]));
            return write(edits, `Saved: ${spoken} for ${targetTitle(target)}.`);
          }}
        />
      )}
    </>
  );
}
