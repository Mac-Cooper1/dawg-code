/**
 * Phase 6, milestone 8: the `@` menu of a group chat's composer: its members by handle, and `@all`.
 * Choosing writes the handle, which the engine reads; who speaks is still the engine's to decide.
 * A line at its foot says what `@you` means, since only a dawg writes it. Focus stays in the
 * textarea, which drives the list (↑/↓, Enter, Tab, Esc), as the file menu does.
 */
import { type ReactNode, useEffect } from "react";
import menu from "../app/menu.module.css";
import styles from "./Composer.module.css";

/** Someone the `@` menu offers. */
export interface MentionPerson {
  /** What is written after "@": "scout", "all". */
  handle: string;
  /** What the person reads: "Scout", "Everyone". */
  name: string;
  /** At its end: a role, "Leads here", or nothing. */
  note: string;
  /** Its picture, drawn by the page that offers it. */
  icon: ReactNode;
}

/** Those whose handle or name starts with what was typed after "@". */
export function peopleMatching(
  people: readonly MentionPerson[],
  query: string,
): readonly MentionPerson[] {
  const typed = query.toLowerCase();
  return people.filter(
    (one) => one.handle.toLowerCase().startsWith(typed) || one.name.toLowerCase().startsWith(typed),
  );
}

export function PeopleMenu(props: {
  id: string;
  label: string;
  people: readonly MentionPerson[];
  active: number;
  optionId(index: number): string;
  onChoose(person: MentionPerson): void;
  onHover(index: number): void;
  /** A line at its foot. */
  note?: string;
}) {
  const activeId = props.optionId(props.active);
  useEffect(() => {
    document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);
  return (
    <div className={`${menu.content} ${styles.commandMenu} ${styles.peopleMenu}`}>
      <div id={props.id} role="listbox" aria-label={props.label} className={styles.options}>
        {props.people.map((person, index) => (
          <div
            key={person.handle}
            id={props.optionId(index)}
            role="option"
            aria-selected={index === props.active}
            aria-label={[person.name, `@${person.handle}`, person.note].filter(Boolean).join(", ")}
            tabIndex={-1}
            className={`${menu.item} ${menu.simple}`}
            data-highlighted={index === props.active ? "" : undefined}
            onMouseMove={() => {
              if (index !== props.active) props.onHover(index);
            }}
            // Mouse down, not click: choosing must not take focus from the textarea.
            onMouseDown={(event) => {
              event.preventDefault();
              props.onChoose(person);
            }}
          >
            <span className={styles.personIcon}>{person.icon}</span>
            <b className={styles.personName}>{person.name}</b>
            {/* The handle is what is written, and what the engine reads. */}
            <span className={styles.personHandle}>@{person.handle}</span>
            <span className={styles.personNote}>{person.note}</span>
          </div>
        ))}
      </div>
      {props.note !== undefined && (
        <p className={`${menu.footer} ${styles.mentionNote}`}>{props.note}</p>
      )}
    </div>
  );
}
