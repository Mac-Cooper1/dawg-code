// biome-ignore-all lint/suspicious/noTemplateCurlyInString: plugin hooks write ${CLAUDE_PLUGIN_ROOT} literally
import type {
  MarketplaceInfo,
  PluginComponent,
  PluginInfo,
  PluginOffer,
  PluginPreview,
} from "@dawg/protocol";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { PluginsListing } from "../state/plugins.ts";
import { renderInTheme, THEMES } from "../test/render.tsx";
import {
  approvalSentence,
  contentsSummary,
  entryRef,
  marketplaceInput,
  PluginsPage,
  type PluginsPageProps,
} from "./PluginsPage.tsx";

const HOME = "/Users/me";
const TALLY = `${HOME}/code/tally`;

const COMMAND: PluginComponent = {
  kind: "command",
  name: "/formatter:fmt",
  detail: "Format the files you name",
  status: "loaded",
  notes: [],
  code: false,
};

const HOOK: PluginComponent = {
  kind: "hook",
  name: "PostToolUse (Write|Edit)",
  detail: "${CLAUDE_PLUGIN_ROOT}/scripts/format.sh",
  status: "loaded",
  notes: [],
  code: true,
};

const SERVER: PluginComponent = {
  kind: "mcp-server",
  name: "plugin:formatter:db",
  detail: "npx db-mcp --read-only",
  status: "loaded",
  notes: [],
  code: true,
};

const FORMATTER: PluginInfo = {
  id: "formatter@acme",
  name: "formatter",
  marketplace: "acme",
  version: "1.2.0",
  description: "Formats code after each edit",
  installedBy: "dawg",
  scope: "user",
  installPath: `${HOME}/.dawg/plugins/cache/acme/formatter/1.2.0`,
  source: "acme (github: acme/plugins)",
  enabled: true,
  enabledIn: `${HOME}/.dawg/settings.json`,
  consent: "approved",
  codeHash: "sha256:f0a1",
  status: "loaded",
  notes: [],
  components: [COMMAND, HOOK],
  installedAt: null,
  lastUpdated: null,
};

const REVIEWER: PluginInfo = {
  ...FORMATTER,
  id: "reviewer@team-tools",
  name: "reviewer",
  marketplace: "team-tools",
  version: "0.4.1",
  description: "A code reviewer agent",
  installedBy: "claude",
  installPath: `${HOME}/.claude/plugins/cache/team-tools/reviewer/0.4.1`,
  source: "team-tools (github: team/tools)",
  enabledIn: `${HOME}/.claude/settings.json`,
  consent: "needs-approval",
  codeHash: "sha256:9b2c",
  status: "needs-approval",
  notes: ["Its LSP server is not supported yet."],
  components: [
    {
      kind: "agent",
      name: "reviewer:code-reviewer",
      detail: "Reviews changes",
      status: "needs-approval",
      notes: ["Grants Bash(npm test *) while it works."],
      code: true,
    },
  ],
};

const ACME: MarketplaceInfo = {
  name: "acme",
  source: "github: acme/plugins",
  addedBy: "dawg",
  installLocation: `${HOME}/.dawg/plugins/marketplaces/acme`,
  lastUpdated: "2026-12-04T10:00:00.000Z",
  pluginCount: 2,
  problems: [],
};

const OFFER: PluginOffer = {
  kind: "plugin",
  name: "linter@acme",
  source: null,
  declaredIn: `${TALLY}/.claude/settings.json`,
};

const PREVIEW: PluginPreview = {
  previewId: "preview-1",
  id: "e2e-tools@direct",
  name: "e2e-tools",
  marketplace: "direct",
  version: "1.0.0",
  description: "Tools for the test",
  source: "/tmp/e2e-tools",
  status: "loaded",
  notes: [],
  components: [
    { ...COMMAND, name: "/e2e-tools:hello", detail: "Says hello" },
    { ...HOOK, detail: "echo checked" },
    SERVER,
  ],
  codeHash: "sha256:abc",
  installedIn: [],
  defaultEnabled: true,
};

function listing(overrides: Partial<PluginsListing> = {}): PluginsListing {
  return {
    projectDir: TALLY,
    plugins: [FORMATTER, REVIEWER],
    marketplaces: [ACME],
    offers: [OFFER],
    storeDir: `${HOME}/.dawg/plugins`,
    ...overrides,
  };
}

