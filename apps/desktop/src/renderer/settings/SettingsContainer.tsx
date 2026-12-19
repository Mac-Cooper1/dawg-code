import { useMemo } from "react";
import type { DawgBridge } from "../../shared/bridge.ts";
import type { KeybindingEdit } from "../../shared/keybindings.ts";
import { Notices } from "../app/Notices.tsx";
import { run } from "../app/run.ts";
import { useSystemTheme } from "../app/useTheme.ts";
import { getBridge } from "../bridge/index.ts";
import { WORDS as DAWG_WORDS } from "../dawgs/words.ts";
import { useActions, useAppStore, useAppStoreApi } from "../state/store.ts";
import { UpdatesSectionContainer } from "../updates/UpdatesSection.tsx";
import { BackgroundWorkContainer } from "./BackgroundWork.tsx";
import { DawgsPage } from "./DawgsPage.tsx";
import { HooksPage } from "./HooksPage.tsx";
import { McpPage } from "./McpPage.tsx";
import { ModelsPage } from "./ModelsPage.tsx";
import { OutputStylePicker } from "./OutputStylePicker.tsx";
import { PermissionsPage, permissionProjects } from "./PermissionsPage.tsx";
import { PluginsPage } from "./PluginsPage.tsx";
import { ProjectSetupPageContainer } from "./ProjectSetupPageContainer.tsx";
import { SettingsView } from "./SettingsView.tsx";
import { ShortcutsPage } from "./ShortcutsPage.tsx";
import { SkillsPage } from "./SkillsPage.tsx";
import { SubagentsPage } from "./SubagentsPage.tsx";
import { WebPage } from "./WebPage.tsx";

/** Settings → Models, connected to the store: it follows every models state, progress included. */
function ModelsPageContainer() {
  const state = useAppStore((store) => store.modelsState);
  const actions = useActions();
  return <ModelsPage state={state} actions={actions} />;
}

/**
 * Settings → Permissions: the sidebar's projects, starting with the selected session's (else
 * the first), and the settings files through the bridge.
 */
function PermissionsPageContainer() {
  const sessions = useAppStore((store) => store.sessions);
  const names = useAppStore((store) => store.projects);
  const homeDir = useAppStore((store) => store.homeDir);
  const selected = useAppStore((store) =>
    store.layout.selectedSessionId === null
      ? null
      : (store.sessions[store.layout.selectedSessionId]?.summary.projectDir ?? null),
  );
  const actions = useActions();
  // Round 9: which model checks calls in auto mode; null until the models state is known.
  const helper = useAppStore((store) =>
    store.modelsState === null ? undefined : store.modelsState.helper,
  );
  const projects = useMemo(() => permissionProjects(sessions, names), [sessions, names]);
  return (
    <PermissionsPage
      api={getBridge().permissions}
      projects={projects}
      initialProject={selected ?? projects[0]?.dir ?? null}
      homeDir={homeDir}
      // Round 8: auto mode's rules, and the review sent only when the person asks.
      inspectAutoMode={actions.inspectAutoMode}
      critiqueAutoMode={actions.critiqueAutoMode}
      {...(helper === undefined ? {} : { helper })}
    />
  );
}

/**
 * Settings → Hooks: the sidebar's projects, starting with the selected session's (else the
 * first), and the engine's list through the store.
 */
function HooksPageContainer() {
  const sessions = useAppStore((store) => store.sessions);
  const names = useAppStore((store) => store.projects);
  const homeDir = useAppStore((store) => store.homeDir);
  const selected = useAppStore((store) =>
    store.layout.selectedSessionId === null
      ? null
      : (store.sessions[store.layout.selectedSessionId]?.summary.projectDir ?? null),
  );
  const actions = useActions();
  const projects = useMemo(() => permissionProjects(sessions, names), [sessions, names]);
  return (
    <HooksPage
      projects={projects}
      initialProject={selected ?? projects[0]?.dir ?? null}
      homeDir={homeDir}
      listHooks={actions.listHooks}
      setHookEnabled={actions.setHookEnabled}
      onReview={(projectDir) => actions.reviewProjectCode(projectDir)}
    />
  );
}

/**
 * Settings → Skills and commands: the sidebar's projects, starting with the selected session's
 * (else the first), and the engine's list through the store.
 */
function SkillsPageContainer() {
  const sessions = useAppStore((store) => store.sessions);
  const names = useAppStore((store) => store.projects);
  const homeDir = useAppStore((store) => store.homeDir);
  const selected = useAppStore((store) =>
    store.layout.selectedSessionId === null
      ? null
      : (store.sessions[store.layout.selectedSessionId]?.summary.projectDir ?? null),
  );
  const actions = useActions();
  const projects = useMemo(() => permissionProjects(sessions, names), [sessions, names]);
  return (
    <SkillsPage
      projects={projects}
      initialProject={selected ?? projects[0]?.dir ?? null}
      homeDir={homeDir}
      listSkills={actions.listSkills}
      onOpenFile={(path) => run(actions.openConfigFile(path))}
    />
  );
}

