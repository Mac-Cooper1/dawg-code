/**
 * What makes a session a dawg's chat: the seam between ../runtime/session.ts and this folder
 * (Phase 6, milestone 2), as ../agents/role.ts is a subagent's. A chat runs in an ordinary
 * session runtime. The role changes what differs: its prompt, its tools, its memory, whose its
 * mode is, and that its prompt's start stays the same bytes for as long as the chat can send it.
 *
 * The start is settled when the chat is opened, and made again only before its first message, when
 * it is shortened, and after an update of dawg-code (./chat-state.ts). What changed meanwhile
 * reaches the model as a note at the next turn, and what was sent is never changed.
 */
import path from "node:path";
import type { Dawg, DawgMemoryChange, EventPayloadInput } from "@dawg/protocol";
import { SubagentManager } from "../agents/manager.ts";
import { MEMORY_TOOLS, realPathOf } from "../agents/memory.ts";
import { AgentRegistry } from "../agents/registry.ts";
import type { PromptPrefix } from "../contracts/prompt.ts";
import type { AnyTool } from "../contracts/tools.ts";
import type { ExecutedCall } from "../loop/executor.ts";
import { MCP_RESOURCE_TOOLS } from "../mcp/resource-tools.ts";
import { callMcpTool, toolSearchTool } from "../mcp/tools.ts";
import { MEMORY_MAX_BYTES, MEMORY_MAX_LINES, type MemoryIndex } from "../memory/index.ts";
import { PREVIEW_TOOLS } from "../preview/tools.ts";
import { toToolSchema } from "../prompt/assembler.ts";
import { ALL_GUIDANCE_TEXT } from "../prompt/guidance.ts";
import { localDate } from "../runtime/known.ts";
import { skillTool } from "../skills/tool.ts";
import { CODE_TOOLS, CORE_TOOLS, SCHEDULING_TOOLS, WEB_TOOLS } from "../tools/index.ts";
import { INTERACTIVE_TOOLS } from "../tools/interactive/index.ts";
import { cronCreateTool, cronDeleteTool, cronListTool } from "../tools/schedule/index.ts";
import { type ChatState, prefixOf, readChatState, writeChatState } from "./chat-state.ts";
import { Confinement, type SessionConfinement } from "./confinement.ts";
import { DAWG_CORE, memoryChangedNote, memoryText, movedNote, ownText, tidyNote } from "./core.ts";
import { readStart } from "./files.ts";
import { HOME_DIR, isItself, LOG_DIR, MEMORY_DIR } from "./folders.ts";
import { type SpokeEntry, spokeLine } from "./group-member.ts";
import { DawgHandoffs, type RanEntry } from "./handoffs.ts";
import { JOB_TOOLS, type JobHost, jobCreateTool, jobDeleteTool, jobListTool } from "./job-tool.ts";
import { type DawgIndex, digestOf, logSummary, readIndex } from "./memory.ts";
import type { ChatLink, ChatPlace, DawgMemoryBook } from "./memory-book.ts";
import { PROPOSAL_TOOLS, type ProposalHost } from "./proposals.ts";
import type { DawgRecord } from "./record.ts";
import { loadDawgSettings } from "./settings.ts";
import type { DawgStore } from "./store.ts";
import { teamText } from "./team.ts";
import { CHAT, GROUPS, HANDOFFS, RUNS } from "./words.ts";

/** About the person, for every dawg. Only the person writes it. */
export const ABOUT_FILE = "ABOUT.md";
const MAX_ABOUT_BYTES = 8 * 1024;
/** Tools that change files without saying which; MCP tools are such too. */
const UNTOLD = new Set(["Bash", "Monitor", "Skill", "Agent"]);
/** Milestone 15: the coding session's scheduling tools, and a dawg's in their place. */
const JOB_TOOL_FOR: ReadonlyMap<AnyTool, AnyTool> = new Map<AnyTool, AnyTool>([
  [cronCreateTool as AnyTool, jobCreateTool as AnyTool],
  [cronListTool as AnyTool, jobListTool as AnyTool],
  [cronDeleteTool as AnyTool, jobDeleteTool as AnyTool],
]);
/** Milestone 5: the index is near what a prompt shows of it from this share of either limit on. */
const NEAR = 0.9;
/** Milestone 5: what a chat keeps of how it told its changes: as many as are kept. */
const MAX_TOLD = 200;

