/**
 * Settings → Plugins (Phase 5, "Plugins and marketplaces", added in round 5): the plugins that
 * apply to a project, the marketplaces dawg knows, and what a project's settings ask for.
 *
 * A plugin is third-party code, so installing always goes through a preview: the person types a
 * folder, a git URL, "owner/repo" or "name@marketplace" (or picks one in a marketplace), dawg
 * fetches it and lists everything it holds (each hook with its command or address, each MCP
 * server with its command or address, the commands, skills and agents), the parts that run code
 * marked, and installs exactly that on "Install", which approves that code. An update whose code
 * changed waits for approval again; a plugin installed with Claude Code is read in place, never
 * changed, and needs one approval in dawg. A project's settings never install or fetch anything
 * by themselves: what they ask for is offered here, and goes through the same preview.
 *
 * Plugins apply to sessions opened afterwards, as MCP servers imported here do.
 *
 * Round 9: the values a plugin asks for (PluginConfigDialog.tsx), asked for when it is turned on
 * or installed without them and changeable from "Values…"; the commands its `bin/` adds; the
 * plugins it needs, each installed through its own preview.
 */
import type {
  MarketplaceEntry,
  MarketplaceInfo,
  PluginComponent,
  PluginConfig,
  PluginDependencyInfo,
  PluginInfo,
  PluginOffer,
  PluginPreview,
  PluginScope,
} from "@dawg/protocol";
import { Switch } from "radix-ui";
import {
  type FormEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { basename, shortenPath } from "../lib/format.ts";
import type {
  MarketplaceBrowseResult,
  PluginActions,
  PluginFailure,
  PluginsListing,
} from "../state/plugins.ts";
import {
  Button,
  ConfirmDialog,
  Icon,
  IconButton,
  Spinner,
  Tag,
  type TagTone,
} from "../ui/index.ts";
import type { PermissionsProject } from "./PermissionsPage.tsx";
import { type PluginConfigChange, PluginConfigDialog } from "./PluginConfigDialog.tsx";
import styles from "./PluginsPage.module.css";
import settingsStyles from "./Settings.module.css";

export type PluginsPageProps = Pick<
  PluginActions,
  | "listPlugins"
  | "previewPlugin"
  | "installPlugin"
  | "updatePlugin"
  | "removePlugin"
  | "setPluginEnabled"
  | "approvePlugin"
  | "addMarketplace"
  | "updateMarketplace"
  | "removeMarketplace"
  | "browseMarketplace"
  | "pluginConfig"
  | "configurePlugin"
> & {
  /** The projects in the sidebar, in its order. */
  projects: readonly PermissionsProject[];
  /** The project shown first (the selected session's), or null for only the person's plugins. */
  initialProject: string | null;
  homeDir: string;
};

/** Where a plugin is installed or turned on, in the words Settings → Permissions uses. */
export const SCOPE_WORDS: Record<PluginScope, string> = {
  user: "For you, in every project",
  project: "Shared with the project",
  local: "Personal for this project",
};

const KIND_LABEL: Record<PluginComponent["kind"], string> = {
  command: "Command",
  skill: "Skill",
  agent: "Agent",
  hook: "Hook",
  "mcp-server": "MCP server",
  other: "Other",
};

const STATUS: Partial<Record<PluginInfo["status"], { label: string; tone: TagTone }>> = {
  "partly-supported": { label: "Partly supported", tone: "amber" },
  "needs-approval": { label: "Waits for your approval", tone: "amber" },
  "not-supported": { label: "Not supported yet", tone: "neutral" },
  invalid: { label: "Could not be read", tone: "red" },
};

function failed<T extends object>(result: T | PluginFailure): result is PluginFailure {
  return "error" in result;
}

/** The parts of a plugin that run code: what installing or approving it lets run. */
export function codeParts(components: readonly PluginComponent[]): PluginComponent[] {
  return components.filter((component) => component.code);
}

/** "2 commands, 1 hook and 1 MCP server", for a plugin's contents in one line. */
export function contentsSummary(components: readonly PluginComponent[]): string {
  const order: PluginComponent["kind"][] = [
    "command",
    "skill",
    "agent",
    "hook",
    "mcp-server",
    "other",
  ];
  const nouns: Record<PluginComponent["kind"], [string, string]> = {
    command: ["command", "commands"],
    skill: ["skill", "skills"],
    agent: ["agent", "agents"],
    hook: ["hook", "hooks"],
    "mcp-server": ["MCP server", "MCP servers"],
    other: ["other part", "other parts"],
  };
  const parts = order.flatMap((kind) => {
    const count = components.filter((component) => component.kind === kind).length;
    if (count === 0) return [];
    const [one, many] = nouns[kind];
    return [`${count} ${count === 1 ? one : many}`];
  });
  if (parts.length === 0) return "Nothing dawg can use";
  if (parts.length === 1) return parts[0] as string;
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** What installing says it approves, for the preview and the approval dialog. */
export function approvalSentence(components: readonly PluginComponent[]): string {
  const code = codeParts(components);
  if (code.length === 0) {
    return "It holds nothing that runs code by itself: its commands, skills and agents are text the model reads.";
  }
  return `Installing approves the ${code.length === 1 ? "part" : `${code.length} parts`} marked “Runs code”, and every file in the plugin, which they may run: they run in sessions opened from now on, without asking again until an update changes any of them.`;
}

/** A marketplace's entry, named exactly. */
type EntryRef = { marketplace: string; name: string };

/** "name@marketplace" split at its last "@", or null when it is not one. */
export function entryRef(id: string): EntryRef | null {
  const at = id.lastIndexOf("@");
  if (at <= 0 || at === id.length - 1) return null;
  return { name: id.slice(0, at), marketplace: id.slice(at + 1) };
}

export function PluginsPage(props: PluginsPageProps) {
  const { homeDir, listPlugins } = props;
  const projectId = useId();
  const [picked, setPicked] = useState(false);
  const [projectDir, setProjectDir] = useState<string | null>(props.initialProject);
  const [listing, setListing] = useState<PluginsListing | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  /** The network or file action under way, so its button can say so and others wait. */
  const [busy, setBusy] = useState<string | null>(null);
  const [source, setSource] = useState("");
  const [scope, setScope] = useState<PluginScope>("user");
  const [preview, setPreview] = useState<PluginPreview | null>(null);
  const [approving, setApproving] = useState<PluginInfo | null>(null);
  const [removing, setRemoving] = useState<PluginInfo | null>(null);
  const [marketSource, setMarketSource] = useState("");
  const [removingMarket, setRemovingMarket] = useState<MarketplaceInfo | null>(null);
  const [browsing, setBrowsing] = useState<MarketplaceBrowseResult | null>(null);
  /** Round 9: the values dialog, and what saving it goes on to do. */
  const [configuring, setConfiguring] = useState<{
    plugin: PluginInfo;
    config: PluginConfig;
    purpose: "enable" | "install" | "change";
    where: PluginScope;
  } | null>(null);
  const shown = useRef<string | null>(projectDir);
  shown.current = projectDir;
  const sourceInput = useRef<HTMLInputElement>(null);
  const marketInput = useRef<HTMLInputElement>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!picked) setProjectDir(props.initialProject);
  }, [picked, props.initialProject]);

  // Project and personal scopes need a project; without one, only "for you" is offered.
  useEffect(() => {
    if (projectDir === null) setScope("user");
  }, [projectDir]);

  const load = useCallback(
    async (dir: string | null) => {
      const result = await listPlugins(dir);
      if (shown.current !== dir) return;
      if (failed(result)) {
        setProblem(`Could not list the plugins: ${result.error}`);
        return;
      }
      setListing(result);
    },
    [listPlugins],
  );

  useEffect(() => {
    void load(projectDir);
  }, [load, projectDir]);

  // Plugins installed or switched elsewhere (the command line) show when the window comes back.
  useEffect(() => {
    const refresh = () => void load(shown.current);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [load]);

  /** Runs one action with its busy mark, its failure said plainly, then lists again. */
  const act = useCallback(
    async <T extends object>(
      what: string,
      failure: string,
      run: () => Promise<T | PluginFailure>,
    ): Promise<T | null> => {
      setBusy(what);
      setProblem(null);
      setMessage(null);
      try {
        const result = await run();
        if (failed(result)) {
          setProblem(`${failure}: ${result.error}`);
          return null;
        }
        return result;
      } finally {
        setBusy(null);
        void load(shown.current);
      }
    },
    [load],
  );

  const startPreview = useCallback(
    async (wanted: string, entry?: EntryRef) => {
      const text = wanted.trim();
      if (text === "") {
        setProblem("Type a folder, a git URL, owner/repo or name@marketplace to preview.");
        sourceInput.current?.focus();
        return;
      }
      setPreview(null);
      const dir = shown.current;
      const result = await act("preview", `Could not read ${text}`, () =>
        entry === undefined
          ? props.previewPlugin(dir, text)
          : props.previewPlugin(dir, text, entry),
      );
      if (result === null) return;
      setPreview(result);
      // The contents are what the person has to read before confirming: focus goes there.
      setTimeout(() => previewHeading.current?.focus(), 0);
    },
    [act, props.previewPlugin],
  );

  // A plugin picked from a list (a marketplace's entry, a settings file's offer) is sent named
  // exactly: its name is never read as typed text, so "../x" or "owner/repo" stays a name.
  const previewEntry = useCallback(
    (id: string) => {
      const entry = entryRef(id);
      if (entry === null) {
        setProblem(`“${id}” is not name@marketplace, so dawg cannot look it up.`);
        return;
      }
      setSource(id);
      void startPreview(id, entry);
    },
    [startPreview],
  );

  /** Round 9: reads what `plugin` asks for and opens the values dialog. */
  const openValues = useCallback(
    async (plugin: PluginInfo, purpose: "enable" | "install" | "change", where: PluginScope) => {
      const dir = shown.current;
      const config = await act(`values:${plugin.id}`, `Could not read ${plugin.id}’s values`, () =>
        props.pluginConfig(dir, plugin.id),
      );
      if (config === null) return;
      setConfiguring({ plugin, config, purpose, where });
    },
    [act, props.pluginConfig],
  );

  const install = useCallback(async () => {
    const shownPreview = preview;
    if (shownPreview === null) return;
    const dir = shown.current;
    const result = await act("install", `Could not install ${shownPreview.id}`, () =>
      props.installPlugin(dir, shownPreview.previewId, scope),
    );
    if (result === null) return;
    setPreview(null);
    setSource("");
    setMessage(
      result.settingsPath === null
        ? `Installed ${result.plugin.id}. It stays off until you turn it on, as its manifest asks.`
        : `Installed ${result.plugin.id} (${SCOPE_WORDS[result.plugin.scope].toLowerCase()}) and turned it on in ${shortenPath(result.settingsPath, homeDir)}. Sessions opened from now on have it.`,
    );
    // Round 9: one that is on and still needs values asks for them now.
    if (result.settingsPath !== null && (result.plugin.config?.missing.length ?? 0) > 0) {
      void openValues(result.plugin, "install", result.plugin.scope);
    }
  }, [act, homeDir, openValues, preview, props.installPlugin, scope]);

  const update = useCallback(
    async (plugin: PluginInfo) => {
      const dir = shown.current;
      const result = await act(`update:${plugin.id}`, `Could not update ${plugin.id}`, () =>
        props.updatePlugin(dir, plugin.id, plugin.scope),
      );
      if (result === null) return;
      if (!result.changed) {
        setMessage(
          `${plugin.id} is already at the latest version${result.to === null ? "" : ` (${result.to})`}.`,
        );
        return;
      }
      const waits =
        result.plugin.consent === "needs-approval"
          ? " Its code changed, so that part waits for your approval."
          : "";
      setMessage(
        `Updated ${plugin.id}${result.from === null || result.to === null ? "" : ` from ${result.from} to ${result.to}`}. Sessions opened from now on use it.${waits}`,
      );
    },
    [act, props.updatePlugin],
  );

  const remove = useCallback(async () => {
    const plugin = removing;
    setRemoving(null);
    if (plugin === null) return;
    const dir = shown.current;
    const result = await act(`remove:${plugin.id}`, `Could not remove ${plugin.id}`, () =>
      props.removePlugin(dir, plugin.id, plugin.scope),
    );
    if (result === null) return;
    setMessage(`Removed ${plugin.id}. Sessions opened from now on do not have it.`);
  }, [act, props.removePlugin, removing]);

  const toggle = useCallback(
    async (plugin: PluginInfo, enabled: boolean, where: PluginScope) => {
      // Round 9: values it needs come first; it turns on once they are saved.
      if (enabled && (plugin.config?.missing.length ?? 0) > 0) {
        void openValues(plugin, "enable", where);
        return;
      }
      const dir = shown.current;
      // At once, so the switch follows the hand; the listing says what happened after.
      setListing((current) =>
        current === null
          ? current
          : {
              ...current,
              plugins: current.plugins.map((p) => (p.id === plugin.id ? { ...p, enabled } : p)),
            },
      );
      const result = await act(
        `enable:${plugin.id}`,
        enabled ? `Could not turn ${plugin.id} on` : `Could not turn ${plugin.id} off`,
        () => props.setPluginEnabled(dir, plugin.id, enabled, where),
      );
      if (result === null) return;
      setMessage(
        `Turned ${plugin.id} ${enabled ? "on" : "off"} in ${shortenPath(result.path, homeDir)}. Sessions opened from now on follow it.`,
      );
    },
    [act, homeDir, openValues, props.setPluginEnabled],
  );

  /** Round 9: saves the dialog's values, then turns the plugin on when that is why it opened. */
  const saveValues = useCallback(
    async (changes: PluginConfigChange[]): Promise<string | null> => {
      const open = configuring;
      if (open === null) return null;
      const dir = shown.current;
      for (const change of changes) {
        const result = await props.configurePlugin(dir, open.plugin.id, change);
        if (failed(result)) return `Could not save the values: ${result.error}`;
      }
      setConfiguring(null);
      if (open.purpose === "enable") {
        await toggle({ ...open.plugin, config: undefined }, true, open.where);
        return null;
      }
      setMessage(
        `Saved ${open.plugin.id}’s values. Sessions opened from now on use them; /reload-plugins brings them into an open one.`,
      );
      void load(dir);
      return null;
    },
    [configuring, load, props.configurePlugin, toggle],
  );

  const approve = useCallback(async () => {
    const plugin = approving;
    setApproving(null);
    if (plugin === null || plugin.codeHash === null) return;
    const dir = shown.current;
    const hash = plugin.codeHash;
    const result = await act(`approve:${plugin.id}`, `Could not approve ${plugin.id}`, () =>
      props.approvePlugin(dir, plugin.id, hash),
    );
    if (result === null) return;
    setMessage(`Approved ${plugin.id}’s code. Sessions opened from now on run it.`);
  }, [act, approving, props.approvePlugin]);

  const addMarket = useCallback(
    async (event?: FormEvent) => {
      event?.preventDefault();
      const text = marketSource.trim();
      if (text === "") {
        setProblem("Type owner/repo, a git URL, a URL or a folder to add a marketplace.");
        marketInput.current?.focus();
        return;
      }
      const dir = shown.current;
      const result = await act("market-add", `Could not add ${text}`, () =>
        props.addMarketplace(dir, text),
      );
      if (result === null) return;
      setMarketSource("");
      setMessage(`Added the marketplace ${result.marketplace.name}.`);
    },
    [act, marketSource, props.addMarketplace],
  );

  const updateMarket = useCallback(
    async (name: string | null) => {
      const result = await act(
        `market-update:${name ?? "*"}`,
        name === null ? "Could not update the marketplaces" : `Could not update ${name}`,
        () => props.updateMarketplace(name),
      );
      if (result === null) return;
      setMessage(
        result.updated.length === 0
          ? "No marketplace of dawg’s to update."
          : `Updated ${result.updated.map((m) => m.name).join(", ")}.`,
      );
    },
    [act, props.updateMarketplace],
  );

  const removeMarket = useCallback(async () => {
    const market = removingMarket;
    setRemovingMarket(null);
    if (market === null) return;
    const result = await act(
      `market-remove:${market.name}`,
      `Could not remove ${market.name}`,
      () => props.removeMarketplace(market.name),
    );
    if (result === null) return;
    if (browsing?.marketplace.name === market.name) setBrowsing(null);
    const gone = result.removedPlugins;
    setMessage(
      `Removed the marketplace ${market.name}${gone.length === 0 ? "" : `, and ${gone.join(", ")} installed from it`}.`,
    );
  }, [act, browsing, props.removeMarketplace, removingMarket]);

  const browse = useCallback(
    async (market: MarketplaceInfo) => {
      if (browsing?.marketplace.name === market.name) {
        setBrowsing(null);
        return;
      }
      const dir = shown.current;
      const result = await act(`browse:${market.name}`, `Could not read ${market.name}`, () =>
        props.browseMarketplace(dir, market.name),
      );
      if (result !== null) setBrowsing(result);
    },
    [act, browsing, props.browseMarketplace],
  );

  const loaded = listing !== null && listing.projectDir === projectDir;
  const projectChoices =
    projectDir !== null && !props.projects.some((p) => p.dir === projectDir)
      ? [{ dir: projectDir, name: basename(projectDir) }, ...props.projects]
      : props.projects;
  const working = busy !== null;

  return (
    <div className={styles.page}>
      <h1 className={settingsStyles.h1}>Plugins</h1>
      <p className={settingsStyles.lead}>
        Plugins bundle commands, skills, agents, hooks and MCP servers, as in Claude Code. Their
        commands are named after them, like <code>/formatter:fmt</code>, so they never take the
        place of yours or the project’s.
      </p>
      <p className={settingsStyles.note}>
        A plugin is someone else’s code: dawg shows what one holds before installing it, and its
        hooks and servers run only once you approve them. dawg keeps its plugins in{" "}
        <code>{loaded ? shortenPath(listing.storeDir, homeDir) : "its data folder"}</code>, and
        reads Claude Code’s in place without changing them.
      </p>

      {problem !== null && (
        <p className={styles.notice} role="alert">
          <Icon name="alert" size={14} />
          <span className={styles.noticeText}>{problem}</span>
          <IconButton icon="close" size="sm" label="Dismiss" onClick={() => setProblem(null)} />
        </p>
      )}
      {message !== null && (
        <p className={styles.done} role="status">
          <Icon name="check" size={14} />
          <span className={styles.noticeText}>{message}</span>
          <IconButton icon="close" size="sm" label="Dismiss" onClick={() => setMessage(null)} />
        </p>
      )}

      <div className={styles.projectRow}>
        <label className={styles.fieldLabel} htmlFor={projectId}>
          Project
        </label>
        <select
          id={projectId}
          className={styles.select}
          value={projectDir ?? ""}
          onChange={(event) => {
            setPicked(true);
            setPreview(null);
            setBrowsing(null);
            setProjectDir(event.target.value === "" ? null : event.target.value);
          }}
        >
          {projectChoices.map((project) => (
            <option key={project.dir} value={project.dir}>
              {project.name} ({shortenPath(project.dir, homeDir)})
            </option>
          ))}
          <option value="">No project: only your plugins</option>
        </select>
      </div>

      <InstallForm
        source={source}
        scope={scope}
        hasProject={projectDir !== null}
        busy={busy}
        inputRef={sourceInput}
        onSource={setSource}
        onScope={setScope}
        onPreview={() => void startPreview(source)}
      />

      {preview !== null && (
        <PreviewPanel
          preview={preview}
          scope={scope}
          busy={busy}
          headingRef={previewHeading}
          onInstall={() => void install()}
          onCancel={() => {
            setPreview(null);
            sourceInput.current?.focus();
          }}
        />
      )}

      {!loaded ? (
        problem === null && (
          <p className={settingsStyles.note} aria-live="polite">
            Reading the plugins…
          </p>
        )
      ) : (
        <>
          {listing.offers.length > 0 && (
            <Offers
              offers={listing.offers}
              homeDir={homeDir}
              busy={working}
              onPreview={previewEntry}
              onAddMarketplace={(text) => {
                setMarketSource(text);
                marketInput.current?.focus();
              }}
            />
          )}

          <section aria-labelledby={`${projectId}-installed`}>
            <h2 id={`${projectId}-installed`} className={settingsStyles.h2}>
              Installed
            </h2>
            {listing.plugins.length === 0 ? (
              <p className={settingsStyles.note}>
                No plugins apply here yet. Install one above, or from a marketplace below.
              </p>
            ) : (
              <ul className={styles.list} aria-label="Installed plugins">
                {listing.plugins.map((plugin) => (
                  <PluginRow
                    key={`${plugin.id}:${plugin.scope}`}
                    plugin={plugin}
                    homeDir={homeDir}
                    hasProject={projectDir !== null}
                    busy={busy}
                    onToggle={(enabled, where) => void toggle(plugin, enabled, where)}
                    onApprove={() => setApproving(plugin)}
                    onUpdate={() => void update(plugin)}
                    onRemove={() => setRemoving(plugin)}
                    onValues={() => void openValues(plugin, "change", plugin.scope)}
                    onInstallDependency={previewEntry}
                  />
                ))}
              </ul>
            )}
          </section>

          <Marketplaces
            marketplaces={listing.marketplaces}
            homeDir={homeDir}
            busy={busy}
            source={marketSource}
            inputRef={marketInput}
            browsing={browsing}
            onSource={setMarketSource}
            onAdd={(event) => void addMarket(event)}
            onUpdate={(name) => void updateMarket(name)}
            onRemove={(market) => setRemovingMarket(market)}
            onBrowse={(market) => void browse(market)}
            onInstall={(entry) => previewEntry(entry.id)}
          />
        </>
      )}

      {configuring !== null && (
        <PluginConfigDialog
          key={`${configuring.plugin.id}:${configuring.purpose}`}
          config={configuring.config}
          purpose={configuring.purpose}
          onSave={saveValues}
          onClose={() => setConfiguring(null)}
        />
      )}

      <ConfirmDialog
        open={approving !== null}
        onOpenChange={(open) => {
          if (!open) setApproving(null);
        }}
        title={`Approve ${approving?.name ?? "the plugin"}’s code?`}
        confirmLabel="Approve"
        onConfirm={() => void approve()}
      >
        {approving !== null && (
          <>
            <p>
              {approving.installedBy === "claude"
                ? "Installed with Claude Code. Approved here, these parts and the plugin’s files they may run are used in dawg’s sessions opened from now on, until any of them changes."
                : "Its code or files changed since you approved them. Approved here, these parts and the plugin’s files as they are now are used in sessions opened from now on, until any of them changes again."}
            </p>
            <ComponentList
              components={codeParts(approving.components)}
              label={`What approving ${approving.name} lets run`}
            />
          </>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        title={`Remove ${removing?.name ?? "the plugin"}?`}
        confirmLabel="Remove"
        destructive
        onConfirm={() => void remove()}
      >
        <p>
          dawg deletes its copy of {removing?.id} and the plugin’s data folder, and takes it out of
          dawg’s settings. Sessions opened from now on do not have it.
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={removingMarket !== null}
        onOpenChange={(open) => {
          if (!open) setRemovingMarket(null);
        }}
        title={`Remove the marketplace ${removingMarket?.name ?? ""}?`}
        confirmLabel="Remove"
        destructive
        onConfirm={() => void removeMarket()}
      >
        <p>
          dawg deletes its copy of the catalogue, and removes the plugins it installed from it.
          Plugins installed with Claude Code stay as they are.
        </p>
      </ConfirmDialog>
    </div>
  );
}

function InstallForm(props: {
  source: string;
  scope: PluginScope;
  hasProject: boolean;
  busy: string | null;
  inputRef: RefObject<HTMLInputElement | null>;
  onSource(value: string): void;
  onScope(scope: PluginScope): void;
  onPreview(): void;
}) {
  const headingId = useId();
  const inputId = useId();
  const hintId = useId();
  const scopeName = useId();
  const fetching = props.busy === "preview";
  const scopes: PluginScope[] = ["user", "project", "local"];
  return (
    <section className={styles.form} aria-labelledby={headingId}>
      <h2 id={headingId} className={styles.formTitle}>
        Install a plugin
      </h2>
      <form
        className={styles.fields}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          props.onPreview();
        }}
      >
        <div>
          <label className={styles.label} htmlFor={inputId}>
            Plugin
          </label>
          <div className={styles.inputRow}>
            <input
              ref={props.inputRef}
              id={inputId}
              className={`${styles.input} ${styles.mono}`}
              value={props.source}
              disabled={fetching}
              spellCheck={false}
              autoComplete="off"
              placeholder="~/code/my-plugin, owner/repo, a git URL or name@marketplace"
              aria-describedby={hintId}
              onChange={(event) => props.onSource(event.target.value)}
            />
            <Button type="submit" variant="primary" disabled={props.busy !== null}>
              {fetching ? (
                <>
                  <Spinner size={12} />
                  Fetching…
                </>
              ) : (
                "Preview"
              )}
            </Button>
          </div>
          <p id={hintId} className={styles.hint}>
            Preview fetches it and shows what it holds; nothing is installed until you confirm. Git
            URLs and owner/repo are fetched with git.
          </p>
        </div>
        <fieldset className={styles.fieldset}>
          <legend className={styles.label}>Install it</legend>
          {scopes.map((value) => (
            <label key={value} className={styles.choice}>
              <input
                type="radio"
                name={scopeName}
                value={value}
                checked={props.scope === value}
                disabled={value !== "user" && !props.hasProject}
                onChange={() => props.onScope(value)}
              />
              <span>
                {SCOPE_WORDS[value]}
                {value !== "user" && !props.hasProject && (
                  <span className={styles.muted}> (pick a project first)</span>
                )}
              </span>
            </label>
          ))}
        </fieldset>
      </form>
    </section>
  );
}

