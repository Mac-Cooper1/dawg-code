/**
 * Settings → General → Output style, in both themes: the styles with where each comes from,
 * a choice saved at once in dawg's own file (the project's, or with no project the person's),
 * the sentence saying when it takes effect, and a refusal said where the person is looking.
 */
import type { OutputStyleInfo } from "@dawg/protocol";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { OutputStyleActions, OutputStylesListing } from "../state/output-styles.ts";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { OutputStylePicker } from "./OutputStylePicker.tsx";

const HOME = "/Users/you";
const TALLY = `${HOME}/code/tally`;

function style(name: string, extra: Partial<OutputStyleInfo> = {}): OutputStyleInfo {
  return {
    name,
    description: null,
    builtIn: true,
    source: null,
    label: null,
    keepCodingInstructions: true,
    status: "loaded",
    overriddenBy: null,
    notes: [],
    ...extra,
  };
}

function listing(projectDir: string | null, chosen = "default"): OutputStylesListing {
  return {
    projectDir,
    styles: [
      style("default", { description: "dawg's own way of working" }),
      style("Explanatory"),
      style("Teacher", {
        builtIn: false,
        description: "Explains each step",
        source: {
          path: `${HOME}/.claude/output-styles/teacher.md`,
          origin: "claude",
          scope: "user",
        },
        keepCodingInstructions: false,
      }),
      style("review", {
        builtIn: false,
        source: {
          path: `${TALLY}/.claude/output-styles/review.md`,
          origin: "claude",
          scope: "project",
        },
        status: "overridden",
        overriddenBy: `${TALLY}/.dawg/output-styles/review.md`,
      }),
    ],
    selected: {
      value: chosen === "default" ? null : chosen,
      name: chosen,
      source: null,
      unknown: false,
    },
    active: null,
    files: {
      local: projectDir && `${projectDir}/.dawg/settings.local.json`,
      user: `${HOME}/.dawg/settings.json`,
    },
  };
}

function setup(theme: "dark" | "light", initialProject: string | null = TALLY) {
  let chosen = "default";
  const listOutputStyles = vi.fn<OutputStyleActions["listOutputStyles"]>(async (projectDir) =>
    listing(projectDir, chosen),
  );
  const selectOutputStyle = vi.fn<OutputStyleActions["selectOutputStyle"]>(
    async (projectDir, name, scope) => {
      if (name === "Explanatory" && projectDir === null) return { error: "The disk is full." };
      chosen = name;
      return {
        name,
        path:
          scope === "user"
            ? `${HOME}/.dawg/settings.json`
            : `${projectDir}/.dawg/settings.local.json`,
        selected: { value: name, name, source: null, unknown: false },
      };
    },
  );
  renderInTheme(
    <OutputStylePicker
      projects={[{ dir: TALLY, name: "tally" }]}
      initialProject={initialProject}
      homeDir={HOME}
      listOutputStyles={listOutputStyles}
      selectOutputStyle={selectOutputStyle}
    />,
    theme,
  );
  return { user: userEvent.setup(), listOutputStyles, selectOutputStyle };
}

describe.each(THEMES)("OutputStylePicker (%s)", (theme) => {
  it("lists the styles with where each comes from, the chosen one checked", async () => {
    setup(theme);
    const group = await screen.findByRole("radiogroup", { name: "Output style" });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Default" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Teacher" })).toHaveAccessibleDescription(
      "Explains each step · ~/.claude/output-styles/teacher.md",
    );
    expect(screen.getByRole("radio", { name: "Explanatory" })).toHaveAccessibleDescription(
      "Built in",
    );
    expect(screen.queryByRole("radio", { name: "review" })).not.toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Styles not offered" })).toHaveTextContent(
      "another style of that name takes its place",
    );
    expect(screen.getByText(/takes effect at the next session or compaction/)).toBeInTheDocument();
  });

  it("saves a choice in the project's own file at once", async () => {
    const { user, selectOutputStyle } = setup(theme);
    await user.click(await screen.findByRole("radio", { name: "Teacher" }));
    expect(selectOutputStyle).toHaveBeenCalledWith(TALLY, "Teacher", "local");
    await waitFor(() =>
      expect(
        screen.getByText(/Saved in ~\/code\/tally\/\.dawg\/settings\.local\.json\./),
      ).toBeInTheDocument(),
    );
    await waitFor(() => expect(screen.getByRole("radio", { name: "Teacher" })).toBeChecked());
  });

  it("saves for every project with no project, and says when it could not", async () => {
    const { user, selectOutputStyle } = setup(theme, null);
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("");
    await user.click(await screen.findByRole("radio", { name: "Explanatory" }));
    expect(selectOutputStyle).toHaveBeenCalledWith(null, "Explanatory", "user");
    expect(await screen.findByRole("alert")).toHaveTextContent("The disk is full.");
  });
});
