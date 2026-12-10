/**
 * Round 8: Settings → Permissions → Auto mode's rules, in both themes: the lists in use with
 * each rule's source, the person's files and their problems, a project's unused `autoMode`,
 * dawg's defaults alone, text shown as plain text, reading again when the page does, opening the
 * person's file, and the review sent only on a click.
 */
import type { AutoModeEffectiveList } from "@dawg/protocol";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedTheme } from "../../shared/bridge.ts";
import { createFakePermissions } from "../bridge/fake-permissions.ts";
import type { AutoModeInspection, AutoModeReview } from "../state/auto-mode-rules.ts";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { PermissionsPage } from "./PermissionsPage.tsx";

const HOME = "/Users/me";
const TALLY = `${HOME}/code/tally`;
const DAWG = `${HOME}/.dawg/settings.json`;
const CLAUDE = `${HOME}/.claude/settings.json`;

const kept = (rules: string[]): AutoModeEffectiveList => ({
  rules: rules.map((text) => ({ text, from: "default", path: null, cut: false })),
  defaults: "kept",
  splicedAt: null,
  setBy: [],
  omitted: 0,
});

function inspection(projectDir: string | null): AutoModeInspection {
  return {
    projectDir,
    lists: {
      allow: {
        rules: [
          { text: "Restarting the dev server", from: "own", path: DAWG, cut: false },
          { text: "Reading the project.", from: "default", path: null, cut: false },
          // A right-to-left override that would reverse what follows it.
          { text: "Deploy \u202estaging", from: "own", path: CLAUDE, cut: true },
          // Tag characters spelling " ok": a sentence the check reads that would show as nothing.
          { text: "Docs\u{e0020}\u{e006f}\u{e006b}", from: "own", path: DAWG, cut: false },
        ],
        defaults: "spliced",
        splicedAt: 1,
        setBy: [DAWG, CLAUDE],
        omitted: 3,
      },
      soft_deny: { rules: [], defaults: "replaced", splicedAt: null, setBy: [DAWG], omitted: 0 },
      hard_deny: kept(["Secrets leaving."]),
      environment: kept(["The working directories are the project."]),
    },
    defaults: {
      allow: ["Reading the project."],
      soft_deny: ["Destroying work.", "Shipping."],
      hard_deny: ["Secrets leaving."],
      environment: ["The working directories are the project."],
    },
    files: [
      { path: DAWG, origin: "dawg", exists: true, sets: ["allow", "soft_deny"], problems: [] },
      {
        path: CLAUDE,
        origin: "claude",
        exists: true,
        sets: ["allow"],
        problems: ["autoMode.colour is not an autoMode setting; ignored."],
      },
    ],
    ignored:
      projectDir === null
        ? []
        : [{ path: `${projectDir}/.claude/settings.json`, reason: "A project cannot." }],
    classifyAllShell: true,
    disabled: false,
  };
}

function setup(
  theme: ResolvedTheme,
  options: { critique?: () => Promise<AutoModeReview | { error: string }> } = {},
) {
  const fake = createFakePermissions({ homeDir: HOME });
  const inspect = vi.fn(async (projectDir: string | null) => inspection(projectDir));
  const critique = vi.fn(
    options.critique ??
      (async (): Promise<AutoModeReview> => ({
        kind: "reviewed",
        text: "allow 1 is clear.\n\u200bHidden?",
        model: "qwen3-4b",
        sent: 2,
        cut: 1,
        leftOut: 0,
        truncated: false,
        notes: ['Your soft_deny list has no "$defaults", so it replaces dawg\'s 2 default rules.'],
      })),
  );
  renderInTheme(
    <PermissionsPage
      api={fake.api}
      projects={[{ dir: TALLY, name: "tally" }]}
      initialProject={TALLY}
      homeDir={HOME}
      inspectAutoMode={inspect}
      critiqueAutoMode={critique}
    />,
    theme,
  );
  return { fake, inspect, critique, user: userEvent.setup() };
}

