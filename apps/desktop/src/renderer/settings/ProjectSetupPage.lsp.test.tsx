/**
 * Round 6: language servers on Settings → Project setup. Each says its state; one waiting for
 * consent is counted with the project's code and has its own Review…, which opens the trust
 * dialog where it is approved.
 */
import type { CompatItem, CompatReport, LanguageServerState } from "@dawg/protocol";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { codeWords } from "../trust/TrustDialog.tsx";
import { ProjectSetupPage, restartOutcome } from "./ProjectSetupPage.tsx";

const HOME = "/Users/me";
const TALLY = `${HOME}/code/tally`;

function server(
  name: string,
  state: LanguageServerState,
  status: CompatItem["status"],
  notes: string[],
): CompatItem {
  return {
    kind: "other",
    name: `Language server: ${name}`,
    source: { path: `/opt/homebrew/bin/${name}`, origin: "dawg", scope: "project" },
    status,
    notes,
    languageServer: {
      server: name,
      state,
      command: `/opt/homebrew/bin/${name} --stdio`,
      extensions: [".py"],
    },
  };
}

const WAITING = server("pyright-langserver", "needs-approval", "needs-approval", [
  "Runs /opt/homebrew/bin/pyright-langserver --stdio in the project's folder for .py files, once one is read or edited, so it waits for your approval.",
]);

function report(): CompatReport {
  return {
    projectDir: TALLY,
    items: [
      WAITING,
      server("gopls", "running", "loaded", ["Runs gopls."]),
      server("rust-analyzer", "failed", "loaded", ["It failed and is not started again."]),
      server("clangd", "not-installed", "not-supported", ["Not installed. To install it: …"]),
    ],
    approval: {
      hash: "sha256:2",
      approved: false,
      items: [{ ...WAITING, languageServer: undefined } as CompatItem],
    },
  };
}

/** The report's row an item's name is in. */
function rowOf(name: HTMLElement): HTMLElement {
  return name.closest("li") as HTMLElement;
}

