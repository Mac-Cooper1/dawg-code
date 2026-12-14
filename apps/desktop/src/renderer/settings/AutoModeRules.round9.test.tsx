/**
 * Round 9: Settings → Permissions → Auto mode's rules, in both themes: which model checks calls
 * (the helper model while it is on, else each session's own) and what CLAUDE_CODE_AUTO_MODE_MODEL
 * comes to; and Cancel, which stops a review that is running (its signal aborts), from the mouse
 * and the keyboard, and when the page goes away.
 */
import type { AutoModeEffectiveList } from "@dawg/protocol";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { HelperInfo, ResolvedTheme } from "../../shared/bridge.ts";
import { MOCK_HELPER } from "../../shared/mock-models.ts";
import { createFakePermissions } from "../bridge/fake-permissions.ts";
import type { AutoModeInspection, AutoModeReview } from "../state/auto-mode-rules.ts";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { PermissionsPage } from "./PermissionsPage.tsx";

const HOME = "/Users/me";
const TALLY = `${HOME}/code/tally`;

const kept = (rules: string[]): AutoModeEffectiveList => ({
  rules: rules.map((text) => ({ text, from: "default", path: null, cut: false })),
  defaults: "kept",
  splicedAt: null,
  setBy: [],
  omitted: 0,
});

function inspection(model: AutoModeInspection["model"]): AutoModeInspection {
  return {
    projectDir: TALLY,
    lists: {
      allow: kept(["Reading the project."]),
      soft_deny: kept(["Shipping."]),
      hard_deny: kept(["Secrets leaving."]),
      environment: kept(["The working directories are the project."]),
    },
    defaults: {
      allow: ["Reading the project."],
      soft_deny: ["Shipping."],
      hard_deny: ["Secrets leaving."],
      environment: ["The working directories are the project."],
    },
    files: [],
    ignored: [],
    classifyAllShell: false,
    disabled: false,
    ...(model === undefined ? {} : { model }),
  };
}

function setup(
  theme: ResolvedTheme,
  options: {
    helper?: HelperInfo | null;
    model?: AutoModeInspection["model"];
    critique?: (signal?: AbortSignal) => Promise<AutoModeReview | { error: string }>;
  } = {},
) {
  const fake = createFakePermissions({ homeDir: HOME });
  const critique = vi.fn(
    options.critique ?? (async (): Promise<AutoModeReview> => ({ kind: "nothing", notes: [] })),
  );
  const view = renderInTheme(
    <PermissionsPage
      api={fake.api}
      projects={[{ dir: TALLY, name: "tally" }]}
      initialProject={TALLY}
      homeDir={HOME}
      inspectAutoMode={async () => inspection(options.model)}
      critiqueAutoMode={critique}
      {...(options.helper === undefined ? {} : { helper: options.helper })}
    />,
    theme,
  );
  return { critique, view, user: userEvent.setup() };
}

const section = () => screen.getByRole("region", { name: "Auto mode’s rules" });

/** A review that answers only when told, and remembers its signal. */
function pending() {
  const seen: { signal: AbortSignal | undefined; finish: (r: AutoModeReview) => void }[] = [];
  const critique = (signal?: AbortSignal) =>
    new Promise<AutoModeReview>((resolve) => {
      seen.push({ signal, finish: resolve });
    });
  return { seen, critique };
}

