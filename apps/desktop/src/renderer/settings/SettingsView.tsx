import { type ReactNode, useEffect, useRef } from "react";
import type {
  Appearance,
  NewSessionWorktree,
  ResolvedTheme,
  ToolCallDisplay,
} from "../../shared/bridge.ts";
import { isInOverlay } from "../app/commands/dispatch.ts";
import { isTypingTarget } from "../app/commands/keys.ts";
import { ThemeSwitch } from "../app/ThemeSwitch.tsx";
import titleBar from "../app/TitleBar.module.css";
import { TitleBarFrame } from "../app/TitleBarFrame.tsx";
import type { SettingsPage } from "../state/types.ts";
import { focusIsLost } from "../ui/focus.ts";
import { Button } from "../ui/index.ts";
import { GeneralPage } from "./GeneralPage.tsx";
import styles from "./Settings.module.css";
import { ShortcutsPage } from "./ShortcutsPage.tsx";

const PAGES: readonly { id: SettingsPage; label: string; comingLine: string }[] = [
  { id: "general", label: "General", comingLine: "" },
  { id: "models", label: "Models", comingLine: "" },
  {
    id: "permissions",
    label: "Permissions",
    comingLine: "The default permission mode, and the allow, ask and deny rules for each scope.",
  },
  {
    id: "setup",
    label: "Project setup",
    comingLine:
      "What dawg found in a project and your home folder, set up for Claude Code, and what it does with each.",
  },
  {
    id: "hooks",
    label: "Hooks",
    comingLine:
      "The hooks in your settings files and the project's, each with its source and a switch.",
  },
  {
    id: "skills",
    label: "Skills and commands",
    comingLine: "Skills and custom slash commands from your home folder and the project.",
  },
  {
    id: "subagents",
    label: "Subagents",
    comingLine: "The subagents sessions can start: dawg's built-ins and agent files, and new ones.",
  },
  {
    id: "mcp",
    label: "MCP servers",
    comingLine: "The MCP servers sessions use, their state and tools, and Claude Code's to import.",
  },
  {
    id: "plugins",
    label: "Plugins",
    comingLine:
      "Plugins and marketplaces: install, update and remove them, and approve their code.",
  },
  {
    id: "web",
    label: "Web",
    comingLine: "Fetching pages, and the search service web search uses.",
  },
  {
    id: "shortcuts",
    label: "Shortcuts",
    comingLine: "Every keyboard shortcut in Dawg Code, in one list.",
  },
  // Phase 6, milestone 6: the Dawgs tab's own settings.
  {
    id: "dawgs",
    label: "Dawgs",
    comingLine: "How far a handoff goes, and what a dawg's folder is.",
  },
];

export interface SettingsViewProps {
  page: SettingsPage;
  appearance: Appearance;
  /** What macOS shows right now. */
  system: ResolvedTheme;
  /** What the window shows right now. */
  theme: ResolvedTheme;
  toolCalls: ToolCallDisplay;
  /** Settings → General → Notifications and New sessions. */
  notifications: boolean;
  dockBadge: boolean;
  newSessionWorktree: NewSessionWorktree;
  /** Settings → Models, connected to the store by the container. */
  modelsPage?: ReactNode;
  /** Settings → Permissions, connected to the bridge by the container. */
  permissionsPage?: ReactNode;
  /** Settings → Project setup, connected to the store by the container. */
  setupPage?: ReactNode;
  /** Settings → Hooks, connected to the store by the container. */
  hooksPage?: ReactNode;
  /** Settings → Skills and commands, connected to the store by the container. */
  skillsPage?: ReactNode;
  /** Settings → Subagents, connected to the store by the container. */
  subagentsPage?: ReactNode;
  /** Settings → MCP servers, connected to the store by the container. */
  mcpPage?: ReactNode;
  /** Settings → Plugins, connected to the store by the container. */
  pluginsPage?: ReactNode;
  /** Settings → Web, connected to the bridge by the container. */
  webPage?: ReactNode;
  /** Settings → General → Output style, connected to the store by the container. */
  outputStyle?: ReactNode;
  /** Settings → General → Updates, connected to main by the container. */
  updates?: ReactNode;
  /** Settings → Shortcuts with the keybindings files, connected by the container. */
  shortcutsPage?: ReactNode;
  /** Phase 6, milestone 6: Settings → Dawgs, connected to the engine by the container. */
  dawgsPage?: ReactNode;
  /** One-line notices (a failed request), above the pages. */
  notices?: ReactNode;
  onSelectPage(page: SettingsPage): void;
  onSetAppearance(appearance: Appearance): void;
  onSetToolCallDisplay(value: ToolCallDisplay): void;
  onSetNotifications(on: boolean): void;
  onSetDockBadge(on: boolean): void;
  onSetNewSessionWorktree(value: NewSessionWorktree): void;
  /** Phase 6: where `onBack` goes, when that is not the sessions. */
  backLabel?: string;
  onBack(): void;
}

