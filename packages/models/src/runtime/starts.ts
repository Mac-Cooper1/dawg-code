import { createHash, randomBytes } from "node:crypto";
import { lstat, open, readdir, rename, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { requestJson } from "../endpoint/http.ts";
import {
  type CacheTarget,
  type ModelIdentity,
  modelIdentityFromFile,
  restoreSlot,
  saveSlot,
  slotCacheKey,
  slotFileName,
} from "./cache.ts";
import { propsSchema } from "./server-info.ts";

/**
 * Saved starts. Every conversation begins with the same thing: the system message and the tool
 * definitions, thousands of tokens that a server reads again after each launch. The first time a
 * start is used it is read alone and the slot is saved to disk; after a later launch the file is
 * put back into an empty slot in well under a second.
 *
 * The rule, before a conversation request goes out on a slot:
 *
 * 1. The start's key covers the model file, the chat template, the llama.cpp build and the start.
 * 2. No file for the key: the start is read alone and saved, and the request reuses what was read.
 * 3. A file, and nothing has run on the slot since the server loaded the model: it is restored.
 * 4. A file, and the slot holds another conversation than the request's: it is restored too. The
 *    server could only go back to a checkpoint at the end of the start, and it drops the oldest
 *    ones: a few large tool results are enough (seen on b12359, 2026-12-25). What the restore
 *    throws away, the request's own prompt would have.
 * 5. A file, and the slot holds the request's conversation, or its start with nothing after it:
 *    nothing.
 *
 * An early read is for a session that has no request yet, and may never have one. It takes nobody's
 * conversation away: it follows the rule only on a slot that has carried no request since the
 * server loaded the model (its own session's earlier one aside), and does nothing on any other.
 *
 * The model is loaded at launch, and again after the server's own idle unload
 * (`--sleep-idle-seconds`), which empties every slot. So after a quiet time on a slot the server
 * is asked first (`noticeUnload`).
 *
 * A start is read alone at most once in a launch, unless the read was stopped: read alone on a
 * slot that holds its conversation, it would cut that conversation off the slot.
 *
 * Files are whole or not there. The pinned build (b12359) refuses a file that is not a slot file,
 * but aborts, server and all, on one whose end is missing (`GGML_ASSERT(nread <= state_size)`,
 * seen 2026-12-25). So a slot is saved under a name nobody restores, and renamed once the server
 * says it is done and the disk has all of it, power cut or not. A file the server did not survive
 * all the same is deleted like one it refused.
 */

/** What the saved starts of a folder may take together: 8 GiB, about seven of 10,000 tokens. */
export const DEFAULT_STARTS_BUDGET_BYTES = 8 * 1024 ** 3;

/** The folder of saved starts under the data root: the server's `--slot-save-path`. */
export function savedStartsDir(dataRoot: string): string {
  return join(dataRoot, "runtime", "slots");
}

/** Saved starts are on unless `DAWG_SAVED_STARTS=0`, a switch for diagnosis. */
export function savedStartsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.DAWG_SAVED_STARTS !== "0";
}

/** One launch of one server. `timeoutMs` is for one save or restore. */
export interface StartStoreOptions extends CacheTarget {
  budgetBytes?: number;
  log?: (line: string) => void;
  /** Milliseconds since the epoch, for the files' times and quiet times. Default `Date.now`. */
  clock?: () => number;
}

export interface StartRequest {
  slot: number;
  /**
   * What the request starts with, in a form that is the same whenever the server renders the
   * same. Null when that is not worth a file: the slot is only noted as used.
   */
  start: string | null;
  /**
   * Which conversation the request goes on with: a key that is the same for all that share its
   * history. Without it the store cannot tell it from another, and restores over nothing.
   */
  conversation?: string;
  /**
   * The conversation's requests began with the same text before, and only a setting is another
   * one. On a slot that holds the conversation the start is then left as it is: many templates
   * render the setting the same or at the end, and a read alone would cut the conversation off.
   */
  settingChanged?: boolean;
  /** An early read: there is no request yet. See the rule above. */
  early?: boolean;
  /** Reads the start alone on the slot. Rejects when that failed or `signal` stopped it. */
  read(): Promise<void>;
  /**
   * Stops the read at once, and nothing is saved. A save or a restore under way is waited for:
   * until it ends, what the server does next on the slot is not the next request.
   */
  signal?: AbortSignal;
  /** Told when the start is being read for the first time, and null once that is over. */
  onState?(state: "reading" | null): void;
}

export type StartOutcome = "restored" | "saved" | "none";

