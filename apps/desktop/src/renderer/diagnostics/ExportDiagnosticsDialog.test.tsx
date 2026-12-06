import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { DawgBridge } from "../../shared/bridge.ts";
import type { DiagnosticsRequest } from "../../shared/diagnostics.ts";
import { sessionsStore, TALLY } from "../app/commands/testing.ts";
import { HOME, renderWithStore } from "../app/testing.tsx";
import { createFakeDiagnostics, type FakeDiagnostics } from "../bridge/fake-diagnostics.ts";
import { setBridgeForTests } from "../bridge/index.ts";
import { GeneralPage } from "../settings/GeneralPage.tsx";
import { renderInTheme, THEMES } from "../test/render.tsx";
import {
  CRASH_REPORTS_LABEL,
  ExportDiagnosticsDialog,
  ExportDiagnosticsDialogContainer,
  NO_CRASH_REPORTS,
  TRANSCRIPT_LABEL,
} from "./ExportDiagnosticsDialog.tsx";
import { closeExportDiagnostics, openExportDiagnostics } from "./open.ts";

const SAVED = `${HOME}/Downloads/dawg-code-diagnostics-2026-12-05-1042.zip`;
const TRANSCRIPT_BOX = { name: new RegExp(TRANSCRIPT_LABEL) };
const CRASH_BOX = { name: new RegExp(CRASH_REPORTS_LABEL) };
/** What a save asks for when nothing was ticked. */
const UNTICKED = { includeTranscript: false, includeCrashReports: false };

function setup(
  theme: "dark" | "light",
  request: DiagnosticsRequest = { projectDir: TALLY, sessionId: "fix" },
  api?: DawgBridge["diagnostics"],
) {
  const fake = createFakeDiagnostics({ homeDir: HOME });
  const closed: number[] = [];
  renderInTheme(
    <ExportDiagnosticsDialog
      api={api ?? fake.api}
      request={request}
      onClose={() => closed.push(1)}
    />,
    theme,
  );
  return { fake, closed };
}

async function ready() {
  const dialog = await screen.findByRole("dialog", { name: "Export diagnostics" });
  await within(dialog).findByRole("list", { name: "What goes in" });
  return dialog;
}

afterEach(() => {
  act(() => closeExportDiagnostics());
  setBridgeForTests(null);
});

