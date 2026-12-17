import { ariaKeyShortcut } from "../app/commands/keys.ts";
import { SHORTCUTS } from "../app/commands/shortcuts.ts";
import { usePlatformOs } from "../app/platform.tsx";
import { countNeedingPerson, sideShown } from "../state/dawgs.ts";
import { useActions, useAppStore } from "../state/store.ts";
import styles from "./SideSwitch.module.css";
import { WORDS } from "./words.ts";

/**
 * The two sides of the window: coding sessions, and dawgs. The count says how many dawgs need the
 * person, from either side.
 */
export function SideSwitch() {
  const os = usePlatformOs();
  const side = useAppStore((state) => sideShown(state.layout));
  const need = useAppStore((state) => countNeedingPerson(state.dawgs));
  const actions = useActions();
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is for a form's fields.
    <div className={styles.switch} role="group" aria-label={WORDS.show}>
      <button
        type="button"
        className={styles.side}
        aria-pressed={side === "sessions"}
        aria-keyshortcuts={ariaKeyShortcut(SHORTCUTS.code, os)}
        onClick={() => actions.setView("sessions")}
      >
        {WORDS.code}
      </button>
      <button
        type="button"
        className={styles.side}
        aria-pressed={side === "dawgs"}
        // One string: hidden text after the label picks up a stray space in Chromium's name.
        aria-label={need === 0 ? WORDS.tab : `${WORDS.tab}, ${WORDS.needYou(need)}`}
        aria-keyshortcuts={ariaKeyShortcut(SHORTCUTS.dawgs, os)}
        onClick={() => actions.setView("dawgs")}
      >
        {WORDS.tab}
        {need > 0 && (
          <span className={styles.count} aria-hidden="true">
            {need}
          </span>
        )}
      </button>
    </div>
  );
}
