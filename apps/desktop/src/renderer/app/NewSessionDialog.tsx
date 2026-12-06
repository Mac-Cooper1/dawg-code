/**
 * Starting a session in a git project: run it in the project folder, or in a new worktree of its
 * own (a separate checkout on a new branch `dawg/<name>`, made from a base branch). Shown while
 * the store's `newSessionOffer` is set; Enter starts the session.
 *
 * Round 5: when the project has agents, the session can run as one of them (`--agent` in the
 * command line), chosen here. Round 5 (review): it starts on the agent the `agent` setting names,
 * and the hint says which file names it; "None" runs the session as no agent at all.
 */
import { Dialog } from "radix-ui";
import { type FormEvent, useId, useState } from "react";
import { useActions, useAppStore } from "../state/store.ts";
import type { NewSessionOffer, WorktreeChoice } from "../state/types.ts";
import { worktreeNameProblem } from "../state/worktree-names.ts";
import { Button, Spinner } from "../ui/index.ts";
import styles from "./NewSessionDialog.module.css";
import { run } from "./run.ts";

export interface NewSessionDialogProps {
  offer: NewSessionOffer;
  /**
   * `worktree` null: the project folder. `agent` undefined: the one the `agent` setting names,
   * if any (so the engine applies its rules for a project's setting); null: none at all.
   */
  onStart(worktree: WorktreeChoice | null, agent: string | null | undefined): void;
  onCancel(): void;
}

export function NewSessionDialog({ offer, onStart, onCancel }: NewSessionDialogProps) {
  const [worktree, setWorktree] = useState(offer.worktree);
  const [name, setName] = useState(offer.suggestedName);
  const [base, setBase] = useState(offer.current ?? offer.branches[0] ?? "");
  const [touched, setTouched] = useState(false);
  // Untouched, the select follows the default, which arrives after the dialog opens.
  const [agent, setAgent] = useState<string | null>(null);
  const agents = offer.agents ?? [];
  const fallback = offer.defaultAgent ?? null;
  const selected = agent ?? fallback?.name ?? "";
  const chosen = agents.find((a) => a.name === selected) ?? null;
  const agentId = useId();
  const agentHintId = useId();
  const checkId = useId();
  const nameId = useId();
  const nameHintId = useId();
  const baseId = useId();

  const trimmed = name.trim();
  const problem = worktree ? worktreeNameProblem(trimmed) : null;
  const canStart = !offer.busy && (!worktree || (problem === null && base !== ""));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!canStart) return;
    const name = chosen === null ? "" : chosen.name;
    // The default goes unnamed, so a project's setting keeps the engine's rules for it.
    const pick = name === (fallback?.name ?? "") ? undefined : name === "" ? null : name;
    onStart(worktree ? { name: trimmed, base } : null, pick);
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !offer.busy) onCancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content className={styles.dialog} aria-describedby={undefined}>
          <Dialog.Title className={styles.title}>New session in {offer.projectName}</Dialog.Title>
          <form className={styles.form} onSubmit={submit} noValidate>
            <div className={styles.check}>
              <input
                id={checkId}
                type="checkbox"
                checked={worktree}
                disabled={offer.busy}
                onChange={(event) => setWorktree(event.target.checked)}
              />
              <label htmlFor={checkId} className={styles.checkLabel}>
                <span className={styles.checkTitle}>Run in a worktree</span>
                <span className={styles.checkText}>
                  A separate checkout on a new branch, so this session’s changes stay apart from
                  your own work and from other sessions.
                </span>
              </label>
            </div>
            {worktree && (
              <div className={styles.fields}>
                <div className={styles.field}>
                  <label className={styles.label} htmlFor={baseId}>
                    Start from
                  </label>
                  <select
                    id={baseId}
                    className={styles.select}
                    value={base}
                    disabled={offer.busy}
                    onChange={(event) => setBase(event.target.value)}
                  >
                    {offer.branches.map((branch) => (
                      <option key={branch} value={branch}>
                        {branch === offer.current ? `${branch} (current)` : branch}
                      </option>
                    ))}
                  </select>
                </div>
                <div className={styles.field}>
                  <label className={styles.label} htmlFor={nameId}>
                    Worktree name
                  </label>
                  <input
                    id={nameId}
                    className={styles.input}
                    value={name}
                    disabled={offer.busy}
                    spellCheck={false}
                    autoComplete="off"
                    aria-invalid={touched && problem !== null}
                    aria-describedby={nameHintId}
                    onChange={(event) => setName(event.target.value)}
                    onBlur={() => setTouched(true)}
                  />
                  <p id={nameHintId} className={styles.hint}>
                    {touched && problem !== null ? (
                      <span className={styles.problem}>{problem}</span>
                    ) : (
                      <>
                        Branch <code>dawg/{trimmed || "…"}</code> in{" "}
                        <code>.dawg/worktrees/{trimmed || "…"}</code>
                      </>
                    )}
                  </p>
                </div>
              </div>
            )}
            {agents.length > 0 && (
              <div className={styles.field}>
                <label className={styles.label} htmlFor={agentId}>
                  Agent
                </label>
                <select
                  id={agentId}
                  className={styles.select}
                  value={chosen === null ? "" : chosen.name}
                  disabled={offer.busy}
                  aria-describedby={agentHintId}
                  onChange={(event) => setAgent(event.target.value)}
                >
                  <option value="">None</option>
                  {agents.map((a) => (
                    <option key={a.name} value={a.name}>
                      {a.name}
                    </option>
                  ))}
                </select>
                <p id={agentHintId} className={styles.hint}>
                  {agentHint(chosen, fallback)}
                </p>
              </div>
            )}
            {offer.error !== null && (
              <p className={styles.error} role="alert">
                {offer.error}
              </p>
            )}
            <div className={styles.actions}>
              <Dialog.Close asChild>
                <Button disabled={offer.busy}>Cancel</Button>
              </Dialog.Close>
              <Button type="submit" variant="primary" disabled={!canStart} kbd="⏎">
                {offer.busy ? (
                  <>
                    <Spinner size={12} />
                    Making the worktree…
                  </>
                ) : (
                  "Start session"
                )}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** What the chosen agent means, and which settings file names the default. */
function agentHint(
  chosen: { name: string; description: string } | null,
  fallback: { name: string; file: string } | null,
): string {
  if (chosen === null) {
    return fallback === null
      ? "The session runs as dawg itself."
      : `The session runs as dawg itself, not as ${fallback.name}, the agent ${fallback.file} names.`;
  }
  const about = chosen.description || `The session runs as the ${chosen.name} agent.`;
  return fallback?.name === chosen.name
    ? `${about} It is the default here: ${fallback.file} names it.`
    : about;
}

/** The dialog, connected to the store: shown while a new session waits for its answer. */
export function NewSessionDialogContainer() {
  const offer = useAppStore((state) => state.newSessionOffer);
  const actions = useActions();
  if (offer === null) return null;
  return (
    <NewSessionDialog
      // A new offer (another project) starts from its own suggestions.
      key={`${offer.projectDir}\n${offer.suggestedName}`}
      offer={offer}
      onStart={(worktree, agent) =>
        run(actions.answerNewSessionOffer(agent === undefined ? { worktree } : { worktree, agent }))
      }
      onCancel={() => run(actions.answerNewSessionOffer(null))}
    />
  );
}
