/**
 * "Restart to update": shown only once an update has downloaded, in the title bar and in Settings →
 * General's Updates. Nothing restarts by itself; the update also installs whenever dawg-code
 * quits. When sessions are working, the person is asked first, since restarting stops them.
 */
import { useContext, useState } from "react";
import { getBridge } from "../bridge/index.ts";
import { AppStoreContext } from "../state/store.ts";
import type { AppStore } from "../state/types.ts";
import { Button, ConfirmDialog } from "../ui/index.ts";
import styles from "./Updates.module.css";
import { useUpdateState } from "./useUpdateState.ts";

/** Sessions in this window with a turn under way. */
export function workingSessions(state: AppStore): number {
  let count = 0;
  for (const session of Object.values(state.sessions)) {
    if (session.status === "working" || session.activeTurnId !== null) count += 1;
  }
  return count;
}

export interface RestartToUpdateProps {
  /** "titlebar": the quiet button beside the theme switch. Default "settings". */
  place?: "titlebar" | "settings";
}

export function RestartToUpdate(props: RestartToUpdateProps) {
  const state = useUpdateState();
  // The window's store when there is one (a bare title bar in a test has none): read when the
  // button is pressed, so the button does not redraw with every session's progress.
  const store = useContext(AppStoreContext);
  const [working, setWorking] = useState<number | null>(null);
  if (state === null || state.status !== "ready") return null;

  const version = state.availableVersion ?? "";
  const restart = () => {
    getBridge()
      .updates.restart()
      .catch(() => undefined);
  };
  const choose = () => {
    const count = store === null ? 0 : workingSessions(store.getState());
    if (count > 0) setWorking(count);
    else restart();
  };
  const titlebar = props.place === "titlebar";
  return (
    <>
      <Button
        variant={titlebar ? "ghost" : "primary"}
        size="sm"
        icon="download"
        className={titlebar ? styles.titlebarButton : undefined}
        title={version === "" ? undefined : `Version ${version} is downloaded`}
        aria-label={version === "" ? undefined : `Restart to update to version ${version}`}
        onClick={choose}
      >
        Restart to update
      </Button>
      <ConfirmDialog
        open={working !== null}
        onOpenChange={(open) => {
          if (!open) setWorking(null);
        }}
        title="Restart to update now?"
        confirmLabel="Restart"
        onConfirm={restart}
      >
        {working === 1
          ? "A session is working. Restarting stops it now. "
          : `${working ?? 0} sessions are working. Restarting stops them now. `}
        The update also installs by itself when you quit dawg-code.
      </ConfirmDialog>
    </>
  );
}
