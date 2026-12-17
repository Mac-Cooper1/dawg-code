import type { CommandInfo, SessionId } from "@dawg/protocol";
import { type ComponentProps, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chatKeyTaken } from "../app/commands/keymap.ts";
import { keymapOf } from "../app/commands/keymap-state.ts";
import { usePlatformOs } from "../app/platform.tsx";
import { run } from "../app/run.ts";
import { getBridge } from "../bridge/index.ts";
import { CheckLogAttachments } from "../pull-request/CheckLogAttachments.tsx";
import { isCoding } from "../state/dawgs.ts";
import type { CheckLogAttachment } from "../state/pull-requests.ts";
import { selectComposer } from "../state/selectors.ts";
import { useActions, useAppStore } from "../state/store.ts";
import type { ImageAttachment, McpOffer, PendingRef } from "../state/types.ts";
import { Composer } from "./Composer.tsx";
import { resourceMatches } from "./mcpResources.ts";
import { QuoteAttachment } from "./QuoteAttachment.tsx";
import { SendToDawg } from "./SendToDawg.tsx";

const NO_IMAGES: readonly ImageAttachment[] = Object.freeze([]);
const NO_PATHS: readonly string[] = Object.freeze([]);
const NO_LOGS: readonly CheckLogAttachment[] = Object.freeze([]);

const NO_PROMPTS: readonly CommandInfo[] = Object.freeze([]);
/** How long an answer of `mcp.session` is used before it is asked again. */
const OFFER_TTL_MS = 3_000;

const SHIFT_TAB = { key: "Tab", shift: true } as const;

/** How many files the `@` menu lists. */
const MENU_LIMIT = 50;

