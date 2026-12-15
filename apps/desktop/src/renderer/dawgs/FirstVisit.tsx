import { run } from "../app/run.ts";
import { useActions, useAppStore } from "../state/store.ts";
import styles from "./AllDawgs.module.css";
import { DawgPicture } from "./DawgPicture.tsx";
import { WORDS } from "./words.ts";

/** Nobody yet: what a dawg is, in a sentence, and a role to start with. */
export function FirstVisit() {
  const roles = useAppStore((state) => state.dawgs.startingRoles);
  const actions = useActions();
  return (
    <div className={styles.page}>
      <div className={styles.first}>
        <h2 className={styles.headline}>{WORDS.first}</h2>
        <p className={styles.lead}>{WORDS.what}</p>
        <ul className={styles.roles}>
          {roles.map((role) => (
            <li key={role.id}>
              <button
                type="button"
                className={styles.roleCard}
                onClick={() => run(actions.newDawg({ kind: "startingRole", id: role.id }))}
              >
                {role.picture !== undefined && <DawgPicture picture={role.picture} size={64} />}
                <span>
                  <span className={styles.roleName}>{role.role}</span>
                  <span className={styles.roleText}>{role.description}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
        <p className={styles.own}>
          <button type="button" className={styles.link} onClick={() => run(actions.newDawg())}>
            {WORDS.ownRole}
          </button>
        </p>
      </div>
    </div>
  );
}
