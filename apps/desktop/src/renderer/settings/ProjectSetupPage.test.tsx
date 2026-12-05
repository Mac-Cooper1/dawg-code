import type { CompatItem, CompatReport, MemoryImportPlan } from "@dawg/protocol";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedTheme } from "../../shared/bridge.ts";
import { createTestStore, renderWithStore } from "../app/testing.tsx";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { ProjectSetupPage } from "./ProjectSetupPage.tsx";
import { SettingsContainer } from "./SettingsContainer.tsx";

const HOME = "/Users/me";
const TALLY = `${HOME}/code/tally`;
const NOTES = `${HOME}/code/notes`;

function item(
  kind: CompatItem["kind"],
  name: string,
  path: string,
  status: CompatItem["status"],
  notes: string[] = [],
  scope: CompatItem["source"]["scope"] = "project",
): CompatItem {
  return { kind, name, source: { path, origin: "claude", scope }, status, notes };
}

const HOOK = item(
  "hook",
  "PreToolUse on Bash: ./scripts/check.sh",
  `${TALLY}/.claude/settings.json`,
  "needs-approval",
  ["Runs a command from the project's files."],
);

function tallyReport(approved = false): CompatReport {
  return {
    projectDir: TALLY,
    items: [
      item(
        "instructions",
        "~/.claude/CLAUDE.md",
        `${HOME}/.claude/CLAUDE.md`,
        "loaded",
        [],
        "user",
      ),
      item("instructions", "CLAUDE.md", `${TALLY}/CLAUDE.md`, "loaded"),
      item(
        "settings",
        ".claude/settings.json",
        `${TALLY}/.claude/settings.json`,
        "partly-supported",
        ["Not used by dawg yet: theme."],
      ),
      item(
        "other",
        "Output style: Reviewer",
        `${TALLY}/.claude/output-styles/reviewer.md`,
        "not-supported",
        ["Output styles arrive in Phase 5."],
      ),
      { ...HOOK, status: approved ? "loaded" : "needs-approval" },
      item("mcp-server", ".mcp.json", `${TALLY}/.mcp.json`, "invalid", ["Not valid JSON."]),
    ],
    approval: { hash: "sha256:1", approved, items: [HOOK] },
  };
}

const CLAUDE_MEMORY = `${HOME}/.claude/projects/-Users-me-code-tally/memory`;

/** Round 4: Claude Code's memory for tally, with something to import, and the import's plan. */
const MEMORY_ITEM = item(
  "other",
  "Claude Code's auto memory for this project",
  CLAUDE_MEMORY,
  "not-supported",
  ["Available to import into dawg's memory for this project."],
  "user",
);

const PLAN: MemoryImportPlan = {
  projectDir: TALLY,
  from: CLAUDE_MEMORY,
  to: `${HOME}/.dawg/projects/-Users-me-code-tally/memory`,
  hash: "mem-1a2b",
  files: [
    { name: "MEMORY.md", bytes: 131, action: "merge", target: "MEMORY.md", reason: null },
    {
      name: "deploys.md",
      bytes: 2048,
      action: "keep-both",
      target: "deploys.claude-code.md",
      reason: "dawg's memory has a different deploys.md, which stays as it is.",
    },
    { name: "testing.md", bytes: 1, action: "copy", target: "testing.md", reason: null },
    { name: "old.md", bytes: 40, action: "skip", target: null, reason: "It was imported before." },
  ],
  indexLines: [
    "- [Testing](testing.md) — run the tests first",
    "- [Deploys](deploys.claude-code.md)",
  ],
  heading: "## Imported from Claude Code's memory (2026-12-04)",
  importedAt: null,
};

function setup(
  theme: ResolvedTheme,
  answers: Record<string, CompatReport | { error: string }> = { [TALLY]: tallyReport() },
  initialProject: string | null = TALLY,
  memory: { plan?: MemoryImportPlan; memoryImport?: string | null } = {},
) {
  const inspect = vi.fn(
    async (dir: string | null) =>
      answers[dir ?? ""] ?? { projectDir: dir, items: [], approval: null },
  );
  const onReview = vi.fn();
  const previewMemoryImport = vi.fn(async (_dir: string) => memory.plan ?? PLAN);
  const importMemory = vi.fn(async (_dir: string, _hash: string) => ({
    copied: 2,
    renamed: 1,
    indexLines: 2,
    path: PLAN.to,
  }));
  const onMemoryImportShown = vi.fn();
  renderInTheme(
    <ProjectSetupPage
      projects={[
        { dir: TALLY, name: "tally" },
        { dir: NOTES, name: "notes" },
      ]}
      initialProject={initialProject}
      homeDir={HOME}
      inspect={inspect}
      onReview={onReview}
      previewMemoryImport={previewMemoryImport}
      importMemory={importMemory}
      memoryImport={memory.memoryImport ?? null}
      onMemoryImportShown={onMemoryImportShown}
    />,
    theme,
  );
  return {
    inspect,
    onReview,
    previewMemoryImport,
    importMemory,
    onMemoryImportShown,
    user: userEvent.setup(),
  };
}