function PreviewPanel(props: {
  preview: PluginPreview;
  scope: PluginScope;
  busy: string | null;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onInstall(): void;
  onCancel(): void;
}) {
  const { preview } = props;
  const headingId = useId();
  const status = STATUS[preview.status];
  const installing = props.busy === "install";
  const unusable = preview.status === "invalid";
  return (
    <section
      className={styles.preview}
      aria-labelledby={headingId}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !installing) {
          event.stopPropagation();
          props.onCancel();
        }
      }}
    >
      <h2 id={headingId} ref={props.headingRef} tabIndex={-1} className={styles.formTitle}>
        {preview.name}
        {preview.version !== null && <span className={styles.version}> {preview.version}</span>}
      </h2>
      <div className={styles.rowHead}>
        <code className={styles.path}>{preview.id}</code>
        {status !== undefined && <Tag tone={status.tone}>{status.label}</Tag>}
      </div>
      {preview.description !== null && <p className={styles.description}>{preview.description}</p>}
      <p className={styles.meta}>From {preview.source}</p>
      {preview.installedIn.length > 0 && (
        <p className={styles.meta}>
          Installed already:{" "}
          {preview.installedIn.map((where) => SCOPE_WORDS[where].toLowerCase()).join("; ")}.
          Installing again replaces that copy.
        </p>
      )}
      {preview.notes.length > 0 && (
        <ul className={styles.notes} aria-label="Notes">
          {preview.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      <h3 className={styles.h3}>What it holds: {contentsSummary(preview.components)}</h3>
      <ComponentList components={preview.components} label={`What ${preview.name} holds`} />
      <p className={codeParts(preview.components).length > 0 ? styles.approves : styles.meta}>
        {approvalSentence(preview.components)}
      </p>
      {!preview.defaultEnabled && (
        <p className={styles.meta}>
          Its manifest asks to stay off once installed; turn it on in the list below.
        </p>
      )}
      <Extras
        commands={preview.commands}
        config={preview.config}
        dependencies={preview.dependencies}
        name={preview.name}
        installing
      />
      <div className={styles.actions}>
        <Button disabled={installing} onClick={props.onCancel}>
          Cancel
        </Button>
        <Button
          variant="primary"
          disabled={props.busy !== null || unusable}
          onClick={props.onInstall}
          aria-describedby={headingId}
        >
          {installing ? (
            <>
              <Spinner size={12} />
              Installing…
            </>
          ) : (
            `Install ${SCOPE_WORDS[props.scope].toLowerCase()}`
          )}
        </Button>
      </div>
    </section>
  );
}

/** A plugin's parts, each with what it runs or says, the code ones marked. */
function ComponentList(props: { components: readonly PluginComponent[]; label: string }) {
  if (props.components.length === 0) {
    return <p className={styles.meta}>No commands, skills, agents, hooks or MCP servers.</p>;
  }
  return (
    <ul className={styles.components} aria-label={props.label}>
      {props.components.map((component, index) => {
        const status = STATUS[component.status];
        const technical = component.kind === "hook" || component.kind === "mcp-server";
        return (
          <li
            // Two hooks can share a name (an event and matcher), so the place keeps them apart.
            // biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced whole, never reordered.
            key={`${component.kind}:${component.name}:${index}`}
            className={styles.component}
          >
            <div className={styles.rowHead}>
              <Tag>{KIND_LABEL[component.kind]}</Tag>
              <span className={styles.componentName}>{component.name}</span>
              {component.code && <Tag tone="amber">Runs code</Tag>}
              {status !== undefined && <Tag tone={status.tone}>{status.label}</Tag>}
            </div>
            {component.detail !== "" &&
              (technical ? (
                <code className={styles.target}>{component.detail}</code>
              ) : (
                <p className={styles.detail}>{component.detail}</p>
              ))}
            {component.notes.length > 0 && (
              <ul className={styles.notes}>
                {component.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function PluginRow(props: {
  plugin: PluginInfo;
  homeDir: string;
  hasProject: boolean;
  busy: string | null;
  onToggle(enabled: boolean, where: PluginScope): void;
  onApprove(): void;
  onUpdate(): void;
  onRemove(): void;
  /** Round 9: opens the values dialog. */
  onValues(): void;
  /** Round 9: previews a plugin it needs, to install it. */
  onInstallDependency(id: string): void;
}) {
  const { plugin, homeDir } = props;
  const needsValues = (plugin.config?.missing.length ?? 0) > 0;
  // On, but held back by something other than its values (a plugin it needs, or a store it could
  // not read): its notes say why. Its status keeps meaning what it always meant.
  const waits = plugin.enabled && (plugin.waiting?.length ?? 0) > 0 && !needsValues;
  const nameId = useId();
  const detailId = useId();
  const contentsId = useId();
  const whereId = useId();
  const [open, setOpen] = useState(false);
  // The switch writes where it is installed unless the person picks another scope.
  const [where, setWhere] = useState<PluginScope>(plugin.scope);
  const status = STATUS[plugin.status];
  const ours = plugin.installedBy === "dawg";
  const updating = props.busy === `update:${plugin.id}`;
  const scopes: PluginScope[] = props.hasProject ? ["user", "project", "local"] : ["user"];
  return (
    <li className={plugin.enabled ? styles.row : `${styles.row} ${styles.off}`}>
      <div className={styles.rowMain}>
        <div className={styles.rowHead}>
          <span id={nameId} className={styles.name}>
            {plugin.name}
          </span>
          {plugin.version !== null && <Tag>{plugin.version}</Tag>}
          {!ours && <Tag>Claude Code</Tag>}
          {plugin.consent === "approved" && <Tag tone="green">Code approved</Tag>}
          {plugin.consent === "needs-approval" && (
            <Tag tone="amber">Code waits for your approval</Tag>
          )}
          {status !== undefined && plugin.status !== "needs-approval" && (
            <Tag tone={status.tone}>{status.label}</Tag>
          )}
          {needsValues && <Tag tone="amber">Needs values</Tag>}
          {waits && <Tag tone="amber">Waiting to run</Tag>}
        </div>
        <div id={detailId} className={styles.rowDetail}>
          {plugin.description !== null && (
            <p className={styles.description}>{plugin.description}</p>
          )}
          <p className={styles.meta}>
            <code className={styles.path}>{plugin.id}</code> · {SCOPE_WORDS[plugin.scope]} ·{" "}
            {ours ? "installed by dawg" : "installed with Claude Code"}
          </p>
          <p className={styles.meta}>From {plugin.source}</p>
          <p className={styles.meta}>
            {plugin.enabledIn === null
              ? plugin.enabled
                ? "On: no settings file mentions it."
                : "Off: no settings file turns it on."
              : `${plugin.enabled ? "Turned on" : "Turned off"} in ${shortenPath(plugin.enabledIn, homeDir)}.`}
          </p>
          {!ours && (
            <p className={styles.meta}>
              dawg reads it where Claude Code installed it and never changes it: update or remove it
              with Claude Code. The switch turns it off for dawg alone.
            </p>
          )}
          {plugin.notes.length > 0 && (
            <ul className={styles.notes} aria-label="Notes">
              {plugin.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
          <Extras
            commands={plugin.commands}
            config={plugin.config}
            dependencies={plugin.dependencies}
            name={plugin.name}
            busy={props.busy !== null}
            onInstallDependency={props.onInstallDependency}
          />
        </div>
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={open}
          aria-controls={contentsId}
          aria-describedby={nameId}
          onClick={() => setOpen((value) => !value)}
        >
          <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
          Contents: {contentsSummary(plugin.components)}
        </button>
        {open && (
          <div id={contentsId}>
            <ComponentList components={plugin.components} label={`What ${plugin.name} holds`} />
          </div>
        )}
        <div className={styles.rowActions}>
          {plugin.consent === "needs-approval" && plugin.codeHash !== null && (
            <Button
              size="sm"
              variant="primary"
              disabled={props.busy !== null}
              onClick={props.onApprove}
              aria-label={`Review and approve ${plugin.name}’s code`}
            >
              Review and approve…
            </Button>
          )}
          {plugin.config !== undefined && plugin.config.options > 0 && (
            <Button
              size="sm"
              variant={needsValues ? "primary" : "default"}
              disabled={props.busy !== null}
              onClick={props.onValues}
              aria-label={`Values for ${plugin.name}`}
            >
              Values…
            </Button>
          )}
          {ours && (
            <>
              <Button
                size="sm"
                disabled={props.busy !== null}
                onClick={props.onUpdate}
                aria-label={`Update ${plugin.name}`}
              >
                {updating ? (
                  <>
                    <Spinner size={12} />
                    Updating…
                  </>
                ) : (
                  "Update"
                )}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={props.busy !== null}
                onClick={props.onRemove}
                aria-label={`Remove ${plugin.name}`}
              >
                Remove…
              </Button>
            </>
          )}
        </div>
      </div>
      <div className={styles.switchBox}>
        <Switch.Root
          className={styles.switch}
          checked={plugin.enabled}
          disabled={props.busy !== null}
          onCheckedChange={(enabled) => props.onToggle(enabled, where)}
          aria-label={plugin.name}
          aria-describedby={detailId}
        >
          <Switch.Thumb className={styles.thumb} />
        </Switch.Root>
        {scopes.length > 1 && (
          <select
            id={whereId}
            className={styles.whereSelect}
            value={where}
            aria-label={`Where the switch for ${plugin.name} is saved`}
            onChange={(event) => setWhere(event.target.value as PluginScope)}
          >
            {scopes.map((value) => (
              <option key={value} value={value}>
                {SCOPE_WORDS[value]}
              </option>
            ))}
          </select>
        )}
      </div>
    </li>
  );
}

/**
 * Round 9: what else a plugin brings: the commands its `bin/` puts on the PATH, the values it
 * asks for, and the plugins it needs, each with an install button where one is missing.
 */
function Extras(props: {
  commands: readonly string[] | undefined;
  config: { options: number; missing: readonly string[] } | undefined;
  dependencies: readonly PluginDependencyInfo[] | undefined;
  name: string;
  /** In the install preview: missing plugins are offered once this one is installed. */
  installing?: boolean;
  busy?: boolean;
  onInstallDependency?(id: string): void;
}) {
  const commands = props.commands ?? [];
  const dependencies = props.dependencies ?? [];
  return (
    <>
      {commands.length > 0 && (
        <p className={styles.meta}>
          Adds {commands.length === 1 ? "a command" : "commands"} to the PATH of the Bash tool’s
          commands, after your own, so none takes the place of one you have:{" "}
          {commands.map((command, index) => (
            <span key={command}>
              {index > 0 && ", "}
              <code>{command}</code>
            </span>
          ))}
          .
        </p>
      )}
      {props.config !== undefined && props.config.options > 0 && (
        <p className={props.config.missing.length > 0 ? styles.approves : styles.meta}>
          Asks for {props.config.options === 1 ? "1 value" : `${props.config.options} values`}
          {props.config.missing.length > 0
            ? `; none of its parts run until these are set: ${props.config.missing.join(", ")}.`
            : "."}
        </p>
      )}
      {dependencies.length > 0 && (
        <ul className={styles.notes} aria-label={`Plugins ${props.name} needs`}>
          {dependencies.map((dep) => (
            <li key={dep.id} className={styles.dependency}>
              <span>
                Needs <code>{dep.id}</code>
                {dep.version === null ? "" : ` (${dep.version})`}:{" "}
                {dep.satisfied
                  ? "installed and on."
                  : !dep.installed
                    ? props.installing
                      ? dep.installable === true
                        ? "not installed; it can be installed from its marketplace afterwards."
                        : "not installed, and no marketplace dawg knows offers it."
                      : "not installed."
                    : !dep.enabled
                      ? "installed but off; turning this one on turns it on."
                      : "installed, but not a version it accepts."}
              </span>
              {!dep.installed && props.onInstallDependency !== undefined && (
                <Button
                  size="sm"
                  disabled={props.busy === true}
                  onClick={() => props.onInstallDependency?.(dep.id)}
                  aria-label={`Install ${dep.id}, which ${props.name} needs`}
                >
                  Install…
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function Offers(props: {
  offers: readonly PluginOffer[];
  homeDir: string;
  busy: boolean;
  onPreview(source: string): void;
  onAddMarketplace(source: string): void;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className={settingsStyles.h2}>
        Asked for by settings
      </h2>
      <p className={settingsStyles.note}>
        These settings name plugins or marketplaces dawg does not have. Nothing is fetched or
        installed until you choose to; installing shows what a plugin holds first.
      </p>
      <ul className={styles.list} aria-label="Asked for by settings">
        {props.offers.map((offer) => (
          <li key={`${offer.kind}:${offer.name}:${offer.declaredIn}`} className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.rowHead}>
                <Tag>{offer.kind === "plugin" ? "Plugin" : "Marketplace"}</Tag>
                <span className={styles.name}>{offer.name}</span>
              </div>
              {offer.source !== null && <p className={styles.meta}>From {offer.source}</p>}
              <p className={styles.meta}>
                Named in{" "}
                <code className={styles.path}>{shortenPath(offer.declaredIn, props.homeDir)}</code>
              </p>
            </div>
            <div className={styles.actions}>
              {offer.kind === "plugin" ? (
                <Button
                  size="sm"
                  disabled={props.busy}
                  onClick={() => props.onPreview(offer.name)}
                  aria-label={`Preview ${offer.name}`}
                >
                  Preview…
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={props.busy}
                  onClick={() => props.onAddMarketplace(marketplaceInput(offer))}
                  aria-label={`Add the marketplace ${offer.name}`}
                >
                  Add…
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * What to put in the marketplace field for an offer: its source without the word for its kind
 * ("github: acme/plugins" → "acme/plugins"), for the person to check and add.
 */
export function marketplaceInput(offer: PluginOffer): string {
  const source = offer.source ?? offer.name;
  const match = /^(?:github|git|url|directory|file):\s*(.+)$/i.exec(source.trim());
  return (match?.[1] ?? source).trim();
}

function Marketplaces(props: {
  marketplaces: readonly MarketplaceInfo[];
  homeDir: string;
  busy: string | null;
  source: string;
  inputRef: RefObject<HTMLInputElement | null>;
  browsing: MarketplaceBrowseResult | null;
  onSource(value: string): void;
  onAdd(event: FormEvent): void;
  onUpdate(name: string | null): void;
  onRemove(market: MarketplaceInfo): void;
  onBrowse(market: MarketplaceInfo): void;
  onInstall(entry: MarketplaceEntry): void;
}) {
  const headingId = useId();
  const inputId = useId();
  const hintId = useId();
  const adding = props.busy === "market-add";
  const ours = props.marketplaces.filter((m) => m.addedBy === "dawg").length;
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className={settingsStyles.h2}>
        Marketplaces
      </h2>
      <form className={styles.marketForm} onSubmit={props.onAdd} noValidate>
        <label className={styles.label} htmlFor={inputId}>
          Add a marketplace
        </label>
        <div className={styles.inputRow}>
          <input
            ref={props.inputRef}
            id={inputId}
            className={`${styles.input} ${styles.mono}`}
            value={props.source}
            disabled={adding}
            spellCheck={false}
            autoComplete="off"
            placeholder="owner/repo, a git URL, a URL to marketplace.json or a folder"
            aria-describedby={hintId}
            onChange={(event) => props.onSource(event.target.value)}
          />
          <Button type="submit" disabled={props.busy !== null}>
            {adding ? (
              <>
                <Spinner size={12} />
                Adding…
              </>
            ) : (
              "Add"
            )}
          </Button>
          {ours > 1 && (
            <Button
              variant="ghost"
              disabled={props.busy !== null}
              onClick={() => props.onUpdate(null)}
            >
              {props.busy === "market-update:*" ? (
                <>
                  <Spinner size={12} />
                  Updating…
                </>
              ) : (
                "Update all"
              )}
            </Button>
          )}
        </div>
        <p id={hintId} className={styles.hint}>
          A marketplace is a catalogue of plugins. dawg fetches it only when you add or update it.
        </p>
      </form>
      {props.marketplaces.length === 0 ? (
        <p className={settingsStyles.note}>No marketplaces yet.</p>
      ) : (
        <ul className={styles.list} aria-label="Marketplaces">
          {props.marketplaces.map((market) => (
            <MarketplaceRow
              key={`${market.addedBy}:${market.name}`}
              market={market}
              homeDir={props.homeDir}
              busy={props.busy}
              browsing={props.browsing?.marketplace.name === market.name ? props.browsing : null}
              onUpdate={() => props.onUpdate(market.name)}
              onRemove={() => props.onRemove(market)}
              onBrowse={() => props.onBrowse(market)}
              onInstall={props.onInstall}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function MarketplaceRow(props: {
  market: MarketplaceInfo;
  homeDir: string;
  busy: string | null;
  browsing: MarketplaceBrowseResult | null;
  onUpdate(): void;
  onRemove(): void;
  onBrowse(): void;
  onInstall(entry: MarketplaceEntry): void;
}) {
  const { market } = props;
  const entriesId = useId();
  const ours = market.addedBy === "dawg";
  const open = props.browsing !== null;
  const reading = props.busy === `browse:${market.name}`;
  const updating = props.busy === `market-update:${market.name}`;
  return (
    <li className={styles.row}>
      <div className={styles.rowMain}>
        <div className={styles.rowHead}>
          <span className={styles.name}>{market.name}</span>
          {!ours && <Tag>Claude Code</Tag>}
          {market.pluginCount !== null && (
            <Tag>{market.pluginCount === 1 ? "1 plugin" : `${market.pluginCount} plugins`}</Tag>
          )}
          {market.problems.length > 0 && <Tag tone="red">Could not be read</Tag>}
        </div>
        <p className={styles.meta}>From {market.source}</p>
        {market.installLocation !== null && (
          <p className={styles.meta}>
            <code className={styles.path}>
              {shortenPath(market.installLocation, props.homeDir)}
            </code>
            {market.lastUpdated !== null && ` · updated ${market.lastUpdated.slice(0, 10)}`}
          </p>
        )}
        {!ours && (
          <p className={styles.meta}>
            Added with Claude Code: dawg reads its copy and never changes it.
          </p>
        )}
        {market.problems.length > 0 && (
          <ul className={styles.notes} aria-label="Problems">
            {market.problems.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        )}
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={open}
          aria-controls={entriesId}
          disabled={props.busy !== null && !reading}
          onClick={props.onBrowse}
        >
          {reading ? (
            <Spinner size={12} />
          ) : (
            <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
          )}
          Browse {market.name}’s plugins
        </button>
        {props.browsing !== null && (
          <ul id={entriesId} className={styles.entries} aria-label={`${market.name}’s plugins`}>
            {props.browsing.entries.length === 0 && (
              <li className={styles.meta}>Its catalogue lists no plugins.</li>
            )}
            {props.browsing.entries.map((entry) => (
              <li key={entry.id} className={styles.entry}>
                <div className={styles.entryMain}>
                  <div className={styles.rowHead}>
                    <span className={styles.componentName}>{entry.name}</span>
                    {entry.version !== null && <Tag>{entry.version}</Tag>}
                    {entry.category !== null && <Tag>{entry.category}</Tag>}
                    {entry.installed && <Tag tone="green">Installed</Tag>}
                  </div>
                  {entry.description !== null && (
                    <p className={styles.detail}>{entry.description}</p>
                  )}
                  <p className={styles.meta}>From {entry.source}</p>
                  {!entry.fetchable && entry.reason !== null && (
                    <p className={styles.meta}>{entry.reason}</p>
                  )}
                </div>
                {entry.fetchable && (
                  <Button
                    size="sm"
                    disabled={props.busy !== null}
                    onClick={() => props.onInstall(entry)}
                    aria-label={`Preview ${entry.id}`}
                  >
                    {entry.installed ? "Preview again…" : "Install…"}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      {ours && (
        <div className={styles.actions}>
          <Button
            size="sm"
            disabled={props.busy !== null}
            onClick={props.onUpdate}
            aria-label={`Update the marketplace ${market.name}`}
          >
            {updating ? (
              <>
                <Spinner size={12} />
                Updating…
              </>
            ) : (
              "Update"
            )}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={props.busy !== null}
            onClick={props.onRemove}
            aria-label={`Remove the marketplace ${market.name}`}
          >
            Remove…
          </Button>
        </div>
      )}
    </li>
  );
}
