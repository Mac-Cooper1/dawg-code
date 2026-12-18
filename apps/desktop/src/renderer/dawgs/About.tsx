import type { Dawg } from "@dawg/protocol";
import { useMemo, useState } from "react";
import { run } from "../app/run.ts";
import { MODE_INFO } from "../lib/modes.ts";
import {
  changedFields,
  changedGrants,
  type DawgFields,
  NO_GRANT_EDITS,
  savedFields,
  shownGrants,
} from "../state/dawgs.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Button, Icon } from "../ui/index.ts";
import { DawgPicture } from "./DawgPicture.tsx";
import { DeleteDawg } from "./DeleteDawg.tsx";
import { PictureChoice, problemOf, SkillChips, TextField, ToolChips } from "./Fields.tsx";
import styles from "./Form.module.css";
import { FolderGrants, McpGrants, SiteGrants } from "./Grants.tsx";
import { HandoffGrants } from "./HandoffGrants.tsx";
import { DawgLimits } from "./Limits.tsx";
import { ModeMenu } from "./ModeMenu.tsx";
import { MODE_WORDS, WORDS } from "./words.ts";

/**
 * Who a dawg is and what it can use. Text and lists are sent with Save changes, the fields changed
 * here and only those. The mode is set at once, here and in the header.
 *
 * What it may reach beside its own folder (MCP servers, folders, sites: milestone 3's grants) is
 * changed here too and sent with the rest; whom it may hand work to comes with milestone 6.
 */
export function About(props: { dawg: Dawg }) {
  const { dawg } = props;
  const { id } = dawg;
  const dawgs = useAppStore((state) => state.dawgs);
  const actions = useActions();
  const [deleting, setDeleting] = useState(false);
  const saved = useMemo(() => savedFields(dawgs, id), [dawgs, id]);
  const changed = useMemo(() => changedFields(dawgs, id), [dawgs, id]);
  const grantSteps = useMemo(() => changedGrants(dawgs, id), [dawgs, id]);
  const baseGrants = dawgs.details[id]?.grants ?? null;
  const edits = dawgs.edits[id];
  // The instructions are read when the page opens; the rest would show a moment without them.
  if (saved === null) return <div className={styles.about} aria-busy="true" />;

  const fields: DawgFields = { ...saved, ...edits?.fields };
  const refusal = edits?.refusal ?? null;
  const saving = edits?.saving ?? false;
  const change = (next: Partial<DawgFields>) => actions.editDawg(id, next);
  const unsaved = Object.keys(changed).length > 0 || grantSteps.length > 0;
  const grants =
    baseGrants === null ? null : shownGrants(baseGrants, edits?.grants ?? NO_GRANT_EDITS);
  const grantProps =
    grants === null
      ? null
      : { dawgId: id, name: dawg.name, grants, refusal: edits?.grantRefusal ?? null };
  const takesBack = grantSteps.some((step) => step.op === "revoke");
  return (
    <div className={styles.about}>
      <div className={styles.page}>
        <div className={styles.columns}>
          <section aria-label={WORDS.who}>
            <h3 className={styles.heading}>{WORDS.who}</h3>
            <div className={styles.identity}>
              <DawgPicture picture={fields.picture} size={84} dawgId={id} />
              <div className={styles.stack}>
                <TextField
                  label={WORDS.name}
                  value={fields.name}
                  problem={problemOf(refusal, "name")}
                  onChange={(name) => change({ name })}
                />
                <TextField
                  label={WORDS.role}
                  value={fields.role}
                  problem={problemOf(refusal, "role")}
                  onChange={(role) => change({ role })}
                />
              </div>
            </div>
            <div className={styles.field}>
              <TextField
                label={WORDS.description}
                rows={2}
                value={fields.description}
                problem={problemOf(refusal, "description")}
                onChange={(description) => change({ description })}
              />
            </div>
            <div className={styles.field}>
              <PictureChoice
                picture={fields.picture}
                problem={problemOf(refusal, "picture")}
                onChange={(picture) => change({ picture })}
              />
            </div>
            <div className={styles.field}>
              <TextField
                label={WORDS.instructions}
                rows={9}
                value={fields.instructions}
                problem={problemOf(refusal, "instructions")}
                note={dawgs.details[id]?.problem ?? null}
                onChange={(instructions) => change({ instructions })}
              />
            </div>
          </section>
          <section aria-label={`${WORDS.canUse}. ${WORDS.mayDo}`}>
            <h3 className={styles.heading}>{WORDS.canUse}</h3>
            <div className={styles.field}>
              <ToolChips
                tools={fields.tools}
                problem={problemOf(refusal, "tools")}
                onChange={(tools) => change({ tools })}
              />
            </div>
            <div className={styles.field}>
              <SkillChips
                skills={fields.skills}
                problem={problemOf(refusal, "skills")}
                onChange={(skills) => change({ skills })}
              />
            </div>
            {grantProps !== null && (
              <div className={styles.field}>
                <McpGrants {...grantProps} />
              </div>
            )}
            <h3 className={`${styles.heading} ${styles.next}`}>{WORDS.mayDo}</h3>
            <div className={styles.card}>
              <Icon name="shield" />
              <span className={styles.cardText}>
                <span className={styles.cardTitle}>{MODE_INFO[dawg.mode].label}</span>
                <span className={styles.cardLine}>{MODE_WORDS[dawg.mode]}</span>
              </span>
              <ModeMenu dawg={dawg}>
                <Button size="sm" aria-label={`${WORDS.change}: ${WORDS.modeHead(dawg.name)}`}>
                  {WORDS.change}
                </Button>
              </ModeMenu>
            </div>
            {/* Milestone 6: whom it may hand work to, given at once, as the mode is. */}
            <div className={`${styles.field} ${styles.next}`}>
              <HandoffGrants dawg={dawg} />
            </div>
            {grantProps !== null && (
              <>
                <FolderGrants {...grantProps} />
                <SiteGrants {...grantProps} />
              </>
            )}
            {/* Milestone 13: its own limits on runs, saved one at a time. */}
            <DawgLimits dawg={dawg} />
            <div className={styles.buttons}>
              <Button
                icon="copy"
                onClick={() => run(actions.newDawg({ kind: "dawg", dawgId: id }))}
              >
                {WORDS.copy}
              </Button>
              <Button variant="danger" onClick={() => setDeleting(true)}>
                {WORDS.deleteNamed(dawg.name)}
              </Button>
            </div>
          </section>
        </div>
      </div>
      {(unsaved || saving) && (
        <section className={styles.bar} aria-label={WORDS.save}>
          <span className={styles.barText} role="status">
            {refusal !== null && refusal.field === null
              ? refusal.message
              : WORDS.changed(dawg.name)}
            {takesBack && <span className={styles.barStops}>{WORDS.takesBack(dawg.name)}</span>}
          </span>
          <Button variant="ghost" disabled={saving} onClick={() => actions.putBackDawg(id)}>
            {WORDS.putBack}
          </Button>
          <Button variant="primary" disabled={saving} onClick={() => run(actions.saveDawg(id))}>
            {saving ? WORDS.saving : WORDS.save}
          </Button>
        </section>
      )}
      <DeleteDawg dawgId={id} name={dawg.name} open={deleting} onOpenChange={setDeleting} />
    </div>
  );
}
