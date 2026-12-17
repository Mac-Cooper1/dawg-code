import { type Dawg, type DawgMode, DawgModeSchema } from "@dawg/protocol";
import { DropdownMenu } from "radix-ui";
import type { ReactNode } from "react";
import menu from "../app/menu.module.css";
import { run } from "../app/run.ts";
import { MenuOption } from "../composer/MenuOption.tsx";
import { MODE_INFO, MODE_ORDER } from "../lib/modes.ts";
import { useActions } from "../state/store.ts";
import { MODE_WORDS, WORDS } from "./words.ts";

/** In the app's order; a dawg has no mode that asks nothing. */
const MODES: readonly DawgMode[] = MODE_ORDER.flatMap((mode) => {
  const parsed = DawgModeSchema.safeParse(mode);
  return parsed.success ? [parsed.data] : [];
});

/** What a dawg may do alone. It belongs to the dawg, so every chat with it has the same. */
export function ModeMenu(props: { dawg: Pick<Dawg, "id" | "name" | "mode">; children: ReactNode }) {
  const { dawg } = props;
  const actions = useActions();
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>{props.children}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className={`${menu.content} ${menu.wide}`} align="end" sideOffset={6}>
          <DropdownMenu.Label className={menu.label}>
            {WORDS.modeHead(dawg.name)}
          </DropdownMenu.Label>
          <DropdownMenu.RadioGroup
            value={dawg.mode}
            onValueChange={(value) => {
              const mode = MODES.find((one) => one === value);
              if (mode !== undefined && mode !== dawg.mode) run(actions.setDawgMode(dawg.id, mode));
            }}
          >
            {MODES.map((mode) => (
              <MenuOption
                key={mode}
                value={mode}
                title={MODE_INFO[mode].label}
                description={MODE_WORDS[mode]}
                {...(MODE_INFO[mode].badge ? { badge: MODE_INFO[mode].badge } : {})}
              />
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