/** Milestone 5: what a role needs of the session it is the chat of. */
export interface ChatSession {
  sessionId: string;
  title(): string | null;
  /** Emits `memory.changed` in the chat. */
  tell(fields: Omit<EventPayloadInput<"memory.changed">, "sessionId" | "seq" | "time">): void;
  /** Review: a turn runs, or work the chat started runs in the background. */
  working(): boolean;
  /** Review: work the chat started in the background ran at some time since `time`. */
  backgroundSince(time: number): boolean;
}

/**
 * Milestone 3: the tools a chat reaches its granted MCP servers with: search and call, and the
 * resources. Fixed schemas, whatever the servers are.
 */
export const DAWG_MCP_TOOLS: readonly AnyTool[] = [
  toolSearchTool,
  callMcpTool,
  ...MCP_RESOURCE_TOOLS,
];

let texts: string | null = null;
/** Which of dawg-code's own texts and tools this version has: the same on every Mac. */
function ownTexts(): string {
  if (texts !== null) return texts;
  const tools = [
    ...CORE_TOOLS,
    ...INTERACTIVE_TOOLS,
    ...WEB_TOOLS,
    ...SCHEDULING_TOOLS,
    ...CODE_TOOLS,
    ...PREVIEW_TOOLS,
    skillTool,
    ...new SubagentManager(new AgentRegistry([])).tools,
    ...DAWG_MCP_TOOLS,
    // Milestone 6: the tools a dawg hands work to its teammates with.
    ...DawgHandoffs.tools,
    // Milestone 9.
    ...PROPOSAL_TOOLS,
    // Milestone 15: its own CronCreate, CronList and CronDelete.
    ...JOB_TOOLS,
  ];
  texts = digestOf(JSON.stringify([DAWG_CORE, ALL_GUIDANCE_TEXT, tools.map(toToolSchema)]));
  return texts;
}

export interface DawgRoleInput {
  store: DawgStore;
  dataRoot: string;
  /** Milestone 3: the person's home folder, which its confinement keeps it out of. */
  homeDir: string;
  record: DawgRecord;
  /** The chat's side folder. */
  sessionDir: string;
  main: boolean;
  /** Something has been said in it, so its start was sent. */
  used: boolean;
  /** Writes the mode the person chose to the record, and gives it to the dawg's open chats. */
  chooseMode: (mode: Dawg["mode"]) => Promise<void>;
  /** Milestone 5: where the chat's changes to memory are kept and told. */
  book?: DawgMemoryBook;
  /** Milestone 3: this chat changed the record (an "always allow"): its other chats take it. */
  recordChanged?: (record: DawgRecord) => void;
  /**
   * Milestone 6: the runs of the dawg that ended after a time, for a chat's next turn. Absent for
   * a run, which is not told of others.
   */
  ran?: (since: number) => readonly RanEntry[];
  /**
   * Milestone 7: the group chats the dawg spoke in after a time, for a chat's next turn. Absent for
   * a run and a member session.
   */
  spoke?: (since: number) => readonly SpokeEntry[];
  /** Milestone 7: a member session's group chat, where its changes to memory were made. */
  group?: { id: string; name: string };
  now?: () => number;
  /** Milestone 9: what its proposals need (./proposals.ts). Absent: it can suggest nothing. */
  proposals?: ProposalHost;
  /**
   * Milestone 15: what asking for a job needs (./job-tool.ts). Given to a chat alone: never a run
   * or a member session, where no job is asked for.
   */
  jobs?: JobHost;
}

