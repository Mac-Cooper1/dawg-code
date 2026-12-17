import { DOCK_WIDTH, SIDEBAR_WIDTH } from "../../shared/bridge.ts";
import { DawgsMain } from "../dawgs/DawgsMain.tsx";
import { Roster } from "../dawgs/Roster.tsx";
import { selectDawgsTitleBar } from "../dawgs/select.ts";
import { RewindDialogContainer } from "../rewind/RewindDialog.tsx";
import { SidebarContainer } from "../sidebar/SidebarContainer.tsx";
import { shownChat } from "../state/dawgs.ts";
import { selectChrome, selectSelectedSessionId, selectTitleBar } from "../state/selectors.ts";
import { useActions, useAppStore, useAppStoreApi } from "../state/store.ts";
import styles from "./App.module.css";
import { Dock } from "./Dock.tsx";
import { EmptyMain } from "./EmptyMain.tsx";
import { NewSessionDialogContainer } from "./NewSessionDialog.tsx";
import { Notices } from "./Notices.tsx";
import { ResizeHandle } from "./ResizeHandle.tsx";
import { run } from "./run.ts";
import { SessionArea } from "./SessionArea.tsx";
import { SplitView, useSessionDrop } from "./SplitView.tsx";
import { TitleBar } from "./TitleBar.tsx";

/**
 * The sessions view: title bar across the top; below it the sidebar, the main column (notices,
 * transcript, composer; round 6, or two sessions side by side) and the pane dock, with resize
 * handles between them.
 */
export function MainWindow() {
  const chrome = useAppStore(selectChrome);
  // Phase 6: the Dawgs side has the same frame, with the roster in the sidebar and a dawg's chat
  // in place of the session: the panes follow it.
  const dawgs = chrome.view === "dawgs";
  const titleBar = useAppStore(dawgs ? selectDawgsTitleBar : selectTitleBar);
  const selectedId = useAppStore((state) =>
    dawgs ? shownChat(state.layout) : selectSelectedSessionId(state),
  );
  // Round 6: two sessions side by side; the focused side's is `selectedId`.
  const split = useAppStore((state) => (dawgs ? null : state.layout.split));
  const actions = useActions();
  const store = useAppStoreApi();
  // Phase 6: a chat's id can be known before the chat is open; its panes wait for it.
  const dockShown = chrome.dockOpen && selectedId !== null && titleBar.sessionId !== null;
  const drop = useSessionDrop((id, side) => {
    if (dawgs) return;
    const session = store.getState().sessions[id];
    if (session !== undefined && !session.summary.archived) actions.openBeside(id, side);
  });

  return (
    <div className={styles.window}>
      <TitleBar
        view={titleBar}
        theme={chrome.theme}
        sidebarOpen={chrome.sidebarOpen}
        dockOpen={dockShown}
        dockPane={chrome.dockPane}
        onToggleSidebar={() => actions.setSidebarOpen(!chrome.sidebarOpen)}
        onTogglePane={(pane) => {
          if (dockShown && chrome.dockPane === pane) actions.closeDock();
          else actions.openPane(pane);
        }}
        onSetAppearance={(appearance) => run(actions.setAppearance(appearance))}
        split={split !== null}
        dawgs={dawgs}
      />
      <div className={styles.body}>
        {chrome.sidebarOpen && (
          <>
            {dawgs ? <Roster /> : <SidebarContainer />}
            <ResizeHandle
              label="Resize the sidebar"
              value={chrome.sidebarWidth}
              min={SIDEBAR_WIDTH.min}
              max={SIDEBAR_WIDTH.max}
              defaultValue={SIDEBAR_WIDTH.default}
              edge="right"
              onChange={(width) => actions.setSidebarWidth(width)}
            />
          </>
        )}
        <main className={styles.main} {...drop.handlers}>
          <Notices
            notices={chrome.notices}
            connection={chrome.connection}
            onDismiss={(id) => actions.dismissNotice(id)}
          />
          {dawgs ? (
            <DawgsMain />
          ) : split !== null ? (
            <SplitView split={split} />
          ) : selectedId !== null ? (
            <SessionArea key={selectedId} sessionId={selectedId} />
          ) : (
            <EmptyMain onNewSession={() => run(actions.newSession())} />
          )}
          {drop.zones}
        </main>
        {dockShown && (
          <>
            <ResizeHandle
              label="Resize the panes"
              value={chrome.dockWidth}
              min={DOCK_WIDTH.min}
              max={DOCK_WIDTH.max}
              defaultValue={DOCK_WIDTH.default}
              edge="left"
              onChange={(width) => actions.setDockWidth(width)}
            />
            <Dock
              pane={chrome.dockPane}
              view={titleBar}
              width={chrome.dockWidth}
              onSelectPane={(pane) => actions.openPane(pane)}
              onClose={() => actions.closeDock()}
            />
          </>
        )}
      </div>
      <NewSessionDialogContainer />
      <RewindDialogContainer />
    </div>
  );
}
