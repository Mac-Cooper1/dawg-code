/** Main checks every preview call again, and a page is always the asking window's own. */
import type { WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { IPC } from "../../shared/bridge.ts";
import { createPreviewInvokeHandlers, createPreviewSendHandlers } from "./ipc.ts";
import type { OfferService } from "./offers.ts";
import type { ServerService } from "./servers.ts";
import type { PreviewViews } from "./views.ts";

const PROJECT = "/Users/me/code/app";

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
  const logged: string[] = [];
  const invoke = createPreviewInvokeHandlers({ views, offers, servers });
  const send = createPreviewSendHandlers({ views, offers, servers }, (line) => logged.push(line));
  return { views, offers, servers, invoke, send, logged };
}

const windowA = { id: 1 } as unknown as WebContents;

describe("preview IPC", () => {
  it("passes valid calls on with the asking window", async () => {
    const { views, servers, invoke } = setup();
    await invoke[IPC.previewNavigate]?.(windowA, [
      { projectDir: PROJECT, url: "http://localhost:5173/" },
    ]);
    expect(views.navigate).toHaveBeenCalledWith(windowA, PROJECT, "http://localhost:5173/");
    await invoke[IPC.previewShowDevtools]?.(windowA, [PROJECT]);
    expect(views.showDevtools).toHaveBeenCalledWith(windowA, PROJECT);
    await invoke[IPC.previewStopServer]?.(windowA, [{ projectDir: PROJECT, name: "web" }]);
    expect(servers.stop).toHaveBeenCalledWith({ projectDir: PROJECT, name: "web" });
  });

  it("refuses what a page could not have sent", async () => {
    const { views, servers, invoke } = setup();
    await expect(invoke[IPC.previewState]?.(windowA, ["../etc"])).rejects.toThrow(
      /^Invalid project/,
    );
    await expect(
      invoke[IPC.previewNavigate]?.(windowA, [{ projectDir: PROJECT, url: "x".repeat(9000) }]),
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
      { projectDir: PROJECT, rect: { x: 0, y: 0, width: 10, height: 10 } },
    ]);
    expect(views.setBounds).toHaveBeenCalledWith(windowA, PROJECT, {
      x: 0,
      y: 0,
      width: 10,
      height: 10,
    });
    send[IPC.previewSetBounds]?.(windowA, [{ projectDir: PROJECT, rect: "everywhere" }]);
    send[IPC.previewReport]?.(windowA, [{ sessionId: "s1", taskId: "t1", label: "x", url: 5 }]);
    expect(offers.report).not.toHaveBeenCalled();
    expect(logged).toHaveLength(2);
    expect(logged[0]).toMatch(/^Dropped "dawg:preview:set-bounds": Invalid bounds/);
  });
});