describe.each(THEMES)("Auto mode's check model and Cancel (%s)", (theme) => {
  it("names the helper model while it is on, and the session's own model otherwise", async () => {
    const { view } = setup(theme, { helper: MOCK_HELPER });
    await screen.findByRole("region", { name: "Auto mode’s rules" });
    expect(
      await within(section()).findByText(
        "The check runs on the helper model, MiniCPM5 1B (8-bit); when it cannot answer, on the session’s own model.",
      ),
    ).toBeVisible();
    view.unmount();

    for (const helper of [
      null,
      { ...MOCK_HELPER, enabled: false },
      { ...MOCK_HELPER, state: "available" as const },
    ]) {
      const again = setup(theme, { helper });
      expect(
        await within(await screen.findByRole("region", { name: "Auto mode’s rules" })).findByText(
          "The check runs on each session’s own model: the helper model is not in use.",
        ),
      ).toBeVisible();
      again.view.unmount();
    }
  });

  it("says CLAUDE_CODE_AUTO_MODE_MODEL is mapped, where it is set", async () => {
    setup(theme, {
      helper: MOCK_HELPER,
      model: { asked: "claude-sonnet-4-6", from: `${HOME}/.claude/settings.json` },
    });
    const line = await within(
      await screen.findByRole("region", { name: "Auto mode’s rules" }),
    ).findByText(/asks for “claude-sonnet-4-6”/);
    expect(line).toHaveTextContent(
      "CLAUDE_CODE_AUTO_MODE_MODEL asks for “claude-sonnet-4-6” in ~/.claude/settings.json. Model names are mapped, not obeyed, so the check runs on the model above.",
    );
  });

  it("without the helper's state, says what the check uses without naming it; no model line", async () => {
    setup(theme, { model: null });
    expect(
      await within(await screen.findByRole("region", { name: "Auto mode’s rules" })).findByText(
        "The check runs on the helper model while it is on, else on each session’s own model.",
      ),
    ).toBeVisible();
    expect(within(section()).queryByText(/CLAUDE_CODE_AUTO_MODE_MODEL/)).toBeNull();
  });

  it("Cancel stops a running review: its signal aborts, and the page says so", async () => {
    const { seen, critique } = pending();
    const { user } = setup(theme, { critique });
    const ask = await within(
      await screen.findByRole("region", { name: "Auto mode’s rules" }),
    ).findByRole("button", { name: "Review my rules" });
    expect(within(section()).queryByRole("button", { name: "Cancel" })).toBeNull();
    await user.click(ask);
    const cancel = await within(section()).findByRole("button", { name: "Cancel" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.signal?.aborted).toBe(false);
    await user.click(cancel);
    expect(seen[0]?.signal?.aborted).toBe(true);
    const review = within(section()).getByRole("region", { name: "Review" });
    expect(review).toHaveTextContent("Review stopped. Nothing more is sent.");
    expect(within(section()).queryByRole("button", { name: "Cancel" })).toBeNull();
    // An answer that comes after all is not shown.
    seen[0]?.finish({ kind: "nothing", notes: [] });
    await new Promise((r) => setTimeout(r, 0));
    expect(review).toHaveTextContent("Review stopped.");
    // And the review can be asked for again.
    expect(within(section()).getByRole("button", { name: "Review my rules" })).toHaveFocus();
  });

  it("from the keyboard: Tab reaches Cancel, Enter stops, focus goes back to the review button", async () => {
    const { seen, critique } = pending();
    const { user } = setup(theme, { critique });
    const ask = await within(
      await screen.findByRole("region", { name: "Auto mode’s rules" }),
    ).findByRole("button", { name: "Review my rules" });
    ask.focus();
    await user.keyboard("{Enter}");
    const cancel = await within(section()).findByRole("button", { name: "Cancel" });
    await user.tab();
    expect(cancel).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(seen[0]?.signal?.aborted).toBe(true);
    expect(ask).toHaveFocus();
  });

  it("an answer while Cancel has focus moves focus to the review button", async () => {
    const { seen, critique } = pending();
    const { user } = setup(theme, { critique });
    const ask = await within(
      await screen.findByRole("region", { name: "Auto mode’s rules" }),
    ).findByRole("button", { name: "Review my rules" });
    await user.click(ask);
    const cancel = await within(section()).findByRole("button", { name: "Cancel" });
    cancel.focus();
    seen[0]?.finish({ kind: "nothing", notes: [] });
    const again = await within(section()).findByRole("button", { name: "Review again" });
    expect(again).toHaveFocus();
    expect(seen[0]?.signal?.aborted).toBe(false);
  });

  it("leaving the page stops a running review", async () => {
    const { seen, critique } = pending();
    const { user, view } = setup(theme, { critique });
    await user.click(
      await within(await screen.findByRole("region", { name: "Auto mode’s rules" })).findByRole(
        "button",
        { name: "Review my rules" },
      ),
    );
    expect(seen[0]?.signal?.aborted).toBe(false);
    view.unmount();
    expect(seen[0]?.signal?.aborted).toBe(true);
  });
});
