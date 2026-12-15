import { DAWG_MEMORY_INDEX, type Dawg, type DawgMemoryChange } from "@dawg/protocol";
import { type CSSProperties, Fragment, type ReactNode, useId } from "react";
import { run } from "../app/run.ts";
import { agentColorValue } from "../lib/agents.ts";
import {
  ABOUT_PAGE,
  codeSpans,
  hidesText,
  INDEX_PAGE,
  logEntries,
  type MemoryPage,
  NO_DAWG_MEMORY,
  type NoteBlock,
  newToday,
  noteBlocks,
  noteTitle,
  pageKey,
  pageText,
  samePage,
  shownText,
} from "../state/dawg-memory.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Button, Icon, type IconName, Spinner, Tag } from "../ui/index.ts";
import styles from "./Memory.module.css";
import { changePlace, changeTime, dayName } from "./memory-format.ts";
import { WORDS } from "./words.ts";

/**
 * A dawg's Memory view (Phase 6, milestone 5; mockup .mem): its notes, the days of its log and
 * About you on the left; the page in the middle, which the person can edit, but for the log; and
 * on the right each recent change, with where it was made, when, and Undo.
 */
export function MemoryView(props: { dawg: Dawg }) {
  const { dawg } = props;
  const { id, name } = dawg;
  const memory = useAppStore((state) => state.dawgs.memory);
  const mainChat = useAppStore((state) => state.dawgs.mainChats[id]);
  const actions = useActions();
  const mine = memory.dawgs[id] ?? NO_DAWG_MEMORY;
  const { listing, page } = mine;
  const now = Date.now();
  const isAbout = page.kind === "about";
  const color = dawg.picture.kind === "drawing" ? dawg.picture.color : "blue";
  const ink = isAbout ? "var(--ink-3)" : agentColorValue(color);

  const go = (to: MemoryPage) => actions.openMemoryPage(id, to);
  const navButton = (to: MemoryPage, icon: IconName, label: string) => {
    const on = samePage(page, to);
    return (
      <button
        key={pageKey(to)}
        type="button"
        className={styles.navItem}
        data-on={on ? "true" : undefined}
        aria-current={on ? "page" : undefined}
        onClick={() => go(to)}
      >
        <Icon name={icon} />
        <span className={styles.navText}>{label}</span>
      </button>
    );
  };

  return (
    <div className={styles.frame}>
      <div className={styles.memory} data-rail={isAbout ? undefined : "true"}>
        <nav className={styles.nav} aria-label={WORDS.memoryPages(name)}>
          <h3 className={styles.section}>{WORDS.notes}</h3>
          {navButton(INDEX_PAGE, "book", WORDS.alwaysInMind)}
          {listing?.notes.map((note) =>
            navButton({ kind: "note", name: note.name }, "file", noteTitle(note.name)),
          )}
          {listing !== null && listing.days.length > 0 && (
            <>
              <h3 className={`${styles.section} ${styles.next}`}>{WORDS.dayByDay}</h3>
              {listing.days.map((day) =>
                navButton({ kind: "day", day }, "clock", dayName(day, now)),
              )}
            </>
          )}
          <div className={styles.you}>
            {navButton(ABOUT_PAGE, "person", WORDS.aboutYou)}
            <p className={styles.hint}>{WORDS.everyDawgReads}</p>
          </div>
        </nav>
        <section
          className={styles.book}
          style={{ "--c": ink } as CSSProperties}
          aria-label={pageTitle(page)}
        >
          <MemoryPageView dawg={dawg} now={now} />
        </section>
        {!isAbout && (
          <aside className={styles.rail} aria-label={WORDS.recentChanges}>
            <h3 className={styles.section}>{WORDS.recentChanges}</h3>
            {listing === null ? null : listing.changes.length === 0 ? (
              <p className={styles.hint}>{WORDS.noChanges}</p>
            ) : (
              <ul className={styles.changes}>
                {listing.changes.map((change) => (
                  <ChangeRow
                    key={change.id}
                    dawgId={id}
                    change={change}
                    place={changePlace(change, mainChat)}
                    when={changeTime(change.time, now)}
                    busy={mine.undoing.includes(change.id)}
                    refusal={mine.refusals[change.id] ?? null}
                  />
                ))}
              </ul>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}

function pageTitle(page: MemoryPage): string {
  if (page.kind === "about") return WORDS.aboutYou;
  if (page.kind === "day") return page.day;
  return page.name === DAWG_MEMORY_INDEX ? WORDS.alwaysInMind : noteTitle(page.name);
}

/** The page that shows: its title, what it is for, and its text, read or being edited. */
function MemoryPageView(props: { dawg: Dawg; now: number }) {
  const { dawg, now } = props;
  const { id, name } = dawg;
  const memory = useAppStore((state) => state.dawgs.memory);
  const actions = useActions();
  const fieldId = useId();
  const mine = memory.dawgs[id] ?? NO_DAWG_MEMORY;
  const { page, edit, listing, stale } = mine;
  const read = pageText(memory, id, page);
  const key = pageKey(page);
  const editing = edit !== null && edit.key === key ? edit : null;
  const isIndex = page.kind === "note" && page.name === DAWG_MEMORY_INDEX;
  const title =
    page.kind === "day"
      ? dayName(page.day, now)
      : page.kind === "about"
        ? WORDS.aboutYou
        : pageTitle(page);
  const sub =
    page.kind === "about"
      ? WORDS.aboutSub
      : page.kind === "day"
        ? WORDS.daySub(name)
        : isIndex
          ? WORDS.indexSub(name)
          : WORDS.noteSub(name);
  // A page with text and a word about it (About you past 8 KB) is shown, and can be shortened.
  const unreadable = read !== undefined && read.problem !== null && read.text === null;
  const canEdit = page.kind !== "day" && editing === null && read !== undefined && !unreadable;
  const hides = read?.text != null && hidesText(read.text);

  let body: ReactNode;
  if (mine.problem !== null && page.kind !== "about") {
    body = (
      <div className={styles.away}>
        <p role="alert">{WORDS.notesNotRead(name)}</p>
        <p className={styles.quiet}>{mine.problem}</p>
        <Button onClick={() => run(actions.readDawgMemory(id))}>{WORDS.again}</Button>
      </div>
    );
  } else if (editing !== null) {
    body = (
      <div className={styles.editor}>
        <label className={styles.hidden} htmlFor={fieldId}>
          {WORDS.notesField(title)}
        </label>
        <textarea
          id={fieldId}
          className={styles.area}
          rows={18}
          value={editing.text}
          disabled={editing.saving}
          // biome-ignore lint/a11y/noAutofocus: the person asked to edit this page just now
          autoFocus
          onChange={(event) => actions.changeMemoryDraft(id, event.target.value)}
        />
        {editing.refusal !== null && (
          <p className={styles.refusal} role="alert">
            {editing.refusal}
          </p>
        )}
        <div className={styles.buttons}>
          <Button
            variant="primary"
            disabled={editing.saving}
            onClick={() => run(actions.saveMemory(id))}
          >
            {editing.saving ? WORDS.savingNotes : WORDS.saveNotes}
          </Button>
          <Button
            variant="ghost"
            disabled={editing.saving}
            onClick={() => actions.cancelMemoryEdit(id)}
          >
            {WORDS.cancel}
          </Button>
        </div>
      </div>
    );
  } else if (read === undefined) {
    body = (
      <p className={styles.quiet} role="status">
        <Spinner size={12} /> {WORDS.readingNotes}
      </p>
    );
  } else if (unreadable) {
    body = (
      <div className={styles.away}>
        <p role="alert">{WORDS.pageNotRead}</p>
        <p className={styles.quiet}>{read.problem}</p>
      </div>
    );
  } else if (page.kind === "day") {
    body = <LogDay text={read.text ?? ""} />;
  } else if ((read.text ?? "").trim() === "") {
    body = (
      <p className={`${styles.bare} ${styles.quiet}`}>
        {isIndex
          ? WORDS.bareIndex(name)
          : page.kind === "about"
            ? WORDS.bareAbout
            : WORDS.emptyNote}
      </p>
    );
  } else {
    const fresh = isIndex && listing !== null ? newToday(listing.changes, now) : [];
    body = <Blocks blocks={noteBlocks(read.text ?? "")} fresh={fresh} />;
  }

  return (
    <>
      <div className={styles.top}>
        <div className={styles.titles}>
          <h3 className={styles.title}>{title}</h3>
          <p className={styles.sub}>{sub}</p>
        </div>
        {canEdit && (
          <Button
            icon="edit"
            aria-label={WORDS.editPage(title)}
            onClick={() => actions.editMemory(id)}
          >
            {WORDS.editNotes}
          </Button>
        )}
      </div>
      {read?.text != null && read.problem !== null && (
        <p className={styles.notice} role="note">
          {read.problem}
        </p>
      )}
      {hides && (
        <p className={styles.notice} role="note">
          {editing === null ? WORDS.hidesText : WORDS.hidesTextEditing}
        </p>
      )}
      {stale !== null && stale.key === key && editing === null && (
        <div className={styles.stale}>
          <p role="status">{WORDS.changedSince}</p>
          <details>
            <summary>{WORDS.whatYouWrote}</summary>
            <pre className={styles.draft}>{stale.draft}</pre>
          </details>
        </div>
      )}
      {body}
    </>
  );
}

/** Text with its `code` spans as code. Never HTML. */
function Inline(props: { text: string }) {
  return (
    <>
      {codeSpans(props.text).map((part, index) =>
        part.code ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one line, in order
          <code key={index} className={styles.code}>
            {part.text}
          </code>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one line, in order
          <Fragment key={index}>{part.text}</Fragment>
        ),
      )}
    </>
  );
}

/** A note's headings, lists and paragraphs; lines added today carry "New today". */
function Blocks(props: { blocks: readonly NoteBlock[]; fresh?: readonly string[] }) {
  const { blocks, fresh = [] } = props;
  const out: ReactNode[] = [];
  let list: NoteBlock[] = [];
  const endList = () => {
    if (list.length === 0) return;
    const items = list;
    list = [];
    out.push(
      <ul key={`list-${out.length}`} className={styles.list}>
        {items.map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the items of one list, in order
          <li key={index}>
            <Inline text={item.text} />
            {fresh.some((line) => line !== "" && item.text.includes(line)) && (
              <Tag className={styles.newTag}>{WORDS.newToday}</Tag>
            )}
          </li>
        ))}
      </ul>,
    );
  };
  blocks.forEach((block, index) => {
    if (block.kind === "item") {
      list.push(block);
      return;
    }
    endList();
    out.push(
      block.kind === "heading" ? (
        // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one note, in order
        <h4 key={index} className={styles.heading}>
          <Inline text={block.text} />
        </h4>
      ) : (
        // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one note, in order
        <p key={index} className={styles.paragraph}>
          <Inline text={block.text} />
        </p>
      ),
    );
  });
  endList();
  return <div className={styles.notes}>{out}</div>;
}

/** A day of the log: each entry's time, its chat's title and what it was about. */
function LogDay(props: { text: string }) {
  const entries = logEntries(props.text);
  if (entries.length === 0) return <p className={styles.quiet}>{WORDS.emptyDay}</p>;
  return (
    <dl className={styles.log}>
      {entries.map((entry, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the entries of one day, in order
        <Fragment key={index}>
          <dt>{entry.time ?? ""}</dt>
          <dd>
            {entry.title !== null && <p className={styles.entryTitle}>{entry.title}</p>}
            <Blocks blocks={entry.body} />
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}

/** One change in the rail: what it did, where and when, and Undo or Put it back. */
function ChangeRow(props: {
  dawgId: string;
  change: DawgMemoryChange;
  place: string;
  when: string;
  busy: boolean;
  refusal: string | null;
}) {
  const { dawgId, change, place, when, busy, refusal } = props;
  const actions = useActions();
  const off = change.undone;
  return (
    <li className={styles.change}>
      <p className={styles.changeText}>
        {/* A line of the index has its verb; a whole note's line says what happened itself. */}
        {change.about === "line" && (
          <>
            <span className={styles.verb}>{WORDS.changeKinds[change.kind]}</span>{" "}
          </>
        )}
        {/* Third review: a line replaced says what it was, then what it is now. */}
        {change.about === "line" && change.was !== undefined && (
          <>
            <span className={styles.off}>{shownText(change.was)}</span>{" "}
            <span className={styles.verb}>{WORDS.changedTo}</span>{" "}
          </>
        )}
        <span className={off ? styles.off : undefined}>{shownText(change.line)}</span>
      </p>
      <div className={styles.changeFoot}>
        <span>
          {place}
          <br />
          {when}
        </span>
        {change.cannotUndo === null && (
          <Button
            variant="ghost"
            size="sm"
            className={styles.changeButton}
            disabled={busy}
            aria-label={
              off
                ? WORDS.putBackLine(change.line)
                : change.undoLeaves != null
                  ? WORDS.undoKeptLine(change.line)
                  : WORDS.undoLine(change.line)
            }
            onClick={() => run(actions.undoDawgMemory(dawgId, change.id, change.undone))}
          >
            {off ? WORDS.putBack : change.undoLeaves != null ? WORDS.undoKept : WORDS.undo}
          </Button>
        )}
      </div>
      {change.cannotUndo !== null && <p className={styles.why}>{change.cannotUndo}</p>}
      {change.undoLeaves != null && <p className={styles.why}>{change.undoLeaves}</p>}
      {refusal !== null && (
        <p className={styles.refusal} role="alert">
          {refusal}
        </p>
      )}
    </li>
  );
}
