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
import { findFreePort } from "./port.ts";
import {
  createStartStore,
  QUIET_SLOT_MS,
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

  test("a file, but a slot in use, and nobody says for which conversation: nothing is done", async () => {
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

describe("a slot that holds another conversation", () => {
  const RESTORE = "/slots/0?action=restore";
  /** A request of a conversation, whose start is `name`'s. */
  const of = (conversation: string, name = "Rex", more: Partial<StartRequest> = {}) =>
    starting(name, 0, { conversation, ...more });

  test("the start is restored once at each change of conversation, never within one", async () => {
    await launch();
    const { paths, fetchImpl } = recording();
    const s = store({ fetchImpl });
    expect(await s.prepare(of("a"))).toBe("saved");
    await cachedFor("Rex");
    paths.length = 0;
    expect(await s.prepare(of("a"))).toBe("none");
    expect(paths).toEqual([]);
    const requests = [of("b"), of("b"), of("a"), of("a"), of("b")];
    const outcomes: string[] = [];
    for (const request of requests) outcomes.push(await s.prepare(request));
    expect(outcomes).toEqual(["restored", "none", "restored", "none", "restored"]);
    expect(paths).toEqual([RESTORE, RESTORE, RESTORE]);
    expect(requests.map((r) => r.reads)).toEqual([0, 0, 0, 0, 0]);
    expect(await cachedFor("Rex")).toBeGreaterThanOrEqual(systemOf("Rex").content.length);
  });

  test("so it is for a conversation with another start, and one that nobody named", async () => {
    await launch();
    await store().prepare(starting("Rex"));
    const s = store();
    // A file from before this launch, over a conversation of this one.
    expect(await s.prepare(of("ada", "Ada"))).toBe("saved");
    await cachedFor("Ada");
    expect(await s.prepare(of("rex"))).toBe("restored");
    expect(await cachedFor("Rex")).toBeGreaterThanOrEqual(systemOf("Rex").content.length);
    expect(await s.prepare(of("ada", "Ada"))).toBe("restored");
    // A request that went out without the store.
    s.markUsed(0);
    expect(await s.prepare(of("ada", "Ada"))).toBe("restored");
    // One with nothing to save, and one the store was told of, are their conversation's.
    expect(await s.prepare(of("rex", "Rex", { start: null }))).toBe("none");
    expect(await s.prepare(of("rex"))).toBe("none");
    s.markUsed(0, "ada");
    expect(await s.prepare(of("ada", "Ada"))).toBe("none");
    expect(await s.prepare(of("rex"))).toBe("restored");
  });

  test("a start with nothing after it is anyone's who begins with it", async () => {
    await launch();
    const { paths, fetchImpl } = recording();
    const s = store({ fetchImpl });
    // Whoever sends the read tells the store of a request too, as the app does.
    const early = of("a", "Rex", { early: true });
    const read = early.read;
    early.read = async () => {
      s.markUsed(0, "a");
      await read();
    };
    expect(await s.prepare(early)).toBe("saved");
    paths.length = 0;
    expect(await s.prepare(of("b"))).toBe("none");
    expect(paths).toEqual([]);
    // From here it is b's.
    expect(await s.prepare(of("a"))).toBe("restored");
    // For one that begins with something else it is as good as another conversation.
    await store().prepare(starting("Ada", 1));
    const u = store();
    expect(await u.prepare(of("a", "Rex", { early: true }))).toBe("restored");
    expect(await u.prepare(of("a", "Ada"))).toBe("restored");
    // Stopped as it was restored: the start is there, and the conversation is not.
    const stop = new AbortController();
    const stopping = recording((path) => {
      if (path.endsWith("restore")) stop.abort();
      return undefined;
    });
    const t = store({ fetchImpl: stopping.fetchImpl });
    t.markUsed(0, "a");
    expect(await t.prepare(of("b", "Rex", { signal: stop.signal }))).toBe("restored");
    expect(await t.prepare(of("a", "Ada"))).toBe("restored");
    expect(stopping.paths.filter((path) => path === RESTORE)).toHaveLength(2);
  });

  test("without a file the start is read alone, once in a launch", async () => {
    await launch();
    const s = store();
    s.markUsed(0, "a");
    const first = of("b");
    expect(await s.prepare(first)).toBe("saved");
    expect(first.reads).toBe(1);
    // Its file goes, to the budget for one. It is not read a second time.
    await unlink(await onlyFile());
    await s.prepare(of("a", "Ada"));
    const again = of("b");
    expect(await s.prepare(again)).toBe("none");
    expect(again.reads).toBe(0);
    // The conversation is on the slot now all the same.
    expect(await s.prepare(of("b"))).toBe("none");
  });

  test("a file from before that the server refuses is read and saved anew", async () => {
    await launch();
    await store().prepare(starting("Rex"));
    await writeFile(await onlyFile(), "not a slot file");
    const s = store();
    s.markUsed(0, "a");
    const request = of("b");
    expect(await s.prepare(request)).toBe("saved");
    expect(request.reads).toBe(1);
    await s.prepare(of("a", "Ada"));
    expect(await s.prepare(of("b"))).toBe("restored");
  });

  test("a restore that fails costs only time", async () => {
    await launch();
    await store().prepare(starting("Rex"));
    const { fetchImpl } = recording((path) => (path === RESTORE ? broken() : undefined));
    const s = store({ fetchImpl });
    s.markUsed(0, "a");
    const request = of("b");
    expect(await s.prepare(request)).toBe("none");
    expect(request.reads).toBe(0);
    expect(await files()).toHaveLength(1);
    // The request went out, so the slot is its conversation's.
    const calls = logs.length;
    expect(await s.prepare(of("b"))).toBe("none");
    expect(logs).toHaveLength(calls);
  });

  test("a setting that changed leaves the conversation on its slot, and only there", async () => {
    await launch();
    const s = store();
    await s.prepare(of("a"));
    await cachedFor("Rex");
    const changed = of("a", "Rex, but louder", { settingChanged: true });
    expect(await s.prepare(changed)).toBe("none");
    expect(changed.reads).toBe(0);
    // Another conversation came between: the start is read and saved as any new one.
    await s.prepare(of("b"));
    expect(await s.prepare(changed)).toBe("saved");
    expect(changed.reads).toBe(1);
    await s.prepare(of("b"));
    expect(await s.prepare(changed)).toBe("restored");
    // Nobody says whose it is: as if it were the conversation's own.
    s.markUsed(0);
    const unnamed = starting("Rex, but softer", 0, { settingChanged: true });
    expect(await s.prepare(unnamed)).toBe("none");
    expect(unnamed.reads).toBe(0);
  });
});

describe("an early read", () => {
  const early = (conversation: string, name = "Rex", slot = 0) =>
    starting(name, slot, { conversation, early: true });

  test("restores, or reads and saves, on a slot that has carried nothing", async () => {
    await launch();
    const s = store();
    const read = early("new");
    expect(await s.prepare(read)).toBe("saved");
    expect(read.reads).toBe(1);
    const restored = early("newer", "Rex", 1);
    expect(await s.prepare(restored)).toBe("restored");
    expect(restored.reads).toBe(0);
  });

  test("does nothing on any other, file or no file, and leaves its conversation there", async () => {
    await launch();
    await store().prepare(starting("Ada"));
    const { paths, fetchImpl } = recording();
    const s = store({ fetchImpl });
    await s.prepare(starting("Rex", 0, { conversation: "a" }));
    await cachedFor("Rex");
    paths.length = 0;
    // The same start, one with a file, and one without.
    for (const name of ["Rex", "Ada", "Sam"]) {
      const request = early("new", name);
      expect(await s.prepare(request)).toBe("none");
      expect(request.reads).toBe(0);
    }
    expect(paths).toEqual([]);
    // The slot is still a's, and b's first request is another conversation's as ever.
    expect(await s.prepare(starting("Rex", 0, { conversation: "a" }))).toBe("none");
    expect(paths).toEqual([]);
    expect(await s.prepare(starting("Ada", 0, { conversation: "new" }))).toBe("restored");
  });

  test("is not read over another session's, only over its own session's", async () => {
    await launch();
    const s = store();
    expect(await s.prepare(early("one"))).toBe("saved");
    for (const name of ["Rex", "Ada"]) {
      const second = early("two", name);
      expect(await s.prepare(second)).toBe("none");
      expect(second.reads).toBe(0);
    }
    // The first session's effort was changed, say: its start is another one now.
    const changed = early("one", "Ada");
    expect(await s.prepare(changed)).toBe("saved");
    expect(changed.reads).toBe(1);
    // Stopped halfway, it can be read again too.
    const stop = new AbortController();
    const halfway = { ...early("one", "Sam"), signal: stop.signal, read: async () => stop.abort() };
    expect(await s.prepare(halfway)).toBe("none");
    expect(await s.prepare(early("two", "Sam"))).toBe("none");
    // Half a start is not the start, once another slot's session has saved it.
    expect(await s.prepare(early("two", "Sam", 1))).toBe("saved");
    expect(await s.prepare(early("one", "Sam"))).toBe("restored");
    // Its first request takes the slot for the conversation.
    expect(await s.prepare(starting("Sam", 0, { conversation: "one" }))).toBe("none");
    expect(await s.prepare(early("one", "Rex"))).toBe("none");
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

/** Requests a store makes of the server, by path. */
function recording(answer?: (path: string, init?: RequestInit) => Promise<Response> | undefined) {
  const paths: string[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const { pathname, search } = new URL(String(input));
    paths.push(`${pathname}${search}`);
    return answer?.(pathname + search, init) ?? fetch(input, init);
  };
  return { paths, fetchImpl };
}

/** Never answers, and ends as a request does when its signal aborts. */
const unanswered = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    const { signal } = init ?? {};
    signal?.addEventListener("abort", () => reject(signal.reason));
  });

const broken = () => Promise.resolve(new Response("no", { status: 500 }));

describe("after the server's idle unload", () => {
  const RESTORE = "/slots/0?action=restore";
  let now: number;
  const clock = () => now;
  beforeEach(() => {
    now = 1_000_000_000_000;
  });

  /** The server unloads the model, as its own idle time has it do. */
  async function sleep(): Promise<void> {
    const endpoint = sup.endpoint;
    await fetch(`${endpoint?.baseUrl.replace(/\/v1$/, "")}/fake/sleep`, {
      method: "POST",
      headers: { authorization: `Bearer ${endpoint?.apiKey}` },
    });
    expect(await sup.isSleeping()).toBe(true);
  }
  const quiet = () => {
    now += QUIET_SLOT_MS + 1;
  };

  test("a saved start is restored into the slot, which is empty again", async () => {
    await launch();
    const { paths, fetchImpl } = recording();
    const s = store({ clock, fetchImpl });
    expect(await s.prepare(starting("Rex"))).toBe("saved");
    await cachedFor("Rex");
    await sleep();
    quiet();
    paths.length = 0;
    const request = starting("Rex");
    expect(await s.prepare(request)).toBe("restored");
    expect(request.reads).toBe(0);
    // Woken before the restore, so that only the short part of the wait cannot be stopped.
    expect(paths).toEqual(["/props", "/slots", RESTORE]);
    expect(await cachedFor("Rex")).toBeGreaterThanOrEqual(systemOf("Rex").content.length);

    // And again after the next sleep; in between, the slot is in use.
    quiet();
    expect(await s.prepare(starting("Rex"))).toBe("none");
    await sleep();
    quiet();
    expect(await s.prepare(starting("Rex"))).toBe("restored");
  });

  test("requests that follow each other within 30 seconds ask nothing", async () => {
    await launch();
    const { paths, fetchImpl } = recording();
    const s = store({ clock, fetchImpl });
    await s.prepare(starting("Rex"));
    paths.length = 0;
    for (let i = 0; i < 3; i++) {
      now += QUIET_SLOT_MS;
      expect(await s.prepare(starting("Rex"))).toBe("none");
    }
    // Sent another way counts as well.
    now += QUIET_SLOT_MS;
    s.markUsed(0);
    now += QUIET_SLOT_MS;
    expect(await s.prepare(starting("Rex"))).toBe("none");
    expect(paths).toEqual([]);
  });

  test("a start that was never saved is read and saved", async () => {
    await launch();
    const s = store({ clock });
    await s.prepare(starting("Rex"));
    await cachedFor("Rex");
    await sleep();
    quiet();
    const request = starting("Ada");
    expect(await s.prepare(request)).toBe("saved");
    expect(request.reads).toBe(1);
    expect(await files()).toHaveLength(2);
    expect(await cachedFor("Ada")).toBeGreaterThanOrEqual(systemOf("Ada").content.length);
  });

  test("awake all the time: a conversation is never restored over itself", async () => {
    await launch();
    const s = store({ clock });
    await s.prepare(starting("Rex", 0, { conversation: "rex" }));
    await s.prepare(starting("Ada", 0, { conversation: "ada" }));
    await cachedFor("Ada", 0);
    await cachedFor("Title", 1);
    quiet();
    expect(await s.prepare(starting("Ada", 0, { conversation: "ada" }))).toBe("none");
    expect(await cachedFor("Ada")).toBeGreaterThanOrEqual(systemOf("Ada").content.length);
  });

  test("an early read acts on the slot again, which carries nothing now", async () => {
    await launch();
    const s = store({ clock });
    await s.prepare(starting("Rex", 0, { conversation: "rex" }));
    await cachedFor("Rex");
    const early = { conversation: "new", early: true };
    expect(await s.prepare(starting("Rex", 0, early))).toBe("none");
    await sleep();
    quiet();
    expect(await s.prepare(starting("Rex", 0, early))).toBe("restored");
  });

  test("woken by a request on another slot: the slot is known to be empty", async () => {
    await launch();
    const s = store({ clock });
    await s.prepare(starting("Rex"));
    await cachedFor("Rex");
    await sleep();
    // A title, on the side slot, which no store hears of.
    await cachedFor("Title", 1);
    expect(await sup.isSleeping()).toBe(false);
    quiet();
    expect(await s.prepare(starting("Rex"))).toBe("restored");
    expect(await cachedFor("Rex")).toBeGreaterThanOrEqual(systemOf("Rex").content.length);
  });

  test("when the server does not say for sure, the slot counts as in use", async () => {
    await launch();
    await store().prepare(starting("Rex"));
    /** A store that knows slot 0 is in use, and asks through `answer` after a quiet time. */
    const asking = async (answer: Parameters<typeof recording>[0]) => {
      const { fetchImpl } = recording(answer);
      const s = store({ clock, fetchImpl });
      s.markUsed(0);
      quiet();
      return s.prepare(starting("Rex"));
    };
    // Awake, and no slot names a request: a server that names none, or one woken by a count.
    expect(await asking(undefined)).toBe("none");
    // Neither can be asked.
    expect(await asking((path) => (path === "/props" ? broken() : undefined))).toBe("none");
    expect(await asking((path) => (path === "/slots" ? broken() : undefined))).toBe("none");
  });
  test("two requests that arrive together, each on a slot of its own", async () => {
    await launch({ wakeDelayMs: 100 });
    const { paths, fetchImpl } = recording();
    const s = store({ clock, fetchImpl });
    await s.prepare(starting("Rex", 0));
    await s.prepare(starting("Ada", 1));
    await cachedFor("Rex", 0);
    await cachedFor("Ada", 1);
    await sleep();
    quiet();
    paths.length = 0;
    const [rex, ada] = [starting("Rex", 0), starting("Ada", 1)];
    expect(await Promise.all([s.prepare(rex), s.prepare(ada)])).toEqual(["restored", "restored"]);
    expect([rex.reads, ada.reads]).toEqual([0, 0]);
    // The second did not take the first's look at the server for its own.
    expect(paths.filter((path) => path === "/props")).toHaveLength(2);
    // The same start on both: one after the other.
    await sleep();
    quiet();
    const both = [s.prepare(starting("Rex", 0)), s.prepare(starting("Rex", 1))];
    expect(await Promise.all(both)).toEqual(["restored", "restored"]);
  });

  test("a stop while the model loads again is not kept waiting", async () => {
    await launch();
    const asked = gate();
    let hold = true;
    const { paths, fetchImpl } = recording((path, init) => {
      if (path !== "/slots" || !hold) return undefined;
      asked.open();
      return unanswered(init);
    });
    const s = store({ clock, fetchImpl });
    await s.prepare(starting("Rex"));
    await sleep();
    quiet();
    const stop = new AbortController();
    const stopped = s.prepare(starting("Rex", 0, { signal: stop.signal }));
    await asked.opened;
    stop.abort();
    expect(await stopped).toBe("none");
    expect(paths).not.toContain(RESTORE);
    // The slot was not used, and the next request gets the start.
    hold = false;
    expect(await s.prepare(starting("Rex"))).toBe("restored");
  });
});

describe("a restore that fails for another reason than the file", () => {
  test.each([
    ["takes too long", (init?: RequestInit) => unanswered(init), /no response from/],
    [
      "finds no server",
      async () => fetch(`http://127.0.0.1:${await findFreePort("127.0.0.1")}/`),
      /ECONNREFUSED/,
    ],
    [
      "is answered with a server error",
      () => Promise.resolve(Response.json({ error: { message: "Busy" } }, { status: 503 })),
      /Busy/,
    ],
  ])("one that %s keeps the file, and the request goes out", async (_what, answer, problem) => {
    await launch();
    await store().prepare(starting("Rex"));
    const file = await onlyFile();
    const { fetchImpl } = recording((path, init) =>
      path.endsWith("action=restore") ? answer(init) : undefined,
    );
    const s = store({ fetchImpl, timeoutMs: 50 });
    const request = starting("Rex");
    expect(await s.prepare(request)).toBe("none");
    // Not read alone either: the restore may still complete, and the request reads it all.
    expect(request.reads).toBe(0);
    expect(await onlyFile()).toBe(file);
    expect(logs.at(-1)).toMatch(/^A saved start was not restored; it is kept for the next time: /);
    expect(logs.at(-1)).toMatch(problem);
    // The slot counts as in use from here, and the file serves the next launch.
    expect(await s.prepare(starting("Rex"))).toBe("none");
    expect(await store().prepare(starting("Rex"))).toBe("restored");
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
