/**
 * A subagent's own transcript, shown in place of its session's, in the same transcript
 * component, under a bar with the agent's type and task, how it is doing, and a way back. Esc
 * goes back too, unless something inside handles it first.
 *
 * Read-only while the agent works. Round 5: once its turn is over (done, failed, or stopped by
 * the person), a message field below lets the person give it more to do (`subagent.send`); it
 * goes on in the background, as when the model sends it a message. Enter sends, Shift+Enter
 * starts a new line.
 *
 * Going back puts focus on the agent card's "Open transcript" button, so the person is where
 * they left off.
 */
import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { GROUP_WORDS } from "../dawgs/group-words.ts";
import { HANDOFF_WORDS } from "../dawgs/handoff-words.ts";
import { agentPlacement, agentStatusText } from "../lib/agents.ts";
import type { SubagentPanelView } from "../state/types.ts";
import { Transcript } from "../transcript/Transcript.tsx";
import { focusMessageField } from "../ui/focus.ts";
import { Button } from "../ui/index.ts";
import styles from "./App.module.css";
import { isInOverlay } from "./commands/dispatch.ts";
import { isTypingTarget } from "./commands/keys.ts";
import panel from "./SubagentPanel.module.css";
import { SpeakerContext } from "./speaker.tsx";

export interface SubagentPanelProps {
  view: SubagentPanelView;
  homeDir: string;
  onClose(): void;
  onRetry(): void;
  onSetItemOpen(itemId: string, open: boolean): void;
  onOpenLink(url: string): void;
  /** Round 5: sends the person's message to the agent; resolves false when it failed. */
  onSend?(message: string): Promise<boolean>;
}

/** The states in which an agent takes a message from the person: its turn is over. */
const TAKES_MESSAGES: ReadonlySet<string> = new Set(["completed", "failed", "stopped"]);

/** The message field under an agent's transcript, for an agent whose turn is over. */
function AgentReply(props: {
  name: string;
  stopped: boolean;
  onSend(message: string): Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const hintId = useId();
  const canSend = !busy && text.trim() !== "";

  const send = async () => {
    if (!canSend) return;
    setBusy(true);
    try {
      if (await props.onSend(text)) setText("");
    } finally {
      setBusy(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void send();
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void send();
  };

  return (
    <form className={panel.reply} onSubmit={submit} aria-label={`Message to ${props.name}`}>
      <textarea
        className={panel.replyField}
        aria-label="Message to the agent"
        aria-describedby={hintId}
        placeholder={`Give ${props.name} more to do`}
        rows={2}
        value={text}
        disabled={busy}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className={panel.replyRow}>
        <p id={hintId} className={panel.replyHint}>
          {props.stopped
            ? "You stopped it. A message lets it go on, in the background."
            : "It goes on with your message in the background."}
        </p>
        <Button type="submit" variant="primary" size="sm" disabled={!canSend} kbd="⏎">
          Send
        </Button>
      </div>
    </form>
  );
}

const ignore = () => {};

/** Phase 6, milestone 6: in a teammate's run, the teammate speaks, not the chat's own dawg. */
function TeammateSpeaker({ name, children }: { name: string | null; children: ReactNode }) {
  if (name === null) return children;
  return (
    <SpeakerContext.Provider value={{ name, app: "Dawg Code" }}>{children}</SpeakerContext.Provider>
  );
}

/** Puts focus back on the card that opened the transcript, or in the message field. */
export function focusAgentCard(agentId: string): void {
  setTimeout(() => {
    const button = document.querySelector<HTMLButtonElement>(
      `main [data-agent-id="${CSS.escape(agentId)}"]`,
    );
    if (button) button.focus();
    else focusMessageField();
  }, 0);
}

export function SubagentPanel(props: SubagentPanelProps) {
  const { view } = props;
  const backRef = useRef<HTMLButtonElement>(null);
  const close = useRef(props.onClose);
  useLayoutEffect(() => {
    close.current = props.onClose;
  });

  // Showing the transcript moves focus to the way back, so VoiceOver reads the bar first.
  useEffect(() => {
    backRef.current?.focus({ preventScroll: true });
  }, []);

  // Esc goes back. In the capture phase, so the window's Esc (stop the running turn) never sees
  // it: the session's turn waits on this agent, and stopping it is not what Esc means here.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target;
      if (isTypingTarget(target) || isInOverlay(target)) return;
      const inMain = target instanceof Element && target.closest("main") !== null;
      if (!inMain && target !== document.body) return;
      event.preventDefault();
      event.stopPropagation();
      close.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const placement = agentPlacement(view.agent);
  const onSend = props.onSend;
  // Phase 6, milestone 6: a handoff's run is its teammate's, who takes no message from here; nor
  // does a group chat's member, whose work this is there (milestone 8).
  const member = view.agent.member ?? null;
  const teammate = view.agent.dawg ?? member;
  const replying =
    onSend !== undefined && teammate === null && TAKES_MESSAGES.has(view.agent.status);
  return (
    <>
      <section className={panel.bar} aria-labelledby="subagent-title">
        <Button
          ref={backRef}
          variant="ghost"
          size="sm"
          className={panel.back}
          kbd="esc"
          aria-keyshortcuts="Escape"
          onClick={props.onClose}
        >
          {member !== null
            ? GROUP_WORDS.back
            : teammate === null
              ? "Back to the session"
              : HANDOFF_WORDS.back}
        </Button>
        <div className={panel.heading}>
          <h2 id="subagent-title" className={panel.title} title={view.title}>
            {view.title}
          </h2>
          <p className={panel.status} data-status={view.agent.status}>
            {agentStatusText(view.agent)}
            {placement !== null && ` · ${placement}`}
            {!replying && " · read-only"}
          </p>
        </div>
      </section>
      <div className={styles.transcript}>
        {view.error !== null && !view.transcript?.loaded ? (
          <div className={panel.problem} role="alert">
            <p>{view.error}</p>
            <Button size="sm" onClick={props.onRetry}>
              Try again
            </Button>
          </div>
        ) : view.transcript ? (
          <TeammateSpeaker name={teammate?.name ?? null}>
            <Transcript
              sessionId={view.agent.sessionId}
              view={view.transcript}
              homeDir={props.homeDir}
              autoFocusPendingCard={false}
              onSetItemOpen={props.onSetItemOpen}
              onShowCardAgain={ignore}
              onRespondPermission={ignore}
              onRespondQuestion={ignore}
              onRespondPlan={ignore}
              onRespondElicitation={ignore}
              onOpenLink={props.onOpenLink}
            />
          </TeammateSpeaker>
        ) : (
          <p className={styles.loading}>
            {teammate === null
              ? "Loading the agent's transcript…"
              : HANDOFF_WORDS.loadingWork(teammate.name)}
          </p>
        )}
      </div>
      {replying && (
        <AgentReply
          name={view.agent.name ?? `the ${view.agent.agentType} agent`}
          stopped={view.agent.stoppedByPerson === true}
          onSend={onSend}
        />
      )}
    </>
  );
}
