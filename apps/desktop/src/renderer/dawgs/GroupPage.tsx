/**
 * Phase 6, milestone 8: a group chat's page (mockup .hd for a group, its menu, .tx and .cp): its
 * members' pictures with the lead first, its name and one line (who answers when nobody is named,
 * or what it is doing), its menu, and one conversation: the session area of a chat, with `@`
 * offering its members.
 *
 * - Who speaks is the engine's. The page shows the rounds; Continue is only on the pause line.
 * - A message while the rounds run stops them first, then goes (state/actions.ts), so nothing is
 *   lost and the engine never sees two at once.
 * - With fewer than two members left it can be read, not written to, and says so where the
 *   composer would be.
 */
import type { DawgGroup } from "@dawg/protocol";
import { DAWG_GROUP_LIMITS } from "@dawg/protocol";
import { Popover } from "radix-ui";
import { useId, useMemo, useState } from "react";
import menu from "../app/menu.module.css";
import { run } from "../app/run.ts";
import { SessionArea } from "../app/SessionArea.tsx";
import { SpeakerContext } from "../app/speaker.tsx";
import pill from "../composer/Composer.module.css";
import type { MentionPerson } from "../composer/PeopleMenu.tsx";
import { useActions, useAppStore } from "../state/store.ts";
import type { PendingRef } from "../state/types.ts";
import { Button, ConfirmDialog, Icon, IconButton, Spinner } from "../ui/index.ts";
import page from "./DawgPage.module.css";
import { DawgPicture } from "./DawgPicture.tsx";
import group from "./Group.module.css";
import { GroupRow } from "./GroupPictures.tsx";
import { groupLine } from "./GroupRows.tsx";
import { GROUP_WORDS } from "./group-words.ts";
import { Rounds } from "./NewGroup.tsx";
import { selectNames, selectRoster } from "./select.ts";

/** Who answers when nobody is named, or what the group chat is doing. */
function headLine(chat: DawgGroup, names: Readonly<Record<string, string>>): string {
  if (chat.state !== "resting" || chat.readOnly) {
    return groupLine(
      chat,
      chat.members.flatMap((id) => names[id] ?? []),
    );
  }
  if (chat.answers === "everyone") return GROUP_WORDS.everyoneWhenNobody;
  return GROUP_WORDS.answersWhenNobody(chat.lead === null ? null : (names[chat.lead] ?? null));
}

export function GroupPage(props: { group: DawgGroup; sessionId: string | null }) {
  const { group: chat, sessionId } = props;
  const names = useAppStore(selectNames);
  const line = headLine(chat, names);
  const leadName = chat.lead === null ? null : (names[chat.lead] ?? null);
  const tone = chat.state === "needs-you" ? "need" : chat.state === "working" ? "work" : undefined;
  return (
    <div className={page.page}>
      {/* Not a landmark: the title bar is the window's header. */}
      <div className={page.head}>
        <div className={page.who}>
          <GroupRow members={chat.members} lead={chat.lead} size={30} />
          <div className={page.whoText}>
            <h2 className={page.name}>
              <span className={page.nameText}>{chat.name}</span>
              {leadName !== null && <span className="vh">{`, ${leadName} leads`}</span>}
            </h2>
            <span className={page.line} data-tone={tone}>
              {line}
            </span>
          </div>
        </div>
        <div className={page.controls}>
          <GroupMenu group={chat} />
        </div>
      </div>
      <GroupChat group={chat} sessionId={sessionId} />
    </div>
  );
}