const section = (name: RegExp) => screen.getByRole("region", { name });

describe.each(THEMES)("ProjectSetupPage (%s)", (theme) => {
  it("groups the report by what dawg does with each item, with sources and notes", async () => {
    const { inspect } = setup(theme);
    expect(screen.getByRole("heading", { level: 1, name: "Project setup" })).toBeVisible();
    expect(screen.getByText("Reading the setup…")).toBeVisible();
    await screen.findByRole("region", { name: /^Loaded/ });
    expect(inspect).toHaveBeenCalledWith(TALLY);
    expect(inspect).toHaveBeenCalledTimes(1);

    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual([
      "Loaded 2",
      "Needs approval 1",
      "Partly supported 1",
      "Not supported 1",
      "Invalid 1",
    ]);

    const loaded = within(section(/^Loaded/)).getAllByRole("listitem");
    expect(loaded.map((li) => li.querySelector("code")?.textContent)).toEqual([
      "~/.claude/CLAUDE.md",
      "~/code/tally/CLAUDE.md",
    ]);
    expect(within(loaded[0] as HTMLElement).getByText("Instructions")).toBeVisible();
    expect(within(loaded[0] as HTMLElement).getByText("Yours · Claude Code")).toBeVisible();
    expect(within(loaded[1] as HTMLElement).getByText("Project · Claude Code")).toBeVisible();

    const partly = section(/^Partly supported/);
    expect(within(partly).getByText(".claude/settings.json")).toBeVisible();
    expect(
      within(
        within(partly).getByRole("list", { name: "Notes on .claude/settings.json" }),
      ).getByText("Not used by dawg yet: theme."),
    ).toBeVisible();
    expect(within(section(/^Not supported/)).getByText("Output style: Reviewer")).toBeVisible();
    expect(within(section(/^Invalid/)).getByText("Not valid JSON.")).toBeVisible();
    expect(within(section(/^Needs approval/)).getByText("Hook")).toBeVisible();

    // The counts, above.
    expect(screen.getByText("2 loaded")).toBeVisible();
    expect(screen.getByText("1 invalid")).toBeVisible();
  });

  it("shows the consent read-only, and Review… opens the trust dialog", async () => {
    const { onReview, user } = setup(theme);
    await screen.findByText("Not approved");
    expect(
      screen.getByText("1 hook from this setup waits for your consent before it runs."),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Review…" }));
    expect(onReview).toHaveBeenCalledWith(TALLY);
  });

  it("says when the code is approved, and when nothing needs consent", async () => {
    setup(theme, {
      [TALLY]: tallyReport(true),
      [NOTES]: { projectDir: NOTES, items: [], approval: null },
    });
    await screen.findByText("Approved");
    expect(screen.getByText("You approved the code this setup supplies: 1 hook.")).toBeVisible();
    expect(screen.queryByRole("region", { name: /^Needs approval/ })).toBeNull();
  });

  it("picks another project, or only your files, and says when nothing is set up", async () => {
    const { inspect, user } = setup(theme);
    await screen.findByRole("region", { name: /^Loaded/ });
    const picker = screen.getByRole("combobox", { name: "Project" });
    expect(
      within(picker)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["tally (~/code/tally)", "notes (~/code/notes)", "No project: only your files"]);

    await user.selectOptions(picker, NOTES);
    expect(await screen.findByText("No Claude Code setup found")).toBeVisible();
    expect(screen.getByText(/in ~\/code\/notes and your home folder/)).toBeVisible();
    expect(
      screen.getByText("Nothing in this setup runs code that needs your consent."),
    ).toBeVisible();

    await user.selectOptions(picker, "");
    await waitFor(() => expect(inspect).toHaveBeenLastCalledWith(null));
    expect(await screen.findByText(/in your home folder\./)).toBeVisible();
    // Nothing to review without a project.
    expect(screen.queryByRole("button", { name: "Review…" })).toBeNull();
  });

  it("refreshes on request and when the window comes back", async () => {
    const { inspect, user } = setup(theme);
    await screen.findByRole("region", { name: /^Loaded/ });
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(inspect).toHaveBeenCalledTimes(3));
  });

  it("offers Claude Code's memory to import: shows names, sizes and index lines, then copies that", async () => {
    const report = tallyReport();
    const { previewMemoryImport, importMemory, inspect, user } = setup(theme, {
      [TALLY]: { ...report, items: [...report.items, MEMORY_ITEM] },
    });
    const notSupported = await screen.findByRole("region", { name: /^Not supported/ });
    const row = within(notSupported)
      .getByText("Claude Code's auto memory for this project")
      .closest("li") as HTMLElement;
    // Only the memory's line has the button.
    expect(screen.getAllByRole("button", { name: "Import…" })).toHaveLength(1);
    await user.click(within(row).getByRole("button", { name: "Import…" }));
    expect(previewMemoryImport).toHaveBeenCalledWith(TALLY);

    const dialog = await screen.findByRole("alertdialog", {
      name: "Import Claude Code’s memory for tally?",
    });
    expect(dialog).toHaveTextContent(
      "From ~/.claude/projects/-Users-me-code-tally/memory, which stays as it is, into ~/.dawg/projects/-Users-me-code-tally/memory. No file of dawg’s is overwritten.",
    );
    const files = within(within(dialog).getByRole("list", { name: "What the import does" }))
      .getAllByRole("listitem")
      .map((li) => li.textContent);
    expect(files).toEqual([
      "MEMORY.md 131 bytes2 lines added to dawg’s MEMORY.md",
      "deploys.md 2.0 KBBoth kept: dawg's memory has a different deploys.md, which stays as it is.",
      "testing.md 1 byteCopied",
      "old.md 40 bytesLeft out: It was imported before.",
    ]);
    expect(
      within(dialog).getByText(
        "Lines for dawg’s MEMORY.md, under “Imported from Claude Code's memory (2026-12-04)”:",
      ),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("figure", { name: /^Lines for dawg’s MEMORY.md/ }),
    ).toHaveTextContent(
      "- [Testing](testing.md) — run the tests first - [Deploys](deploys.claude-code.md)",
    );

    await user.click(within(dialog).getByRole("button", { name: "Import" }));
    expect(importMemory).toHaveBeenCalledWith(TALLY, "mem-1a2b");
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Copied 2 files into dawg’s memory (1 under another name, since dawg’s memory had a different file of that name, which stays as it is) and added 2 lines to its MEMORY.md. Sessions see them from their next start.",
    );
    // The report is read again, to say it was imported.
    await waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
  });

  it("copies nothing on Cancel, and says when there is nothing to import", async () => {
    const report = tallyReport();
    const { importMemory, user } = setup(
      theme,
      { [TALLY]: { ...report, items: [...report.items, MEMORY_ITEM] } },
      TALLY,
      { plan: { ...PLAN, hash: null, files: [], indexLines: [] } },
    );
    await user.click(await screen.findByRole("button", { name: "Import…" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Nothing to import" });
    expect(dialog).toHaveTextContent("dawg’s memory has all of it already.");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(importMemory).not.toHaveBeenCalled();
  });

  it("opens on the import when /memory import asked for it, once", async () => {
    const { previewMemoryImport, onMemoryImportShown } = setup(
      theme,
      { [TALLY]: tallyReport(), [NOTES]: { projectDir: NOTES, items: [], approval: null } },
      NOTES,
      { memoryImport: TALLY },
    );
    expect(
      await screen.findByRole("alertdialog", { name: "Import Claude Code’s memory for tally?" }),
    ).toBeVisible();
    expect(previewMemoryImport).toHaveBeenCalledWith(TALLY);
    expect(onMemoryImportShown).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("combobox", { name: "Project", hidden: true })).toHaveValue(TALLY);
  });

  it("says when the setup could not be read", async () => {
    setup(theme, { [TALLY]: { error: "The engine is not running." } });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not read the setup: The engine is not running.",
    );
    expect(screen.queryByText("Reading the setup…")).toBeNull();
  });
});

