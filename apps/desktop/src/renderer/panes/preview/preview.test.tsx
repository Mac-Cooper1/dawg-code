import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResolvedTheme } from "../../../shared/bridge.ts";
import type { PreviewOffer, PreviewServerInfo } from "../../../shared/preview.ts";
import { createTestStore, renderWithStore } from "../../app/testing.tsx";
import { setBridgeForTests } from "../../bridge/index.ts";
import { createFakeBridge, type FakeBridge } from "../../state/__fixtures__/fake-bridge.ts";
import { makeSummary, openSession, PROJECT } from "../../state/__fixtures__/streams.ts";
import { THEMES } from "../../test/render.tsx";
import { isPageCovered } from "./hooks.ts";
import { PreviewPane } from "./index.tsx";

let bridge: FakeBridge | null = null;

afterEach(() => {
  setBridgeForTests(null);
  bridge?.close();
  bridge = null;
  vi.restoreAllMocks();
  for (const extra of Array.from(document.body.children)) {
    if (extra.getAttribute("data-test-portal") !== null) extra.remove();
  }
});

const PAGE_RECT = { x: 700, y: 120, width: 520, height: 600 };

/** jsdom lays nothing out: the page area gets a rectangle, everything else none. */
function layOutPageArea() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const label = this.getAttribute("aria-label") ?? "";
    if (this.tagName === "SECTION" && label.startsWith("Page")) {
      return DOMRect.fromRect(PAGE_RECT);
    }
    if (this.getAttribute("data-test-cover") !== null)
      return DOMRect.fromRect({ x: 0, y: 0, width: 1400, height: 900 });
    return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
  });
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const WORKTREE = `${PROJECT}/.dawg/worktrees/fix-login`;

/** Round 9: "s1" in the project folder, and "s2" in one of its worktrees. */
function twoSessions() {
  const one = openSession(makeSummary("s1"));
  const two = openSession(makeSummary("s2", { cwd: WORKTREE }));
  return {
    projects: { ...one.projects, ...two.projects },
    sessions: { ...one.sessions, ...two.sessions },
    transcripts: { ...one.transcripts, ...two.transcripts },
    pending: { ...one.pending, ...two.pending },
  };
}

async function setup(
  theme: ResolvedTheme,
  prepare?: (bridge: FakeBridge) => void,
  sessionId = "s1",
) {
  bridge = createFakeBridge({ engine: { serve() {} } });
  prepare?.(bridge);
  setBridgeForTests(bridge);
  const test = createTestStore(twoSessions);
  const rendered = renderWithStore(<PreviewPane sessionId={sessionId} />, {
    theme,
    store: test.store,
  });
  await settle();
  return { ...test, bridge, rendered };
}

const OFFER: PreviewOffer = {
  id: "o1",
  url: "http://localhost:5173/",
  port: 5173,
  sessionId: "s1",
  source: "background",
  sourceId: "t1",
  label: "npm run dev",
  confirmed: true,
  at: 0,
};

const WEB: PreviewServerInfo = {
  name: "web",
  url: "http://localhost:3000/",
  port: 3000,
  command: "npm run dev",
  env: [],
  where: "apps/web",
  file: ".claude/launch.json",
  status: "ready",
  message: null,
  output: [],
};

async function openPage(url: string) {
  const address = screen.getByRole("textbox", { name: "Address" });
  fireEvent.focus(address);
  fireEvent.change(address, { target: { value: url } });
  fireEvent.submit(address.closest("form") as HTMLFormElement);
  await settle();
}