/** The header's menu: the members and the lead, who answers, when it pauses, delete. */
function GroupMenu({ group: chat }: { group: DawgGroup }) {
  const actions = useActions();
  const entries = useAppStore(selectRoster);
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const busy = useAppStore((state) => state.sessions[chat.sessionId]?.activeTurnId != null);
  const headingId = useId();
  const dawgs = entries.flatMap((entry) => (entry.kind === "dawg" ? [entry.dawg] : []));
  const members = chat.members.flatMap((id) => dawgs.find((dawg) => dawg.id === id) ?? []);
  const others = dawgs.filter((dawg) => !chat.members.includes(dawg.id));
  const roomForMore = chat.members.length < DAWG_GROUP_LIMITS.members;
  return (
    <>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button
            type="button"
            className={pill.pill}
            aria-label={GROUP_WORDS.menuLabel(chat.name, chat.members.length)}
          >
            {GROUP_WORDS.count(chat.members.length)}
            <Icon name="chevron-down" size={12} />
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            className={menu.content}
            align="end"
            sideOffset={6}
            aria-labelledby={headingId}
          >
            <div id={headingId} className={menu.label}>
              {GROUP_WORDS.inThisGroup}
            </div>
            <ul className={group.menuList}>
              {members.map((dawg) => {
                const lead = dawg.id === chat.lead;
                return (
                  <li key={dawg.id} className={group.menuRow}>
                    <DawgPicture picture={dawg.picture} size={24} dawgId={dawg.id} />
                    <span className={group.menuName}>{dawg.name}</span>
                    {lead ? (
                      <span className={group.tag}>{GROUP_WORDS.lead}</span>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        aria-label={GROUP_WORDS.makeLeadOf(dawg.name)}
                        onClick={() =>
                          run(actions.changeGroup(chat.id, { kind: "lead", dawgId: dawg.id }))
                        }
                      >
                        {GROUP_WORDS.makeLead}
                      </Button>
                    )}
                    <IconButton
                      icon="close"
                      size="sm"
                      label={GROUP_WORDS.takeOut(dawg.name)}
                      disabled={busy}
                      onClick={() =>
                        run(actions.changeGroup(chat.id, { kind: "remove", dawgId: dawg.id }))
                      }
                    />
                  </li>
                );
              })}
            </ul>
            {others.length > 0 && roomForMore && (
              <>
                <div className={menu.label}>{GROUP_WORDS.add}</div>
                <ul className={group.menuList}>
                  {others.map((dawg) => (
                    <li key={dawg.id} className={group.menuRow}>
                      <DawgPicture picture={dawg.picture} size={24} dawgId={dawg.id} />
                      <span className={group.menuName}>{dawg.name}</span>
                      <IconButton
                        icon="plus"
                        size="sm"
                        label={GROUP_WORDS.addOne(dawg.name)}
                        disabled={busy}
                        onClick={() =>
                          run(actions.changeGroup(chat.id, { kind: "add", dawgId: dawg.id }))
                        }
                      />
                    </li>
                  ))}
                </ul>
              </>
            )}
            <div className={menu.label}>{GROUP_WORDS.answersLabel}</div>
            <div className={group.menuPad}>
              {/* biome-ignore lint/a11y/useSemanticElements: two buttons, one pressed */}
              <span className={group.segment} role="group" aria-label={GROUP_WORDS.answersLabel}>
                <button
                  type="button"
                  aria-pressed={chat.answers === "lead"}
                  onClick={() =>
                    run(actions.changeGroup(chat.id, { kind: "answers", answers: "lead" }))
                  }
                >
                  {GROUP_WORDS.theLeadAnswers}
                </button>
                <button
                  type="button"
                  aria-pressed={chat.answers === "everyone"}
                  onClick={() =>
                    run(actions.changeGroup(chat.id, { kind: "answers", answers: "everyone" }))
                  }
                >
                  {GROUP_WORDS.everyoneShort}
                </button>
              </span>
            </div>
            <div className={menu.label}>{GROUP_WORDS.pausesAfter}</div>
            <div className={`${group.menuPad} ${group.roundsLine}`}>
              <Rounds
                rounds={chat.limits.rounds}
                onChange={(rounds) => run(actions.changeGroup(chat.id, { kind: "rounds", rounds }))}
              />
              <span>{GROUP_WORDS.roundsWithoutYou}</span>
            </div>
            <div className={menu.separator} />
            <button
              type="button"
              className={`${menu.item} ${menu.simple} ${menu.danger}`}
              onClick={() => {
                setOpen(false);
                setDeleting(true);
              }}
            >
              <Icon name="trash" size={14} className={menu.icon} />
              {GROUP_WORDS.deleteGroup}
            </button>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={GROUP_WORDS.deleteTitle(chat.name)}
        confirmLabel={GROUP_WORDS.deleteConfirm}
        destructive
        onConfirm={() => run(actions.deleteGroup(chat.id))}
      >
        <p>{GROUP_WORDS.deleteText}</p>
        {busy && <p>{GROUP_WORDS.deleteWorking(chat.name)}</p>}
      </ConfirmDialog>
    </>
  );
}

