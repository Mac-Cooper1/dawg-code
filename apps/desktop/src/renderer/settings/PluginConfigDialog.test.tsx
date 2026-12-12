/**
 * Round 9: a plugin's values in Settings → Plugins, in both themes: the dialog's fields, a
 * sensitive one never filled in, turning on a plugin that needs values, "Values…" to change
 * them, the commands its bin/ adds and the plugins it needs.
 */
import type {
  PluginConfig,
  PluginConfigGroup,
  PluginConfigOption,
  PluginInfo,
} from "@dawg/protocol";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { changesOf, PluginConfigDialog, startingValue } from "./PluginConfigDialog.tsx";
import { PluginsPage, type PluginsPageProps } from "./PluginsPage.tsx";

const HOME = "/Users/me";
const TALLY = `${HOME}/code/tally`;

const CONFIG: PluginConfig = {
  id: "deploy@acme",
  name: "deploy",
  groups: [
    {
      server: null,
      title: "deploy",
      missing: ["region", "token"],
      options: [
        {
          key: "region",
          type: "string",
          title: "Region",
          description: "Where it deploys",
          required: true,
          sensitive: false,
          multiple: false,
          choices: ["eu", "us"],
          min: null,
          max: null,
          default: null,
          set: false,
          value: null,
        },
        {
          key: "token",
          type: "string",
          title: "API token",
          description: "Its key",
          required: true,
          sensitive: true,
          multiple: false,
          choices: null,
          min: null,
          max: null,
          default: null,
          set: false,
          value: null,
        },
        {
          key: "verbose",
          type: "boolean",
          title: "Verbose",
          description: "",
          required: false,
          sensitive: false,
          multiple: false,
          choices: null,
          min: null,
          max: null,
          default: false,
          set: false,
          value: null,
        },
      ],
    },
    {
      server: "files",
      title: "MCP server files",
      missing: [],
      options: [
        {
          key: "roots",
          type: "directory",
          title: "Folders",
          description: "Folders it may read",
          required: false,
          sensitive: false,
          multiple: true,
          choices: null,
          min: null,
          max: null,
          default: null,
          set: true,
          value: ["/tmp/a"],
        },
      ],
    },
  ],
};

const OWN = CONFIG.groups[0] as PluginConfigGroup;
const FILES = CONFIG.groups[1] as PluginConfigGroup;
const REGION = OWN.options[0] as PluginConfigOption;

const DEPLOY: PluginInfo = {
  id: "deploy@acme",
  name: "deploy",
  marketplace: "acme",
  version: "1.0.0",
  description: "Deploys",
  installedBy: "dawg",
  scope: "user",
  installPath: `${HOME}/.dawg/plugins/cache/acme/deploy/1.0.0`,
  source: "acme (github: acme/plugins)",
  enabled: false,
  enabledIn: null,
  consent: "approved",
  codeHash: "sha256:d1",
  status: "loaded",
  notes: [],
  components: [],
  installedAt: null,
  lastUpdated: null,
  config: { options: 4, missing: ["Region", "API token"] },
  commands: ["deploy-cli"],
  dependencies: [
    {
      id: "auth@acme",
      version: "^2.0.0",
      installed: false,
      enabled: false,
      satisfied: false,
    },
  ],
};

describe("changesOf", () => {
  it("sends edited values per group, keeps an empty sensitive one, and says what is missing", () => {
    const start = {
      region: startingValue(REGION),
      token: "",
      verbose: false,
      "files.roots": "/tmp/a",
    };
    expect(changesOf(CONFIG, start, start).missing).toEqual(["Region", "API token"]);
    const edited = { ...start, region: "eu", token: "x", "files.roots": "/tmp/a\n/tmp/b\n" };
    expect(changesOf(CONFIG, start, edited)).toEqual({
      changes: [
        { values: { region: "eu", token: "x" } },
        { server: "files", values: { roots: ["/tmp/a", "/tmp/b"] } },
      ],
      missing: [],
    });
    // An emptied optional value goes back to its default.
    expect(changesOf(CONFIG, start, { ...edited, "files.roots": "" }).changes[1]).toEqual({
      server: "files",
      values: {},
      clear: ["roots"],
    });
  });
});