describe.each(THEMES)("PreviewPane (%s)", (theme) => {
  it("says what it shows before anything runs, and opens nothing", async () => {
    const harness = await setup(theme);
    expect(screen.getByRole("heading", { name: "Nothing to preview yet" })).toBeInTheDocument();
    expect(harness.bridge.fakePreview.navigations).toEqual([]);
    expect(screen.getByRole("button", { name: "Reload" })).toBeDisabled();
  });

  it("offers a server a command started, and opens it only when asked", async () => {
    const harness = await setup(theme);
    act(() =>
      harness.bridge.fakePreview.setOffers([
        OFFER,
        { ...OFFER, id: "o2", sessionId: "other", port: 4000, url: "http://localhost:4000/" },
        {
          ...OFFER,
          id: "o3",
          source: "terminal",
          sourceId: "term",
          label: "node",
          port: 8080,
          url: "http://localhost:8080/",
        },
      ]),
    );
    const list = screen.getByRole("list", { name: "Servers found" });
    // Another project's session (unknown here) is not this project's.
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getByText("from npm run dev")).toBeInTheDocument();
    expect(within(list).getByText("from node in the terminal")).toBeInTheDocument();
    expect(harness.bridge.fakePreview.navigations).toEqual([]);

    fireEvent.click(within(list).getAllByRole("button", { name: "Open" })[0] as HTMLElement);
    await settle();
    expect(harness.bridge.fakePreview.navigations).toEqual(["http://localhost:5173/"]);
    expect(screen.getByRole("textbox", { name: "Address" })).toHaveValue("http://localhost:5173/");
    expect(screen.getByRole("region", { name: "Page" })).toBeInTheDocument();
  });

  it("opens a typed address on this Mac, and refuses one elsewhere with Open in browser", async () => {
    const harness = await setup(theme);
    await openPage("5173");
    expect(harness.bridge.fakePreview.navigations).toEqual(["http://localhost:5173/"]);

    await openPage("example.com/docs");
    expect(harness.bridge.fakePreview.navigations).toHaveLength(1);
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("Not opened: http://example.com/docs.");
    expect(notice).toHaveTextContent("only pages served from this Mac");
    fireEvent.click(within(notice).getByRole("button", { name: "Open in browser" }));
    await settle();
    expect(harness.bridge.openedExternal).toEqual(["http://example.com/docs"]);
    fireEvent.click(within(notice).getByRole("button", { name: "Dismiss" }));
    await settle();
    expect(screen.queryByText(/Not opened/)).toBeNull();

    await openPage("two words");
    expect(screen.getByRole("alert")).toHaveTextContent("Type an address on this Mac");
  });

  it("tells main where the page goes, and hides it when covered or gone", async () => {
    layOutPageArea();
    const harness = await setup(theme);
    expect(harness.bridge.fakePreview.bounds.get("s1") ?? null).toBeNull();
    await openPage("localhost:5173");
    expect(harness.bridge.fakePreview.bounds.get("s1")).toEqual(PAGE_RECT);

    // A dialog over the window: the page hides until it goes.
    const dialog = document.createElement("div");
    dialog.setAttribute("data-test-portal", "");
    dialog.setAttribute("data-test-cover", "");
    await act(async () => {
      document.body.appendChild(dialog);
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(harness.bridge.fakePreview.bounds.get("s1")).toBeNull();
    await act(async () => {
      dialog.remove();
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(harness.bridge.fakePreview.bounds.get("s1")).toEqual(PAGE_RECT);

    // Servers instead of the page.
    fireEvent.click(screen.getByRole("button", { name: "Servers" }));
    await settle();
    expect(harness.bridge.fakePreview.bounds.get("s1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to the page" }));
    await settle();
    expect(harness.bridge.fakePreview.bounds.get("s1")).toEqual(PAGE_RECT);

    harness.rendered.unmount();
    expect(harness.bridge.fakePreview.bounds.get("s1")).toBeNull();
  });

  it("shows a page that did not load in the pane, with Reload", async () => {
    layOutPageArea();
    const harness = await setup(theme);
    await openPage("localhost:5173");
    act(() =>
      harness.bridge.fakePreview.setState("s1", {
        notice: {
          kind: "failed",
          url: "http://localhost:5173/",
          text: "Nothing answered at http://localhost:5173/. Is the server running?",
        },
      }),
    );
    await settle();
    const page = screen.getByRole("region", { name: "Page" });
    expect(within(page).getByText(/Nothing answered/)).toBeInTheDocument();
    expect(harness.bridge.fakePreview.bounds.get("s1")).toBeNull();
    fireEvent.click(within(page).getByRole("button", { name: "Reload" }));
    await settle();
    expect(harness.bridge.fakePreview.navigations).toEqual([
      "http://localhost:5173/",
      "http://localhost:5173/",
    ]);
  });

  it("lists the console and sends the chosen lines to the composer, not the agent", async () => {
    const harness = await setup(theme);
    await openPage("localhost:5173");
    act(() => {
      harness.bridge.fakePreview.log("s1", "info", "ready");
      harness.bridge.fakePreview.log(
        "s1",
        "error",
        "Uncaught TypeError: x is undefined",
        "http://localhost:5173/src/main.ts",
        12,
      );
    });
    await settle();
    const toggle = screen.getByRole("button", { name: /^Console/ });
    expect(toggle).toHaveTextContent("1 error");
    fireEvent.click(toggle);
    const lines = screen.getByRole("listbox", { name: "Console lines" });
    const options = within(lines).getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "— Opened http://localhost:5173/",
      "[info] ready",
      "[error] Uncaught TypeError: x is undefined (/src/main.ts:12)",
    ]);
    const send = screen.getByRole("button", { name: "Send to agent" });
    expect(send).toBeDisabled();

    fireEvent.click(options[1] as HTMLElement);
    fireEvent.click(options[2] as HTMLElement, { shiftKey: true });
    expect(options[2]).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("button", { name: "Send 2 lines to agent" }));
    expect(harness.actions.setDraft).toHaveBeenCalledWith(
      "s1",
      [
        "Console output from the preview (http://localhost:5173/):",
        "",
        "```",
        "[info] ready",
        "[error] Uncaught TypeError: x is undefined (/src/main.ts:12)",
        "```",
        "",
      ].join("\n"),
    );
    expect(harness.actions.submit).not.toHaveBeenCalled();

    // Keys: ⌘A chooses every line; Clear empties the list.
    fireEvent.keyDown(lines, { key: "a", metaKey: true });
    expect(within(lines).getAllByRole("option", { selected: true })).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await settle();
    expect(within(lines).queryAllByRole("option")).toEqual([]);
  });

  it("starts a launch entry only when asked, then opens it", async () => {
    const harness = await setup(theme, (fake) =>
      fake.fakePreview.setServers(PROJECT, [
        WEB,
        {
          ...WEB,
          name: "api",
          command: "node server.js",
          env: ["ZDOTDIR=.cfg", 'NODE_OPTIONS="--require ./x.js"'],
          status: "needs-approval",
        },
      ]),
    );
    const servers = screen.getByRole("list", { name: "Preview servers" });
    expect(harness.bridge.fakePreview.started).toEqual([]);
    const api = within(servers).getAllByRole("listitem")[1] as HTMLElement;
    expect(api).toHaveTextContent("Waits for your approval");
    // Every variable the entry sets shows beside its command (security review, round 6).
    expect(api).toHaveTextContent('with ZDOTDIR=.cfg NODE_OPTIONS="--require ./x.js" set');
    fireEvent.click(within(api).getByRole("button", { name: "Review the project’s code…" }));
    expect(harness.actions.reviewProjectCode).toHaveBeenCalledWith(PROJECT);

    fireEvent.click(within(servers).getByRole("button", { name: "Start" }));
    await settle();
    expect(harness.bridge.fakePreview.started).toEqual([{ projectDir: PROJECT, name: "web" }]);
    expect(harness.bridge.fakePreview.navigations).toEqual(["http://localhost:3000/"]);
  });

  it("asks before moving a server whose port is taken", async () => {
    const harness = await setup(theme, (fake) =>
      fake.fakePreview.setServers(PROJECT, [WEB], {
        web: { ok: false, reason: "port-busy", message: "Port 3000 is in use." },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await settle();
    expect(screen.getByText(/Port 3000 is in use\./)).toBeInTheDocument();
    expect(harness.bridge.fakePreview.navigations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Start on another port" }));
    await settle();
    expect(harness.bridge.fakePreview.started.at(-1)).toEqual({
      projectDir: PROJECT,
      name: "web",
      anotherPort: true,
    });
  });
  it("shows a still image of the page while something covers it (round 9)", async () => {
    layOutPageArea();
    const harness = await setup(theme);
    await openPage("localhost:5173");
    harness.bridge.fakePreview.setStill("data:image/jpeg;base64,AAAA");
    const page = screen.getByRole("region", { name: "Page" });
    expect(page.querySelector("img")).toBeNull();
    const dialog = document.createElement("div");
    dialog.setAttribute("data-test-portal", "");
    dialog.setAttribute("data-test-cover", "");
    await act(async () => {
      document.body.appendChild(dialog);
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    const still = page.querySelector("img");
    expect(still?.getAttribute("src")).toBe("data:image/jpeg;base64,AAAA");
    // Only a picture: nothing for VoiceOver to read, nothing to click.
    expect(still?.getAttribute("aria-hidden")).toBe("true");
    await act(async () => {
      dialog.remove();
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(page.querySelector("img")).toBeNull();
    expect(harness.bridge.fakePreview.bounds.get("s1")).toEqual(PAGE_RECT);
  });

  it("keeps each session's page its own (round 9)", async () => {
    const harness = await setup(theme);
    await openPage("localhost:5173");
    expect(screen.getByRole("textbox", { name: "Address" })).toHaveValue("http://localhost:5173/");
    harness.rendered.unmount();
    renderWithStore(<PreviewPane sessionId="s2" />, { theme, store: harness.store });
    await settle();
    // The other session in the same project has no page open yet.
    expect(screen.getByRole("textbox", { name: "Address" })).toHaveValue("");
    expect(screen.getByText("Nothing to preview yet")).toBeInTheDocument();
  });

  it("starts a worktree session's servers from the worktree (round 9)", async () => {
    const harness = await setup(
      theme,
      (fake) => fake.fakePreview.setServers(WORKTREE, [WEB]),
      "s2",
    );
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await settle();
    expect(harness.bridge.fakePreview.started).toEqual([
      { projectDir: PROJECT, folder: WORKTREE, name: "web" },
    ]);
  });

  it("sets the page's size, the switches and the site data from the ⋯ menu, by keyboard (round 9)", async () => {
    const harness = await setup(theme);
    await openPage("localhost:5173");
    const options = screen.getByRole("button", { name: "Preview options" });
    options.focus();
    fireEvent.keyDown(options, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Phone/ }));
    await settle();
    const size = screen.getByRole("button", {
      name: "Showing at phone size, 390 by 844. Back to the pane's size",
    });
    fireEvent.click(size);
    await settle();
    expect(screen.queryByRole("button", { name: /^Showing at/ })).toBeNull();

    fireEvent.keyDown(options, { key: "Enter" });
    const verify = await screen.findByRole("menuitemcheckbox", { name: /Auto-verify changes/ });
    expect(verify).toHaveAttribute("aria-checked", "true");
    fireEvent.click(verify);
    expect(harness.actions.setPreviewSettings).toHaveBeenCalledWith({ previewAutoVerify: false });

    fireEvent.keyDown(options, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Clear site data…" }));
    const confirm = await screen.findByRole("alertdialog", {
      name: "Clear this project's site data?",
    });
    expect(harness.bridge.fakePreview.cleared).toEqual([]);
    fireEvent.click(within(confirm).getByRole("button", { name: "Clear" }));
    await settle();
    expect(harness.bridge.fakePreview.cleared).toEqual([PROJECT]);
    expect(screen.getByText("Cleared this project's site data.")).toBeInTheDocument();
  });
});

describe("isPageCovered", () => {
  it("counts what the app draws outside its root, not tooltips", () => {
    const doc = document.implementation.createHTMLDocument("t");
    const root = doc.createElement("div");
    const page = doc.createElement("section");
    root.appendChild(page);
    doc.body.appendChild(root);
    const area = DOMRect.fromRect(PAGE_RECT);
    const rects = new Map<Element, DOMRect>();
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      return rects.get(this) ?? DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
    });
    rects.set(root, DOMRect.fromRect({ x: 0, y: 0, width: 1400, height: 900 }));
    expect(isPageCovered(area, page)).toBe(false);

    const tooltip = doc.createElement("div");
    const tip = doc.createElement("div");
    tip.setAttribute("role", "tooltip");
    tooltip.appendChild(tip);
    doc.body.appendChild(tooltip);
    rects.set(tip, DOMRect.fromRect({ x: 710, y: 130, width: 80, height: 20 }));
    expect(isPageCovered(area, page)).toBe(false);

    const menu = doc.createElement("div");
    const content = doc.createElement("div");
    menu.appendChild(content);
    doc.body.appendChild(menu);
    rects.set(content, DOMRect.fromRect({ x: 600, y: 100, width: 200, height: 300 }));
    expect(isPageCovered(area, page)).toBe(true);
    rects.set(content, DOMRect.fromRect({ x: 100, y: 100, width: 200, height: 300 }));
    expect(isPageCovered(area, page)).toBe(false);
  });
});