describe.each(THEMES)("ExportDiagnosticsDialog (%s)", (theme) => {
  it("lists everything that goes in before saving, with the transcript and crash reports left out", async () => {
    const user = userEvent.setup();
    const { fake } = setup(theme);
    const dialog = await ready();
    expect(dialog).toHaveAccessibleDescription(/nothing is uploaded/);
    const titles = within(dialog)
      .getAllByRole("heading", { level: 3 })
      .map((heading) => heading.textContent);
    expect(titles).toEqual([
      "Logs",
      "Hardware profile",
      "Versions",
      "Model and runtime settings",
      "Compatibility report",
    ]);
    const logs = within(dialog).getByRole("list", { name: "Logs files" });
    expect(within(logs).getByText("logs/main.log")).toBeInTheDocument();
    expect(
      within(dialog).getByText("Electron 45.4.1 · Chromium 146.0.7680.65 · Node 24.11.0"),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(`${TALLY}: 4 loaded, 1 waiting for approval`),
    ).toBeInTheDocument();
    // Small files read in bytes.
    expect(within(dialog).getByText("214 bytes")).toBeInTheDocument();

    const optional = within(dialog).getByRole("group", { name: "Left out unless you tick them" });
    expect(within(optional).getByRole("checkbox", TRANSCRIPT_BOX)).not.toBeChecked();
    expect(within(optional).getByText("transcript/fix.jsonl")).toBeInTheDocument();
    const crashes = within(optional).getByRole("checkbox", CRASH_BOX);
    expect(crashes).not.toBeChecked();
    // What they can hold, how many there are and how new.
    expect(crashes).toHaveAccessibleName(/pieces of what was in memory/);
    expect(within(optional).getByText(/^2 crash reports, the newest from /)).toBeInTheDocument();
    expect(within(optional).getByText("2 files, 824 KB")).toBeInTheDocument();
    expect(within(dialog).queryByText(NO_CRASH_REPORTS)).not.toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Save…" }));
    expect(fake.saves).toEqual([{ projectDir: TALLY, sessionId: "fix", ...UNTICKED }]);
    expect(await within(dialog).findByRole("status")).toHaveTextContent(
      `Saved dawg-code-diagnostics-2026-12-05-1042.zip (61 KB, 7 files) in ${HOME}/Downloads.`,
    );
    await user.click(within(dialog).getByRole("button", { name: "Show in Finder" }));
    await waitFor(() => expect(fake.revealed).toEqual([SAVED]));
  });

  it("puts the transcript in only when the box is ticked", async () => {
    const user = userEvent.setup();
    const { fake } = setup(theme);
    const dialog = await ready();
    await user.click(within(dialog).getByRole("checkbox", TRANSCRIPT_BOX));
    await user.click(within(dialog).getByRole("button", { name: "Save…" }));
    expect(fake.saves).toEqual([
      { projectDir: TALLY, sessionId: "fix", ...UNTICKED, includeTranscript: true },
    ]);
    expect(await within(dialog).findByRole("status")).toHaveTextContent("8 files");
  });

  it("puts the crash reports in only when their box is ticked", async () => {
    const user = userEvent.setup();
    const { fake } = setup(theme);
    const dialog = await ready();
    await user.click(within(dialog).getByRole("checkbox", CRASH_BOX));
    expect(within(dialog).getByRole("checkbox", TRANSCRIPT_BOX)).not.toBeChecked();
    await user.click(within(dialog).getByRole("button", { name: "Save…" }));
    expect(fake.saves).toEqual([
      { projectDir: TALLY, sessionId: "fix", ...UNTICKED, includeCrashReports: true },
    ]);
    expect(await within(dialog).findByRole("status")).toHaveTextContent("9 files");
  });

  it("says when there are no crash reports, and offers no box for them", async () => {
    const user = userEvent.setup();
    const fake = createFakeDiagnostics({ homeDir: HOME, crashReports: 0 });
    setup(theme, undefined, fake.api);
    const dialog = await ready();
    expect(within(dialog).getByText(NO_CRASH_REPORTS)).toBeInTheDocument();
    expect(within(dialog).queryByRole("checkbox", CRASH_BOX)).not.toBeInTheDocument();
    expect(within(dialog).getByRole("checkbox", TRANSCRIPT_BOX)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Save…" }));
    expect(fake.saves).toEqual([{ projectDir: TALLY, sessionId: "fix", ...UNTICKED }]);
  });

  it("offers no transcript without a session", async () => {
    const user = userEvent.setup();
    const { fake } = setup(theme, { projectDir: null, sessionId: null });
    const dialog = await ready();
    expect(within(dialog).queryByRole("checkbox", TRANSCRIPT_BOX)).not.toBeInTheDocument();
    expect(within(dialog).getByRole("checkbox", CRASH_BOX)).not.toBeChecked();
    expect(within(dialog).queryByText(/waiting for approval/)).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Save…" }));
    expect(fake.saves).toEqual([{ projectDir: null, sessionId: null, ...UNTICKED }]);
  });

  it("offers nothing to tick without a session or crash reports", async () => {
    const fake = createFakeDiagnostics({ homeDir: HOME, crashReports: 0 });
    setup(theme, { projectDir: null, sessionId: null }, fake.api);
    const dialog = await ready();
    expect(within(dialog).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("group")).not.toBeInTheDocument();
    expect(within(dialog).getByText(NO_CRASH_REPORTS)).toBeInTheDocument();
  });

  it("goes back to the list when the save panel is cancelled", async () => {
    const user = userEvent.setup();
    const fake = createFakeDiagnostics({ homeDir: HOME, destination: null });
    setup(theme, undefined, fake.api);
    const dialog = await ready();
    await user.click(within(dialog).getByRole("button", { name: "Save…" }));
    await waitFor(() => expect(fake.saves).toHaveLength(1));
    expect(within(dialog).getByRole("button", { name: "Save…" })).toBeEnabled();
    expect(within(dialog).queryByRole("status")).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says when the list cannot be gathered, and tries again", async () => {
    const user = userEvent.setup();
    const fake = createFakeDiagnostics({ homeDir: HOME });
    let fail = true;
    const api: DawgBridge["diagnostics"] = {
      ...fake.api,
      preview: async (request) => {
        if (fail) throw new Error("The data folder could not be read.");
        return fake.api.preview(request);
      },
    };
    setup(theme, undefined, api);
    const dialog = await screen.findByRole("dialog", { name: "Export diagnostics" });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Could not gather the diagnostics: The data folder could not be read.",
    );
    fail = false;
    await user.click(within(dialog).getByRole("button", { name: "Try again" }));
    expect(await within(dialog).findByRole("list", { name: "What goes in" })).toBeInTheDocument();
  });

  it("says when the zip could not be saved, and keeps the list", async () => {
    const user = userEvent.setup();
    const fake = createFakeDiagnostics({ homeDir: HOME });
    const api: DawgBridge["diagnostics"] = {
      ...fake.api,
      save: async () => {
        throw new Error("The disk is full.");
      },
    };
    setup(theme, undefined, api);
    const dialog = await ready();
    await user.click(within(dialog).getByRole("button", { name: "Save…" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Could not save the diagnostics: The disk is full.",
    );
    expect(within(dialog).getByRole("button", { name: "Save…" })).toBeEnabled();
  });

  it("closes with Cancel and with Escape", async () => {
    const user = userEvent.setup();
    const { closed } = setup(theme);
    const dialog = await ready();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(closed).toHaveLength(1);
    await user.keyboard("{Escape}");
    expect(closed).toHaveLength(2);
  });
});

describe.each(THEMES)("Export diagnostics, opened from the app (%s)", (theme) => {
  function withFakeBridge(): FakeDiagnostics {
    const fake = createFakeDiagnostics({ homeDir: HOME });
    setBridgeForTests({ diagnostics: fake.api } as unknown as DawgBridge);
    return fake;
  }

  it("is about the session shown, and closes for good", async () => {
    const user = userEvent.setup();
    const fake = withFakeBridge();
    const test = sessionsStore();
    renderWithStore(<ExportDiagnosticsDialogContainer />, { theme, store: test.store });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    act(() => openExportDiagnostics());
    const dialog = await ready();
    expect(
      within(dialog).getByText(`${TALLY}: 4 loaded, 1 waiting for approval`),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Save…" }));
    expect(fake.saves[0]).toEqual({ projectDir: TALLY, sessionId: "fix", ...UNTICKED });
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens from Settings → General", async () => {
    const user = userEvent.setup();
    withFakeBridge();
    const test = sessionsStore({ selected: null });
    renderWithStore(
      <>
        <GeneralPage
          appearance="system"
          system={theme}
          toolCalls="smart"
          notifications
          dockBadge
          newSessionWorktree="ask"
          onSetAppearance={() => {}}
          onSetToolCallDisplay={() => {}}
          onSetNotifications={() => {}}
          onSetDockBadge={() => {}}
          onSetNewSessionWorktree={() => {}}
        />
        <ExportDiagnosticsDialogContainer />
      </>,
      { theme, store: test.store },
    );
    expect(screen.getByRole("heading", { level: 2, name: "Diagnostics" })).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Export diagnostics…" });
    await user.click(button);
    const dialog = await ready();
    // No session shown: nothing about a project, and no transcript to offer.
    expect(within(dialog).queryByRole("checkbox", TRANSCRIPT_BOX)).not.toBeInTheDocument();
    expect(within(dialog).getByRole("checkbox", CRASH_BOX)).not.toBeChecked();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(button).toHaveFocus());
  });
});
