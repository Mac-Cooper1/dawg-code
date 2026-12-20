/**
 * The project trust dialog (Phase 4, principle 3: project-supplied code needs consent). Hooks
 * and MCP servers a project defines run commands on the person's Mac, so the engine keeps them
 * off until the person has seen them and said yes. This lists each one with what it runs and the
 * file it comes from; Approve lets exactly these run (`project.trust`), "Not now" keeps them off
 * and asks again on the next launch or when they change.
 *
 * Opened by `actions.reviewProjectCode(projectDir)`, and on its own when a session's project
 * has code waiting (see actions.ts). Shown while the store's `trustReview` is set.
 */
import type { CompatItem } from "@dawg/protocol";
import { Dialog } from "radix-ui";
import { run } from "../app/run.ts";
import { WORDS as DAWG_WORDS } from "../dawgs/words.ts";
import { shortenPath } from "../lib/format.ts";
import { sourceLabel } from "../lib/hooks.ts";
import { isLanguageServer } from "../lib/languageServers.ts";
import { isSandboxHost } from "../lib/sandbox.ts";
import { useActions, useAppStore } from "../state/store.ts";
import type { TrustReview } from "../state/types.ts";
import { Button, Icon, Spinner, Tag } from "../ui/index.ts";
import styles from "./TrustDialog.module.css";

/**
 * "hooks", "MCP servers", "hooks and MCP servers", "hooks, commands and MCP servers" and so on,
 * for the title and the text: the kinds the list holds, in that order.
 */