/**
 * Settings → Subagents: the sidebar's projects, starting with the selected session's (else the
 * first), the engine's list and the "New subagent" form through the store, and files opened in
 * the person's editor.
 */
function SubagentsPageContainer() {
  const sessions = useAppStore((store) => store.sessions);
  const names = useAppStore((store) => store.projects);
  const homeDir = useAppStore((store) => store.homeDir);
  const selected = useAppStore((store) =>
    store.layout.selectedSessionId === null
      ? null
      : (store.sessions[store.layout.selectedSessionId]?.summary.projectDir ?? null),
  );
  const actions = useActions();
  const projects = useMemo(() => permissionProjects(sessions, names), [sessions, names]);
  return (
    <SubagentsPage
      projects={projects}
      initialProject={selected ?? projects[0]?.dir ?? null}
      homeDir={homeDir}
      listSubagents={actions.listSubagents}
      createSubagent={actions.createSubagent}
      onOpenFile={(path) => run(actions.openConfigFile(path))}
    />
  );
}

/**
 * Settings → MCP servers: the sidebar's projects, starting with the selected session's (else the
 * first), and the engine's servers through the store.
 */
function McpPageContainer() {
  const sessions = useAppStore((store) => store.sessions);
  const names = useAppStore((store) => store.projects);
  const homeDir = useAppStore((store) => store.homeDir);
  const selected = useAppStore((store) =>
    store.layout.selectedSessionId === null
      ? null
      : (store.sessions[store.layout.selectedSessionId]?.summary.projectDir ?? null),
  );
  const actions = useActions();
  const projects = useMemo(() => permissionProjects(sessions, names), [sessions, names]);
  return (
    <McpPage
      projects={projects}
      initialProject={selected ?? projects[0]?.dir ?? null}
      homeDir={homeDir}
      listMcpServers={actions.listMcpServers}
      restartMcpServer={actions.restartMcpServer}
      setMcpServerEnabled={actions.setMcpServerEnabled}
      previewMcpImport={actions.previewMcpImport}
      importMcpServers={actions.importMcpServers}
      signInMcpServer={actions.signInMcpServer}
      signOutMcpServer={actions.signOutMcpServer}
      cancelMcpSignIn={actions.cancelMcpSignIn}
      // The authorization page goes through main's openExternal, which checks the address.
      onOpenLink={(url) => run(actions.openExternal(url))}
      onReview={(projectDir) => actions.reviewProjectCode(projectDir)}
    />
  );
}

/**
 * Settings → Plugins (round 5): the sidebar's projects, starting with the selected session's
 * (else the first), and the engine's plugins and marketplaces through the store.
 */
function PluginsPageContainer() {
  const sessions = useAppStore((store) => store.sessions);
  const names = useAppStore((store) => store.projects);
  const homeDir = useAppStore((store) => store.homeDir);
  const selected = useAppStore((store) =>
    store.layout.selectedSessionId === null
      ? null
      : (store.sessions[store.layout.selectedSessionId]?.summary.projectDir ?? null),
  );
  const actions = useActions();
  const projects = useMemo(() => permissionProjects(sessions, names), [sessions, names]);
  return (
    <PluginsPage
      projects={projects}
      initialProject={selected ?? projects[0]?.dir ?? null}
      homeDir={homeDir}
      listPlugins={actions.listPlugins}
      previewPlugin={actions.previewPlugin}
      installPlugin={actions.installPlugin}
      updatePlugin={actions.updatePlugin}
      removePlugin={actions.removePlugin}
      setPluginEnabled={actions.setPluginEnabled}
      approvePlugin={actions.approvePlugin}
      addMarketplace={actions.addMarketplace}
      updateMarketplace={actions.updateMarketplace}
      removeMarketplace={actions.removeMarketplace}
      browseMarketplace={actions.browseMarketplace}
      pluginConfig={actions.pluginConfig}
      configurePlugin={actions.configurePlugin}
    />
  );
}

/**
 * Settings → General → Output style (round 5): the sidebar's projects, starting with the selected
 * session's (else the first), and the engine's styles through the store.
 */
function OutputStylePickerContainer() {
  const sessions = useAppStore((store) => store.sessions);
  const names = useAppStore((store) => store.projects);
  const homeDir = useAppStore((store) => store.homeDir);
  const selected = useAppStore((store) =>
    store.layout.selectedSessionId === null
      ? null
      : (store.sessions[store.layout.selectedSessionId]?.summary.projectDir ?? null),
  );
  const ready = useAppStore((store) => store.connection.phase === "ready");
  const actions = useActions();
  const projects = useMemo(() => permissionProjects(sessions, names), [sessions, names]);
  return (
    <OutputStylePicker
      projects={projects}
      initialProject={selected ?? projects[0]?.dir ?? null}
      homeDir={homeDir}
      ready={ready}
      listOutputStyles={actions.listOutputStyles}
      selectOutputStyle={actions.selectOutputStyle}
    />
  );
}

