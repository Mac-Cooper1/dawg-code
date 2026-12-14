/** Main checks every preview call again, and a page is always the asking window's own. */
import type { WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { IPC } from "../../shared/bridge.ts";
import type { PreviewAgent } from "./agent.ts";
import { createPreviewInvokeHandlers, createPreviewSendHandlers } from "./ipc.ts";
import type { OfferService } from "./offers.ts";
import type { ServerService } from "./servers.ts";
import type { PreviewViews } from "./views.ts";

const PROJECT = "/Users/me/code/app";
const PAGE = { sessionId: "s1", projectDir: PROJECT };

function setup() {
  const views = {
    state: vi.fn(() => ({ projectDir: PROJECT })),
    setBounds: vi.fn(),
    navigate: vi.fn(() => ({ projectDir: PROJECT })),
    reload: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    showDevtools: vi.fn(),
    dismissNotice: vi.fn(),
    console: vi.fn(() => []),
    clearConsole: vi.fn(),
    still: vi.fn(async () => null),
    clearData: vi.fn(async () => {}),
    setSize: vi.fn(() => ({ projectDir: PROJECT })),
    act: vi.fn(),
    isPreview: vi.fn(() => false),
    dispose: vi.fn(),
  } as unknown as PreviewViews;
  const offers = {
    list: vi.fn(() => []),
    report: vi.fn(),
    taskEnded: vi.fn(),
    dismiss: vi.fn(),
  } as unknown as OfferService;
  const servers = {
    list: vi.fn(async () => ({ projectDir: PROJECT, servers: [], problems: [] })),
    start: vi.fn(async () => ({ ok: true, url: "http://localhost:3000/" })),
    stop: vi.fn(async () => {}),
  } as unknown as ServerService;
  const agent = {
    act: vi.fn(async () => ({
      ok: true,
      note: "done",
      content: null,
      image: null,
      page: null,
      cursor: null,
    })),
  } satisfies PreviewAgent;
  const logged: string[] = [];
  const services = { views, offers, servers, agent };
  const invoke = createPreviewInvokeHandlers(services);
  const send = createPreviewSendHandlers(services, (line) => logged.push(line));
  return { views, offers, servers, agent, invoke, send, logged };
}

const windowA = { id: 1 } as unknown as WebContents;

describe("preview IPC", () => {
  it("passes valid calls on with the asking window", async () => {
    const { views, servers, invoke } = setup();
    await invoke[IPC.previewNavigate]?.(windowA, [{ page: PAGE, url: "http://localhost:5173/" }]);
    expect(views.navigate).toHaveBeenCalledWith(windowA, PAGE, "http://localhost:5173/");
    await invoke[IPC.previewShowDevtools]?.(windowA, [PAGE]);
    expect(views.showDevtools).toHaveBeenCalledWith(windowA, PAGE);
    await invoke[IPC.previewStopServer]?.(windowA, [{ projectDir: PROJECT, name: "web" }]);
    expect(servers.stop).toHaveBeenCalledWith({ projectDir: PROJECT, name: "web" });
    await invoke[IPC.previewSetSize]?.(windowA, [{ page: PAGE, size: "phone" }]);
    expect(views.setSize).toHaveBeenCalledWith(windowA, PAGE, "phone");
    await invoke[IPC.previewClearData]?.(windowA, [PAGE]);
    expect(views.clearData).toHaveBeenCalledWith(windowA, PAGE);
    await invoke[IPC.previewServers]?.(windowA, [
      { projectDir: PROJECT, folder: "/Users/me/code/app-wt" },
    ]);
    expect(servers.list).toHaveBeenCalledWith(PROJECT, "/Users/me/code/app-wt");
  });

  it("passes the agent's request on for the asking window only, checked", async () => {
    const { agent, invoke } = setup();
    const input = { page: PAGE, folder: PROJECT, action: { kind: "click", ref: "e3" } };
    await expect(invoke[IPC.previewAct]?.(windowA, [input])).resolves.toMatchObject({ ok: true });
    expect(agent.act).toHaveBeenCalledWith(windowA, input);
    // A reference the page script never makes, a size it has not, a page with no session.
    for (const bad of [
      { ...input, action: { kind: "click", ref: "button.save" } },
      { ...input, action: { kind: "resize", size: "watch" } },
      { ...input, page: { projectDir: PROJECT } },
      { ...input, folder: "relative/path" },
    ]) {
      await expect(invoke[IPC.previewAct]?.(windowA, [bad])).rejects.toThrow(
        /^Invalid preview request/,
      );
    }
    expect(agent.act).toHaveBeenCalledTimes(1);
  });

  it("refuses what a page could not have sent", async () => {
    const { views, servers, invoke } = setup();
    await expect(
      invoke[IPC.previewState]?.(windowA, [{ sessionId: "s1", projectDir: "../etc" }]),
    ).rejects.toThrow(/^Invalid page/);
    await expect(
      invoke[IPC.previewNavigate]?.(windowA, [{ page: PAGE, url: "x".repeat(9000) }]),
    ).rejects.toThrow(/^Invalid address/);
    await expect(
      invoke[IPC.previewStartServer]?.(windowA, [{ projectDir: PROJECT, name: "web", cwd: "/" }]),
    ).rejects.toThrow(/^Invalid server/);
    expect(views.navigate).not.toHaveBeenCalled();
    expect(servers.start).not.toHaveBeenCalled();
  });

  it("drops bad one-way messages with a line in the log", () => {
    const { views, offers, send, logged } = setup();
    send[IPC.previewSetBounds]?.(windowA, [
      { page: PAGE, rect: { x: 0, y: 0, width: 10, height: 10 } },
    ]);
    expect(views.setBounds).toHaveBeenCalledWith(windowA, PAGE, {
      x: 0,
      y: 0,
      width: 10,
      height: 10,
    });
    send[IPC.previewSetBounds]?.(windowA, [{ page: PAGE, rect: "everywhere" }]);
    send[IPC.previewReport]?.(windowA, [{ sessionId: "s1", taskId: "t1", label: "x", url: 5 }]);
    expect(offers.report).not.toHaveBeenCalled();
    expect(logged).toHaveLength(2);
    expect(logged[0]).toMatch(/^Dropped "dawg:preview:set-bounds": Invalid bounds/);
  });
});