function setup(theme: "dark" | "light", overrides: Partial<PluginsPageProps> = {}) {
  const props: PluginsPageProps = {
    projects: [{ dir: TALLY, name: "tally" }],
    initialProject: TALLY,
    homeDir: HOME,
    listPlugins: vi.fn(async (projectDir: string | null) => listing({ projectDir })),
    previewPlugin: vi.fn(async () => PREVIEW),
    installPlugin: vi.fn(async () => ({
      plugin: { ...FORMATTER, id: "e2e-tools@direct", scope: "project" as const },
      settingsPath: `${TALLY}/.dawg/settings.json`,
    })),
    updatePlugin: vi.fn(async () => ({
      plugin: FORMATTER,
      from: "1.2.0",
      to: "1.3.0",
      changed: true,
    })),
    removePlugin: vi.fn(async () => ({ scope: "user" as const })),
    setPluginEnabled: vi.fn(async () => ({
      path: `${HOME}/.dawg/settings.json`,
      plugin: { ...FORMATTER, enabled: false },
    })),
    approvePlugin: vi.fn(async () => ({ plugin: { ...REVIEWER, consent: "approved" as const } })),
    addMarketplace: vi.fn(async () => ({ marketplace: { ...ACME, name: "tools" } })),
    updateMarketplace: vi.fn(async () => ({ updated: [ACME] })),
    removeMarketplace: vi.fn(async () => ({ removedPlugins: ["formatter@acme"] })),
    browseMarketplace: vi.fn(async () => ({
      marketplace: ACME,
      entries: [
        {
          name: "linter",
          id: "linter@acme",
          description: "Lints",
          version: "2.0.0",
          category: "quality",
          source: "./plugins/linter",
          fetchable: true,
          reason: null,
          installed: false,
        },
        {
          name: "deploy",
          id: "deploy@acme",
          description: null,
          version: null,
          category: null,
          source: "npm: @acme/deploy-plugin",
          fetchable: false,
          reason: "dawg cannot fetch plugins from npm yet.",
          installed: false,
        },
      ],
    })),
    pluginConfig: vi.fn(async () => ({ error: "Not in this test." })),
    configurePlugin: vi.fn(async () => ({ error: "Not in this test." })),
    ...overrides,
  };
  renderInTheme(<PluginsPage {...props} />, theme);
  return props;
}

