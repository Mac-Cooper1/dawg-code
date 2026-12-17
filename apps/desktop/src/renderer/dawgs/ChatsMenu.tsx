import type { Dawg } from "@dawg/protocol";
import { DropdownMenu } from "radix-ui";
import menu from "../app/menu.module.css";
import { run } from "../app/run.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Icon } from "../ui/index.ts";
import styles from "./DawgPage.module.css";
import { chatRows } from "./select.ts";
import { WORDS } from "./words.ts";

/** The dawg's chats, the main one first, behind a small button in the Chat tab. */
export function ChatsMenu(props: { dawg: Pick<Dawg, "id" | "name">; chatId: string | null }) {
  const { dawg, chatId } = props;
  const { id } = dawg;
  const dawgs = useAppStore((state) => state.dawgs);
  const actions = useActions();
  const rows = chatRows(dawgs, id);
  const shown = rows.find((row) => row.id === chatId) ?? rows[0];
  return (
    <DropdownMenu.Root
      onOpenChange={(open) => {
        if (open) run(actions.listDawgChats(id));
      }}
    >
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className={styles.chats}
          aria-label={WORDS.chats(dawg.name)}
          title={WORDS.chats(dawg.name)}
        >
          <Icon name="chevron-down" size={12} />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className={menu.content} align="center" sideOffset={6}>
          <DropdownMenu.RadioGroup
            value={shown?.id ?? ""}
            onValueChange={(value) => {
              const row = rows.find((one) => one.id === value);
              if (row === undefined) return;
              actions.openDawgChat(
                id,
                row.main ? { kind: "main" } : { kind: "saved", sessionId: row.id },
              );
            }}
          >
            {rows.map((row) => (
              <DropdownMenu.RadioItem
                key={row.id}
                value={row.id}
                className={`${menu.item} ${menu.simple}`}
              >
                <span className={menu.check}>
                  <DropdownMenu.ItemIndicator>
                    <Icon name="check" size={14} />
                  </DropdownMenu.ItemIndicator>
                </span>
                <span className={menu.text}>{row.name}</span>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
          <DropdownMenu.Separator className={menu.separator} />
          <DropdownMenu.Item
            className={`${menu.item} ${menu.simple}`}
            onSelect={() => actions.openDawgChat(id, { kind: "new" })}
          >
            <Icon name="plus" size={14} className={menu.icon} />
            {WORDS.newChat}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