describe.each(THEMES)("Settings → Project setup, connected (%s)", (theme) => {
  it("shows the memory import /memory import asked for, and tells the store it did", async () => {
    const test = createTestStore((state) => ({
      homeDir: HOME,
      layout: { ...state.layout, view: "settings", settingsPage: "setup" },
      ui: { ...state.ui, memoryImport: TALLY },
    }));
    vi.mocked(test.actions.previewMemoryImport).mockResolvedValue(PLAN);
    renderWithStore(<SettingsContainer />, { theme, store: test.store });
    expect(
      await screen.findByRole("alertdialog", { name: "Import Claude Code’s memory for tally?" }),
    ).toBeVisible();
    expect(test.actions.previewMemoryImport).toHaveBeenCalledWith(TALLY);
    expect(test.actions.showMemoryImport).toHaveBeenCalledWith(null);
    expect(test.store.getState().ui.memoryImport).toBeNull();
  });

  it("asks the store for the selected session's project and reviews through it", async () => {
    const test = createTestStore((state) => ({
      homeDir: HOME,
      layout: { ...state.layout, view: "settings", settingsPage: "setup" },
    }));
    vi.mocked(test.actions.inspectProject).mockResolvedValue({
      ...tallyReport(),
      projectDir: null,
    });
    renderWithStore(<SettingsContainer />, { theme, store: test.store });
    expect(await screen.findByRole("heading", { level: 1, name: "Project setup" })).toBeVisible();
    await screen.findByRole("region", { name: /^Loaded/ });
    expect(test.actions.inspectProject).toHaveBeenCalledWith(null);
  });
});
