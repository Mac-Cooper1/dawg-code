import { run } from "../app/run.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Button, Spinner } from "../ui/index.ts";
import form from "./Form.module.css";
import styles from "./Proposal.module.css";
import { NewDawgCard } from "./Proposal.tsx";
import { WORDS } from "./words.ts";

/**
 * A dawg read from a folder someone exported (Phase 6, milestone 9): someone else's text, on the
 * same card as a dawg's suggestion, written out. Only the person's "Make" makes it, in `default`
 * mode and with nothing granted; an import asks for nothing.
 */
export function ImportDawg() {
  const importing = useAppStore((state) => state.dawgs.importing);
  const actions = useActions();
  if (importing === null) return null;
  const { folder, proposal, problem } = importing;
  return (
    <div className={form.page}>
      <div className={form.form}>
        <h2 className={form.title}>{WORDS.importTitle}</h2>
        <p className={form.note}>{WORDS.importFrom(folder)}</p>
        {proposal === null && problem === null && (
          <p className={form.note} role="status">
            <Spinner size={12} /> {WORDS.importReading}
          </p>
        )}
        {problem !== null && (
          <div className={styles.importProblem}>
            <p role="alert">{WORDS.importNotRead}</p>
            <p className={form.problem}>{problem}</p>
            <div className={form.actions}>
              <Button variant="primary" onClick={() => run(actions.importDawg())}>
                {WORDS.chooseAnotherFolder}
              </Button>
              <Button onClick={() => actions.cancelImport()}>{WORDS.cancel}</Button>
            </div>
          </div>
        )}
        {proposal !== null && (
          <div className={styles.importCard}>
            <p className={styles.written} role="note">
              {WORDS.importWarning}
            </p>
            <NewDawgCard
              key={folder}
              proposal={proposal}
              heading={WORDS.fromFolder}
              label={WORDS.fromFolder}
              refusal={importing.refusal}
              busy={importing.busy}
              notNow={WORDS.cancel}
              autoFocus
              onMake={(answer) => run(actions.makeImportedDawg(answer))}
              onNotNow={() => actions.cancelImport()}
            />
          </div>
        )}
      </div>
    </div>
  );
}