export class DawgRole {
  readonly id: string;
  readonly home: string;
  /** In place of the core instructions. */
  readonly systemText = DAWG_CORE;
  readonly chooseMode: (mode: Dawg["mode"]) => Promise<void>;
  /** Milestone 9: what its proposals need; null where it can suggest nothing. */
  readonly proposals: ProposalHost | null;
  /** Milestone 15: what asking for a job needs; null but in a chat. */
  readonly jobs: JobHost | null;
  /** Whether this is its dawg's main chat, for the listing. */
  main: boolean;
  /** Who the dawg is, its instructions and what the person says of themselves. */
  own = "";
  /** Its index as a prompt shows it; empty when the memory folder cannot be used. */
  memory = "";
  index: MemoryIndex | null = null;
  /** What was left out when the start's parts were read, for the person. */
  notices: string[] = [];
  /**
   * Milestone 3: what confines the chat and everything it starts (./confinement.ts), as the record
   * was last read: when a turn starts, and at once when this engine changes it.
   */
  readonly confinement: SessionConfinement;

  readonly #store: DawgStore;
  readonly #dataRoot: string;
  readonly #sessionDir: string;
  readonly #memoryDir: string;
  #record: DawgRecord;
  #confined: Confinement;
  /** Review: the sessions to tell when a grant is taken back. */
  readonly #narrowedListeners = new Set<() => void>();
  /** The dawg's mode, as this chat last took it. */
  #mode: Dawg["mode"];
  #state: ChatState;
  /** The write of `#state` under way, or the last one done; and the one after it, not begun yet. */
  #keeping: Promise<void> = Promise.resolve();
  #keepNext: Promise<void> | null = null;
  #used: boolean;
  /** The digest of the index that `memory` shows. */
  #shown = digestOf("");
  /** This opening offers fewer tools than the dawg has (a program's choice): not kept. */
  #narrowed = false;
  readonly #ran: ((since: number) => readonly RanEntry[]) | null;
  readonly #spoke: ((since: number) => readonly SpokeEntry[]) | null;
  /** Milestone 7: a member session's group chat. */
  readonly group: { id: string; name: string } | null;
  /** When this chat was opened: runs before it are no news to a chat that has no record of any. */
  readonly #opened: number;
  /** Milestone 5: the book, the session this is the chat of, and how the book knows it. */
  readonly #book: DawgMemoryBook | null;
  #chat: ChatSession | null = null;
  #link: ChatLink | null = null;
  #detach: (() => void) | null = null;

  private constructor(input: DawgRoleInput, state: ChatState) {
    this.id = input.record.id;
    this.home = path.join(input.store.folder(this.id), HOME_DIR);
    this.chooseMode = input.chooseMode;
    this.proposals = input.proposals ?? null;
    this.jobs = input.jobs ?? null;
    this.main = input.main;
    this.#store = input.store;
    this.#dataRoot = input.dataRoot;
    this.#sessionDir = input.sessionDir;
    this.#memoryDir = path.join(input.store.folder(this.id), MEMORY_DIR);
    this.#record = input.record;
    const places = { dataRoot: input.dataRoot, homeDir: input.homeDir };
    this.#confined = Confinement.of(input.record, places);
    this.confinement = {
      now: () => this.#confined,
      settings: (cwd, flags) =>
        loadDawgSettings({
          cwd,
          home: this.home,
          homeDir: input.homeDir,
          ...(flags === undefined ? {} : { flags }),
          name: this.#record.name,
        }),
      allowAlways: async (rules) => {
        const stored = await input.store.confine(this.id, ({ rules: kept }) => {
          const fresh = [...new Set(rules)].filter((rule) => !kept.allow.includes(rule));
          return fresh.length === 0
            ? null
            : { rules: { ...kept, allow: [...kept.allow, ...fresh] } };
        });
        this.takeRecord(stored.record);
        input.recordChanged?.(stored.record);
      },
      handle: () => this.#record.handle,
      watch: (narrowed) => {
        this.#narrowedListeners.add(narrowed);
        return () => this.#narrowedListeners.delete(narrowed);
      },
    };
    this.#mode = input.record.mode;
    this.#used = input.used;
    this.#state = state;
    this.#ran = input.ran ?? null;
    this.#spoke = input.spoke ?? null;
    this.group = input.group ?? null;
    this.#opened = (input.now ?? Date.now)();
    this.#book = input.book ?? null;
  }

