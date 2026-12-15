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
import type { Dawg } from "@dawg/protocol";
import { SubagentManager } from "../agents/manager.ts";
import { MEMORY_TOOLS, realPathOf } from "../agents/memory.ts";
import { AgentRegistry } from "../agents/registry.ts";
import type { PromptPrefix } from "../contracts/prompt.ts";
import type { AnyTool } from "../contracts/tools.ts";
import { MCP_RESOURCE_TOOLS } from "../mcp/resource-tools.ts";
import { callMcpTool, toolSearchTool } from "../mcp/tools.ts";
import type { MemoryIndex } from "../memory/index.ts";
import { PREVIEW_TOOLS } from "../preview/tools.ts";
import { toToolSchema } from "../prompt/assembler.ts";
import { ALL_GUIDANCE_TEXT } from "../prompt/guidance.ts";
import { localDate } from "../runtime/known.ts";
import { skillTool } from "../skills/tool.ts";
import { CODE_TOOLS, CORE_TOOLS, SCHEDULING_TOOLS, WEB_TOOLS } from "../tools/index.ts";
import { INTERACTIVE_TOOLS } from "../tools/interactive/index.ts";
import { type ChatState, prefixOf, readChatState, writeChatState } from "./chat-state.ts";
import { Confinement, type SessionConfinement } from "./confinement.ts";
import { DAWG_CORE, memoryChangedNote, memoryText, movedNote, ownText } from "./core.ts";
import { readStart } from "./files.ts";
import { HOME_DIR, isItself, LOG_DIR, MEMORY_DIR } from "./folders.ts";
import { DawgHandoffs, type RanEntry } from "./handoffs.ts";
import { digestOf, logSummary, readIndex } from "./memory.ts";
import type { DawgRecord } from "./record.ts";
import { loadDawgSettings } from "./settings.ts";
import type { DawgStore } from "./store.ts";
import { teamText } from "./team.ts";
import { CHAT, HANDOFFS } from "./words.ts";

/** About the person, for every dawg. Only the person writes it. */
export const ABOUT_FILE = "ABOUT.md";
const MAX_ABOUT_BYTES = 8 * 1024;
/** Tools that change files without saying which; MCP tools are such too. */
const UNTOLD = new Set(["Bash", "Monitor", "Skill", "Agent"]);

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
  /** Milestone 3: this chat changed the record (an "always allow"): its other chats take it. */
  recordChanged?: (record: DawgRecord) => void;
  /**
   * Milestone 6: the runs of the dawg that ended after a time, for a chat's next turn. Absent for
   * a run, which is not told of others.
   */
  ran?: (since: number) => readonly RanEntry[];
  now?: () => number;
}

export class DawgRole {
  readonly id: string;
  readonly home: string;
  /** In place of the core instructions. */
  readonly systemText = DAWG_CORE;
  readonly chooseMode: (mode: Dawg["mode"]) => Promise<void>;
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
  #used: boolean;
  /** The digest of the index that `memory` shows. */
  #shown = digestOf("");
  /** This opening offers fewer tools than the dawg has (a program's choice): not kept. */
  #narrowed = false;
  readonly #ran: ((since: number) => readonly RanEntry[]) | null;
  /** When this chat was opened: runs before it are no news to a chat that has no record of any. */
  readonly #opened: number;

  private constructor(input: DawgRoleInput, state: ChatState) {
    this.id = input.record.id;
    this.home = path.join(input.store.folder(this.id), HOME_DIR);
    this.chooseMode = input.chooseMode;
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
    this.#opened = (input.now ?? Date.now)();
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
    const list = this.#record.tools;
    if (list === "all") return [...offered];
    const kept = new Set([...list, ...MEMORY_TOOLS, skillTool.name]);
    return offered.filter((tool) => kept.has(tool.name));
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

  /** The chat's first message is about to be written: the start is sent from now on. */
  async begin(): Promise<void> {
    this.#used = true;
    await this.keep();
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
    if (notes.length > 0) await this.keep();
    await this.#readRecord();
    return notes;
  }

  /**
   * Milestone 6: at the start of a turn, the work its dawg did for teammates since this chat's last
   * turn, one line each, or null for none. Told once.
   */
  async ranNote(): Promise<string | null> {
    const ran = this.#ran?.(this.#state.ranSeen ?? this.#opened) ?? [];
    const last = ran.at(-1);
    if (last === undefined) return null;
    const log = path.join(this.#memoryDir, LOG_DIR, `${localDate(last.time)}.md`);
    this.#state.ranSeen = last.time;
    await this.keep();
    return HANDOFFS.ranNote(ran.map(DawgHandoffs.ranLine), log);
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

  async #readRecord(): Promise<void> {
    this.takeRecord(
      await this.#store.get(this.id).then(
        ({ record }) => record,
        () => this.#record,
      ),
    );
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
  async touched(files: readonly string[], ran: readonly string[] = []): Promise<void> {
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

  /** Kept for the next opening. Without it that one makes its start again, so no failure counts. */
  async keep(): Promise<void> {
    if (this.#narrowed || !this.#used) return;
    await writeChatState(this.#sessionDir, this.#state).catch(() => {});
  }
}
