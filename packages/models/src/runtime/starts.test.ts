import {
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  truncate,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { chatOnce } from "../endpoint/chat.ts";
import {
  type FakeModelSpec,
  type FakeRuntime,
  makeFakeRuntime,
  waitFor,
} from "./__fixtures__/fake.ts";
import {
  createStartStore,
  type StartRequest,
  type StartStore,
  type StartStoreOptions,
  savedStartsDir,
  savedStartsEnabled,
} from "./starts.ts";
import { RuntimeSupervisor } from "./supervisor.ts";

vi.setConfig({ testTimeout: 30_000 });

let fake: FakeRuntime;
let sup: RuntimeSupervisor;
let logs: string[];

beforeEach(async () => {
  fake = await makeFakeRuntime();
  logs = [];
});

afterEach(async () => {
  await sup?.stop();
  await fake.cleanup();
});

async function launch(spec: FakeModelSpec = {}): Promise<void> {
  const model = await fake.model("m", spec);
  sup = new RuntimeSupervisor({
    binary: fake.binary,
    model: { path: model.path },
    contextSize: 8192,
    slots: 2,
    settings: { cacheRamMiB: 256, ctxCheckpoints: 4, checkpointMinStep: 256 },
    paths: fake.paths,
    timing: { healthIntervalMs: 20, restartBaseDelayMs: 40 },
  });
  await sup.start();
}

/** A store of the test's own for the running launch, which knows of no slot in use. */
function store(options: Partial<StartStoreOptions> = {}): StartStore {
  const endpoint = sup.endpoint;
  if (endpoint === undefined) throw new Error("the runtime is not ready");
  return createStartStore({
    origin: endpoint.baseUrl.replace(/\/v1$/, ""),
    apiKey: endpoint.apiKey as string,
    totalSlots: 2,
    slotSaveDir: fake.paths.slotSaveDir,
    log: (line) => logs.push(line),
    ...options,
  });
}

const systemOf = (name: string) => ({
  role: "system" as const,
  content: `${name} is terse. `.repeat(40),
});

/** A request to `prepare`, whose read is the real thing; `reads` counts them. */
function starting(name: string, slot = 0, more: Partial<StartRequest> = {}) {
  const request = {
    slot,
    start: name,
    reads: 0,
    read: async () => {
      request.reads += 1;
      await sup.warm({ slot, messages: [systemOf(name)] });
    },
    ...more,
  };
  return request;
}

/** Sends a conversation request on a slot; how much of its prompt was there already. */
async function cachedFor(name: string, slot = 0): Promise<number> {
  const endpoint = sup.endpoint;
  if (endpoint === undefined) throw new Error("the runtime is not ready");
  const reply = await chatOnce(endpoint, {
    messages: [systemOf(name), { role: "user", content: `Hello from ${name}.` }],
    maxTokens: 2,
    extra: { id_slot: slot, cache_prompt: true },
  });
  return (reply.raw as { timings: { cache_n: number } }).timings.cache_n;
}

const files = () => readdir(fake.paths.slotSaveDir);
const pathOf = (name: string) => join(fake.paths.slotSaveDir, name);
const onlyFile = async () => {
  const [name, ...rest] = await files();
  expect(rest).toEqual([]);
  expect(name).toMatch(/^[0-9a-f]{64}\.bin$/);
  return pathOf(name as string);
};

/** A promise and what settles it. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

describe("the rule", () => {
  test("no file: the start is read alone, saved, and reused by the request", async () => {
    await launch();
    const states: (string | null)[] = [];
    const request = starting("Rex", 0, { onState: (state) => states.push(state) });
    expect(await store().prepare(request)).toBe("saved");
    expect(request.reads).toBe(1);
    expect(states).toEqual(["reading", null]);
    await onlyFile();
    expect(await cachedFor("Rex")).toBeGreaterThanOrEqual(systemOf("Rex").content.length);
  });

  test("a file and a slot nothing ran on: it is restored, in a new launch", async () => {
    await launch();
    const first = sup.startStore();
    expect(sup.startStore()).toBe(first);
    expect(await first.prepare(starting("Rex"))).toBe("saved");
    await cachedFor("Rex");

    await sup.stop();
    await sup.start();
    // A new launch, a new store: the slots are empty again.
    expect(sup.startStore()).not.toBe(first);
    const states: (string | null)[] = [];
    const request = starting("Rex", 0, { onState: (state) => states.push(state) });
    expect(await sup.startStore().prepare(request)).toBe("restored");
    expect(request.reads).toBe(0);
    expect(states).toEqual([]);
    expect(await cachedFor("Rex")).toBeGreaterThanOrEqual(systemOf("Rex").content.length);
    expect(await readFile(sup.logPath, "utf8")).toMatch(
      /launch 2: Restored a saved start: \d+ tokens/,
    );
  });

  test("a file, but the slot has carried a request: nothing is done", async () => {
    await launch();
    expect(await store().prepare(starting("Rex"))).toBe("saved");
    expect(await store().prepare(starting("Ada"))).toBe("saved");

    // Ada's conversation is on the slot of this launch when Rex's comes back.
    const later = store();
    expect(await later.prepare(starting("Ada"))).toBe("restored");
    await cachedFor("Ada");
    const request = starting("Rex");
    expect(await later.prepare(request)).toBe("none");
    expect(request.reads).toBe(0);
    expect(await cachedFor("Ada")).toBeGreaterThanOrEqual(systemOf("Ada").content.length);
    // The other slot is still empty.
    expect(await later.prepare(starting("Rex", 1))).toBe("restored");
  });

  test("a request with nothing to save, or sent another way, counts as one the slot carried", async () => {
    await launch();
    expect(await store().prepare(starting("Rex"))).toBe("saved");
    const short = store();
    expect(await short.prepare(starting("Rex", 0, { start: null }))).toBe("none");
    expect(await short.prepare(starting("Rex"))).toBe("none");
    const around = store();
    around.markUsed(0);
    expect(await around.prepare(starting("Rex"))).toBe("none");
  });

  test("a start is worked out once: later requests ask neither the server nor the disk", async () => {
    await launch();
    const fetchImpl = vi.fn(fetch);
    const s = store({ fetchImpl });
    expect(await s.prepare(starting("Rex"))).toBe("saved");
    // The file going away changes nothing: read again now, the start would cut off its conversation.
    const file = await onlyFile();
    await truncate(file, 3);
    const calls = fetchImpl.mock.calls.length;
    const request = starting("Rex");
    expect(await s.prepare(request)).toBe("none");
    expect(fetchImpl.mock.calls).toHaveLength(calls);
    expect(request.reads).toBe(0);
    expect((await stat(file)).size).toBe(3);
  });

  test("a server that does not say which model it runs gets no saved starts", async () => {
    await launch();
    const request = starting("Rex");
    const s = store({
      fetchImpl: async () =>
        Response.json({ default_generation_settings: { n_ctx: 1 }, total_slots: 2 }),
    });
    expect(await s.prepare(request)).toBe("none");
    expect(request.reads).toBe(0);
    expect(await files()).toEqual([]);
  });
});

describe("two sessions with one start", () => {
  test("the second waits for the first's read and save, then restores", async () => {
    await launch();
    const s = store();
    const held = gate();
    const first = starting("Rex", 0);
    const read = first.read;
    const states: (string | null)[] = [];
    const one = s.prepare({ ...first, read: () => held.opened.then(read) });
    const second = starting("Rex", 1, { onState: (state) => states.push(state) });
    const two = s.prepare(second);
    // It is told why it waits, too.
    await waitFor(() => states.length === 1, 10_000);
    expect(states).toEqual(["reading"]);
    held.open();
    expect(await one).toBe("saved");
    expect(await two).toBe("restored");
    expect(states).toEqual(["reading", null]);
    expect(second.reads).toBe(0);
    await onlyFile();
  });

  test("the second reads it when the first was stopped, and may stop waiting itself", async () => {
    await launch();
    const s = store();
    const stopFirst = new AbortController();
    const stopSecond = new AbortController();
    const begun = gate();
    const one = s.prepare({
      slot: 0,
      start: "Rex",
      signal: stopFirst.signal,
      read: () => {
        begun.open();
        return new Promise((_, reject) => {
          stopFirst.signal.addEventListener("abort", () => reject(new Error("stopped")));
        });
      },
    });
    await begun.opened;
    const second = s.prepare(starting("Rex", 1, { signal: stopSecond.signal }));
    const third = starting("Rex", 1);
    const three = s.prepare(third);
    stopSecond.abort();
    expect(await second).toBe("none");
    stopFirst.abort();
    expect(await one).toBe("none");
    expect(await three).toBe("saved");
    expect(third.reads).toBe(1);
    // Being stopped is no failure.
    expect(logs.filter((line) => line.includes("not saved"))).toEqual([]);
  });
});

describe("when something goes wrong", () => {
  test("an abort during the read saves nothing, and the start is read the next time", async () => {
    await launch();
    const s = store();
    const stop = new AbortController();
    const states: (string | null)[] = [];
    const stopped = s.prepare({
      slot: 0,
      start: "Rex",
      signal: stop.signal,
      onState: (state) => states.push(state),
      // The read ended well, but too late.
      read: async () => stop.abort(),
    });
    expect(await stopped).toBe("none");
    expect(states).toEqual(["reading", null]);
    expect(await files()).toEqual([]);
    expect(await s.prepare(starting("Rex"))).toBe("saved");
  });

  test("a read that fails is logged once and not tried again", async () => {
    await launch();
    const s = store();
    const failing = starting("Rex", 0, { read: () => Promise.reject(new Error("no such luck")) });
    expect(await s.prepare(failing)).toBe("none");
    expect(await s.prepare(failing)).toBe("none");
    expect(logs).toEqual(["A conversation's start was not saved: no such luck"]);
    // Another start is.
    expect(await s.prepare(starting("Ada"))).toBe("saved");
  });

  test("a save that fails leaves no file behind, and no other start is tried", async () => {
    await launch({ failSaves: true });
    const s = store();
    expect(await s.prepare(starting("Rex"))).toBe("none");
    expect(await files()).toEqual([]);
    expect(logs).toEqual([
      "A conversation's start was not saved: saving it failed: saving slot 0 failed: Unable to save slot",
    ]);
    const other = starting("Ada");
    expect(await s.prepare(other)).toBe("none");
    expect(other.reads).toBe(0);
    // The request itself still has what was read.
    expect(await cachedFor("Rex")).toBeGreaterThanOrEqual(systemOf("Rex").content.length);
  });

  test("a file the server refuses is deleted, and the start is read and saved again", async () => {
    await launch();
    expect(await store().prepare(starting("Rex"))).toBe("saved");
    const file = await onlyFile();
    const good = await readFile(file, "utf8");
    await writeFile(file, "not a slot file");
    const request = starting("Rex");
    expect(await store().prepare(request)).toBe("saved");
    expect(request.reads).toBe(1);
    expect(await readFile(await onlyFile(), "utf8")).toBe(good);
    expect(logs.join("\n")).toContain("could not be restored, so it is deleted: Unable to restore");
  });

  test("a file the server does not survive is not there for the next launch", async () => {
    await launch();
    expect(await sup.startStore().prepare(starting("Rex"))).toBe("saved");
    const file = await onlyFile();
    await truncate(file, (await stat(file)).size - 10);
    await sup.stop();
    await sup.start();

    const ready = new Promise((resolve) => sup.once("ready", resolve));
    const request = starting("Rex", 0, { read: () => Promise.reject(new Error("no server")) });
    expect(await sup.startStore().prepare(request)).toBe("none");
    expect(await files()).toEqual([]);
    // The supervisor starts the server again, and the start is read as if it were new.
    await ready;
    expect(await sup.startStore().prepare(starting("Rex"))).toBe("saved");
  });

  test("something else under a start's name is left alone", async () => {
    await launch();
    expect(await store().prepare(starting("Rex"))).toBe("saved");
    const file = await onlyFile();
    const elsewhere = join(fake.dir, "elsewhere.bin");
    await writeFile(elsewhere, "mine");
    await unlink(file);
    await symlink(elsewhere, file);
    const request = starting("Rex");
    expect(await store().prepare(request)).toBe("none");
    expect(request.reads).toBe(0);
    expect(await readFile(elsewhere, "utf8")).toBe("mine");
  });
});

describe("the budget", () => {
  test("the starts used longest ago go first; only plain files with a start's name are touched", async () => {
    await launch();
    let now = 1_000_000_000_000;
    const clock = () => now;
    const dir = fake.paths.slotSaveDir;
    const old = `${"a".repeat(64)}.bin`;
    const older = `${"b".repeat(64)}.bin`;
    const link = `${"c".repeat(64)}.bin`;
    const folder = `${"d".repeat(64)}.bin`;
    const others = ["notes.txt", `${"e".repeat(64)}.bin.bak`, `${"E".repeat(64)}.bin`];
    const target = join(fake.dir, "linked.bin");
    await mkdir(join(dir, folder));
    await writeFile(join(dir, folder, "inside"), "x".repeat(5_000));
    await writeFile(target, "x".repeat(5_000));
    await symlink(target, join(dir, link));
    for (const [name, time] of [[old, 2_000], [older, 1_000], ...others.map((o) => [o, 1])] as [
      string,
      number,
    ][]) {
      await writeFile(join(dir, name), "x".repeat(2_000));
      await utimes(join(dir, name), time, time);
    }

    // Room for one file of 2,000 beside a start of about 1,000.
    const s = store({ budgetBytes: 4_000, clock });
    expect(await s.prepare(starting("Rex"))).toBe("saved");
    const left = await files();
    expect(left).toContain(old);
    expect(left).not.toContain(older);
    expect(left).toEqual(expect.arrayContaining([link, folder, ...others]));
    expect(await readFile(target, "utf8")).toHaveLength(5_000);
    expect(await readdir(join(dir, folder))).toEqual(["inside"]);

    // A budget too small for anything keeps the one just saved.
    now += 1_000;
    const before = new Set(await files());
    expect(await store({ budgetBytes: 1, clock }).prepare(starting("Ada"))).toBe("saved");
    const now2 = await files();
    const saved = now2.filter((name) => /^[0-9a-f]{64}\.bin$/.test(name) && !before.has(name));
    expect(saved).toHaveLength(1);
    expect(now2.sort()).toEqual([link, folder, ...others, ...saved].sort());
  });

  test("a restore counts as a use", async () => {
    await launch();
    let now = 1_000_000_000_000;
    const clock = () => now;
    await store({ clock }).prepare(starting("Rex"));
    const rex = await onlyFile();
    now += 10_000;
    await store({ clock }).prepare(starting("Ada"));
    now += 10_000;
    expect(await store({ clock }).prepare(starting("Rex"))).toBe("restored");
    expect((await stat(rex)).mtimeMs).toBe(now);
    now += 10_000;
    const bytes = (await stat(rex)).size;
    await store({ clock, budgetBytes: Math.floor(bytes * 2.5) }).prepare(starting("Sam"));
    // Ada's was saved after Rex's, but used before it.
    const left = await files();
    expect(left).toHaveLength(2);
    expect(left.map(pathOf)).toContain(rex);
  });
});

test("one folder and one switch for the app and the command line", () => {
  expect(savedStartsDir("/data")).toBe("/data/runtime/slots");
  expect(savedStartsEnabled({})).toBe(true);
  expect(savedStartsEnabled({ DAWG_SAVED_STARTS: "1" })).toBe(true);
  expect(savedStartsEnabled({ DAWG_SAVED_STARTS: "0" })).toBe(false);
});
