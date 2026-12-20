/**
 * A dawg's Workspace view (Phase 6, milestone 17), from the approved design: its home's size
 * against its limit, its copies of the person's repositories, and beside them its files and the
 * folders granted to it. The meter is the walk a run's disk limit measures by, so it says what
 * the limit sees. Making a copy and bringing a branch in are the person's acts, each asked first.
 */
import type { Dawg, DawgWorkspace } from "@dawg/protocol";
import { run } from "../app/run.ts";
import { shortenPath } from "../lib/format.ts";
import { NO_WORKSPACE } from "../state/dawg-workspace.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Button, ConfirmDialog, Icon, Spinner } from "../ui/index.ts";
import { CloneCard } from "./CloneCard.tsx";
import styles from "./Workspace.module.css";
import { sizeInWords, WORDS } from "./words.ts";

const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

export function WorkspaceView(props: { dawg: Dawg }) {
  const { dawg } = props;
  const actions = useActions();
  const homeDir = useAppStore((state) => state.homeDir);
  const state = useAppStore((store) => store.dawgs.workspace[dawg.id] ?? NO_WORKSPACE);
  const { workspace, copying } = state;
  const view = workspace.value;
  return (
    <div className={styles.page}>
      <div className={styles.ws}>
        <div className={styles.main}>
          <section className={styles.card} aria-label={WORDS.itsHome}>
            <div className={styles.head}>
              <span className={styles.icon}>
                <Icon name="archive" />
              </span>
              <div className={styles.grow}>
                <h2 className={styles.title}>{WORDS.itsHome}</h2>
                {/* Not said until its folders are known: it would be untrue of some. */}
                <p className={styles.hint}>
                  {view === null
                    ? WORDS.homeHintShort(dawg.name)
                    : WORDS.homeHint(
                        dawg.name,
                        view.folders.some((one) => one.access === "write" && one.broken === null),
                      )}
                </p>
              </div>
              <div className={styles.actions}>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="reload"
                  disabled={workspace.phase === "reading"}
                  onClick={() => run(actions.readDawgWorkspace(dawg.id))}
                >
                  {workspace.phase === "reading" ? WORDS.measuring : WORDS.measureAgain}
                </Button>
                <Button size="sm" onClick={() => run(actions.revealDawgHome(dawg.id))}>
                  {WORDS.reveal}
                </Button>
              </div>
            </div>
            {view !== null && <Meter name={dawg.name} disk={view.disk} />}
            {view === null && workspace.phase === "reading" && (
              <p className={styles.quiet}>
                <Spinner size={12} /> {WORDS.measuring}
              </p>
            )}
            {workspace.phase === "failed" && (
              <p className={styles.problem} role="alert">
                <Icon name="alert" size={14} />
                {WORDS.workspaceFailed(dawg.name)}: {workspace.problem}
              </p>
            )}
          </section>

          {view?.clonesProblem != null && (
            <p className={styles.problem} role="alert">
              <Icon name="alert" size={14} />
              {view.clonesProblem}
            </p>
          )}
          {view?.clones.map((clone) => (
            <CloneCard key={clone.name} dawg={dawg} clone={clone} />
          ))}

          {view !== null && (
            <section className={styles.card} aria-label={WORDS.copyCard}>
              <div className={styles.head}>
                <span className={styles.icon}>
                  <Icon name="branch" />
                </span>
                <div className={styles.grow}>
                  <h2 className={styles.title}>{WORDS.copyCard}</h2>
                  <p className={styles.hint}>{WORDS.copyHint(dawg.name)}</p>
                </div>
              </div>
              {copying?.busy === true ? (
                <p className={styles.quiet} role="status">
                  <Spinner size={12} /> {WORDS.copying(shortenPath(copying.source, homeDir))}
                </p>
              ) : (
                <div className={styles.bring}>
                  <Button onClick={() => run(actions.chooseDawgRepository(dawg.id))}>
                    {WORDS.makeCopy}
                  </Button>
                </div>
              )}
              {copying?.problem != null && (
                <div className={styles.problem} role="alert">
                  <Icon name="alert" size={14} />
                  <span className={styles.grow}>
                    {WORDS.noCopy}: {copying.problem}
                  </span>
                  <Button size="sm" variant="ghost" onClick={() => actions.cancelDawgCopy(dawg.id)}>
                    {WORDS.dismiss}
                  </Button>
                </div>
              )}
            </section>
          )}
        </div>

        <aside className={styles.side} aria-label={`${WORDS.files}, ${WORDS.folders}`}>
          <h2 className={styles.section}>{WORDS.files}</h2>
          {view !== null && <Files view={view} />}
          <h2 className={`${styles.section} ${styles.next}`}>{WORDS.folders}</h2>
          {view !== null && view.folders.length === 0 && (
            <p className={styles.sideNote}>{WORDS.foldersNone}</p>
          )}
          {view !== null && view.folders.length > 0 && (
            <ul className={styles.tree}>
              {view.folders.map((folder) => (
                <li key={folder.path}>
                  <Icon name="folder" size={14} />
                  <span className={`${styles.mono} ${styles.grow}`}>
                    {shortenPath(folder.path, homeDir)}
                  </span>
                  <span className={styles.muted}>
                    {folder.broken ??
                      (folder.access === "write" ? WORDS.canChange : WORDS.readOnly)}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className={styles.sideNote}>
            {WORDS.foldersGiven}{" "}
            <button
              type="button"
              className={styles.link}
              onClick={() => actions.openDawg(dawg.id, "about")}
            >
              {WORDS.about}
            </button>
            .
          </p>
        </aside>
      </div>

      <ConfirmDialog
        open={copying !== null && !copying.busy && copying.problem === null}
        onOpenChange={(open) => {
          if (!open) actions.cancelDawgCopy(dawg.id);
        }}
        title={WORDS.copyTitle(shortenPath(copying?.source ?? "", homeDir))}
        confirmLabel={WORDS.copyConfirm}
        onConfirm={() => run(actions.makeDawgCopy(dawg.id))}
      >
        <p>{WORDS.copyText(dawg.name, shortenPath(copying?.source ?? "", homeDir))}</p>
      </ConfirmDialog>
    </div>
  );
}

/** The home's size against its limit, as the limit measures it. */
function Meter(props: { name: string; disk: DawgWorkspace["disk"] }) {
  const { name, disk } = props;
  const over = !disk.complete || disk.bytes > disk.limit;
  const fraction = Math.min(1, disk.bytes / disk.limit);
  return (
    <>
      {/* A <meter> element draws itself in the system's own colours, not the theme's. */}
      {/* biome-ignore lint/a11y/useSemanticElements: see above */}
      <div
        className={styles.meter}
        role="meter"
        aria-label={WORDS.roomUsed}
        aria-valuemin={0}
        aria-valuemax={disk.limit}
        aria-valuenow={Math.min(disk.bytes, disk.limit)}
        aria-valuetext={`${sizeInWords(disk.bytes)} ${WORDS.ofItsLimit(sizeInWords(disk.limit))}`}
        data-over={over ? "true" : undefined}
      >
        <span className={styles.fill} style={{ width: `${(fraction * 100).toFixed(1)}%` }} />
      </div>
      <p className={styles.meterText}>
        <span>
          <b>{sizeInWords(disk.bytes)}</b> {WORDS.ofItsLimit(sizeInWords(disk.limit))}
        </span>
        <span className={styles.grow} />
        <span className={styles.muted}>{WORDS.measuredAt(TIME.format(disk.measuredAt))}</span>
      </p>
      {over && (
        <p className={styles.problem} role="alert">
          <Icon name="alert" size={14} />
          {disk.complete ? WORDS.overLimit(name) : WORDS.notWhole}
        </p>
      )}
    </>
  );
}

function Files(props: { view: DawgWorkspace }) {
  const { view } = props;
  if (view.files.length === 0) return <p className={styles.sideNote}>{WORDS.filesNone}</p>;
  return (
    <ul className={styles.tree}>
      {view.files.map((file) => (
        <li key={file.name}>
          <Icon name={file.kind === "folder" ? "folder" : "file"} size={14} />
          <span className={`${styles.mono} ${styles.grow}`}>
            {file.name}
            {file.kind === "folder" ? "/" : ""}
          </span>
          <span className={styles.muted}>
            {file.kind === "link" ? WORDS.aLink : sizeInWords(file.bytes)}
          </span>
        </li>
      ))}
      {view.more > 0 && <li className={styles.muted}>{WORDS.filesMore(view.more)}</li>}
    </ul>
  );
}
