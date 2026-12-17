import type { Dawg } from "@dawg/protocol";
import { Tabs } from "radix-ui";
import { run } from "../app/run.ts";
import pill from "../composer/Composer.module.css";
import { TONE_CLASS } from "../composer/ModeMenu.tsx";
import { MODE_INFO } from "../lib/modes.ts";
import { DAWG_PAGES, type DawgPage as Page } from "../state/dawgs.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Icon } from "../ui/index.ts";
import { About } from "./About.tsx";
import { ChatsMenu } from "./ChatsMenu.tsx";
import { ChatView } from "./ChatView.tsx";
import styles from "./DawgPage.module.css";
import { DawgPicture } from "./DawgPicture.tsx";
import { MemoryView } from "./MemoryView.tsx";
import { ModeMenu } from "./ModeMenu.tsx";
import { stateLine, toneOf } from "./select.ts";
import { WorkspaceView } from "./WorkspaceView.tsx";
import { STATE_NAMES, WORDS } from "./words.ts";

const PAGE_NAMES: Readonly<Record<Page, string>> = {
  chat: WORDS.chat,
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
  const line = state === "paused" ? WORDS.pausedLine : (stateLine(dawg) ?? STATE_NAMES.resting);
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
                <Tabs.Trigger value={one} className={styles.trigger} data-chats={chats}>
                  {PAGE_NAMES[one]}
                  {chats && chatTitle !== null && <span className={styles.chat}>{chatTitle}</span>}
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
        <ChatView dawg={dawg} chatId={chatId} />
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