export interface StartStore {
  /** Follows the rule above. Never rejects: what goes wrong is logged, and costs only time. */
  prepare(request: StartRequest): Promise<StartOutcome>;
  /**
   * A request goes out on a slot, prepared by this store or not (its server may be another launch
   * by now). The slot holds `conversation` from here, or nobody's that the store knows.
   */
  markUsed(slot: number, conversation?: string): void;
}

/**
 * With nothing sent on a slot for this long, the server may have unloaded the model since. The
 * app's idle time is in whole minutes, so requests closer together need not ask.
 */
export const QUIET_SLOT_MS = 30_000;

const PROPS_TIMEOUT_MS = 15_000;
/** Loading a large model again from a slow disk takes minutes; the request waits for it anyway. */
const WAKE_TIMEOUT_MS = 4 * 60_000;
const SAVED_START = /^[0-9a-f]{64}\.bin$/;

/** `GET /slots`: on b12359 a slot has an `id_task` once it carried a request since the load. */
const slotsSchema = z.array(z.object({ id: z.number(), id_task: z.number().optional() }).loose());

/** What a slot holds since the server loaded the model, as far as the requests on it tell. */
interface Holding {
  /** Whose request was the last on it; null when that was not said. */
  conversation: string | null;
  /** A start and nothing after it: its digest, or null for a part of one. Undefined: more. */
  onlyStart?: string | null;
}

