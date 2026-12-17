import { ToggleGroup } from "radix-ui";
import { type FormEvent, useEffect, useId, useRef } from "react";
import { run } from "../app/run.ts";
import { formHandle } from "../state/dawgs.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Button, Icon } from "../ui/index.ts";
import { DawgPicture } from "./DawgPicture.tsx";
import {
  ChipGroup,
  PictureChoice,
  problemOf,
  SkillChips,
  TextField,
  ToggleChip,
  ToolChips,
} from "./Fields.tsx";
import styles from "./Form.module.css";
import proposal from "./Proposal.module.css";
import { selectRoster } from "./select.ts";
import { WORDS } from "./words.ts";

/** The fields folded away at first: a refusal about one of them unfolds it. */
const FOLDED: ReadonlySet<string> = new Set([
  "picture",
  "handle",
  "instructions",
  "tools",
  "skills",
]);

/** One small form: a role to start from, then a name, a role and what it does. */
export function NewDawg() {
  const form = useAppStore((state) => state.dawgs.form);
  const roles = useAppStore((state) => state.dawgs.startingRoles);
  const handle = useAppStore((state) =>
    state.dawgs.form === null ? "" : formHandle(state.dawgs, state.dawgs.form),
  );
  const entries = useAppStore(selectRoster);
  const copied = useAppStore((state) => {
    const from = state.dawgs.form?.from;
    return from?.kind === "dawg" ? (state.dawgs.dawgs[from.dawgId]?.name ?? null) : null;
  });
  const actions = useActions();
  const titleId = useId();
  const rolesId = useId();
  const moreId = useId();
  const more = useRef<HTMLDivElement>(null);
  const refusedField = form?.refusal?.field ?? null;
  const unfolded = form?.more ?? false;
  // The window opened on a form that was never started (a relaunch): start one.
  const missing = form === null;
  useEffect(() => {
    if (missing) run(actions.newDawg());
  }, [missing, actions]);
  useEffect(() => {
    if (refusedField !== null && FOLDED.has(refusedField) && !unfolded) {
      actions.changeNewDawg({ more: true });
    }
  }, [refusedField, unfolded, actions]);
  if (form === null) return null;

  const { refusal, busy } = form;
  const name = form.name.trim();
  const change = actions.changeNewDawg;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name !== "") run(actions.makeDawg());
  };
  const showPictures = () => {
    change({ more: true });
    setTimeout(() => more.current?.querySelector<HTMLElement>("[role='radio']")?.focus(), 0);
  };
  return (
    <div className={styles.page}>
      <form className={styles.form} aria-labelledby={titleId} onSubmit={submit}>
        <div className={proposal.titleRow}>
          <h2 id={titleId} className={styles.title}>
            {copied === null ? WORDS.newDawg : WORDS.copyOf(copied)}
          </h2>
          {/* Milestone 9: or someone else's, from a folder, on its own card. */}
          <Button size="sm" variant="ghost" onClick={() => run(actions.importDawg())}>
            {WORDS.importDawg}
          </Button>
        </div>
        <div className={styles.section}>
          <span className={styles.label} id={rolesId}>
            {WORDS.startRole}
          </span>
          <ToggleGroup.Root
            type="single"
            className={styles.roles}
            aria-labelledby={rolesId}
            value={form.from?.kind === "startingRole" ? form.from.id : ""}
            onValueChange={(id) => {
              run(actions.startNewDawgFrom(id === "" ? null : { kind: "startingRole", id }));
            }}
          >
            {roles.map((role) => (
              <ToggleGroup.Item key={role.id} value={role.id} className={styles.role}>
                {role.picture !== undefined && <DawgPicture picture={role.picture} size={40} />}
                {role.role}
              </ToggleGroup.Item>
            ))}
          </ToggleGroup.Root>
        </div>
        <div className={`${styles.section} ${styles.identity}`}>
          <button
            type="button"
            className={styles.face}
            aria-label={WORDS.changePicture}
            title={WORDS.changePicture}
            onClick={showPictures}
          >
            <DawgPicture picture={form.picture} size={84} />
          </button>
          <div className={styles.pair}>
            <TextField
              label={WORDS.name}
              placeholder={WORDS.namePlaceholder}
              value={form.name}
              problem={problemOf(refusal, "name")}
              autoFocus
              onChange={(value) => change({ name: value })}
            />
            <TextField
              label={WORDS.role}
              placeholder={WORDS.rolePlaceholder}
              value={form.role}
              problem={problemOf(refusal, "role")}
              onChange={(value) => change({ role: value })}
            />
          </div>
        </div>
        <div className={styles.section}>
          <TextField
            label={WORDS.description}
            placeholder={WORDS.descriptionPlaceholder}
            rows={2}
            value={form.description}
            problem={problemOf(refusal, "description")}
            onChange={(value) => change({ description: value })}
          />
        </div>
        <div className={styles.section}>
          <button
            type="button"
            className={styles.fold}
            aria-expanded={form.more}
            aria-controls={form.more ? moreId : undefined}
            onClick={() => change({ more: !form.more })}
          >
            <Icon name="chevron-right" size={14} className={styles.chevron ?? ""} />
            {WORDS.moreOptions}
          </button>
        </div>
        {form.more && (
          <div ref={more} id={moreId}>
            <div className={styles.field}>
              <PictureChoice
                picture={form.picture}
                problem={problemOf(refusal, "picture")}
                onChange={(picture) => change({ picture })}
              />
            </div>
            <div className={styles.section}>
              <TextField
                label={WORDS.handle}
                mono
                value={handle}
                problem={problemOf(refusal, "handle")}
                onChange={(value) => change({ handle: value })}
              />
            </div>
            <div className={styles.section}>
              <TextField
                label={WORDS.instructions}
                rows={8}
                value={form.instructions}
                problem={problemOf(refusal, "instructions")}
                onChange={(value) => change({ instructions: value })}
              />
            </div>
            <div className={styles.section}>
              <ToolChips
                tools={form.tools}
                problem={problemOf(refusal, "tools")}
                onChange={(tools) => change({ tools })}
              />
            </div>
            <div className={styles.section}>
              <SkillChips
                skills={form.skills}
                problem={problemOf(refusal, "skills")}
                onChange={(skills) => change({ skills })}
              />
            </div>
            {entries.some((entry) => entry.kind === "dawg") && (
              <div className={styles.section}>
                <ChipGroup label={WORDS.startCopy}>
                  {entries.map((entry) =>
                    entry.kind === "dawg" ? (
                      <ToggleChip
                        key={entry.id}
                        name={entry.dawg.name}
                        on={form.from?.kind === "dawg" && form.from.dawgId === entry.id}
                        before={
                          <DawgPicture picture={entry.dawg.picture} size={16} dawgId={entry.id} />
                        }
                        onToggle={(on) =>
                          run(
                            actions.startNewDawgFrom(
                              on ? { kind: "dawg", dawgId: entry.id } : null,
                            ),
                          )
                        }
                      />
                    ) : null,
                  )}
                </ChipGroup>
              </div>
            )}
          </div>
        )}
        {refusal !== null && refusal.field === null && (
          <p className={`${styles.problem} ${styles.section}`} role="alert">
            {refusal.message}
          </p>
        )}
        <div className={styles.actions}>
          <Button type="submit" variant="primary" disabled={name === "" || busy}>
            {busy ? WORDS.making(name) : WORDS.make(name)}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => actions.cancelNewDawg()}>
            {WORDS.cancel}
          </Button>
          <p className={styles.promise}>{WORDS.promise}</p>
        </div>
      </form>
    </div>
  );
}