describe.each(THEMES)("PluginsPage (%s)", (theme) => {
  it("lists installed plugins with their source, scope, switch and consent", async () => {
    const props = setup(theme);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Plugins");
    const list = await screen.findByRole("list", { name: "Installed plugins" });
    expect(props.listPlugins).toHaveBeenCalledWith(TALLY);
    const rows = within(list)
      .getAllByRole("listitem")
      .filter((li) => li.parentElement === list);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("formatter");
    expect(rows[0]).toHaveTextContent("Code approved");
    expect(rows[0]).toHaveTextContent("For you, in every project");
    expect(rows[0]).toHaveTextContent("installed by dawg");
    expect(rows[0]).toHaveTextContent("Turned on in ~/.dawg/settings.json.");
    expect(rows[1]).toHaveTextContent("Claude Code");
    expect(rows[1]).toHaveTextContent("Code waits for your approval");
    expect(rows[1]).toHaveTextContent("never changes it");
    expect(screen.getByRole("switch", { name: "formatter" })).toBeChecked();
    // Claude Code's install is read-only: no Update or Remove.
    expect(screen.getByRole("button", { name: "Update formatter" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Update reviewer" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove reviewer" })).toBeNull();
  });

  it("tags a plugin that is on but waits, its status left as it is", async () => {
    // Round 9 review: waiting is its own field; the status still says what loads.
    const why = "Requires helper@acme, which is not installed.";
    const waits: PluginInfo = { ...FORMATTER, notes: [why], waiting: [why] };
    setup(theme, { listPlugins: vi.fn(async () => listing({ plugins: [waits, REVIEWER] })) });
    const list = await screen.findByRole("list", { name: "Installed plugins" });
    const row = within(list)
      .getAllByRole("listitem")
      .filter((li) => li.parentElement === list)[0] as HTMLElement;
    expect(within(row).getByText("Waiting to run")).toBeVisible();
    expect(within(row).getByText(why)).toBeVisible();
    expect(within(row).queryByText("Waits for your approval")).toBeNull();
  });

  it("shows a plugin's contents on request, the code parts marked", async () => {
    const user = userEvent.setup();
    setup(theme);
    const toggle = await screen.findByRole("button", { name: "Contents: 1 command and 1 hook" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const contents = screen.getByRole("list", { name: "What formatter holds" });
    expect(contents).toHaveTextContent("/formatter:fmt");
    expect(contents).toHaveTextContent("${CLAUDE_PLUGIN_ROOT}/scripts/format.sh");
    expect(within(contents).getAllByText("Runs code")).toHaveLength(1);
  });

  it("previews a plugin, shows what it holds, and installs only on confirm", async () => {
    const user = userEvent.setup();
    const props = setup(theme);
    await screen.findByRole("list", { name: "Installed plugins" });
    await user.type(screen.getByRole("textbox", { name: "Plugin" }), "/tmp/e2e-tools");
    await user.click(screen.getByRole("radio", { name: "Shared with the project" }));
    await user.click(screen.getByRole("button", { name: "Preview" }));
    expect(props.previewPlugin).toHaveBeenCalledWith(TALLY, "/tmp/e2e-tools");
    const contents = await screen.findByRole("list", { name: "What e2e-tools holds" });
    expect(contents).toHaveTextContent("/e2e-tools:hello");
    expect(contents).toHaveTextContent("echo checked");
    expect(contents).toHaveTextContent("npx db-mcp --read-only");
    expect(screen.getByText(/Installing approves the 2 parts marked “Runs code”/)).toBeVisible();
    expect(props.installPlugin).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Install shared with the project" }));
    expect(props.installPlugin).toHaveBeenCalledWith(TALLY, "preview-1", "project");
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Sessions opened from now on have it.",
    );
    expect(screen.queryByRole("list", { name: "What e2e-tools holds" })).toBeNull();
  });

  it("cancels a preview without installing", async () => {
    const user = userEvent.setup();
    const props = setup(theme);
    await user.type(await screen.findByRole("textbox", { name: "Plugin" }), "acme/tools");
    await user.keyboard("{Enter}");
    await screen.findByRole("list", { name: "What e2e-tools holds" });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("list", { name: "What e2e-tools holds" })).toBeNull();
    expect(props.installPlugin).not.toHaveBeenCalled();
  });

  it("says plainly why a preview failed", async () => {
    const user = userEvent.setup();
    setup(theme, {
      previewPlugin: vi.fn(async () => ({ error: "git could not reach github.com." })),
    });
    await user.type(await screen.findByRole("textbox", { name: "Plugin" }), "acme/tools");
    await user.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not read acme/tools: git could not reach github.com.",
    );
  });

  it("approves a Claude Code plugin's code after showing it", async () => {
    const user = userEvent.setup();
    const props = setup(theme);
    await user.click(
      await screen.findByRole("button", { name: "Review and approve reviewer’s code" }),
    );
    const dialog = await screen.findByRole("alertdialog", {
      name: "Approve reviewer’s code?",
    });
    expect(dialog).toHaveTextContent("reviewer:code-reviewer");
    expect(within(dialog).getByText("Runs code")).toBeVisible();
    expect(props.approvePlugin).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Approve" }));
    expect(props.approvePlugin).toHaveBeenCalledWith(TALLY, "reviewer@team-tools", "sha256:9b2c");
    expect(await screen.findByRole("status")).toHaveTextContent("Approved reviewer@team-tools");
  });

  it("switches a plugin off where it is installed, or where the person picks", async () => {
    const user = userEvent.setup();
    const props = setup(theme);
    await user.click(await screen.findByRole("switch", { name: "formatter" }));
    expect(props.setPluginEnabled).toHaveBeenCalledWith(TALLY, "formatter@acme", false, "user");
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Where the switch for reviewer is saved" }),
      "local",
    );
    await user.click(screen.getByRole("switch", { name: "reviewer" }));
    expect(props.setPluginEnabled).toHaveBeenCalledWith(
      TALLY,
      "reviewer@team-tools",
      false,
      "local",
    );
  });

  it("updates, and removes only after a confirmation", async () => {
    const user = userEvent.setup();
    const props = setup(theme);
    await user.click(await screen.findByRole("button", { name: "Update formatter" }));
    expect(props.updatePlugin).toHaveBeenCalledWith(TALLY, "formatter@acme", "user");
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Updated formatter@acme from 1.2.0 to 1.3.0.",
    );
    await user.click(screen.getByRole("button", { name: "Remove formatter" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Remove formatter?" });
    expect(props.removePlugin).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(props.removePlugin).toHaveBeenCalledWith(TALLY, "formatter@acme", "user");
  });

  it("offers what a project's settings ask for, through the same preview", async () => {
    const user = userEvent.setup();
    const props = setup(theme);
    const offers = await screen.findByRole("list", { name: "Asked for by settings" });
    expect(offers).toHaveTextContent("linter@acme");
    expect(offers).toHaveTextContent("~/code/tally/.claude/settings.json");
    expect(props.previewPlugin).not.toHaveBeenCalled();
    await user.click(within(offers).getByRole("button", { name: "Preview linter@acme" }));
    expect(props.previewPlugin).toHaveBeenCalledWith(TALLY, "linter@acme", {
      marketplace: "acme",
      name: "linter",
    });
    expect(props.installPlugin).not.toHaveBeenCalled();
  });

  it("sends a name from a settings file as a name, never as a folder or a repository", async () => {
    const user = userEvent.setup();
    const hostile: PluginOffer[] = [
      { ...OFFER, name: "../../outside@acme" },
      { ...OFFER, name: "owner/repo@main" },
    ];
    const props = setup(theme, {
      listPlugins: vi.fn(async (projectDir: string | null) =>
        listing({ projectDir, offers: hostile }),
      ),
    });
    const offers = await screen.findByRole("list", { name: "Asked for by settings" });
    await user.click(within(offers).getByRole("button", { name: "Preview ../../outside@acme" }));
    expect(props.previewPlugin).toHaveBeenLastCalledWith(TALLY, "../../outside@acme", {
      marketplace: "acme",
      name: "../../outside",
    });
    await user.click(within(offers).getByRole("button", { name: "Preview owner/repo@main" }));
    expect(props.previewPlugin).toHaveBeenLastCalledWith(TALLY, "owner/repo@main", {
      marketplace: "main",
      name: "owner/repo",
    });
  });

  it("adds, browses, updates and removes marketplaces", async () => {
    const user = userEvent.setup();
    const props = setup(theme);
    await user.type(
      await screen.findByRole("textbox", { name: "Add a marketplace" }),
      "acme/tools",
    );
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(props.addMarketplace).toHaveBeenCalledWith(TALLY, "acme/tools");
    expect(await screen.findByRole("status")).toHaveTextContent("Added the marketplace tools.");

    await user.click(screen.getByRole("button", { name: "Browse acme’s plugins" }));
    const entries = await screen.findByRole("list", { name: "acme’s plugins" });
    expect(entries).toHaveTextContent("linter");
    expect(entries).toHaveTextContent("dawg cannot fetch plugins from npm yet.");
    expect(within(entries).queryByRole("button", { name: "Preview deploy@acme" })).toBeNull();
    await user.click(within(entries).getByRole("button", { name: "Preview linter@acme" }));
    expect(props.previewPlugin).toHaveBeenCalledWith(TALLY, "linter@acme", {
      marketplace: "acme",
      name: "linter",
    });

    await user.click(screen.getByRole("button", { name: "Update the marketplace acme" }));
    expect(props.updateMarketplace).toHaveBeenCalledWith("acme");
    await user.click(screen.getByRole("button", { name: "Remove the marketplace acme" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Remove the marketplace acme?",
    });
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(props.removeMarketplace).toHaveBeenCalledWith("acme");
  });

  it("offers only the person's scope without a project", async () => {
    setup(theme, { initialProject: null, projects: [] });
    await screen.findByRole("list", { name: "Installed plugins" });
    expect(screen.getByRole("radio", { name: "For you, in every project" })).toBeChecked();
    expect(screen.getByRole("radio", { name: /Shared with the project/ })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /Personal for this project/ })).toBeDisabled();
  });

  it("says when the list failed", async () => {
    setup(theme, { listPlugins: vi.fn(async () => ({ error: "The engine is not running." })) });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not list the plugins: The engine is not running.",
    );
  });
});