const section = () => screen.getByRole("region", { name: "Auto mode’s rules" });
const list = (name: string) =>
  within(section()).getByRole("list", { name: new RegExp(`^${name}`) });

describe.each(THEMES)("Settings auto mode rules (%s)", (theme) => {
  it("shows the lists in use, each rule marked as dawg's or yours with its file", async () => {
    const { inspect } = setup(theme);
    await within(await screen.findByRole("region", { name: "Auto mode’s rules" })).findByRole(
      "list",
      { name: /^Allow/ },
    );
    expect(inspect).toHaveBeenCalledWith(TALLY);
    const allow = within(list("Allow")).getAllByRole("listitem");
    expect(allow).toHaveLength(4);
    expect(allow[3]).toHaveTextContent("Docs\\u{e0020}\\u{e006f}\\u{e006b}");
    expect(allow[0]).toHaveTextContent("Restarting the dev server");
    expect(allow[0]).toHaveTextContent("Yours, ~/.dawg/settings.json");
    expect(allow[1]).toHaveTextContent("dawg’s default");
    // The override is written out, not obeyed, and the cut rule says so.
    expect(allow[2]).toHaveTextContent("Deploy \\u{202e}staging");
    expect(allow[2]).toHaveTextContent("cut here; the rest is in the file");
    expect(allow[2]).toHaveTextContent("Yours, ~/.claude/settings.json");
    expect(within(section()).getByText(/3 more rules are in use but not shown here/)).toBeVisible();
    expect(
      within(section()).getByText(/with dawg’s defaults where you wrote "\$defaults"/),
    ).toBeVisible();
    expect(within(section()).getByText(/Your entries replace dawg’s defaults/)).toBeVisible();
    expect(
      within(section()).getAllByText(/dawg’s defaults: none of your files sets it/),
    ).toHaveLength(2);
  });

  it("names the person's files, their problems, the switches and a project's unused autoMode", async () => {
    setup(theme);
    const files = await within(
      await screen.findByRole("region", { name: "Auto mode’s rules" }),
    ).findByRole("list", { name: "Your settings files" });
    expect(files).toHaveTextContent("~/.dawg/settings.json");
    expect(files).toHaveTextContent("Sets allow, soft_deny.");
    expect(files).toHaveTextContent("Claude Code’s file");
    expect(within(files).getByRole("list", { name: "Problems" })).toHaveTextContent(
      "autoMode.colour is not an autoMode setting; ignored.",
    );
    expect(within(section()).getByRole("list", { name: "Not used" })).toHaveTextContent(
      "Not used: ~/code/tally/.claude/settings.json has autoMode",
    );
    expect(within(section()).getByText(/classifyAllShell is on/)).toBeVisible();
  });

  it("shows dawg's defaults alone", async () => {
    const { user } = setup(theme);
    await within(await screen.findByRole("region", { name: "Auto mode’s rules" })).findByRole(
      "list",
      { name: /^Allow/ },
    );
    const defaults = within(section()).getByRole("button", { name: "dawg’s defaults" });
    expect(defaults).toHaveAttribute("aria-pressed", "false");
    await user.click(defaults);
    expect(defaults).toHaveAttribute("aria-pressed", "true");
    expect(
      within(list("Soft deny"))
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["Destroying work.", "Shipping."]);
    expect(within(section()).queryByText("dawg’s default")).toBeNull();
    await user.click(within(section()).getByRole("button", { name: "In use" }));
    expect(within(list("Allow")).getAllByRole("listitem")).toHaveLength(4);
  });

  it("reads again for another project and when the page reads the files again", async () => {
    const { inspect, user } = setup(theme);
    await within(await screen.findByRole("region", { name: "Auto mode’s rules" })).findByRole(
      "list",
      { name: "Not used" },
    );
    await user.selectOptions(screen.getByRole("combobox", { name: "Project" }), "");
    await waitFor(() => expect(inspect).toHaveBeenLastCalledWith(null));
    await waitFor(() =>
      expect(within(section()).queryByRole("list", { name: "Not used" })).toBeNull(),
    );
    const before = inspect.mock.calls.length;
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(inspect.mock.calls.length).toBeGreaterThan(before));
  });

  it("opens the person's own settings file", async () => {
    const { fake, user } = setup(theme);
    const open = await within(
      await screen.findByRole("region", { name: "Auto mode’s rules" }),
    ).findByRole("button", { name: "Open settings file" });
    await user.click(open);
    expect(fake.opened).toEqual([DAWG]);
  });

  it("sends the review only when asked, and shows it as plain text", async () => {
    const { critique, user } = setup(theme);
    const ask = await within(
      await screen.findByRole("region", { name: "Auto mode’s rules" }),
    ).findByRole("button", { name: "Review my rules" });
    expect(critique).not.toHaveBeenCalled();
    await user.click(ask);
    const review = within(section()).getByRole("region", { name: "Review" });
    await within(review).findByText(/qwen3-4b reviewed 2 entries/);
    expect(critique).toHaveBeenCalledTimes(1);
    expect(review).toHaveTextContent("1 entry was too long to send whole");
    expect(review).toHaveTextContent("allow 1 is clear. \\u{200b}Hidden?");
    expect(review).toHaveTextContent('Your soft_deny list has no "$defaults"');
    expect(within(section()).getByRole("button", { name: "Review again" })).toBeEnabled();
  });

  it("keeps the button focused while the model works, and sends once", async () => {
    let finish: (review: AutoModeReview) => void = () => {};
    const { critique, user } = setup(theme, {
      critique: () =>
        new Promise<AutoModeReview>((resolve) => {
          finish = resolve;
        }),
    });
    const ask = await within(
      await screen.findByRole("region", { name: "Auto mode’s rules" }),
    ).findByRole("button", { name: "Review my rules" });
    ask.focus();
    await user.keyboard("{Enter}");
    await within(section()).findByText("Asking the model…");
    expect(ask).toHaveFocus();
    expect(ask).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(critique).toHaveBeenCalledTimes(1);
    finish({ kind: "nothing", notes: [] });
    await within(section()).findByRole("button", { name: "Review again" });
    expect(ask).toHaveFocus();
  });

  it("says when there was nothing to review, or the review failed", async () => {
    const answers: (AutoModeReview | { error: string })[] = [
      { kind: "nothing", notes: [] },
      { kind: "failed", reason: "The model did not answer within 2 minutes." },
      { error: "The engine is not running." },
    ];
    const { user } = setup(theme, { critique: async () => answers.shift() as AutoModeReview });
    const ask = await within(
      await screen.findByRole("region", { name: "Auto mode’s rules" }),
    ).findByRole("button", { name: "Review my rules" });
    await user.click(ask);
    const review = within(section()).getByRole("region", { name: "Review" });
    await within(review).findByText(/so auto mode uses dawg’s defaults\. Nothing was sent\./);
    await user.click(within(section()).getByRole("button", { name: "Review again" }));
    await within(review).findByText("The model did not answer within 2 minutes.");
    await user.click(within(section()).getByRole("button", { name: "Review again" }));
    await within(review).findByText(/Could not review the rules: The engine is not running\./);
  });

  it("says when the rules could not be read", async () => {
    const fake = createFakePermissions({ homeDir: HOME });
    renderInTheme(
      <PermissionsPage
        api={fake.api}
        projects={[{ dir: TALLY, name: "tally" }]}
        initialProject={TALLY}
        homeDir={HOME}
        inspectAutoMode={async () => ({ error: "Reading the settings files took too long." })}
      />,
      theme,
    );
    expect(
      await screen.findByText(/Could not read auto mode’s rules: Reading the settings files/),
    ).toBeVisible();
  });
});