/** Settings → Shortcuts with the keybindings files (round 5), and a button to open dawg's. */
function ShortcutsPageContainer() {
  const keybindings = useAppStore((store) => store.keybindings);
  const homeDir = useAppStore((store) => store.homeDir);
  // The slash commands the open sessions know, to suggest when giving one a key: selected as one
  // string, so a streaming session does not redraw the page.
  const commandNames = useAppStore((store) =>
    [
      ...new Set(
        Object.values(store.sessions).flatMap((session) => session.commands.map((c) => c.name)),
      ),
    ]
      .sort((a, b) => a.localeCompare(b))
      .join("\n"),
  );
  const actions = useActions();
  const storeApi = useAppStoreApi();
  // Round 8: the page changes bindings through the bridge; a preload from an older build has no
  // `write`, and the page then only shows them.
  const api = getBridge().keybindings as DawgBridge["keybindings"] | undefined;
  const write = api && typeof api.write === "function" ? api.write : null;
  const slashCommands = useMemo(
    () => (commandNames === "" ? [] : commandNames.split("\n")),
    [commandNames],
  );
  return (
    <ShortcutsPage
      keybindings={keybindings}
      homeDir={homeDir}
      onOpenKeybindings={() => run(actions.openKeybindings())}
      slashCommands={slashCommands}
      {...(write
        ? {
            onSaveKeybindings: async (edits: KeybindingEdit[]) => {
              const result = await write({ edits });
              // Every window is told too; this one need not wait for it.
              storeApi.setState({ keybindings: result.state });
              return result;
            },
          }
        : {})}
    />
  );
}

/** Settings → Web: the search service, through the bridge; links open in the browser. */
function WebPageContainer() {
  const actions = useActions();
  return <WebPage api={getBridge().web} onOpenLink={(url) => run(actions.openExternal(url))} />;
}

/** Phase 6, milestone 6: Settings → Dawgs, on the engine's `dawg.settings`. */
function DawgsPageContainer() {
  const actions = useActions();
  // Milestone 16: working while the person is away.
  return (
    <DawgsPage
      actions={actions}
      away={<BackgroundWorkContainer read={actions.readDawgSettings} />}
    />
  );
}

function SettingsNotices() {
  const notices = useAppStore((state) => state.notices);
  const actions = useActions();
  return <Notices notices={notices} onDismiss={(id) => actions.dismissNotice(id)} />;
}

/** Settings, connected to the store. */
export function SettingsContainer() {
  const page = useAppStore((state) => state.layout.settingsPage);
  const appearance = useAppStore((state) => state.settings.appearance);
  const toolCalls = useAppStore((state) => state.settings.toolCalls);
  const notifications = useAppStore((state) => state.settings.notifications);
  const dockBadge = useAppStore((state) => state.settings.dockBadge);
  const newSessionWorktree = useAppStore((state) => state.settings.newSessionWorktree);
  const theme = useAppStore((state) => state.resolvedTheme);
  // Phase 6: Settings goes back to the side it was opened from.
  const back = useAppStore((state) => state.layout.back);
  const system = useSystemTheme();
  const actions = useActions();

  return (
    <SettingsView
      page={page}
      appearance={appearance}
      system={system}
      theme={theme}
      toolCalls={toolCalls}
      notifications={notifications}
      dockBadge={dockBadge}
      newSessionWorktree={newSessionWorktree}
      modelsPage={<ModelsPageContainer />}
      permissionsPage={<PermissionsPageContainer />}
      setupPage={<ProjectSetupPageContainer />}
      hooksPage={<HooksPageContainer />}
      skillsPage={<SkillsPageContainer />}
      subagentsPage={<SubagentsPageContainer />}
      mcpPage={<McpPageContainer />}
      pluginsPage={<PluginsPageContainer />}
      webPage={<WebPageContainer />}
      outputStyle={<OutputStylePickerContainer />}
      updates={<UpdatesSectionContainer />}
      shortcutsPage={<ShortcutsPageContainer />}
      dawgsPage={<DawgsPageContainer />}
      notices={<SettingsNotices />}
      onSelectPage={(next) => actions.setSettingsPage(next)}
      onSetAppearance={(next) => run(actions.setAppearance(next))}
      onSetToolCallDisplay={(next) => run(actions.setToolCallDisplay(next))}
      onSetNotifications={(on) => run(actions.setNotifications(on))}
      onSetDockBadge={(on) => run(actions.setDockBadge(on))}
      onSetNewSessionWorktree={(next) => run(actions.setNewSessionWorktree(next))}
      {...(back === "dawgs" ? { backLabel: DAWG_WORDS.backToDawgs } : {})}
      onBack={() => actions.setView(back)}
    />
  );
}