/** The composer for one session, connected to the store. */
export function ComposerContainer(props: {
  sessionId: SessionId;
  /** Phase 6: a chat with a dawg says who the message is for, and has its mode in its header. */
  words?: { label: string; placeholder(answering: PendingRef["kind"] | null): string };
  /** Phase 6, milestone 8: a group chat's members, for `@`; and no model of its own. */
  people?: ComponentProps<typeof Composer>["people"];
}) {
  const { sessionId, words, people } = props;
  const view = useAppStore((state) => selectComposer(state, sessionId));
  const models = useAppStore((state) => state.models);
  const loadedModelId = useAppStore((state) => state.modelStatus?.modelId ?? null);
  const phase = useAppStore((state) => state.connection.phase);
  const attachments = useAppStore((state) => state.ui.attachments[sessionId] ?? NO_IMAGES);
  const mentionPaths = useAppStore((state) => state.ui.mentionPaths[sessionId] ?? NO_PATHS);
  // Round 6: failing checks' logs from the header's pull request (pull-request/).
  const logs = useAppStore((state) => state.ui.checkLogs[sessionId] ?? NO_LOGS);
  // Phase 6, milestone 13 (second look): a run's report attached to go on from.
  const quote = useAppStore((state) => state.ui.quotes[sessionId]);
  // Round 8 (review): a message-field binding (a null included) takes ⇧Tab from the mode.
  const os = usePlatformOs();
  const cyclesMode = useAppStore((state) => !chatKeyTaken(keymapOf(state, os), SHIFT_TAB));
  // Round 8: a self-paced loop's waiting run, which Esc in the empty composer cancels.
  const pendingWakeup = useAppStore(
    (state) =>
      state.sessions[sessionId]?.schedules?.tasks.find((task) => task.loop === "self-paced")?.id ??
      null,
  );
  // Phase 6, milestone 14: a coding session's words can go to a dawg instead; a group chat's
  // never (it has no dawg of its own either).
  const coding = useAppStore((state) => {
    const summary = state.sessions[sessionId]?.summary;
    return summary !== undefined && isCoding(summary) && summary.group === undefined;
  });
  const actions = useActions();
  // What the session's MCP servers offer: resources for `@`, prompts for `/` (servers connect
  // after the session opened, so this is asked again now and then rather than kept).
  const offer = useRef<{ at: number; offer: Promise<McpOffer> } | null>(null);
  const mcpOffer = useCallback(() => {
    const now = Date.now();
    if (offer.current === null || now - offer.current.at > OFFER_TTL_MS) {
      offer.current = { at: now, offer: actions.mcpOffer(sessionId) };
    }
    return offer.current.offer;
  }, [actions, sessionId]);
  const findFiles = useCallback(
    async (query: string) => {
      // Main answers only for sessions a window tracks; tracking again is free.
      await actions.trackSession(sessionId);
      const [files, mcp] = await Promise.all([
        getBridge().workspace.findFiles({ sessionId, query, limit: MENU_LIMIT }),
        mcpOffer(),
      ]);
      const resources = resourceMatches(mcp.resources, query);
      return resources.length === 0
        ? files
        : { ...files, matches: [...files.matches, ...resources] };
    },
    [actions, mcpOffer, sessionId],
  );
  // Review (round 8): while the draft has text, the session starts no turn by itself (a scheduled
  // prompt, a durable task's run, a monitor's lines), so none starts under the person's fingers.
  // Let go once it is sent or cleared, the window shows another session, or it closes; the
  // engine lets go too when the connection goes, and this holds again once it is back.
  const drafting = (view?.draft ?? "") !== "";
  const connected = phase === "ready";
  useEffect(() => {
    if (!drafting || !connected) return;
    void actions.holdScheduledTurns(sessionId, true);
    return () => {
      void actions.holdScheduledTurns(sessionId, false);
    };
  }, [actions, connected, drafting, sessionId]);
  const [prompts, setPrompts] = useState<readonly CommandInfo[]>(NO_PROMPTS);
  const typingCommand = view?.draft.startsWith("/") ?? false;
  useEffect(() => {
    if (!typingCommand) return;
    let live = true;
    void mcpOffer().then((mcp) => {
      if (live) setPrompts(mcp.prompts.length === 0 ? NO_PROMPTS : mcp.prompts);
    });
    return () => {
      live = false;
    };
  }, [mcpOffer, typingCommand]);
  const shown = useMemo(() => {
    if (!view || prompts.length === 0) return view;
    const names = new Set(view.commands.map((c) => c.name));
    const extra = prompts.filter((p) => !names.has(p.name));
    return extra.length === 0 ? view : { ...view, commands: [...view.commands, ...extra] };
  }, [view, prompts]);
  if (!shown) return null;

  return (
    <Composer
      view={
        words === undefined
          ? shown
          : { ...shown, placeholder: words.placeholder(shown.answering?.kind ?? null) }
      }
      {...(words === undefined ? {} : { label: words.label, modeElsewhere: true })}
      {...(people === undefined ? {} : { people })}
      models={models}
      loadedModelId={loadedModelId}
      canSend={phase === "ready"}
      disabled={phase === "failed"}
      attachments={attachments}
      mentionPaths={mentionPaths}
      onDraftChange={(text) => actions.setDraft(sessionId, text)}
      onSubmit={(text, mentions) =>
        run(mentions ? actions.submit(sessionId, text, mentions) : actions.submit(sessionId, text))
      }
      onFindFiles={findFiles}
      onAddAttachments={(images) => actions.addAttachments(sessionId, images)}
      onRemoveAttachment={(id) => actions.removeAttachment(sessionId, id)}
      onRememberMention={(path) => actions.rememberMention(sessionId, path)}
      onInterrupt={() => run(actions.interrupt(sessionId))}
      onSetMode={(mode) => run(actions.setMode(sessionId, mode))}
      onCycleMode={() => run(actions.cycleMode(sessionId))}
      // Milestone 8 (review): a group chat has no mode of its own, and no checkpoints.
      cyclesMode={cyclesMode && people === undefined}
      onSetModel={(id) => run(actions.setModel(sessionId, id))}
      onSetEffort={(effort) => run(actions.setEffort(sessionId, effort))}
      onCompact={() => run(actions.compact(sessionId))}
      onSendQueuedNow={(id) => run(actions.sendQueuedNow(sessionId, id))}
      onRemoveQueued={(id) => actions.removeQueued(sessionId, id)}
      onManageModels={() => {
        actions.setSettingsPage("models");
        actions.setView("settings");
      }}
      {...(people === undefined ? { onRewind: () => run(actions.openRewind(sessionId)) } : {})}
      pendingWakeup={pendingWakeup}
      onCancelWakeup={(id) => actions.cancelSchedule(sessionId, id)}
      {...(coding && words === undefined
        ? {
            sendElsewhere: (
              <SendToDawg
                sessionId={sessionId}
                draft={shown.draft}
                disabled={phase !== "ready"}
                onSent={() => actions.setDraft(sessionId, "")}
              />
            ),
          }
        : {})}
      logs={
        logs.length === 0 && quote === undefined ? undefined : (
          <>
            {quote !== undefined && (
              <QuoteAttachment sessionId={sessionId} quote={quote} disabled={phase === "failed"} />
            )}
            {logs.length > 0 && (
              <CheckLogAttachments
                sessionId={sessionId}
                logs={logs}
                disabled={phase === "failed"}
              />
            )}
          </>
        )
      }
    />
  );
}
