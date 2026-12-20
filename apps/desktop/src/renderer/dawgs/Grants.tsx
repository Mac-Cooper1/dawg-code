/**
 * About's grants (Phase 6, milestone 4, from milestone 3's `dawg.grant` and `dawg.revoke`): the
 * person's MCP servers it may use, folders besides its own, and sites it opens without asking.
 * Changed here, sent with Save changes as the rest of About is; taking one back stops what it is
 * running, which the save bar says.
 */
import type { DawgGrants } from "@dawg/protocol";
import { DropdownMenu } from "radix-ui";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import menu from "../app/menu.module.css";
import { run } from "../app/run.ts";
import { MenuOption } from "../composer/MenuOption.tsx";
import { shortenPath } from "../lib/format.ts";
import type { GrantChange, GrantSection } from "../state/dawgs.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Button, Icon, IconButton } from "../ui/index.ts";
import { ChipGroup, TextField, ToggleChip } from "./Fields.tsx";
import styles from "./Form.module.css";
import { WORDS } from "./words.ts";

interface GrantsProps {
  dawgId: string;
  name: string;
  /** As About shows them: the engine's, with what was changed here. */
  grants: DawgGrants;
  /** What the engine said about one, at its section. */
  refusal: { section: GrantSection; message: string } | null;
}

const problemAt = (refusal: GrantsProps["refusal"], section: GrantSection) =>
  refusal !== null && refusal.section === section ? refusal.message : null;

/** The person's own servers, with any it was granted that are no longer set up. */
export function McpGrants(props: GrantsProps) {
  const { dawgId, grants } = props;
  const actions = useActions();
  const servers = useAppStore((state) => state.dawgs.servers);
  const names = [...new Set([...(servers ?? []), ...grants.mcp])].sort();
  const change = (next: GrantChange) => actions.editDawgGrant(dawgId, next);
  return (
    <ChipGroup
      label={WORDS.mcpServers}
      problem={problemAt(props.refusal, "mcp")}
      empty={servers !== null && names.length === 0 ? WORDS.mcpNone : WORDS.mcpNote}
    >
      {names.map((server) => (
        <ToggleChip
          key={server}
          name={server}
          on={grants.mcp.includes(server)}
          onToggle={(on) => change({ section: "mcp", server, on })}
        />
      ))}
    </ChipGroup>
  );
}

function GrantList(props: {
  label: string;
  addLabel: string;
  onAdd(): void;
  problem: string | null;
  empty: string;
  children: ReactNode[];
  /** A form that adds one, below the list. */
  adding?: ReactNode;
}) {
  const id = useId();
  return (
    <div className={styles.field}>
      <div className={styles.grantHead}>
        <span className={styles.label} id={id}>
          {props.label}
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon="plus"
          aria-label={props.addLabel}
          onClick={props.onAdd}
        >
          {WORDS.add}
        </Button>
      </div>
      <ul className={styles.grants} aria-labelledby={id}>
        {props.children.length === 0 ? (
          <li className={styles.grant}>
            <span className={styles.grantNone}>{props.empty}</span>
          </li>
        ) : (
          props.children
        )}
      </ul>
      {props.adding}
      {props.problem !== null && (
        <p className={styles.problem} role="alert">
          {props.problem}
        </p>
      )}
    </div>
  );
}

/** Folders besides its own, each read only or for changing too. */
export function FolderGrants(props: GrantsProps) {
  const { dawgId, name, grants } = props;
  const actions = useActions();
  const homeDir = useAppStore((state) => state.homeDir);
  const change = (next: GrantChange) => actions.editDawgGrant(dawgId, next);
  return (
    <GrantList
      label={WORDS.folders}
      addLabel={WORDS.addFolder(name)}
      onAdd={() => run(actions.chooseDawgFolder(dawgId))}
      problem={problemAt(props.refusal, "folders")}
      empty={WORDS.foldersNone}
    >
      {grants.folders.map((folder) => {
        const shown = shortenPath(folder.path, homeDir);
        return (
          <li key={folder.path} className={styles.grant}>
            <Icon name="folder" />
            <span className={styles.grantText}>
              <span className={styles.grantName}>{shown}</span>
              {folder.broken !== null && (
                <span className={styles.grantBroken}>{folder.broken}</span>
              )}
            </span>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`${WORDS.access(shown)}: ${accessName(folder.access)}`}
                >
                  {accessName(folder.access)}
                  <Icon name="chevron-down" size={12} />
                </Button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className={menu.content} align="end" sideOffset={6}>
                  <DropdownMenu.RadioGroup
                    value={folder.access}
                    onValueChange={(value) => {
                      const access = value === "write" ? "write" : "read";
                      change({ section: "folders", path: folder.path, access });
                    }}
                  >
                    <MenuOption value="read" title={WORDS.readOnly} />
                    <MenuOption
                      value="write"
                      title={WORDS.canChange}
                      description={WORDS.canChangeHint(name)}
                    />
                  </DropdownMenu.RadioGroup>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
            <IconButton
              size="sm"
              icon="close"
              label={WORDS.takeBack(shown)}
              onClick={() => change({ section: "folders", path: folder.path, access: null })}
            />
          </li>
        );
      })}
    </GrantList>
  );
}

const accessName = (access: "read" | "write") =>
  access === "write" ? WORDS.canChange : WORDS.readOnly;

/** Sites it opens without asking: a name, or every name under one. */
export function SiteGrants(props: GrantsProps) {
  const { dawgId, name, grants } = props;
  const actions = useActions();
  const [adding, setAdding] = useState<string | null>(null);
  const change = (next: GrantChange) => actions.editDawgGrant(dawgId, next);
  const add = (event: FormEvent) => {
    event.preventDefault();
    const host = (adding ?? "").trim().toLowerCase();
    if (host === "") return;
    change({ section: "hosts", host, on: true });
    setAdding(null);
  };
  return (
    <GrantList
      label={WORDS.sites}
      addLabel={WORDS.addSite(name)}
      onAdd={() => setAdding("")}
      problem={problemAt(props.refusal, "hosts")}
      empty={WORDS.sitesNone}
      adding={
        adding !== null && (
          <form className={styles.grantAdd} onSubmit={add}>
            <TextField
              label={WORDS.site}
              value={adding}
              mono
              autoFocus
              placeholder="example.com"
              note={WORDS.siteHint}
              onChange={setAdding}
            />
            <div className={styles.grantAddButtons}>
              <Button size="sm" type="submit" disabled={adding.trim() === ""}>
                {WORDS.addIt}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setAdding(null)}>
                {WORDS.cancel}
              </Button>
            </div>
          </form>
        )
      }
    >
      {grants.hosts.map((host) => (
        <li key={host} className={styles.grant}>
          <Icon name="globe" />
          <span className={styles.grantText}>
            <span className={styles.grantName}>{host}</span>
          </span>
          <IconButton
            size="sm"
            icon="close"
            label={WORDS.takeBack(host)}
            onClick={() => change({ section: "hosts", host, on: false })}
          />
        </li>
      ))}
    </GrantList>
  );
}