export function codeWords(items: readonly CompatItem[]): string {
  const has = (...kinds: CompatItem["kind"][]) => items.some((item) => kinds.includes(item.kind));
  const parts: string[] = [];
  if (has("hook")) parts.push("hooks");
  if (has("skill")) parts.push("skills");
  if (has("command")) parts.push("commands");
  if (has("mcp-server")) parts.push("MCP servers");
  // Added (round 4): agent files whose servers, grants or hooks wait (they read as "code" before).
  if (has("agent")) parts.push("subagents");
  // Added (Phase 4, sandbox): hosts the project opens to sandboxed commands.
  if (items.some(isSandboxHost)) parts.push("network hosts");
  // Added (round 6): the language servers a project's languages call for.
  if (items.some(isLanguageServer)) parts.push("language servers");
  if (parts.length === 0) return "code";
  if (parts.length === 1) return parts[0] as string;
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

export function trustTitle(review: TrustReview): string {
  const name = review.projectName;
  if (review.phase === "loading") return `Checking ${name}`;
  const approval = review.approval;
  if (approval === null || approval.items.length === 0) return `Nothing in ${name} needs approval`;
  const words = codeWords(approval.items);
  if (approval.approved && review.phase !== "saving") return `The ${words} in ${name} are approved`;
  return `Approve the ${words} in ${name}?`;
}

function kindLabel(item: CompatItem): string {
  switch (item.kind) {
    case "hook":
      return "Hook";
    case "mcp-server":
      return "MCP server";
    case "skill":
      return "Skill";
    case "command":
      return "Command";
    case "agent":
      return "Subagent";
    default:
      if (isLanguageServer(item)) return "Language server";
      return isSandboxHost(item) ? "Network" : "Code";
  }
}

/**
 * Added (round 6 review): when some of the list was approved before, the items that were not
 * (added or changed since) are marked, so the person sees what is new.
 */
export function newSinceApproval(items: readonly CompatItem[]): (item: CompatItem) => boolean {
  const mixed =
    items.some((item) => item.status === "needs-approval") &&
    items.some((item) => item.status !== "needs-approval");
  return (item) => mixed && item.status === "needs-approval";
}

function ItemRow(props: {
  item: CompatItem;
  homeDir: string;
  fresh: boolean;
  /** "Rex’s folder", for what a dawg's own folder holds. */
  dawgFolder: string | null;
}) {
  const { item, homeDir, fresh, dawgFolder } = props;
  const { notes, from } =
    dawgFolder === null
      ? { notes: item.notes, from: sourceLabel(item.source) }
      : ofDawgFolder(item, dawgFolder);
  return (
    <li className={styles.item}>
      <div className={styles.itemHead}>
        <span className={styles.kind}>{kindLabel(item)}</span>
        <code className={styles.name}>{item.name}</code>
        {fresh && <Tag tone="accent">New</Tag>}
      </div>
      {notes.length > 0 && (
        <ul className={styles.notes}>
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      <p className={styles.source}>
        <code className={styles.path}>{shortenPath(item.source.path, homeDir)}</code>
        <span> · {from}</span>
      </p>
    </li>
  );
}

/**
 * Phase 6, milestone 20: what never runs from a dawg's own folder, whatever is approved. Its hooks,
 * skills, commands and subagents do; its MCP servers are those the person grants it, and language
 * servers, previews, the status line, saved workflows and network hosts (all of kind "other") are
 * off for a dawg (docs/specs/phase-6-dawgs.md, milestone 3).
 */
const neverForADawg = (item: CompatItem) => item.kind === "mcp-server" || item.kind === "other";

/** The words over the list for a dawg's own folder: its code runs in the dawg's sandbox. */
function dawgFolderText(review: TrustReview, waiting: boolean): string {
  const folder = review.projectName;
  const items = review.approval?.items ?? [];
  if (items.length === 0) return DAWG_WORDS.itsFolderHasNone(folder);
  const used = items.filter((item) => !neverForADawg(item));
  if (used.length === 0) return DAWG_WORDS.itsCodeAllNever(folder);
  const words = codeWords(used);
  return waiting ? DAWG_WORDS.itsCodeWaits(words, folder) : DAWG_WORDS.itsCodeMayRun(words);
}

/** An item as a dawg's own folder holds it: no project, and said when it never runs. */
function ofDawgFolder(item: CompatItem, folder: string): { notes: string[]; from: string } {
  const label = sourceLabel(item.source);
  const { scope } = item.source;
  const own = scope === "project" || scope === "local" || scope === "nested";
  return {
    notes: neverForADawg(item)
      ? [DAWG_WORDS.itsCodeNever]
      : item.notes.map((note) => note.replace("the project's files", DAWG_WORDS.itsFiles(folder))),
    from: own ? DAWG_WORDS.itsFile(label.split(",")[0] ?? label, folder) : label,
  };
}

export interface TrustDialogProps {
  review: TrustReview;
  homeDir: string;
  onApprove(): void;
  /** "Not now", Esc, or Close: the code stays off. */
  onDismiss(): void;
}

export function TrustDialog({ review, homeDir, onApprove, onDismiss }: TrustDialogProps) {
  const approval = review.approval;
  const saving = review.phase === "saving";
  const waiting =
    review.phase !== "loading" &&
    approval !== null &&
    approval.items.length > 0 &&
    (!approval.approved || saving);
  const words = approval === null ? "code" : codeWords(approval.items);
  const isNew = newSinceApproval(approval?.items ?? []);
  const someNew = waiting && approval?.items.some(isNew) === true;
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !saving) onDismiss();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content className={styles.dialog}>
          <Dialog.Title className={styles.title}>
            <Icon name="shield" size={16} className={styles.titleIcon} />
            {trustTitle(review)}
          </Dialog.Title>
          <Dialog.Description asChild>
            <div className={styles.text}>
              {review.phase === "loading" ? (
                <p className={styles.loading}>
                  <Spinner size={12} />
                  {review.ofDawg === true
                    ? DAWG_WORDS.readingItsFolder(review.projectName)
                    : "Reading the project’s setup…"}
                </p>
              ) : review.ofDawg === true ? (
                <p>{dawgFolderText(review, waiting)}</p>
              ) : waiting && approval?.items.every(isSandboxHost) === true ? (
                <p>
                  The project’s settings let sandboxed commands reach these hosts, so dawg keeps
                  them off the list until you approve them. Approving covers exactly what is listed;
                  if any of it changes, dawg asks again.
                </p>
              ) : waiting ? (
                <p>
                  These {words} run commands on your Mac with your permissions, so dawg keeps them
                  off until you approve them. Approving covers exactly what is listed; if any of it
                  changes, dawg asks again.
                </p>
              ) : approval !== null && approval.items.length > 0 ? (
                <p>These {words} may run. dawg asks again if any of them changes.</p>
              ) : (
                <p>The project supplies no hooks or servers that need your consent.</p>
              )}
            </div>
          </Dialog.Description>
          {someNew && (
            <p className={styles.newNote}>
              The rest was approved before; those marked New were added or changed since.
            </p>
          )}
          {review.message !== null && (
            <p className={styles.message} role="alert">
              {review.message}
            </p>
          )}
          {review.phase !== "loading" && approval !== null && approval.items.length > 0 && (
            <ul className={styles.items} aria-label={`The ${words}`}>
              {approval.items.map((item) => (
                <ItemRow
                  key={`${item.kind}\n${item.source.path}\n${item.name}`}
                  item={item}
                  homeDir={homeDir}
                  fresh={isNew(item)}
                  dawgFolder={review.ofDawg === true ? review.projectName : null}
                />
              ))}
            </ul>
          )}
          <div className={styles.actions}>
            {waiting ? (
              <>
                {/* First, so it has focus when the dialog opens: approving has to be chosen. */}
                <Button disabled={saving} onClick={onDismiss}>
                  Not now
                </Button>
                <Button variant="primary" disabled={saving} onClick={onApprove}>
                  {saving ? (
                    <>
                      <Spinner size={12} />
                      Approving…
                    </>
                  ) : (
                    "Approve"
                  )}
                </Button>
              </>
            ) : (
              <Button onClick={onDismiss}>Close</Button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** The dialog, connected to the store: shown while a review is open. */
export function TrustDialogContainer() {
  const review = useAppStore((state) => state.trustReview);
  const homeDir = useAppStore((state) => state.homeDir);
  const actions = useActions();
  if (review === null) return null;
  return (
    <TrustDialog
      // Another project's review starts fresh.
      key={review.projectDir}
      review={review}
      homeDir={homeDir}
      onApprove={() => run(actions.answerTrustReview(true))}
      onDismiss={() => run(actions.answerTrustReview(false))}
    />
  );
}
