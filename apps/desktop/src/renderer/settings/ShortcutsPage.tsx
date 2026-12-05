/**
 * Settings → Shortcuts: the whole keymap, read from the action registry, under the same headings
 * as the command palette. A filter narrows it by action, key or place.
 *
 * Round 5: shortcuts change in `~/.dawg/keybindings.json` (Claude Code's `~/.claude/keybindings.json`
 * is read too; dawg's file wins key by key). Given the files' state, the page shows each action's
 * keys after them, every binding in the files with where it comes from and what it does here, the
 * ones the app does not apply and why, the problems, and the Claude Code bindings dawg's file
 * replaces; and a button opens dawg's file.
 */
import { useId, useMemo, useState } from "react";
import type { AppKeybinding, KeybindingsState } from "../../shared/keybindings.ts";
import {
  chordBindings,
  effectiveKeys,
  type Keymap,
  strokeShortcut,
} from "../app/commands/keymap.ts";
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
import { type PlatformOs, usePlatformOs } from "../app/platform.tsx";
import { shortenPath } from "../lib/format.ts";
import { Button, Icon, Kbd } from "../ui/index.ts";
import styles from "./Settings.module.css";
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

/**
 * Every action with a shortcut, by group, keeping those that match each word of `filter`. With
 * the keybindings files' keymap, an action's keys are the ones it has after them.
 */
export function keymap(
  filter: string,
  os: PlatformOs,
  bindings: Keymap | null = null,
): KeymapGroup[] {
  const words = filter.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = (command: Command) => {
    if (words.length === 0) return true;
    const shortcut = command.shortcut;
    const text = [
      command.title,
      command.group,
      shortcut ? (SCOPE_LABELS[shortcut.scope] ?? "") : "",
      ...keysOf(command, bindings).flatMap((keys) => [
        formatShortcut(keys, os),
        spokenShortcut(keys, os),
      ]),
    ]
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  };
  return COMMAND_GROUPS.map((name) => ({
    name,
    commands: COMMANDS.filter(
      (command) =>
        command.group === name &&
        (command.shortcut !== undefined || hasBoundKeys(command, bindings)) &&
        matches(command),
    ),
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

function Group({
  group,
  os,
  bindings,
}: {
  group: KeymapGroup;
  os: PlatformOs;
  bindings: Keymap | null;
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
          </tr>
        </thead>
        <tbody>
          {group.commands.map((command) => {
            const shortcut = command.shortcut;
            const where = shortcut ? SCOPE_LABELS[shortcut.scope] : null;
            const keys = keysOf(command, bindings);
            const chords = bindings ? chordBindings(command, bindings) : [];
            return (
              <tr key={command.id} className={page.row}>
                <th scope="row" className={page.action}>
                  <span className={page.title}>{command.title}</span>
                  {where && <span className={page.where}>{where}</span>}
                </th>
                <td className={page.keysCell}>
                  {keys.length === 0 && chords.length === 0 ? (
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
              </tr>
            );
          })}
        </tbody>
      </table>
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
}

export function ShortcutsPage(props: ShortcutsPageProps = {}) {
  const os = usePlatformOs();
  const [filter, setFilter] = useState("");
  const state = props.keybindings ?? null;
  const bindings = useMemo(() => (state ? keymapFor(state, os) : null), [state, os]);
  const groups = useMemo(() => keymap(filter, os, bindings), [filter, os, bindings]);
  const trimmed = filter.trim();

  return (
    <>
      <h1 className={styles.h1}>Shortcuts</h1>
      <p className={styles.lead}>
        Every keyboard shortcut in dawg-code. <Kbd>{formatShortcut(SHORTCUTS.palette, os)}</Kbd>{" "}
        lists every action, with or without one.
      </p>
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
      {groups.map((group) => (
        <Group key={group.name} group={group} os={os} bindings={bindings} />
      ))}
      {groups.length === 0 && (
        <p className={styles.note} role="status">
          No shortcuts match “{trimmed}”.
        </p>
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
    </>
  );
}
