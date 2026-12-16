/**
 * Phase 6, milestone 8: the sidebar's New on the Dawgs side, now a menu: a new dawg, or a new group
 * chat (mockup .newb's menu). A group chat needs two dawgs, so until there are two its item says so.
 */
import { DropdownMenu } from "radix-ui";
import menu from "../app/menu.module.css";
import { run } from "../app/run.ts";
import frame from "../sidebar/Sidebar.module.css";
import { useActions, useAppStore } from "../state/store.ts";
import { Icon } from "../ui/index.ts";
import { GROUP_WORDS } from "./group-words.ts";
import { WORDS } from "./words.ts";

export function NewMenu() {
  const actions = useActions();
  const enough = useAppStore((state) => Object.keys(state.dawgs.dawgs).length >= 2);
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button type="button" className={frame.newButton}>
          <Icon name="plus" />
          <span className={frame.grow}>{WORDS.newMenu}</span>
          <Icon name="chevron-down" size={12} />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className={menu.content} align="start" sideOffset={4}>
          <DropdownMenu.Item className={menu.item} onSelect={() => run(actions.newDawg())}>
            <Icon name="paw" size={16} className={menu.icon} />
            <span className={menu.text}>
              <span className={menu.title}>{WORDS.newDawg}</span>
              <span className={menu.description}>{WORDS.newDawgHint}</span>
            </span>
          </DropdownMenu.Item>
          <DropdownMenu.Item
            className={menu.item}
            disabled={!enough}
            onSelect={() => actions.newGroup()}
          >
            <Icon name="chat" size={16} className={menu.icon} />
            <span className={menu.text}>
              <span className={menu.title}>{GROUP_WORDS.newGroup}</span>
              <span className={menu.description}>
                {enough ? GROUP_WORDS.newGroupHint : GROUP_WORDS.newGroupNeedsTwo}
              </span>
            </span>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