  static async open(input: DawgRoleInput): Promise<DawgRole> {
    const { record } = input;
    const kept = input.used ? await readChatState(input.sessionDir) : null;
    const role = new DawgRole(
      input,
      kept ?? {
        v: 1,
        start: null,
        seen: digestOf(""),
        folder: input.store.folder(record.id),
        planning: false,
        model: record.model,
        effort: record.effort,
      },
    );
    await role.#read();
    if (kept === null) role.#state.seen = role.#shown;
    return role;
  }

  get record(): DawgRecord {
    return this.#record;
  }

  get name(): string {
    return this.#record.name;
  }

  /** The chat went into plan mode by itself, and waits there for its plan to be answered. */
  get planning(): boolean {
    return this.#state.planning;
  }

  async setPlanning(planning: boolean): Promise<void> {
    if (this.#state.planning === planning) return;
    this.#state.planning = planning;
    await this.keep();
  }

  /**
   * The record's model and effort where the person changed them since this chat last took them.
   * What was chosen in the chat itself holds until then.
   */
  async takeChoices(): Promise<{ model?: string | null; effort?: string | null }> {
    const { model, effort } = this.#record;
    const changed = {
      ...(model === this.#state.model ? {} : { model }),
      ...(effort === this.#state.effort ? {} : { effort }),
    };
    if (Object.keys(changed).length > 0) {
      Object.assign(this.#state, { model, effort });
      await this.keep();
    }
    return changed;
  }

  /**
   * The dawg's tools, from those a session offers: its list only takes away. Read, Write and Edit
   * stay, or it could not keep its memory. So does Skill, which the list of skills is about.
   */
  tools(offered: readonly AnyTool[]): AnyTool[] {
    // Milestone 15: a dawg's own CronCreate, CronList and CronDelete, under the same names.
    const own = offered.map((tool) => JOB_TOOL_FOR.get(tool) ?? tool);
    const list = this.#record.tools;
    if (list === "all") return own;
    const kept = new Set([...list, ...MEMORY_TOOLS, skillTool.name]);
    return own.filter((tool) => kept.has(tool.name));
  }

  /**
   * The home, while it is itself: in the data root, yet no protected place to this chat and what
   * it starts (`PermissionState.ownDirectories`). Only names below it count there.
   */
  ownFolders(): string[] {
    return isItself(this.#dataRoot, this.home) ? [this.home] : [];
  }

  /** Where the file tools may work without asking: the memory folder, while it is itself. */
  memoryFolder(): string | null {
    return this.index !== null && isItself(this.#dataRoot, this.#memoryDir)
      ? this.#memoryDir
      : null;
  }

  // The prompt's start ---------------------------------------------------------------------------

  /**
   * The start this chat sends: the one it has always sent, else `fresh`, made from this opening's
   * tools and the parts here. `whole` is false when the program that opened it leaves tools out.
   */
  settle(fresh: PromptPrefix, whole: boolean): { prefix: PromptPrefix; own: string } {
    this.#narrowed = !whole;
    const { start, folder } = this.#state;
    if (start !== null && start.texts === ownTexts() && folder === this.#store.folder(this.id)) {
      return { prefix: prefixOf(start), own: start.system.slice(start.own) };
    }
    return this.take(fresh);
  }

  /** Reads the dawg again, for a start made again. What cannot be read stays as it was. */
  async refresh(): Promise<void> {
    await this.#readRecord();
    await this.#read();
  }

  /** Takes `fresh` for the start from now on. `keep` makes it last past this opening. */
  take(fresh: PromptPrefix): { prefix: PromptPrefix; own: string } {
    const system = fresh.system.content;
    const at = system.indexOf(this.own);
    const own = at === -1 ? system.length : at;
    this.#state.start = { texts: ownTexts(), system, own, tools: fresh.tools, index: this.#shown };
    // Shown just now: no news to the chat.
    this.#state.seen = this.#shown;
    return { prefix: fresh, own: system.slice(own) };
  }

  async #read(): Promise<void> {
    const { record } = this;
    this.notices = [];
    const { text: instructions, problem } = await this.#store.instructions(this.id);
    if (problem !== null) this.notices.push(CHAT.instructions(record.name, problem));
    const about = await readStart(path.join(this.#store.dir, ABOUT_FILE), MAX_ABOUT_BYTES);
    if (about?.whole === false) this.notices.push(CHAT.aboutCut);
    const usable = isItself(this.#dataRoot, this.#memoryDir);
    const read = usable ? await readIndex(this.#memoryDir) : null;
    if (read === null) this.notices.push(CHAT.noMemory(record.name));
    if (read?.unreadable === true) this.notices.push(CHAT.unreadableIndex(record.name));
    this.index = read?.index ?? null;
    this.memory = memoryText(read === null ? null : { ...read.index, unreadable: read.unreadable });
    this.#shown = read?.digest ?? digestOf("");
    const self = ownText({
      name: record.name,
      handle: record.handle,
      role: record.role,
      description: record.description,
      home: this.home,
      memory: usable ? this.#memoryDir : null,
      instructions,
      about: about?.text ?? "",
    });
    // Milestone 6: its teammates, after what the person wrote and before its memory.
    const others = await this.#store.list().then(
      ({ dawgs }) => dawgs.map(({ record: other }) => other),
      () => [],
    );
    const team = teamText(record, others);
    this.own = team === "" ? self : `${self}\n\n${team}`;
  }

  // While it runs --------------------------------------------------------------------------------

  /** Whether the chat has sent its start, after which it may only be made again when shortened. */
  get used(): boolean {
    return this.#used;
  }

  /**
   * The chat's first message is about to be written: the start is sent from now on. Gives the
   * note to tidy the index when it is near its limit (milestone 5).
   */
  async begin(): Promise<string[]> {
    this.#used = true;
    const folder = this.memoryFolder();
    const index = folder === null ? null : await readIndex(folder);
    const notes = this.#tidy(index);
    await this.#look({ turnId: null, toolCallId: null, wrote: new Set(), between: true });
    await this.keep();
    return notes;
  }

  /** At the start of a turn: what the model has to be told that changed outside this chat. */
  async news(): Promise<string[]> {
    const notes: string[] = [];
    const folder = this.#store.folder(this.id);
    if (this.#state.folder !== folder) {
      notes.push(movedNote(this.#state.folder, folder));
      this.#state.folder = folder;
    }
    const index = this.memoryFolder() === null ? null : await readIndex(this.#memoryDir);
    if (index !== null && index.digest !== this.#state.seen) {
      notes.push(memoryChangedNote(index.index.indexPath));
      this.#state.seen = index.digest;
    }
    const tidy = this.#state.tidy;
    notes.push(...this.#tidy(index));
    if (notes.length > 0 || tidy !== this.#state.tidy) await this.keep();
    await this.#readRecord();
    // Milestone 5: what changed in memory since the chat last looked, kept as from where it came.
    await this.#look({ turnId: null, toolCallId: null, wrote: new Set(), between: true });
    return notes;
  }

  /**
   * Milestone 6: at the start of a turn, the work its dawg did for teammates since this chat's last
   * turn, one line each, or null for none. Told once.
   */
  async ranNote(): Promise<string | null> {
    const since = this.#state.ranSeen ?? this.#opened;
    const ran = this.#ran?.(since) ?? [];
    // Milestone 7: and the group chats it spoke in, told with them, from the same time on.
    const spoke = this.#spoke?.(since) ?? [];
    const last = Math.max(ran.at(-1)?.time ?? 0, spoke.at(-1)?.time ?? 0);
    if (last === 0) return null;
    const log = path.join(this.#memoryDir, LOG_DIR, `${localDate(last)}.md`);
    this.#state.ranSeen = last;
    await this.keep();
    const lines = ran.map(DawgHandoffs.ranLine);
    // Milestone 12: runs that were no teammate's work are said as runs of its own.
    const ranNote = ran.some((entry) => entry.from === null)
      ? RUNS.ranNote(lines, log)
      : HANDOFFS.ranNote(lines, log);
    const notes = [
      ...(ran.length === 0 ? [] : [ranNote]),
      ...(spoke.length === 0 ? [] : [GROUPS.spokeNote(spoke.map(spokeLine), log)]),
    ];
    return notes.join("\n\n");
  }

  /**
   * Milestone 5: one note to tidy the index while it is near its limit, the first time, and again
   * only once it has grown since. One under it starts this again.
   */
  #tidy(read: DawgIndex | null): string[] {
    if (read === null || read.unreadable) return [];
    const lines = read.index.totalLines;
    const { bytes } = read;
    const near = lines >= MEMORY_MAX_LINES * NEAR || bytes >= MEMORY_MAX_BYTES * NEAR;
    if (!near) {
      this.#state.tidy = null;
      return [];
    }
    const told = this.#state.tidy ?? null;
    if (told !== null && lines <= told.lines && bytes <= told.bytes) return [];
    this.#state.tidy = { lines, bytes };
    return [
      tidyNote({
        indexPath: read.index.indexPath,
        lines,
        bytes,
        maxLines: MEMORY_MAX_LINES,
        maxBytes: MEMORY_MAX_BYTES,
      }),
    ];
  }

  /** The record's mode, when it is not the one this chat took last: the person changed it. */
  get newMode(): Dawg["mode"] | null {
    const { mode } = this.#record;
    return mode === this.#mode ? null : mode;
  }

  /** This chat has the mode the person chose for the dawg, here or elsewhere. */
  tookMode(mode: Dawg["mode"]): void {
    this.#mode = mode;
    this.#record = { ...this.#record, mode };
  }

  /** Milestone 19 (review): the record as it is at this moment, when a plan is answered. */
  reread(): Promise<void> {
    return this.#readRecord();
  }

  async #readRecord(): Promise<void> {
    this.takeRecord(
      await this.#store.get(this.id).then(
        ({ record }) => record,
        () => this.#record,
      ),
    );
  }

  /**
   * After a batch of tool calls: what it changed in memory is kept as this chat's (milestone 5),
   * and an index it read or wrote is no news to it. Never throws.
   */
  async touched(executed: readonly ExecutedCall[], turnId: string | null): Promise<void> {
    const files = executed.flatMap(({ touched }) => [...touched.read, ...touched.written]);
    const ran = executed.flatMap(({ call, durationMs }) =>
      durationMs === null ? [] : [call.name],
    );
    await this.#seen(files, ran).catch(() => {});
    if (ran.length === 0) return;
    // The call that made a change, when one alone can have: the one that wrote in memory, or the
    // only one that ran.
    const written = (call: ExecutedCall) => call.touched.written.flatMap((f) => this.#note(f));
    const writers = executed.filter((call) => written(call).length > 0);
    const one =
      writers.length === 1
        ? writers[0]
        : ran.length === 1
          ? executed.find(({ durationMs }) => durationMs !== null)
          : undefined;
    await this.#look({
      turnId,
      toolCallId: one?.call.id ?? null,
      wrote: new Set(executed.flatMap(written)),
      between: false,
    });
  }

  /**
   * Milestone 5: at a turn's end. One that did not end as it should may have changed memory in a
   * batch it never finished. Never throws.
   */
  async turnEnded(turnId: string, completed: boolean): Promise<void> {
    if (completed) return;
    await this.#look({ turnId, toolCallId: null, wrote: new Set(), between: false });
  }

  /** The note a file is, by its name, when it is one directly in the memory folder. */
  #note(file: string): string[] {
    const folder = this.memoryFolder();
    if (folder === null) return [];
    const real = realPathOf(path.resolve(this.home, file));
    const memory = realPathOf(folder);
    return real !== null && memory !== null && path.dirname(real) === memory
      ? [path.basename(real)]
      : [];
  }

  /** The book looks at the notes for this chat, and keeps what changed. Never throws. */
  async #look(at: Omit<Parameters<DawgMemoryBook["look"]>[1], "link">): Promise<void> {
    const link = this.#link;
    if (this.memoryFolder() === null || this.#book === null || link === null) return;
    await this.#book.look(this.id, { ...at, link }).catch(() => {});
  }

  // The chat's session (milestone 5) -------------------------------------------------------------

  /** The session this is the chat of: its changes to memory are said there. */
  attach(chat: ChatSession): void {
    this.#chat = chat;
    this.#detach?.();
    const link: ChatLink = {
      dawgId: this.id,
      sessionId: chat.sessionId,
      title: () => chat.title(),
      tell: (change, at) => this.#tell(change, at),
      working: () => chat.working(),
      backgroundSince: (time) => chat.backgroundSince(time),
      // Milestone 7: a member session's changes were made in its group chat.
      ...(this.group === null ? {} : { group: this.group }),
    };
    this.#link = link;
    this.#detach = this.#book?.attach(link) ?? null;
  }

  /** The chat closed. */
  detach(): void {
    this.#detach?.();
    this.#detach = null;
  }

  /** Tells the chat, as they stand, its changes undone or put back while it was closed. */
  async reconcile(): Promise<void> {
    if (this.#book === null || this.#chat === null) return;
    const told = this.#state.told ?? {};
    const made = await this.#book.madeIn(this.id, this.#chat.sessionId).catch(() => []);
    for (const { change, at } of made) {
      if (told[change.id] !== change.undone) this.#tell(change, at);
    }
  }

  #tell(change: DawgMemoryChange, at: ChatPlace): void {
    // Named one by one: an event crosses to the window by structured clone, which takes no function.
    this.#chat?.tell({ turnId: at.turnId, toolCallId: at.toolCallId, dawgId: this.id, change });
    const told = { ...this.#state.told, [change.id]: change.undone };
    const ids = Object.keys(told);
    for (const id of ids.slice(0, Math.max(0, ids.length - MAX_TOLD))) delete told[id];
    this.#state.told = told;
    void this.keep();
  }

  /**
   * Milestone 3: the record as it is now, read at a turn's start or changed by this engine. Its
   * confinement holds from the next call. The mode is taken apart (`newMode`).
   */
  takeRecord(record: DawgRecord): boolean {
    if (record.id !== this.id) return false;
    this.#record = record;
    const before = this.#confined;
    this.#confined = Confinement.of(record, before.places);
    // Review: a grant taken back stops what still runs with it, in the chat and what it started.
    const narrowed = this.#confined.narrows(before);
    if (narrowed) for (const listener of [...this.#narrowedListeners]) listener();
    return narrowed;
  }

  /**
   * After tool calls: an index this chat read or wrote itself is no news to it. `ran` names the
   * tools that ran; a command, a skill or a subagent says nothing of the files it wrote, so after
   * one the index is read again too.
   */
  async #seen(files: readonly string[], ran: readonly string[]): Promise<void> {
    const indexPath = this.index?.indexPath;
    if (indexPath === undefined) return;
    const real = realPathOf(indexPath);
    const told = files.some((file) => realPathOf(path.resolve(this.home, file)) === real);
    if (!told && !ran.some((tool) => UNTOLD.has(tool) || tool.startsWith("mcp__"))) return;
    const { digest } = await readIndex(this.#memoryDir);
    if (digest === this.#state.seen) return;
    this.#state.seen = digest;
    await this.keep();
  }

  /** After the chat was shortened: its summary goes in the log. Never fails. */
  async log(entry: { title: string | null; summary: string; time: number }): Promise<void> {
    await logSummary(this.#dataRoot, this.#memoryDir, entry).catch(() => {});
  }

  /**
   * Kept for the next opening. Without it that one makes its start again, so no failure counts.
   *
   * One write at a time, each of the state as it is when the write begins. Two at once could land
   * in either order, and the older one would stay: a chat that planned by itself would open again
   * as if it had not. Resolves once the write of the state as it is now has ended.
   */
  keep(): Promise<void> {
    if (this.#narrowed || !this.#used) return Promise.resolve();
    // One that has not begun takes the state as it is when it does: this change goes with it.
    if (this.#keepNext !== null) return this.#keepNext;
    const next = this.#keeping.then(() => {
      this.#keepNext = null;
      return writeChatState(this.#sessionDir, this.#state).catch(() => {});
    });
    this.#keepNext = next;
    this.#keeping = next;
    return next;
  }

  /**
   * Resolves once every write asked for so far has ended. The chat's session waits for it before it
   * lets go of its transcript, so whoever opens the chat next, here or in another process, reads
   * the state it was left in: not every change waits for its write (a chat that goes into plan
   * mode by itself does not).
   */
  kept(): Promise<void> {
    return this.#keeping;
  }
}