describe("plugin words", () => {
  it("sums up a plugin's parts", () => {
    expect(contentsSummary([COMMAND, HOOK, SERVER])).toBe("1 command, 1 hook and 1 MCP server");
    expect(contentsSummary([COMMAND, { ...COMMAND, name: "/formatter:b" }])).toBe("2 commands");
    expect(contentsSummary([])).toBe("Nothing dawg can use");
  });

  it("says what installing approves", () => {
    expect(approvalSentence([COMMAND])).toMatch(/holds nothing that runs code/);
    expect(approvalSentence([COMMAND, HOOK])).toMatch(/approves the part marked “Runs code”/);
    expect(approvalSentence([COMMAND, HOOK])).toMatch(/every file in the plugin/);
  });

  it("splits name@marketplace at its last “@”", () => {
    expect(entryRef("linter@acme")).toEqual({ name: "linter", marketplace: "acme" });
    expect(entryRef("a@b@c")).toEqual({ name: "a@b", marketplace: "c" });
    expect(entryRef("linter")).toBeNull();
    expect(entryRef("@acme")).toBeNull();
  });

  it("fills the marketplace field from an offer's source", () => {
    const offer: PluginOffer = {
      kind: "marketplace",
      name: "acme",
      source: "github: acme/plugins",
      declaredIn: "/x",
    };
    expect(marketplaceInput(offer)).toBe("acme/plugins");
    expect(marketplaceInput({ ...offer, source: "https://example.com/m.json" })).toBe(
      "https://example.com/m.json",
    );
    expect(marketplaceInput({ ...offer, source: null })).toBe("acme");
    // A catalogue a project writes inline is added by the offer's own words (round 9 review).
    expect(marketplaceInput({ ...offer, source: "settings: acme" })).toBe("settings: acme");
  });
});
