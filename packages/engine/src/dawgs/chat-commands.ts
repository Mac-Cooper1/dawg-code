/**
 * The slash commands of a chat with a dawg (Phase 6, milestone 2): a session's, but for what a
 * chat does without (a project's instruction file, output styles, the status line), and for the
 * two that are about the dawg and not a project: `/resume` and `/memory`.
 */
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SessionSummary } from "@dawg/protocol";
import { CommandRegistry } from "../commands/registry.ts";
import { type CommandContext, CommandError, type SlashCommand } from "../commands/types.ts";
import { LOG_DIR } from "./folders.ts";
import { readIndex } from "./memory.ts";
import { ABOUT_FILE, type DawgRole } from "./role.ts";
import { INSTRUCTIONS_FILE } from "./store.ts";
import { CHAT } from "./words.ts";

const LEFT_OUT: ReadonlySet<string> = new Set(["init", "output-style", "statusline"]);

function roleOf(ctx: CommandContext): DawgRole {
  const { dawg } = ctx.session;
  if (dawg === null) throw new Error("Not a chat with a dawg.");
  return dawg;
}

const line = (chat: SessionSummary) => {
  const when = new Date(chat.lastActivityAt).toISOString().replace("T", " ").slice(0, 16);
  return `  ${chat.id}  ${when}  ${chat.title ?? CHAT.untitled}${chat.dawg?.main ? CHAT.isMain : ""}`;
};

/** `/resume`: the dawg's other chats, and opening one by its id or title. */
const resume: SlashCommand = {
  name: "resume",
  description: CHAT.resume,
  argumentHint: "[chat]",
  aliases: ["continue"],
  async run(ctx) {
    const { id, name } = roleOf(ctx);
    const chats = await ctx.engine.chats.list(id);
    if (ctx.args === "") {
      const others = chats.filter((chat) => chat.id !== ctx.session.id).slice(0, 10);
      const text =
        others.length === 0
          ? CHAT.noOthers(name)
          : [CHAT.others(name), ...others.map(line), "", CHAT.openOne].join("\n");
      return { kind: "output", text };
    }
    const wanted = ctx.args.toLowerCase();
    const byId = chats.filter((chat) => chat.id === ctx.args);
    const titled = chats.filter((chat) => (chat.title ?? "").toLowerCase() === wanted);
    const named = chats.filter((chat) => (chat.title ?? "").toLowerCase().includes(wanted));
    const found = [byId, titled, named].find((some) => some.length > 0) ?? [];
    const [chat] = found;
    if (chat === undefined) throw new CommandError(ctx.name, CHAT.noSuchChat(name, ctx.args));
    if (found.length > 1) {
      throw new CommandError(ctx.name, [CHAT.several, ...found.slice(0, 10).map(line)].join("\n"));
    }
    if (chat.id === ctx.session.id) return { kind: "output", text: CHAT.thisOne };
    const choice = { kind: "saved", sessionId: chat.id } as const;
    const session = await ctx.engine.chats.open(id, choice, { capabilities: ctx.capabilities });
    return { kind: "session", session, text: CHAT.resumed(chat.title), replaces: null };
  },
};

/** `/memory`: where what the dawg remembers is, for the person to read and change. */
const memory: SlashCommand = {
  name: "memory",
  description: CHAT.memory,
  argumentHint: null,
  async run(ctx) {
    if (ctx.args !== "") throw new CommandError(ctx.name, CHAT.notInChat(`memory ${ctx.args}`));
    const dawg = roleOf(ctx);
    const folder = dawg.memoryFolder();
    const index = dawg.index;
    const lines: string[] = [];
    if (folder === null || index === null) {
      lines.push(CHAT.noMemory(dawg.name));
    } else {
      // So there is something to open.
      await writeFile(index.indexPath, "", { flag: "wx", mode: 0o600 }).catch(() => {});
      const names = (await readdir(folder).catch(() => [])).sort();
      const topics = names.filter((name) => name.endsWith(".md"));
      lines.push(CHAT.memoryIn(dawg.name, folder), ...topics.map((name) => `  ${name}`));
      if (names.includes(LOG_DIR)) lines.push(`  ${LOG_DIR}/${CHAT.logIs}`);
      if ((await readIndex(folder)).unreadable) lines.push(CHAT.unreadableIndex(dawg.name));
    }
    const own = path.dirname(dawg.home);
    lines.push(
      "",
      CHAT.alsoRead(dawg.name),
      `  ${path.join(own, INSTRUCTIONS_FILE)}`,
      `  ${path.join(path.dirname(own), ABOUT_FILE)}${CHAT.aboutIs}`,
      "",
      CHAT.whenItCounts,
    );
    return { kind: "output", text: lines.join("\n") };
  },
};

/** The built-in commands as a chat has them. */
export function chatCommands(base: CommandRegistry): CommandRegistry {
  const registry = new CommandRegistry(
    base.list().filter((command) => !LEFT_OUT.has(command.name)),
  );
  for (const own of [resume, memory]) {
    const command = { ...own, source: "builtin" as const };
    if (registry.has(own.name)) registry.register(command, { replace: true });
  }
  const addDir = registry.get("add-dir");
  if (addDir !== undefined) {
    registry.register({ ...addDir, description: CHAT.addDir }, { replace: true });
  }
  return registry;
}

/** Refuses a command a chat does without, in words, when nothing else has its name. */
export function assertInChat(name: string, commands: CommandRegistry): void {
  const bare = name.replace(/^\//, "").toLowerCase();
  if (LEFT_OUT.has(bare) && !commands.has(bare)) throw new CommandError(bare, CHAT.notInChat(bare));
}
