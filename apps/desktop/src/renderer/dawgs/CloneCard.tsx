/**
 * One of a dawg's copies of the person's repositories (Phase 6, milestone 17), as the approved
 * design draws it: where it came from, what was left out of it, its branches, the commits and
 * changes on the branch it shows, and "Bring the branch into my repository". Everything in it was
 * read by git in the dawg's sandbox, and every name and line is the dawg's, written out by the
 * engine where it hides or reorders characters.
 */
import type { Dawg, DawgClone } from "@dawg/protocol";
import { useState } from "react";
import { run } from "../app/run.ts";
import { shortenPath } from "../lib/format.ts";
import { branchKey, diffKey, NO_WORKSPACE, shownBranch } from "../state/dawg-workspace.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Button, ConfirmDialog, Icon, Spinner, Tag } from "../ui/index.ts";
import styles from "./Workspace.module.css";
import { listed, WORDS } from "./words.ts";

const DAY = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long" });

export function CloneCard(props: { dawg: Dawg; clone: DawgClone }) {
  const { dawg, clone } = props;
  const actions = useActions();
  const homeDir = useAppStore((state) => state.homeDir);
  const state = useAppStore((store) => store.dawgs.workspace[dawg.id] ?? NO_WORKSPACE);
  const [showLeftOut, setShowLeftOut] = useState(false);
  const source = shortenPath(clone.source, homeDir);
  const shown = shownBranch(state, clone);
  const branch = clone.branches.find((one) => one.name === shown) ?? null;
  const read = shown === null ? undefined : state.branches[branchKey(clone.name, shown)];
  const held = read?.value ?? null;
  // The branch as last read, else as the view listed it.
  const info = held?.branch ?? branch;
  const bringing = state.bringing?.clone === clone.name ? state.bringing : null;
  const brought = info?.brought ?? null;
  const broughtNow = brought !== null && brought.commit === info?.commit;
  // Brought in only as it was read: its commit, its changes and the name it arrives as.
  const canBring =
    held !== null && held.branch.bringAs !== null && (held.branch.commits ?? 0) > 0 && !broughtNow;
  // Review: files that would run code once the person opens the branch, changed by a commit.
  const runsCode = (held?.changes ?? []).filter((change) => change.code !== null);
  return (
    <section className={styles.card} aria-label={clone.name}>
      <div className={styles.head}>
        <span className={styles.icon}>
          <Icon name="branch" />
        </span>
        <div className={styles.grow}>
          <h2 className={styles.title}>{clone.name}</h2>
          <p className={styles.hint}>
            {WORDS.copyMadeFrom(dawg.name, source, DAY.format(clone.madeAt))}
          </p>
          <p className={styles.hint}>{WORDS.notYourFolder(dawg.name)}</p>
        </div>
      </div>

      {clone.problem !== null && (
        <p className={styles.problem} role="alert">
          <Icon name="alert" size={14} />
          {clone.problem}
        </p>
      )}

      {(clone.leftOut.length > 0 || clone.leftOutMore > 0) && (
        <div className={styles.leftOut}>
          <div className={styles.leftOutHead}>
            <Icon name="shield" size={14} />
            <div className={styles.grow}>
              <b>{WORDS.leftOutTitle}</b>
              <p>{WORDS.leftOutText(dawg.name)}</p>
              {clone.leftOut.some((left) => left.kind === "mcp") && <p>{WORDS.leftOutMcp}</p>}
            </div>
            <Button size="sm" variant="ghost" onClick={() => setShowLeftOut(!showLeftOut)}>
              {showLeftOut ? WORDS.hideWhich : WORDS.showWhich}
            </Button>
          </div>
          {showLeftOut && (
            <ul className={styles.leftOutList}>
              {clone.leftOut.map((left) => (
                <li key={left.path}>
                  <Tag>{WORDS.codeKinds[left.kind]}</Tag>
                  <span className={styles.mono}>{left.path}</span>
                </li>
              ))}
              {clone.leftOutMore > 0 && (
                <li className={styles.muted}>{WORDS.leftOutMore(clone.leftOutMore)}</li>
              )}
            </ul>
          )}
        </div>
      )}

      {clone.branches.length > 0 && (
        <div className={styles.branches} role="tablist" aria-label={WORDS.branches}>
          {clone.branches.map((one) => {
            const on = one.name === shown;
            const note =
              one.commits === null
                ? ""
                : one.commits === 0
                  ? WORDS.asCopied
                  : WORDS.commits(one.commits);
            return (
              <button
                key={one.name}
                type="button"
                role="tab"
                aria-selected={on}
                className={styles.branch}
                data-on={on ? "true" : undefined}
                onClick={() => run(actions.pickDawgBranch(dawg.id, clone.name, one.name))}
              >
                <Icon name="branch" size={14} />
                <span className={styles.mono}>{one.name}</span>
                {note !== "" && <small>{note}</small>}
              </button>
            );
          })}
        </div>
      )}

      {read?.phase === "reading" && held === null && (
        <p className={styles.quiet}>
          <Spinner size={12} /> {WORDS.readingBranch}
        </p>
      )}
      {read?.phase === "failed" && (
        <p className={styles.problem} role="alert">
          <Icon name="alert" size={14} />
          {read.problem}
        </p>
      )}

      {held !== null && held.commits.length > 0 && (
        <ol className={styles.commits} aria-label={WORDS.commits(held.commits.length)}>
          {held.commits.map((commit) => (
            <li key={commit.commit}>
              <Icon name="changes" size={14} />
              <span className={styles.grow}>{commit.subject}</span>
              <span className={styles.muted}>{DAY.format(commit.at)}</span>
            </li>
          ))}
        </ol>
      )}

      {held !== null && held.changes.length > 0 && (
        <div className={styles.changes}>
          <h3 className={styles.label}>{WORDS.changesOn}</h3>
          <div className={styles.changeList}>
            {held.changes.map((change) => {
              const open = state.open[clone.name] === change.path;
              const diff = state.diffs[diffKey(clone.name, held.branch.commit, change.path)];
              return (
                <div key={change.path}>
                  <button
                    type="button"
                    className={styles.change}
                    aria-expanded={open}
                    data-on={open ? "true" : undefined}
                    onClick={() => run(actions.toggleDawgChange(dawg.id, clone.name, change.path))}
                  >
                    <Icon name="file" size={14} />
                    <span className={`${styles.mono} ${styles.grow}`}>{change.path}</span>
                    {change.code !== null && (
                      <Tag tone="amber">{WORDS.runsCode(WORDS.codeKinds[change.code])}</Tag>
                    )}
                    {change.status === "added" && <Tag>{WORDS.newFile}</Tag>}
                    {change.status === "removed" && <Tag>{WORDS.goneFile}</Tag>}
                    {change.added === null ? (
                      <span className={styles.muted}>{WORDS.notText}</span>
                    ) : (
                      <>
                        <span className={styles.added}>+{change.added}</span>
                        <span className={styles.removed}>−{change.removed}</span>
                      </>
                    )}
                  </button>
                  {open && diff?.phase === "reading" && (
                    <p className={styles.quiet}>
                      <Spinner size={12} /> {WORDS.readingChanges}
                    </p>
                  )}
                  {open && diff?.phase === "failed" && (
                    <p className={styles.problem} role="alert">
                      {diff.problem}
                    </p>
                  )}
                  {open && diff?.value != null && (
                    <pre className={styles.diff}>
                      {diff.value.lines.map((line, i) => (
                        <span
                          // Lines repeat; their place is what tells them apart.
                          // biome-ignore lint/suspicious/noArrayIndexKey: see above
                          key={i}
                          data-kind={line.kind}
                        >
                          {line.kind === "added"
                            ? `+${line.text}`
                            : line.kind === "removed"
                              ? `-${line.text}`
                              : line.kind === "same"
                                ? ` ${line.text}`
                                : line.text}
                        </span>
                      ))}
                      {diff.value.cut && <span data-kind="note">{WORDS.diffCut}</span>}
                    </pre>
                  )}
                </div>
              );
            })}
            {held.more > 0 && <p className={styles.more}>{WORDS.changesMore(held.more)}</p>}
          </div>
        </div>
      )}

      {held !== null && held.changes.length === 0 && held.commits.length === 0 && (
        <p className={styles.quiet}>{WORDS.nothingNew}</p>
      )}

      {info?.current === true && (clone.uncommitted ?? 0) > 0 && (
        <p className={styles.quiet}>{WORDS.uncommitted(dawg.name, clone.uncommitted ?? 0)}</p>
      )}

      {info !== null && info.why !== null && <p className={styles.quiet}>{info.why}</p>}

      {broughtNow && brought !== null && (
        <div className={styles.brought} role="status">
          <Icon name="check" size={14} />
          <div className={styles.grow}>
            <p>
              {WORDS.broughtAs} <span className={styles.mono}>{brought.as}</span>.{" "}
              {WORDS.broughtRest}
            </p>
            <p className={styles.look}>
              {WORDS.lookAtIt}{" "}
              <code className={styles.mono}>
                git log --oneline {clone.sourceBranch ?? "HEAD"}..{brought.as}
              </code>
            </p>
          </div>
        </div>
      )}

      {canBring && runsCode.length > 0 && (
        <p className={styles.warn} role="note">
          <Icon name="alert" size={14} />
          {WORDS.branchRunsCode(
            listed(runsCode.slice(0, 5).map((change) => change.path)),
            runsCode.length,
          )}
        </p>
      )}

      {canBring && held !== null && (
        <div className={styles.bring}>
          <Button
            variant="primary"
            icon="download"
            disabled={bringing?.busy === true}
            onClick={() => actions.askBringDawgBranch(dawg.id, clone.name)}
          >
            {WORDS.bring}
          </Button>
          <div className={styles.grow}>
            {bringing?.busy === true ? (
              <p className={styles.hint}>
                <Spinner size={12} /> {WORDS.bringing}
              </p>
            ) : (
              <p className={styles.hint}>
                {brought !== null && `${WORDS.broughtBefore(brought.as)} `}
                {WORDS.bringHint(held.branch.bringAs ?? "")}
              </p>
            )}
            {bringing?.problem != null && (
              <p className={styles.problem} role="alert">
                {WORDS.notBrought}: {bringing.problem}
              </p>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={bringing !== null && !bringing.busy && bringing.problem === null}
        onOpenChange={(open) => {
          if (!open) actions.cancelBringDawgBranch(dawg.id);
        }}
        title={WORDS.bringTitle(bringing?.branch ?? "", source)}
        confirmLabel={WORDS.bringConfirm}
        onConfirm={() => run(actions.bringDawgBranch(dawg.id))}
      >
        <p>{WORDS.bringText(dawg.name, bringing?.as ?? "")}</p>
        {runsCode.length > 0 && (
          <p>
            {WORDS.branchRunsCode(
              listed(runsCode.slice(0, 5).map((change) => change.path)),
              runsCode.length,
            )}
          </p>
        )}
      </ConfirmDialog>
    </section>
  );
}
