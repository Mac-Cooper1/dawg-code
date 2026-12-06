/**
 * Keybindings in main: what each binding does in the app, dawg's file over Claude Code's, every
 * window told when either file changes, and `/keybindings` making dawg's file and never
 * touching Claude Code's. A temporary home; the watcher is a fake the test fires.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../shared/bridge.ts";
import type { KeybindingsState } from "../shared/keybindings.ts";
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
