/**
 * Phase 6, milestone 6: the first time one dawg hands work to a teammate, the person decides on a
 * card of its own: ⏎ once, ⌘⏎ always (the grant, with no rule), esc for no with a note. A
 * teammate's own ask shows on the ordinary card under its name.
 */
import type { Dawg, PermissionRequest } from "@dawg/protocol";
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createTestStore, renderWithStore } from "../app/testing.tsx";
import type { PermissionItem } from "../state/types.ts";
import { THEMES } from "../test/render.tsx";
import { makeEnv, permissionItem, permissionRequest } from "../transcript/testing.ts";
import { PermissionCard } from "./PermissionCard.tsx";
import { permissionRecord } from "./records.ts";

const T0 = 1_763_800_000_000;

function dawg(id: string, name: string): Dawg {
  return {
    id,
    handle: name.toLowerCase(),
    name,
    role: "Builder",
    description: "Builds.",
    picture: { kind: "drawing", drawing: "bulldog", color: "green" },
    state: "resting",
    stateDetail: null,
    mode: "default",
    tools: "all",
    skills: "all",
    model: null,
    effort: null,
    paused: false,
    createdAt: T0,
    updatedAt: T0,
  };
}

const REX = dawg("d-rex00001", "Rex");
const MOOSE = dawg("d-moose001", "Moose");

const GRANT: PermissionRequest = permissionRequest({
  toolName: "DawgSend",
  input: { to: "moose", message: "Build Tally 0.9." },
  title: "Let Rex hand work to Moose?",
  reason: "Moose works in its own folder.",
  suggestions: [],
  dawgGrant: {
    from: { id: REX.id, name: "Rex" },
    to: { id: MOOSE.id, name: "Moose" },
    message: "Build Tally 0.9, then open it on a clean account.",
  },
});

function render(theme: "dark" | "light", item: PermissionItem, shownAgain = false) {
  const env = makeEnv();
  const { store } = createTestStore((base) => ({
    dawgs: { ...base.dawgs, phase: "ready", dawgs: { [REX.id]: REX, [MOOSE.id]: MOOSE } },
  }));
  renderWithStore(<PermissionCard item={item} shownAgain={shownAgain} autoFocus env={env} />, {
    theme,
    store,
  });
  return env;
}

const card = () =>
  screen.getByRole("region", { name: "Permission needed: Let Rex hand work to Moose?" });

describe.each(THEMES)("the first-handoff card (%s)", (theme) => {
  it("shows who hands what to whom, and allows it once with ⏎", () => {
    const env = render(theme, permissionItem({ request: GRANT }));
    expect(within(card()).getByText("Let Rex hand work to Moose?")).toBeInTheDocument();
    expect(
      within(card()).getByText("Build Tally 0.9, then open it on a clean account."),
    ).toBeInTheDocument();
    expect(
      within(card()).getByText(/Moose works in its own folder, under its own limits/),
    ).toBeInTheDocument();
    // No rule is shown or saved: the grant is the answer.
    expect(within(card()).queryByText(/settings\.local\.json/)).toBeNull();
    const once = within(card()).getByRole("button", { name: /Allow once/ });
    expect(once).toHaveFocus();
    fireEvent.keyDown(card(), { key: "Enter" });
    expect(env.respondPermission).toHaveBeenCalledWith(GRANT.requestId, {
      behavior: "allow",
      scope: "once",
    });
  });

  it("allows it from now on with ⌘⏎, and saves no rule", () => {
    const env = render(theme, permissionItem({ request: GRANT }));
    fireEvent.keyDown(card(), { key: "Enter", metaKey: true });
    expect(env.respondPermission).toHaveBeenCalledWith(GRANT.requestId, {
      behavior: "allow",
      scope: "always",
      rules: [],
    });
  });

  it("says no with esc, with a note for Rex", () => {
    const env = render(theme, permissionItem({ request: GRANT }));
    fireEvent.keyDown(card(), { key: "Escape" });
    const note = within(card()).getByLabelText("Tell Rex why, or what to do instead (optional)");
    expect(note).toHaveFocus();
    fireEvent.change(note, { target: { value: "I build it myself." } });
    fireEvent.keyDown(note, { key: "Enter", metaKey: true });
    expect(env.respondPermission).toHaveBeenCalledWith(GRANT.requestId, {
      behavior: "deny",
      message: "I build it myself.",
    });
  });

  it("goes back from the note with esc", () => {
    render(theme, permissionItem({ request: GRANT }));
    fireEvent.click(within(card()).getByRole("button", { name: /No…/ }));
    fireEvent.keyDown(within(card()).getByRole("textbox"), { key: "Escape" });
    expect(within(card()).getByRole("button", { name: /No…/ })).toHaveFocus();
  });

  it("leaves a line that says what the person chose", () => {
    const answered = (response: PermissionItem["response"]) =>
      permissionRecord(permissionItem({ request: GRANT, state: "answered", response }));
    expect(answered({ behavior: "allow", scope: "once" })).toBe(
      "You let Rex hand work to Moose, this once",
    );
    expect(answered({ behavior: "allow", scope: "always", rules: [] })).toBe(
      "You let Rex hand work to Moose from now on",
    );
    expect(answered({ behavior: "deny", message: "Not now." })).toBe("You said no: “Not now.”");
    render(
      theme,
      permissionItem({
        request: GRANT,
        state: "answered",
        response: { behavior: "allow", scope: "always", rules: [] },
      }),
    );
    expect(screen.getByText("You let Rex hand work to Moose from now on")).toBeInTheDocument();
  });

  it("shows a teammate's own ask under its name", () => {
    render(
      theme,
      permissionItem({
        request: permissionRequest({ askedBy: { id: MOOSE.id, name: "Moose" } }),
      }),
    );
    const asked = screen.getByRole("region", { name: /^Permission needed for Moose:/ });
    expect(within(asked).getByText("Asked by Moose")).toBeInTheDocument();
  });

  // Review: names need not be unique, and what was asked may hide text.
  it("names each dawg by its handle, and writes out what hides text", () => {
    const named = permissionRequest({
      ...GRANT,
      title: "Let Rex (@rex) hand work to Moose (@moose)?",
      dawgGrant: {
        from: { id: REX.id, name: "Rex", handle: "rex" },
        to: { id: MOOSE.id, name: "Moose", handle: "moose" },
        message: "Build it\u202e and ship",
      },
    });
    render(theme, permissionItem({ request: named }));
    const shown = screen.getByRole("region", {
      name: "Permission needed: Let Rex (@rex) hand work to Moose (@moose)?",
    });
    expect(within(shown).getByText("Let Rex (@rex) hand work to Moose (@moose)?")).toBeVisible();
    const task = within(shown).getByText(/^Build it/);
    expect(task.textContent).not.toContain("\u202e");
    expect(task.textContent).toContain("\\u{202e}");
  });

  it("shows a teammate's own ask under its name and handle", () => {
    render(
      theme,
      permissionItem({
        request: permissionRequest({ askedBy: { id: MOOSE.id, name: "Moose", handle: "moose" } }),
      }),
    );
    const asked = screen.getByRole("region", { name: /^Permission needed for Moose:/ });
    expect(within(asked).getByText("Asked by Moose (@moose)")).toBeInTheDocument();
  });
});