/** Settings, shown in place of the sessions view: its own title bar, a page list and the page. */
export function SettingsView(props: SettingsViewProps) {
  const current = PAGES.find((page) => page.id === props.page) ?? PAGES[0];
  // Opened with a shortcut, the control that had focus has gone with the sessions view: focus
  // goes to the page shown in the list, and Tab carries on from there.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => {
      if (focusIsLost()) nav.current?.querySelector<HTMLElement>("[aria-current='page']")?.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, []);
  // Esc goes back to the sessions view, unless something used it first (a menu, a select, the
  // palette), focus is in a dialog or menu, or focus is in a text field, where Esc belongs to the
  // field. On the window in the bubble phase, like the window's other shortcuts.
  const back = useRef(props.onBack);
  back.current = props.onBack;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (isTypingTarget(event.target) || isInOverlay(event.target)) return;
      event.preventDefault();
      back.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  return (
    <div className={styles.window}>
      <TitleBarFrame>
        <span className={titleBar.title}>Settings</span>
        <span className={titleBar.grow} />
        <span className={titleBar.actions}>
          <ThemeSwitch theme={props.theme} onSetAppearance={props.onSetAppearance} />
          <Button variant="ghost" size="sm" onClick={props.onBack}>
            {props.backLabel ?? "Back to sessions"}
          </Button>
        </span>
      </TitleBarFrame>
      {props.notices}
      <div className={styles.body}>
        <nav ref={nav} className={styles.nav} aria-label="Settings pages">
          {PAGES.map((page) => (
            <button
              key={page.id}
              type="button"
              className={styles.navItem}
              aria-current={page.id === props.page ? "page" : undefined}
              onClick={() => props.onSelectPage(page.id)}
            >
              {page.label}
            </button>
          ))}
        </nav>
        <main className={styles.content}>
          {props.page === "general" ? (
            <GeneralPage
              appearance={props.appearance}
              system={props.system}
              toolCalls={props.toolCalls}
              notifications={props.notifications}
              dockBadge={props.dockBadge}
              newSessionWorktree={props.newSessionWorktree}
              onSetAppearance={props.onSetAppearance}
              onSetToolCallDisplay={props.onSetToolCallDisplay}
              onSetNotifications={props.onSetNotifications}
              onSetDockBadge={props.onSetDockBadge}
              onSetNewSessionWorktree={props.onSetNewSessionWorktree}
              outputStyle={props.outputStyle}
              updates={props.updates}
            />
          ) : props.page === "models" && props.modelsPage ? (
            props.modelsPage
          ) : props.page === "permissions" && props.permissionsPage ? (
            props.permissionsPage
          ) : props.page === "setup" && props.setupPage ? (
            props.setupPage
          ) : props.page === "hooks" && props.hooksPage ? (
            props.hooksPage
          ) : props.page === "skills" && props.skillsPage ? (
            props.skillsPage
          ) : props.page === "subagents" && props.subagentsPage ? (
            props.subagentsPage
          ) : props.page === "mcp" && props.mcpPage ? (
            props.mcpPage
          ) : props.page === "plugins" && props.pluginsPage ? (
            props.pluginsPage
          ) : props.page === "web" && props.webPage ? (
            props.webPage
          ) : props.page === "shortcuts" ? (
            (props.shortcutsPage ?? <ShortcutsPage />)
          ) : props.page === "dawgs" && props.dawgsPage ? (
            props.dawgsPage
          ) : (
            <>
              <h1 className={styles.h1}>{current?.label}</h1>
              <div className={styles.empty}>
                <p className={styles.emptyTitle}>Not in this build yet</p>
                <p className={styles.emptyText}>{current?.comingLine}</p>
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
