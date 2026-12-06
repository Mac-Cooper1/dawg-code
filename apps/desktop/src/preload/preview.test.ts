/** The preload's `preview` calls: validated before they reach IPC, sent on their own channels. */
import { describe, expect, it } from "vitest";
import { IPC, type PlatformInfo } from "../shared/bridge.ts";
import { createPreloadApi, type IpcRendererLike } from "./api.ts";

const platform: PlatformInfo = {
  os: "darwin",
  arch: "arm64",
  homeDir: "/Users/me",
  appVersion: "0.0.0",
  isDev: false,
  engine: "mock",
};

function fakeIpc() {
  const invoked: { channel: string; args: unknown[] }[] = [];
  const sent: { channel: string; args: unknown[] }[] = [];
  const ipc: IpcRendererLike = {
    invoke: async (channel, ...args) => {
      invoked.push({ channel, args });
      return null;
    },
    send: (channel, ...args) => sent.push({ channel, args }),
    on: () => {},
    removeListener: () => {},
  };
  return { ipc, invoked, sent };
}

const PROJECT = "/Users/me/code/app";

describe("preload preview API", () => {
  it("refuses bad input before it is sent", async () => {
    const { ipc, invoked, sent } = fakeIpc();
    const api = createPreloadApi(ipc, platform);
    await expect(api.preview.state("relative/path")).rejects.toThrow(/^Invalid project/);
    await expect(api.preview.navigate({ projectDir: PROJECT, url: "" })).rejects.toThrow(
      /^Invalid address/,
    );
    await expect(
      // @ts-expect-error: unknown key
      api.preview.startServer({ projectDir: PROJECT, name: "web", command: "rm -rf /" }),
    ).rejects.toThrow(/^Invalid server/);
    await expect(api.preview.dismissOffer("")).rejects.toThrow(/^Invalid offer/);
    expect(() => api.preview.setBounds(PROJECT, { x: 0, y: 0, width: -5, height: 10 })).toThrow(
      /^Invalid bounds/,
    );
    expect(() =>
      api.preview.setBounds(PROJECT, { x: Number.NaN, y: 0, width: 5, height: 10 }),
    ).toThrow(/^Invalid bounds/);
    expect(() =>
      api.preview.report({ sessionId: "s1", taskId: "t1", label: "x", url: "" }),
    ).toThrow(/^Invalid server/);
    expect(invoked).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("sends each call on its channel", async () => {
    const { ipc, invoked, sent } = fakeIpc();
    const api = createPreloadApi(ipc, platform);
    await api.preview.navigate({ projectDir: PROJECT, url: "http://localhost:5173/" });
    await api.preview.reload(PROJECT);
    await api.preview.startServer({ projectDir: PROJECT, name: "web", anotherPort: true });
    api.preview.setBounds(PROJECT, { x: 1.5, y: 2, width: 300, height: 400 });
    api.preview.setBounds(PROJECT, null);
    api.preview.taskEnded({ sessionId: "s1", taskId: "t1" });
    expect(invoked).toEqual([
      {
        channel: IPC.previewNavigate,
        args: [{ projectDir: PROJECT, url: "http://localhost:5173/" }],
      },
      { channel: IPC.previewReload, args: [PROJECT] },
      {
        channel: IPC.previewStartServer,
        args: [{ projectDir: PROJECT, name: "web", anotherPort: true }],
      },
    ]);
    expect(sent).toEqual([
      {
        channel: IPC.previewSetBounds,
        args: [{ projectDir: PROJECT, rect: { x: 1.5, y: 2, width: 300, height: 400 } }],
      },
      { channel: IPC.previewSetBounds, args: [{ projectDir: PROJECT, rect: null }] },
      { channel: IPC.previewTaskEnded, args: [{ sessionId: "s1", taskId: "t1" }] },
    ]);
  });
});
