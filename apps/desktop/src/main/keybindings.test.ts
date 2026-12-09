/**
 * Keybindings in main: what each binding does in the app, dawg's file over Claude Code's, every
 * window told when either file changes, and `/keybindings` making dawg's file and never
 * touching Claude Code's. A temporary home; the watcher is a fake the test fires.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { APP_ACTION_COMMANDS, formatKeystroke, RESERVED_KEYSTROKES } from "@dawg/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../shared/bridge.ts";
import {
  APP_ACTIONS,
  type KeybindingsState,
  type KeybindingsWriteResult,
  keystrokeText,
  RESERVED_KEYS,
} from "../shared/keybindings.ts";
import {
  createKeybindingsInvokeHandlers,
  createKeybindingsService,
  KEYBINDINGS_SETTLE_MS,
  readKeybindingsState,
} from "./keybindings.ts";

let root: string;
let home: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "dawg-main-keybindings-")));
  home = join(root, "home");
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

async function put(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
}

const dawgFile = () => join(home, ".dawg", "keybindings.json");
const claudeFile = () => join(home, ".claude", "keybindings.json");

describe("the state the window gets", () => {
  it("says what each binding does in the app, dawg's file winning key by key", async () => {
    await put(claudeFile(), {
      bindings: [
        {
          context: "Chat",
          bindings: { "ctrl+e": "chat:externalEditor", "ctrl+g": "command:compact" },
        },
        { context: "Global", bindings: { "ctrl+t": "app:toggleTodos" } },
      ],
    });
    await put(dawgFile(), {
      bindings: [
        { context: "Global", bindings: { "cmd+j": "dawg:palette.toggle", "ctrl+t": null } },
        { context: "Select", bindings: { "ctrl+q": "select:cancel" } },
      ],
    });
    const state = await readKeybindingsState(home);
    expect(state.files.map((file) => [file.origin, file.status])).toEqual([
      ["dawg", "loaded"],
      ["claude", "loaded"],
    ]);
    expect(state.bindings.map((b) => [b.context, b.keys, b.origin, b.target, b.reason])).toEqual([
      ["Global", "cmd+j", "dawg", { kind: "action", id: "palette.toggle" }, null],
      ["Global", "ctrl+t", "dawg", { kind: "unbind" }, null],
      ["Select", "ctrl+q", "dawg", null, "The app has no Select context."],
      ["Chat", "ctrl+e", "claude", null, "The app has no chat:externalEditor."],
      ["Chat", "ctrl+g", "claude", { kind: "command", name: "compact" }, null],
    ]);
    expect(state.bindings[0]?.chord).toEqual([
      { key: "j", ctrl: false, alt: false, shift: false, cmd: true },
    ]);
    expect(state.overridden.map((b) => [b.keys, b.action, b.target])).toEqual([
      ["ctrl+t", "app:toggleTodos", { kind: "action", id: "pane.tasks" }],
    ]);
  });

  it("reports a file that does not parse, and missing files as missing", async () => {
    await put(dawgFile(), "{");
    const state = await readKeybindingsState(home);
    expect(state.files.map((file) => file.status)).toEqual(["invalid", "missing"]);
    expect(state.problems).toHaveLength(1);
    expect(state.problems[0]).toMatchObject({ path: dawgFile(), origin: "dawg", keys: null });
    expect(state.bindings).toEqual([]);
  });
});

describe("watching the files", () => {
  it("tells listeners when either file changes, once per settled change", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fires = new Map<string, () => void>();
    const service = createKeybindingsService({
      homeDir: home,
      openFile: async () => {},
      watch: (path, onChange) => {
        fires.set(path, onChange);
        return () => fires.delete(path);
      },
    });
    const seen: KeybindingsState[] = [];
    service.onChanged((state) => seen.push(state));
    service.start();
    expect([...fires.keys()]).toEqual([dawgFile(), claudeFile()]);
    expect((await service.get()).bindings).toEqual([]);

    await put(claudeFile(), {
      bindings: [{ context: "Chat", bindings: { "ctrl+g": "command:compact" } }],
    });
    fires.get(claudeFile())?.();
    fires.get(claudeFile())?.();
    await vi.advanceTimersByTimeAsync(KEYBINDINGS_SETTLE_MS + 10);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]?.bindings.map((b) => b.keys)).toEqual(["ctrl+g"]);

    // A change that changes nothing is not sent.
    fires.get(dawgFile())?.();
    await vi.advanceTimersByTimeAsync(KEYBINDINGS_SETTLE_MS + 10);
    expect(seen).toHaveLength(1);

    service.close();
    expect(fires.size).toBe(0);
  });
});

describe("opening dawg's file", () => {
  it("makes it from the template once, opens it, and leaves Claude Code's alone", async () => {
    await put(claudeFile(), { bindings: [] });
    const opened: string[] = [];
    const service = createKeybindingsService({
      homeDir: home,
      openFile: async (path) => {
        opened.push(path);
      },
      watch: () => () => {},
    });
    const handlers = createKeybindingsInvokeHandlers<null>(service);
    const first = await handlers[IPC.keybindingsOpen]?.(null, []);
    expect(first).toEqual({ path: dawgFile(), created: true });
    expect(JSON.parse(await readFile(dawgFile(), "utf8"))).toHaveProperty("bindings");
    const again = await handlers[IPC.keybindingsOpen]?.(null, []);
    expect(again).toEqual({ path: dawgFile(), created: false });
    expect(opened).toEqual([dawgFile(), dawgFile()]);
    expect(await readFile(claudeFile(), "utf8")).toBe('{"bindings":[]}');
    const state = (await handlers[IPC.keybindingsGet]?.(null, [])) as KeybindingsState;
    expect(state.files[0]).toMatchObject({ origin: "dawg", status: "loaded" });
    service.close();
  });
});

describe("changing dawg's file from Settings (round 8)", () => {
  function setup() {
    const seen: KeybindingsState[] = [];
    const service = createKeybindingsService({
      homeDir: home,
      openFile: async () => {},
      watch: () => () => {},
    });
    service.onChanged((state) => seen.push(state));
    const handlers = createKeybindingsInvokeHandlers<null>(service);
    const write = async (input: unknown) =>
      (await handlers[IPC.keybindingsWrite]?.(null, [input])) as KeybindingsWriteResult;
    return { service, seen, write };
  }

  it("writes dawg's file only, tells every window, and leaves Claude Code's alone", async () => {
    await put(claudeFile(), {
      bindings: [{ context: "Global", bindings: { "ctrl+t": "app:toggleTodos" } }],
    });
    const before = await readFile(claudeFile(), "utf8");
    const { service, seen, write } = setup();
    const result = await write({
      edits: [
        { context: "Global", keys: "cmd+j", action: "dawg:palette.toggle" },
        { context: "Global", keys: "ctrl+t", action: null },
      ],
    });
    expect(result.saved).toBe(true);
    expect(result.message).toBeNull();
    expect(JSON.parse(await readFile(dawgFile(), "utf8")).bindings).toEqual([
      { context: "Global", bindings: { "cmd+j": "dawg:palette.toggle", "ctrl+t": null } },
    ]);
    expect(await readFile(claudeFile(), "utf8")).toBe(before);
    expect(result.state.bindings.map((b) => [b.keys, b.origin, b.target])).toEqual([
      ["cmd+j", "dawg", { kind: "action", id: "palette.toggle" }],
      ["ctrl+t", "dawg", { kind: "unbind" }],
    ]);
    expect(result.state.overridden.map((b) => b.keys)).toEqual(["ctrl+t"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(result.state);
    service.close();
  });

  it("says why it refused, and writes nothing", async () => {
    await put(dawgFile(), "{ not json");
    const { service, seen, write } = setup();
    const state = await service.get();
    expect(state.files[0]?.writeProblem).toMatch(/not valid JSON/);
    const result = await write({
      edits: [{ context: "Global", keys: "cmd+j", action: "dawg:palette.toggle" }],
    });
    expect(result).toMatchObject({
      saved: false,
      message: expect.stringMatching(/not valid JSON/),
    });
    expect(await readFile(dawgFile(), "utf8")).toBe("{ not json");
    expect(seen).toEqual([]);
    service.close();
  });

  it("refuses a dawg file that is a link to Claude Code's", async () => {
    await put(claudeFile(), { bindings: [] });
    await mkdir(dirname(dawgFile()), { recursive: true });
    await symlink(claudeFile(), dawgFile());
    const { service, write } = setup();
    const result = await write({
      edits: [{ context: "Global", keys: "cmd+j", action: "dawg:palette.toggle" }],
    });
    expect(result.saved).toBe(false);
    expect(await readFile(claudeFile(), "utf8")).toBe('{"bindings":[]}');
    service.close();
  });

  it("checks what the window sends before anything is read", async () => {
    const { service, write } = setup();
    const bad = [
      undefined,
      { edits: [] },
      { edits: [{ context: "Select", keys: "ctrl+q", action: "select:cancel" }] },
      { edits: [{ context: "Global", keys: "cmd+j", action: "chat:submit" }] },
      { edits: [{ context: "Global", keys: "cmd+j\nx", action: "dawg:palette.toggle" }] },
      { edits: [{ context: "Global", keys: "cmd+j", action: "dawg:palette.toggle", extra: 1 }] },
      { edits: [{ context: "Global", keys: "cmd+j", remove: false }] },
      {
        edits: Array.from({ length: 65 }, () => ({
          context: "Global",
          keys: "cmd+j",
          remove: true,
        })),
      },
    ];
    for (const input of bad) await expect(write(input)).rejects.toThrow();
    await expect(stat(dawgFile())).rejects.toThrow();
    service.close();
  });
});

describe("the keybindings IPC", () => {
  it("has a handler for every invoke channel", () => {
    const handlers = createKeybindingsInvokeHandlers<null>({
      get: async () => {
        throw new Error("unused");
      },
      open: async () => {
        throw new Error("unused");
      },
      write: async () => {
        throw new Error("unused");
      },
    });
    const channels = Object.entries(IPC)
      .filter(([name]) => name.startsWith("keybindings") && !name.endsWith("Changed"))
      .map(([, channel]) => channel);
    expect(channels).toContain(IPC.keybindingsWrite);
    for (const channel of channels) expect(handlers[channel]).toBeTypeOf("function");
  });
});

describe("the window's copies of @dawg/compat's tables", () => {
  it("match them", () => {
    expect(APP_ACTIONS).toEqual(APP_ACTION_COMMANDS);
    expect(RESERVED_KEYS).toEqual(RESERVED_KEYSTROKES);
    const stroke = { key: "k", ctrl: true, alt: true, shift: true, cmd: true };
    expect(keystrokeText(stroke)).toBe(formatKeystroke(stroke));
  });
});
