import { describe, expect, test } from "vitest";
import {
  buildLaunchArgs,
  LaunchArgsError,
  type LaunchInput,
  twoSlotLayout,
  UTILITY_CONTEXT_RESERVE,
} from "./args.ts";

const base: LaunchInput = {
  model: { path: "/models/qwen.gguf" },
  contextSize: 131072,
  slots: 3,
  port: 41234,
  settings: { cacheRamMiB: 8192, ctxCheckpoints: 32, checkpointMinStep: 4096 },
  paths: {
    apiKeyFile: "/tmp/k/api-key",
    slotSaveDir: "/home/u/.dawg/runtime/slots",
    logFile: "/home/u/.dawg/logs/llama-server.log",
  },
};

describe("buildLaunchArgs", () => {
  test("emits the spec's flags in order, loopback only, key by file", () => {
    expect(buildLaunchArgs(base)).toEqual([
      "-m",
      "/models/qwen.gguf",
      "--host",
      "127.0.0.1",
      "--port",
      "41234",
      "--api-key-file",
      "/tmp/k/api-key",
      "-c",
      "131072",
      "-np",
      "3",
      "-ngl",
      "all",
      "--no-ui",
      "--slot-save-path",
      "/home/u/.dawg/runtime/slots",
      "--cache-ram",
      "8192",
      "--ctx-checkpoints",
      "32",
      "--checkpoint-min-step",
      "4096",
      "--log-file",
      "/home/u/.dawg/logs/llama-server.log",
      "--no-cache-idle-slots",
      "--offline",
    ]);
  });

  test("never puts a key on the command line", () => {
    const args = buildLaunchArgs(base);
    expect(args).not.toContain("--api-key");
    expect(args).toContain("--api-key-file");
  });

  test("adds the projector, reasoning and slot options from settings", () => {
    const args = buildLaunchArgs({
      ...base,
      model: { path: "/m.gguf", projectorPath: "/mmproj.gguf" },
      settings: {
        ...base.settings,
        reasoning: {
          mode: "on",
          format: "deepseek",
          budget: 4096,
          effort: "high",
          preserve: false,
        },
        kvUnified: true,
        kvUnifiedPerSlot: 65536,
        idleUnloadSeconds: 900,
        timeoutSeconds: 1200,
        alias: "qwen3.8-27b-q8",
        offline: false,
        extraArgs: ["--chat-template-file", "/t.jinja"],
      },
    });
    const tail = args.slice(args.indexOf("--log-file") + 2);
    expect(tail).toEqual([
      "--mmproj",
      "/mmproj.gguf",
      "--reasoning",
      "on",
      "--reasoning-format",
      "deepseek",
      "--reasoning-budget",
      "4096",
      "--reasoning-effort",
      "high",
      "--no-reasoning-preserve",
      "--kv-unified",
      "--kv-unified-per-slot",
      "65536",
      "--no-cache-idle-slots",
      "--sleep-idle-seconds",
      "900",
      "--timeout",
      "1200",
      "--alias",
      "qwen3.8-27b-q8",
      "--chat-template-file",
      "/t.jinja",
    ]);
  });

  test("idle slots keep their cache wherever there is more than one slot", () => {
    for (const slots of [2, 3]) {
      expect(buildLaunchArgs({ ...base, slots })).toContain("--no-cache-idle-slots");
    }
    // One slot has no other to lose its cache to.
    expect(buildLaunchArgs({ ...base, slots: 1 })).not.toContain("--no-cache-idle-slots");
  });

  test("idle unload is off unless configured", () => {
    expect(buildLaunchArgs(base)).not.toContain("--sleep-idle-seconds");
  });

  test.each([
    ["contextSize", { contextSize: 0 }],
    ["slots", { slots: 1.5 }],
    ["port", { port: 70000 }],
    ["cacheRamMiB", { settings: { ...base.settings, cacheRamMiB: -2 } }],
    ["reasoning.effort", { settings: { ...base.settings, reasoning: { effort: "high --x" } } }],
  ] as const)("rejects an invalid %s", (_name, override) => {
    expect(() => buildLaunchArgs({ ...base, ...override } as LaunchInput)).toThrow(LaunchArgsError);
  });

  test.each(["--host", "--port", "--api-key", "--webui", "--props", "--tools", "--cors-origins"])(
    "refuses %s as an extra argument",
    (flag) => {
      expect(() =>
        buildLaunchArgs({ ...base, settings: { ...base.settings, extraArgs: [flag, "x"] } }),
      ).toThrow(/managed by the supervisor/);
      expect(() =>
        buildLaunchArgs({ ...base, settings: { ...base.settings, extraArgs: [`${flag}=x`] } }),
      ).toThrow(/managed by the supervisor/);
    },
  );
});

describe("twoSlotLayout", () => {
  test("shares one unified cache: the window plus a reserve for side requests", () => {
    expect(twoSlotLayout(204_800)).toEqual({
      contextSize: 204_800 + UTILITY_CONTEXT_RESERVE,
      slots: 2,
      settings: { kvUnified: true, kvUnifiedPerSlot: 204_800 },
      slotIds: { conversation: [0], utility: [1] },
    });
    expect(UTILITY_CONTEXT_RESERVE).toBe(8192);
    expect(twoSlotLayout(4096, 1024).contextSize).toBe(5120);
  });

  test("becomes the flags b12359 was checked with", () => {
    const layout = twoSlotLayout(4096, 1024);
    const args = buildLaunchArgs({
      ...base,
      contextSize: layout.contextSize,
      slots: layout.slots,
      settings: { ...base.settings, ...layout.settings },
    });
    const at = (flag: string) => args[args.indexOf(flag) + 1];
    expect(at("-c")).toBe("5120");
    expect(at("-np")).toBe("2");
    expect(args).toContain("--kv-unified");
    expect(at("--kv-unified-per-slot")).toBe("4096");
  });

  test("rejects a window or reserve that is not a positive integer", () => {
    expect(() => twoSlotLayout(0)).toThrow(LaunchArgsError);
    expect(() => twoSlotLayout(4096.5)).toThrow(LaunchArgsError);
    expect(() => twoSlotLayout(4096, -1)).toThrow(LaunchArgsError);
  });
});
