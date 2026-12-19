import type { Dawg } from "@dawg/protocol";
import { Tabs } from "radix-ui";
import { run } from "../app/run.ts";
import pill from "../composer/Composer.module.css";
import { TONE_CLASS } from "../composer/ModeMenu.tsx";
import { MODE_INFO } from "../lib/modes.ts";
import { unreadCount } from "../state/dawg-activity.ts";
import { DAWG_PAGES, type DawgPage as Page } from "../state/dawgs.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Icon } from "../ui/index.ts";
import { About } from "./About.tsx";
import { ActivityView } from "./ActivityView.tsx";
import { BackgroundOfferContainer } from "./BackgroundOffer.tsx";
import { ChatsMenu } from "./ChatsMenu.tsx";
import { ChatView } from "./ChatView.tsx";
import styles from "./DawgPage.module.css";
import { DawgPicture } from "./DawgPicture.tsx";
import { JobsView } from "./JobsView.tsx";
import { nextPhrase } from "./job-schedule.ts";
import { JOB_WORDS } from "./job-words.ts";
import { MemoryView } from "./MemoryView.tsx";
import { ModeMenu } from "./ModeMenu.tsx";
import { REPORT_WORDS } from "./report-words.ts";
import { nextJobAt, stateLine, toneOf } from "./select.ts";
import { WorkspaceView } from "./WorkspaceView.tsx";
import { STATE_NAMES, WORDS } from "./words.ts";

const PAGE_NAMES: Readonly<Record<Page, string>> = {
  chat: WORDS.chat,
  activity: REPORT_WORDS.activity,
  jobs: JOB_WORDS.jobs,
  workspace: WORDS.workspace,
  memory: WORDS.memory,
  about: WORDS.about,
};

/** One dawg: who it is and how it is doing at the top, then its chat or what there is to it. */
export function DawgPage(props: { dawg: Dawg; page: Page; chatId: string | null }) {
  const { dawg, page, chatId } = props;
  const { id, name, state, mode } = dawg;
  const actions = useActions();
  // Named beside the tab only away from the main chat, which is all most people ever have.
  const chatTitle = useAppStore((store) => {
    if (chatId === null || (store.dawgs.mainChats[id] ?? chatId) === chatId) return null;
    return store.sessions[chatId]?.summary.title ?? WORDS.untitledChat;
  });
  // Milestone 15: resting, it says when it runs a job next.
  const next = nextJobAt(dawg);
  const line =
    state === "paused"
      ? WORDS.pausedLine
      : (stateLine(dawg) ??
        (next === null
          ? STATE_NAMES.resting
          : JOB_WORDS.restingNext(nextPhrase(next, Date.now()))));
  // Milestone 13: reports to read, counted on the Activity tab.
  const unread = useAppStore((store) => unreadCount(store.dawgs.runs[id]));
  return (
    <Tabs.Root
      className={styles.page}
      value={page}
      onValueChange={(value) => {
        const next = DAWG_PAGES.find((one) => one === value);
        if (next !== undefined) actions.openDawg(id, next);
      }}
    >
      {/* Not a landmark: the title bar is the window's header. */}
      <div className={styles.head}>
        <div className={styles.who}>
          <DawgPicture picture={dawg.picture} size={40} state={state} dawgId={id} />
          <div className={styles.whoText}>
            <h2 className={styles.name}>
              <span className={styles.nameText}>{name}</span>
              <span className={styles.role}>{dawg.role}</span>
            </h2>
            <span className={styles.line} data-tone={toneOf(state)}>
              {line}
            </span>
          </div>
        </div>
        <Tabs.List className={styles.tabs} aria-label={WORDS.pages(name)}>
          {DAWG_PAGES.map((one) => {
            const on = one === page;
            const chats = on && one === "chat";
            return (
              <div
                key={one}
                className={styles.tab}
                data-on={on ? "true" : undefined}
                role="presentation"
              >
                <Tabs.Trigger
                  value={one}
                  className={styles.trigger}
                  data-chats={chats}
                  aria-label={
                    one === "activity" && unread > 0
                      ? `${PAGE_NAMES[one]}, ${REPORT_WORDS.toRead(unread)}`
                      : undefined
                  }
                >
                  {PAGE_NAMES[one]}
                  {chats && chatTitle !== null && <span className={styles.chat}>{chatTitle}</span>}
                  {one === "activity" && unread > 0 && (
                    <span className={styles.count} aria-hidden="true">
                      {unread}
                    </span>
                  )}
                </Tabs.Trigger>
                {chats && <ChatsMenu dawg={dawg} chatId={chatId} />}
              </div>
            );
          })}
        </Tabs.List>
        <div className={styles.controls}>
          <ModeMenu dawg={dawg}>
            <button
              type="button"
              className={`${pill.pill} ${TONE_CLASS[MODE_INFO[mode].tone] ?? ""}`}
              aria-label={WORDS.mode(MODE_INFO[mode].label)}
            >
              <Icon name="shield" size={14} />
              {MODE_INFO[mode].label}
              <Icon name="chevron-down" size={12} />
            </button>
          </ModeMenu>
          <button
            type="button"
            className={pill.pill}
            aria-label={`${dawg.paused ? WORDS.resume : WORDS.pause} ${name}`}
            onClick={() => run(actions.setDawgPaused(id, !dawg.paused))}
          >
            <Icon name={dawg.paused ? "play" : "pause"} size={14} />
            <span className={styles.pauseText}>{dawg.paused ? WORDS.resume : WORDS.pause}</span>
          </button>
        </div>
      </div>
      <Tabs.Content value="chat" className={styles.view} tabIndex={-1}>
        <WaitingRun dawg={dawg} />
        {/* Milestone 16: the offer made at the first job, until milestone 15 places it. */}
        <BackgroundOfferContainer dawgId={id} />
        <ChatView dawg={dawg} chatId={chatId} />
      </Tabs.Content>
      <Tabs.Content value="activity" className={styles.view} tabIndex={-1}>
        <ActivityView key={id} dawg={dawg} />
      </Tabs.Content>
      <Tabs.Content value="jobs" className={styles.view} tabIndex={-1}>
        <JobsView key={id} dawg={dawg} />
      </Tabs.Content>
      <Tabs.Content value="workspace" className={styles.view} tabIndex={-1}>
        <WorkspaceView key={id} dawg={dawg} />
      </Tabs.Content>
      <Tabs.Content value="memory" className={styles.view} tabIndex={-1}>
        <MemoryView key={id} dawg={dawg} />
      </Tabs.Content>
      <Tabs.Content value="about" className={styles.view} tabIndex={-1}>
        <About key={id} dawg={dawg} />
      </Tabs.Content>
    </Tabs.Root>
  );
}

/**
 * Milestone 13: above a chat, a strip to any run of the dawg's that waits on the person, which is
 * answered in its own transcript.
 */
function WaitingRun(props: { dawg: Dawg }) {
  const { dawg } = props;
  const actions = useActions();
  const waiting = useAppStore((store) =>
    Object.values(store.dawgs.runs[dawg.id] ?? {}).find((run) => run.status === "waiting"),
  );
  if (waiting === undefined) return null;
  const why = dawg.state === "needs-you" ? dawg.stateDetail : null;
  return (
    <div className={styles.strip} role="status">
      <span className={styles.stripText}>{REPORT_WORDS.strip(dawg.name, why)}</span>
      <button
        type="button"
        className={styles.stripButton}
        onClick={() => actions.openRun(dawg.id, waiting.runId)}
      >
        {REPORT_WORDS.openRun}
      </button>
    </div>
  );
}