describe.each(THEMES)("language servers in Project setup (%s)", (theme) => {
  it("shows each server's state, and Review… on the one waiting for approval", async () => {
    const onReview = vi.fn();
    renderInTheme(
      <ProjectSetupPage
        projects={[{ dir: TALLY, name: "tally" }]}
        initialProject={TALLY}
        homeDir={HOME}
        inspect={async () => report()}
        onReview={onReview}
        previewMemoryImport={async () => ({ error: "unused" })}
        importMemory={async () => ({ error: "unused" })}
        memoryImport={null}
        onMemoryImportShown={() => {}}
      />,
      theme,
    );
    const waiting = await screen.findByRole("region", { name: /^Needs approval/ });
    const row = rowOf(within(waiting).getByText("Language server: pyright-langserver"));
    expect(within(row).getByText("Language server")).toBeVisible();
    expect(within(row).getByText("Needs approval")).toBeVisible();
    expect(
      screen.getByText("1 language server from this setup waits for your consent before it runs."),
    ).toBeVisible();

    expect(
      within(rowOf(screen.getByText("Language server: gopls"))).getByText("Running"),
    ).toBeVisible();
    expect(
      within(rowOf(screen.getByText("Language server: rust-analyzer"))).getByText("Failed"),
    ).toBeVisible();
    const missing = rowOf(screen.getByText("Language server: clangd"));
    expect(within(missing).getByText("Not installed")).toBeVisible();
    // Only the waiting one has its own Review…; the approval line has the other.
    expect(within(missing).queryByRole("button")).toBeNull();

    const user = userEvent.setup();
    await user.click(
      within(row).getByRole("button", { name: "Review Language server: pyright-langserver…" }),
    );
    expect(onReview).toHaveBeenCalledTimes(1);
  });

  it("reads the report again when the trust dialog closes", async () => {
    const inspect = vi.fn(async () => report());
    const page = (reviewing: boolean) => (
      <ProjectSetupPage
        projects={[{ dir: TALLY, name: "tally" }]}
        initialProject={TALLY}
        homeDir={HOME}
        inspect={inspect}
        onReview={() => {}}
        previewMemoryImport={async () => ({ error: "unused" })}
        importMemory={async () => ({ error: "unused" })}
        memoryImport={null}
        onMemoryImportShown={() => {}}
        reviewing={reviewing}
      />
    );
    const { rerender } = renderInTheme(page(false), theme);
    await screen.findByRole("region", { name: /^Needs approval/ });
    expect(inspect).toHaveBeenCalledTimes(1);
    rerender(page(true));
    expect(inspect).toHaveBeenCalledTimes(1);
    rerender(page(false));
    await waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
  });

  it("round 9: a failed server has Restart, which says how it went and reads the report again", async () => {
    let failed = true;
    const inspect = vi.fn(async () => {
      const base = report();
      return {
        ...base,
        items: base.items.map((item) =>
          item.languageServer?.server === "rust-analyzer" && !failed
            ? { ...item, languageServer: { ...item.languageServer, state: "running" as const } }
            : item,
        ),
      };
    });
    const restart = vi.fn(async () => {
      failed = false;
      return { state: "running" as const, failure: null };
    });
    renderInTheme(
      <ProjectSetupPage
        projects={[{ dir: TALLY, name: "tally" }]}
        initialProject={TALLY}
        homeDir={HOME}
        inspect={inspect}
        onReview={() => {}}
        previewMemoryImport={async () => ({ error: "unused" })}
        importMemory={async () => ({ error: "unused" })}
        memoryImport={null}
        onMemoryImportShown={() => {}}
        restartLanguageServer={restart}
      />,
      theme,
    );
    const row = rowOf(await screen.findByText("Language server: rust-analyzer"));
    // Only the failed one has Restart.
    expect(screen.getAllByRole("button", { name: /^Restart / })).toHaveLength(1);
    const button = within(row).getByRole("button", { name: "Restart rust-analyzer" });
    const user = userEvent.setup();
    button.focus();
    await user.keyboard("{Enter}");
    expect(restart).toHaveBeenCalledWith(TALLY, "rust-analyzer");
    const said = await screen.findByRole("status");
    expect(said).toHaveTextContent("rust-analyzer is running again.");
    // The button is gone once it runs, so focus moves to what happened.
    await waitFor(() => expect(said).toHaveFocus());
    await waitFor(() =>
      expect(
        within(rowOf(screen.getByText("Language server: rust-analyzer"))).getByText("Running"),
      ).toBeVisible(),
    );
    expect(screen.queryByRole("button", { name: /^Restart / })).toBeNull();
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it("round 9: a restart that fails or is refused says why", async () => {
    const restart = vi
      .fn()
      .mockResolvedValueOnce({ state: "failed", failure: "It stopped: it exited with code 1." })
      .mockResolvedValueOnce({ error: "rust-analyzer waits for your approval for this project." });
    renderInTheme(
      <ProjectSetupPage
        projects={[{ dir: TALLY, name: "tally" }]}
        initialProject={TALLY}
        homeDir={HOME}
        inspect={async () => report()}
        onReview={() => {}}
        previewMemoryImport={async () => ({ error: "unused" })}
        importMemory={async () => ({ error: "unused" })}
        memoryImport={null}
        onMemoryImportShown={() => {}}
        restartLanguageServer={restart}
      />,
      theme,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Restart rust-analyzer" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "rust-analyzer failed again. It stopped: it exited with code 1.",
    );
    await user.click(await screen.findByRole("button", { name: "Restart rust-analyzer" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "rust-analyzer was not restarted: rust-analyzer waits for your approval for this project.",
      ),
    );
    expect(restartOutcome("x", { state: "starting", failure: null })).toBe("x is still starting.");
  });

  it("names language servers in the trust dialog's words", () => {
    expect(codeWords([{ ...WAITING, languageServer: undefined } as CompatItem])).toBe(
      "language servers",
    );
  });
});