function page(theme: "dark" | "light", overrides: Partial<PluginsPageProps> = {}) {
  const props: PluginsPageProps = {
    projects: [{ dir: TALLY, name: "tally" }],
    initialProject: TALLY,
    homeDir: HOME,
    listPlugins: vi.fn(async (projectDir: string | null) => ({
      projectDir,
      plugins: [DEPLOY],
      marketplaces: [],
      offers: [],
      storeDir: `${HOME}/.dawg/plugins`,
    })),
    previewPlugin: vi.fn(async () => ({ error: "Not in this test." })),
    installPlugin: vi.fn(async () => ({ error: "Not in this test." })),
    updatePlugin: vi.fn(async () => ({ error: "Not in this test." })),
    removePlugin: vi.fn(async () => ({ error: "Not in this test." })),
    setPluginEnabled: vi.fn(async () => ({
      path: `${HOME}/.dawg/settings.json`,
      plugin: { ...DEPLOY, enabled: true },
    })),
    approvePlugin: vi.fn(async () => ({ error: "Not in this test." })),
    addMarketplace: vi.fn(async () => ({ error: "Not in this test." })),
    updateMarketplace: vi.fn(async () => ({ error: "Not in this test." })),
    removeMarketplace: vi.fn(async () => ({ error: "Not in this test." })),
    browseMarketplace: vi.fn(async () => ({ error: "Not in this test." })),
    pluginConfig: vi.fn(async () => CONFIG),
    configurePlugin: vi.fn(async () => CONFIG),
    ...overrides,
  };
  renderInTheme(<PluginsPage {...props} />, theme);
  return props;
}

describe.each(THEMES)("plugin values (%s)", (theme) => {
  it("gives each value a field that fits it, and never fills in a sensitive one", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(async () => null);
    renderInTheme(
      <PluginConfigDialog
        config={{
          ...CONFIG,
          groups: [
            {
              ...OWN,
              options: OWN.options.map((o) => (o.key === "token" ? { ...o, set: true } : o)),
            },
            FILES,
          ],
        }}
        purpose="change"
        onSave={onSave}
        onClose={() => {}}
      />,
      theme,
    );
    const dialog = screen.getByRole("dialog", { name: "Values for deploy" });
    expect(within(dialog).getByRole("combobox", { name: /Region/ })).toHaveValue("");
    const token = within(dialog).getByLabelText(/API token/);
    expect(token).toHaveAttribute("type", "password");
    expect(token).toHaveValue("");
    expect(token).toHaveAccessibleDescription(/A value is saved\. Leave this empty to keep it/);
    expect(within(dialog).getByRole("checkbox", { name: /Verbose/ })).not.toBeChecked();
    expect(within(dialog).getByRole("textbox", { name: /Folders/ })).toHaveValue("/tmp/a");
    expect(within(dialog).getByRole("group", { name: "MCP server files" })).toBeVisible();
    // Region is required: saving without it says so and saves nothing.
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Fill in Region");
    expect(onSave).not.toHaveBeenCalled();
    await user.selectOptions(within(dialog).getByRole("combobox", { name: /Region/ }), "us");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith([{ values: { region: "us" } }]);
  });

  it("asks for the values before turning on a plugin that needs them, from the keyboard", async () => {
    const user = userEvent.setup();
    const props = page(theme);
    const row = await screen.findByRole("switch", { name: "deploy" });
    expect(screen.getByText("Needs values")).toBeVisible();
    row.focus();
    await user.keyboard(" ");
    const dialog = await screen.findByRole("dialog", { name: "deploy needs values" });
    expect(props.setPluginEnabled).not.toHaveBeenCalled();
    await user.selectOptions(within(dialog).getByRole("combobox", { name: /Region/ }), "eu");
    await user.click(within(dialog).getByLabelText(/API token/));
    await user.keyboard("made-up-value{Enter}");
    expect(props.configurePlugin).toHaveBeenCalledWith(TALLY, "deploy@acme", {
      values: { region: "eu", token: "made-up-value" },
    });
    expect(props.setPluginEnabled).toHaveBeenCalledWith(TALLY, "deploy@acme", true, "user");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByRole("status")).toHaveTextContent("Turned deploy@acme on");
  });

  it("says why the engine refused a value, and keeps the dialog open", async () => {
    const user = userEvent.setup();
    const props = page(theme, {
      configurePlugin: vi.fn(async () => ({ error: "Region should be one of: eu, us." })),
    });
    await user.click(await screen.findByRole("button", { name: "Values for deploy" }));
    const dialog = await screen.findByRole("dialog", { name: "Values for deploy" });
    await user.selectOptions(within(dialog).getByRole("combobox", { name: /Region/ }), "eu");
    await user.type(within(dialog).getByLabelText(/API token/), "x");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Could not save the values: Region should be one of: eu, us.",
    );
    expect(props.setPluginEnabled).not.toHaveBeenCalled();
  });

  it("shows the commands its bin/ adds and the plugins it needs, each installable", async () => {
    const user = userEvent.setup();
    const props = page(theme);
    await screen.findByRole("switch", { name: "deploy" });
    expect(
      screen.getByText(/after your own, so none takes the place of one you have/),
    ).toBeVisible();
    expect(screen.getByText("deploy-cli")).toBeVisible();
    const needs = screen.getByRole("list", { name: "Plugins deploy needs" });
    expect(needs).toHaveTextContent("auth@acme (^2.0.0): not installed.");
    await user.click(
      within(needs).getByRole("button", { name: "Install auth@acme, which deploy needs" }),
    );
    expect(props.previewPlugin).toHaveBeenCalledWith(TALLY, "auth@acme", {
      marketplace: "acme",
      name: "auth",
    });
  });
});