/** The conversation: opened when the page shows, as a dawg's chat is with its Chat view. */
function GroupChat({ group: chat, sessionId }: { group: DawgGroup; sessionId: string | null }) {
  const problem = useAppStore((state) => state.dawgs.groups.problems[chat.id]);
  const isOpen = useAppStore(
    (state) => sessionId !== null && state.sessions[sessionId]?.open === true,
  );
  const roster = useAppStore((state) => state.dawgs.dawgs);
  const actions = useActions();
  const speaker = useMemo(() => ({ name: chat.name, app: "dawg-code" }), [chat.name]);
  const words = useMemo(
    () => ({
      label: GROUP_WORDS.messageTo(chat.name),
      placeholder: (answering: PendingRef["kind"] | null) =>
        answering === null
          ? GROUP_WORDS.message
          : answering === "permission"
            ? GROUP_WORDS.waiting(chat.name)
            : GROUP_WORDS.waitingAnswer,
    }),
    [chat.name],
  );
  const people = useMemo(() => {
    const list: MentionPerson[] = [
      {
        handle: "all",
        name: GROUP_WORDS.everyoneName,
        note: "@all",
        icon: <Icon name="people" size={16} />,
      },
    ];
    for (const id of chat.lead === null ? chat.members : [chat.lead, ...chat.members]) {
      const dawg = roster[id];
      if (dawg === undefined || list.some((one) => one.handle === dawg.handle)) continue;
      list.push({
        handle: dawg.handle,
        name: dawg.name,
        note: id === chat.lead ? GROUP_WORDS.leadsHere : dawg.role,
        icon: <DawgPicture picture={dawg.picture} size={24} dawgId={dawg.id} />,
      });
    }
    return { list, label: GROUP_WORDS.whoAnswers, note: GROUP_WORDS.youMeans };
  }, [chat.lead, chat.members, roster]);
  const leadName = chat.lead === null ? null : (roster[chat.lead]?.name ?? null);

  if (problem !== undefined) {
    return (
      <div className={page.away}>
        <p role="alert">{GROUP_WORDS.notOpened(chat.name)}</p>
        <p className={page.quiet}>{problem}</p>
        <Button onClick={() => actions.openGroup(chat.id)}>{GROUP_WORDS.again}</Button>
      </div>
    );
  }
  if (sessionId === null || !isOpen) {
    return (
      <div className={`${page.away} ${page.quiet}`}>
        <p role="status">
          <Spinner size={12} /> {GROUP_WORDS.opening}
        </p>
      </div>
    );
  }
  return (
    <SpeakerContext.Provider value={speaker}>
      <SessionArea
        key={sessionId}
        sessionId={sessionId}
        words={words}
        people={people}
        {...(chat.readOnly
          ? {
              instead: (
                <p className={group.readOnly} role="note">
                  {GROUP_WORDS.readOnly(chat.name)}
                </p>
              ),
            }
          : {})}
        empty={
          <div className={page.ready}>
            <GroupRow members={chat.members} lead={chat.lead} size={64} />
            <h3 className={page.readyTitle}>{GROUP_WORDS.ready(chat.name)}</h3>
            <p className={page.readyText}>
              {chat.answers === "everyone"
                ? GROUP_WORDS.readyEveryone
                : GROUP_WORDS.readyLead(leadName)}
            </p>
          </div>
        }
      />
    </SpeakerContext.Provider>
  );
}