/** A start that a request is reading, saving or restoring now. */
class Underway {
  readonly #watchers = new Set<(state: "reading" | null) => void>();
  #reading = false;
  #end = () => {};
  readonly #ended = new Promise<void>((resolve) => {
    this.#end = resolve;
  });

  setReading(reading: boolean): void {
    this.#reading = reading;
    for (const watcher of this.#watchers) watcher(reading ? "reading" : null);
  }

  end(): void {
    this.#end();
  }

  /** For the request that does the work: told of the read. */
  watch(onState: StartRequest["onState"]): void {
    if (onState !== undefined) this.#watchers.add(onState);
  }

  /** For another request with the same start: resolves when the work ends or `signal` aborts. */
  async wait({ signal, onState }: StartRequest): Promise<void> {
    if (this.#reading) onState?.("reading");
    this.watch(onState);
    let stop = () => {};
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    signal?.addEventListener("abort", stop, { once: true });
    try {
      await Promise.race([this.#ended, stopped]);
    } finally {
      signal?.removeEventListener("abort", stop);
      if (onState !== undefined && this.#watchers.delete(onState) && this.#reading) onState(null);
    }
  }
}

export function createStartStore(options: StartStoreOptions): StartStore {
  const { slotSaveDir } = options;
  const target: CacheTarget = {
    origin: options.origin,
    apiKey: options.apiKey,
    totalSlots: options.totalSlots,
    slotSaveDir,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };
  const budgetBytes = options.budgetBytes ?? DEFAULT_STARTS_BUDGET_BYTES;
  const log = options.log ?? (() => {});
  const clock = options.clock ?? Date.now;

  /** The slots that have carried a request, or a start, since the server loaded the model. */
  const used = new Map<number, Holding>();
  /** When each slot was last known to be in use, and when this store was made. */
  const lastUse = new Map<number, number>();
  const made = clock();
  const holds = (slot: number, holding: Holding) => {
    used.set(slot, holding);
    lastUse.set(slot, clock());
  };
  const markUsed = (slot: number, conversation?: string) =>
    holds(slot, { conversation: conversation ?? null });
  /**
   * Starts, by digest, that have a file: found here, or read and saved in this launch. And those
   * given up on until the next one.
   */
  const settled = new Map<string, "found" | "saved" | "given-up">();
  const underway = new Map<string, Underway>();
  /** Set when a slot could not be saved: a full disk would fail the next start's gigabyte too. */
  let off = false;

  const ask = (path: string, timeoutMs: number, signal?: AbortSignal) =>
    requestJson(`${target.origin}${path}`, {
      apiKey: target.apiKey,
      fetchImpl: target.fetchImpl,
      timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });

  /**
   * After a quiet time on a slot, finds out whether the model was unloaded since, and with it what
   * the slot held. It looks at this request's own slot only: no other request can be on its way
   * there, while one on another slot may be waiting for the model to load. When the server does
   * not say, the slot counts as in use, which costs a read and never a conversation.
   */
  async function noticeUnload(slot: number, signal: AbortSignal | undefined): Promise<void> {
    if (clock() - (lastUse.get(slot) ?? made) <= QUIET_SLOT_MS) return;
    // Asking this neither wakes the server nor keeps it awake. It says "asleep" until the model is
    // loaded again, too.
    const props = await ask("/props", PROPS_TIMEOUT_MS, signal);
    if (!props.ok) return;
    const asleep = (props.data as { is_sleeping?: unknown } | undefined)?.is_sleeping === true;
    if (asleep) used.delete(slot);
    // This wakes it and changes no slot. The request would wait for the model all the same, but a
    // wait here can be stopped, and one for a restore cannot.
    const answer = await ask("/slots", WAKE_TIMEOUT_MS, signal);
    const slots = answer.ok ? slotsSchema.safeParse(answer.data).data : undefined;
    // Awake, perhaps because a request on another slot woke it: this one is empty if it names no
    // request while another does, which shows that this server names them.
    if (
      slots?.some((s) => s.id_task !== undefined) &&
      slots.some((s) => s.id === slot && s.id_task === undefined)
    ) {
      used.delete(slot);
    }
  }

  let server: ReturnType<typeof readServer> | undefined;

  /** What the key needs to know of the server, or null when it does not say. */
  async function readServer(): Promise<{
    model: ModelIdentity;
    chatTemplate: string;
    runtimeBuild: string;
  } | null> {
    const props = await ask("/props", PROPS_TIMEOUT_MS);
    if (!props.ok) throw new Error(`reading /props failed: ${props.message}`);
    const { model_path, chat_template, build_info } = propsSchema.parse(props.data);
    if (model_path === undefined) return null;
    return {
      model: await modelIdentityFromFile(model_path),
      chatTemplate: chat_template ?? "",
      runtimeBuild: build_info ?? "",
    };
  }

  const pathOf = (key: string) => join(slotSaveDir, slotFileName(key));

  /** Deletes a file, never anything else that has its name. */
  async function remove(key: string): Promise<void> {
    try {
      if ((await lstat(pathOf(key))).isFile()) await unlink(pathOf(key));
    } catch (error) {
      if (!isMissing(error)) log(`A saved start could not be deleted: ${messageOf(error)}`);
    }
  }

  /**
   * Puts a saved start into a slot. "gone" when there is no file any more: a bad one is deleted.
   * "kept" when it was not restored for a reason that is not the file's.
   */
  async function restore(slot: number, key: string): Promise<"restored" | "gone" | "kept"> {
    const began = performance.now();
    let problem: string;
    try {
      const result = await restoreSlot(target, slot, key);
      if (result.restored) {
        await touch(key);
        log(`Restored a saved start: ${size(result)} in ${since(began)}.`);
        return "restored";
      }
      if (result.reason === "missing") return "gone";
      problem = result.message ?? result.reason;
      if (result.reason !== "timeout") {
        log(`A saved start could not be restored, so it is deleted: ${problem}`);
        await remove(key);
        return "gone";
      }
    } catch (error) {
      problem = messageOf(error);
    }
    log(`A saved start was not restored; it is kept for the next time: ${problem}`);
    return "kept";
  }

  async function save(slot: number, key: string): Promise<void> {
    const began = performance.now();
    // Named like a start, so that what a crash leaves behind is counted and cleared as one.
    const unfinished = randomBytes(32).toString("hex");
    try {
      const result = await saveSlot(target, slot, unfinished);
      const file = await open(pathOf(unfinished), "r+");
      try {
        const written = (await file.stat()).size;
        if (written < result.bytes) {
          throw new Error(`${written} of ${result.bytes} bytes were written`);
        }
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(pathOf(unfinished), pathOf(key));
      log(`Saved a start: ${size(result)} in ${since(began)}.`);
    } catch (error) {
      off = true;
      await remove(unfinished);
      throw new Error(`saving it failed: ${messageOf(error)}`);
    }
    await touch(key);
    await keepWithinBudget(key);
  }

  /** Marks a file as used now, which is what the budget goes by. */
  async function touch(key: string): Promise<void> {
    const now = new Date(clock());
    await utimes(pathOf(key), now, now).catch(() => {});
  }

  /** Deletes the starts used longest ago until the rest fit, never the one just saved. */
  async function keepWithinBudget(justSaved: string): Promise<void> {
    try {
      const files: { key: string; bytes: number; usedAt: number }[] = [];
      for (const name of await readdir(slotSaveDir)) {
        if (!SAVED_START.test(name)) continue;
        const info = await lstat(join(slotSaveDir, name)).catch(() => null);
        if (!info?.isFile()) continue;
        files.push({ key: name.slice(0, 64), bytes: info.size, usedAt: info.mtimeMs });
      }
      files.sort((a, b) => a.usedAt - b.usedAt);
      let total = files.reduce((sum, file) => sum + file.bytes, 0);
      for (const file of files) {
        if (total <= budgetBytes) return;
        if (file.key === justSaved) continue;
        await remove(file.key);
        total -= file.bytes;
      }
    } catch (error) {
      log(`The folder of saved starts could not be looked through: ${messageOf(error)}`);
    }
  }

  /** Whether the slot holds the request's conversation, and not only its start. */
  function holdsConversation({ slot, conversation }: StartRequest): boolean {
    const held = used.get(slot);
    if (held === undefined || held.onlyStart !== undefined) return false;
    return held.conversation === conversation;
  }

  /** Whether a start with a file is left there: the slot has what it is for, or nobody said. */
  function isReady(request: StartRequest, id: string): boolean {
    const held = used.get(request.slot);
    if (held === undefined) return false;
    if (request.conversation === undefined || held.onlyStart === id) return true;
    return holdsConversation(request);
  }

  /** The rule, for a start no other request is working on. */
  async function follow(request: StartRequest, id: string, work: Underway): Promise<StartOutcome> {
    const { slot, signal } = request;
    const conversation = request.conversation ?? null;
    server ??= readServer().catch((error: unknown) => {
      log(`Starts are not saved, as the server's details could not be read: ${messageOf(error)}`);
      return null;
    });
    const known = await server;
    if (known === null) {
      settled.set(id, "given-up");
      return "none";
    }
    const key = slotCacheKey({ ...known, prefix: request.start as string });
    const file = await lstat(pathOf(key)).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (file !== null && !file.isFile()) throw new Error(`${pathOf(key)} is not a plain file`);
    if (file !== null) {
      const outcome = isReady(request, id) ? "kept" : await restore(slot, key);
      if (outcome === "restored") holds(slot, { conversation, onlyStart: id });
      if (outcome !== "gone") {
        settled.set(id, settled.get(id) ?? "found");
        return outcome === "restored" ? "restored" : "none";
      }
    }
    if (signal?.aborted) return "none";
    // Its file has gone since it was read here. Once in a launch is enough.
    if (used.has(slot) && settled.get(id) === "saved") return "none";
    let read = false;
    holds(slot, { conversation, onlyStart: null });
    work.setReading(true);
    try {
      await request.read().catch((error: unknown) => {
        // Stopped, not failed: the next request with this start reads it.
        if (!signal?.aborted) throw error;
      });
      if (signal?.aborted) return "none";
      read = true;
      await save(slot, key);
    } finally {
      // Said again: whoever sends the read may have marked the slot as carrying a request.
      holds(slot, { conversation, onlyStart: read ? id : null });
      work.setReading(false);
    }
    settled.set(id, "saved");
    return "saved";
  }

  return {
    async prepare(request) {
      const { slot, start, conversation, settingChanged, early, signal } = request;
      let id = start === null || off ? null : createHash("sha256").update(start).digest("hex");
      if (id !== null && settled.get(id) !== "given-up") await noticeUnload(slot, signal);
      const held = used.get(slot);
      if (early && held !== undefined) {
        // Over its own session's read, of a start that has changed since, it takes nothing away.
        if (held.onlyStart === undefined || held.conversation !== conversation) return "none";
      }
      if (settingChanged && (conversation === undefined || holdsConversation(request))) id = null;
      while (id !== null && !signal?.aborted) {
        const state = settled.get(id);
        if (state === "given-up" || (state !== undefined && isReady(request, id))) break;
        const others = underway.get(id);
        if (others !== undefined) {
          await others.wait(request);
          continue;
        }
        const work = new Underway();
        work.watch(request.onState);
        underway.set(id, work);
        try {
          const outcome = await follow(request, id, work);
          if (!signal?.aborted && !early) markUsed(slot, conversation);
          return outcome;
        } catch (error) {
          settled.set(id, "given-up");
          log(`A conversation's start was not saved: ${messageOf(error)}`);
          break;
        } finally {
          underway.delete(id);
          work.end();
        }
      }
      if (!signal?.aborted && !early) markUsed(slot, conversation);
      return "none";
    },
    markUsed,
  };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function size({ tokens, bytes }: { tokens: number; bytes: number }): string {
  return `${tokens} tokens, ${(bytes / 1e6).toFixed(1)} MB`;
}

function since(began: number): string {
  return `${Math.round(performance.now() - began)} ms`;
}
