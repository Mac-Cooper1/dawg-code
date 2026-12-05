/** Export diagnostics' IPC: validated input, main's own save panel, and Finder for saved zips only. */
import { describe, expect, it } from "vitest";
import { IPC } from "../../shared/bridge.ts";
import type { DiagnosticsPreview, DiagnosticsRequest } from "../../shared/diagnostics.ts";
import type { DiagnosticsService } from "./export.ts";
import { createDiagnosticsInvokeHandlers } from "./ipc.ts";

const PREVIEW: DiagnosticsPreview = {
  sections: [],
  transcript: null,
  crashReports: null,
  suggestedName: "dawg-code-diagnostics-2026-12-05-1042.zip",
};

function harness(choice: string | null = "/Users/me/Desktop/report") {
  const previews: DiagnosticsRequest[] = [];
  const saves: { request: unknown; destination: string }[] = [];
  const asked: { sender: string; name: string }[] = [];
  const revealed: string[] = [];
  const saved = new Set<string>();
  const service: DiagnosticsService = {
    preview: async (request) => {
      previews.push(request);
      return PREVIEW;
    },
    suggestedName: () => PREVIEW.suggestedName,
    save: async (request, destination) => {
      saves.push({ request, destination });
      saved.add(destination);
      return { saved: true, path: destination, bytes: 10, files: 7 };
    },
    canReveal: (file) => saved.has(file),
  };
  const handlers = createDiagnosticsInvokeHandlers<string>({
    service,
    chooseDestination: async (sender, name) => {
      asked.push({ sender, name });
      return choice;
    },
    reveal: (file) => revealed.push(file),
  });
  const call = (channel: string, ...args: unknown[]) => {
    const handler = handlers[channel];
    if (!handler) throw new Error(`no handler for ${channel}`);
    return handler("window-1", args);
  };
  return { call, previews, saves, asked, revealed };
}

describe("diagnostics IPC", () => {
  it("has a handler for every diagnostics channel", () => {
    const { call } = harness();
    const channels = Object.entries(IPC)
      .filter(([name]) => name.startsWith("diagnostics"))
      .map(([, channel]) => channel);
    expect(channels).toHaveLength(3);
    for (const channel of channels) expect(() => call(channel).catch(() => {})).not.toThrow();
  });

  it("validates what a window asks for", async () => {
    const { call, previews, saves } = harness();
    await expect(
      call(IPC.diagnosticsPreview, { projectDir: "relative", sessionId: null }),
    ).rejects.toThrow(/Invalid diagnostics request/);
    await expect(
      call(IPC.diagnosticsPreview, { projectDir: null, sessionId: "../../etc" }),
    ).rejects.toThrow(/Invalid diagnostics request/);
    await expect(
      call(IPC.diagnosticsSave, { projectDir: null, sessionId: null, includeTranscript: "yes" }),
    ).rejects.toThrow(/Invalid diagnostics request/);
    await expect(
      call(IPC.diagnosticsSave, { projectDir: null, sessionId: null, includeCrashReports: 1 }),
    ).rejects.toThrow(/Invalid diagnostics request/);
    await expect(
      call(IPC.diagnosticsSave, { projectDir: null, sessionId: null, destination: "/tmp/x.zip" }),
    ).rejects.toThrow(/Invalid diagnostics request/);
    expect(previews).toEqual([]);
    expect(saves).toEqual([]);
    expect(
      await call(IPC.diagnosticsPreview, { projectDir: "/Users/me/tally", sessionId: "s1" }),
    ).toEqual(PREVIEW);
  });

  it("asks where to save with main's panel, adds .zip, and leaves the transcript out by default", async () => {
    const { call, saves, asked } = harness();
    const result = await call(IPC.diagnosticsSave, {
      projectDir: "/Users/me/tally",
      sessionId: "s1",
    });
    expect(asked).toEqual([{ sender: "window-1", name: PREVIEW.suggestedName }]);
    expect(saves).toEqual([
      {
        request: {
          projectDir: "/Users/me/tally",
          sessionId: "s1",
          includeTranscript: false,
          includeCrashReports: false,
        },
        destination: "/Users/me/Desktop/report.zip",
      },
    ]);
    expect(result).toEqual({
      saved: true,
      path: "/Users/me/Desktop/report.zip",
      bytes: 10,
      files: 7,
    });
  });

  it("passes on the boxes the person ticked", async () => {
    const { call, saves } = harness();
    const ticked = {
      projectDir: null,
      sessionId: null,
      includeTranscript: true,
      includeCrashReports: true,
    };
    await call(IPC.diagnosticsSave, ticked);
    expect(saves.map((save) => save.request)).toEqual([ticked]);
  });

  it("saves nothing when the panel is cancelled", async () => {
    const { call, saves } = harness(null);
    expect(await call(IPC.diagnosticsSave, { projectDir: null, sessionId: null })).toEqual({
      saved: false,
    });
    expect(saves).toEqual([]);
  });

  it("shows in Finder only a zip it saved", async () => {
    const { call, revealed } = harness();
    await expect(call(IPC.diagnosticsReveal, "/Users/me/.ssh/id_rsa")).rejects.toThrow(
      "Only a diagnostics zip saved just now can be shown in Finder.",
    );
    await expect(call(IPC.diagnosticsReveal, "relative.zip")).rejects.toThrow(/Invalid file/);
    await call(IPC.diagnosticsSave, { projectDir: null, sessionId: null });
    await call(IPC.diagnosticsReveal, "/Users/me/Desktop/report.zip");
    expect(revealed).toEqual(["/Users/me/Desktop/report.zip"]);
  });
});
