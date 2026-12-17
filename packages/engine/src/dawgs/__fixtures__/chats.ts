/** A whole engine with the real prompt, compaction and subagents, for the tests of chats. */
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { type ScriptReply } from "@dawg/mock-model";
import { createCompactor, createTokenEstimator } from "../../context/index.ts";
import { createPromptAssembler } from "../../prompt/index.ts";
import {
  type Harness,
  type HarnessOptions,
  startHarness,
} from "../../runtime/__fixtures__/harness.ts";
import type { Engine } from "../../runtime/engine.ts";
import type { NewDawg } from "../store.ts";

export const MAIN = { kind: "main" } as const;
export const NEW = { kind: "new" } as const;
export const say = (text: string) => ({ content: [{ type: "text" as const, text }] });

export interface Body {
  messages: { role: string; content: unknown }[];
  tools: { function: { name: string; description: string } }[];
}

export interface ChatHarness extends Harness {
  /** Makes a dawg and gives its id. */
  make(dawg?: Partial<NewDawg>, engine?: Engine): Promise<string>;
  /** A path in a dawg's folder. */
  of(id: string, ...rest: string[]): string;
  /** The conversations' requests, titles and the like left out. */
  bodies(): Body[];
  /** Every file under the data root whose path or name holds `text`. */
  filesNaming(text: string): Promise<string[]>;
}

export async function startChats(
  script: ScriptReply[] = [],
  options: Omit<HarnessOptions, "script"> = {},
): Promise<ChatHarness> {
  const estimator = createTokenEstimator();
  const h = await startHarness({
    ...options,
    mock: { contextWindow: 100_000, ...options.mock },
    script,
    engine: {
      assembler: createPromptAssembler(),
      estimator,
      compactor: createCompactor({ estimator }),
      autoMemory: true,
      subagents: true,
      // Nobody answers: what would ask is refused, unless a test says otherwise.
      capabilities: { permissionPrompts: false },
      ...options.engine,
    },
  });
  return Object.assign(h, {
    make: async (dawg: Partial<NewDawg> = {}, engine: Engine = h.engine) => {
      const rex = { name: "Rex", role: "Researcher", description: "Finds and reads sources." };
      return (await engine.dawgs.store.create({ ...rex, ...dawg })).record.id;
    },
    of: (id: string, ...rest: string[]) => path.join(h.storeRoot, "dawgs", id, ...rest),
    bodies: () =>
      h.mock.chatRequests.filter((r) => r.lane === "main").map((r) => r.body as unknown as Body),
    filesNaming: async (text: string) => {
      const names = await readdir(h.storeRoot, { recursive: true });
      const found = names.filter((name) => name.includes(text));
      const files = await Promise.all(
        found.map(async (name) => {
          // A temporary file can go between the listing and the look (`runtime.json` while it is
          // written): it names nothing that stays.
          const info = await stat(path.join(h.storeRoot, name)).catch(() => null);
          return info?.isFile() ? [name] : [];
        }),
      );
      return files.flat();
    },
  });
}

/** What every request of a conversation starts with: the system message and the tools. */
export const startOf = (body: Body | undefined) =>
  JSON.stringify([body?.messages[0], body?.tools]);
export const systemOf = (body: Body | undefined) => String(body?.messages[0]?.content);
export const toolsOf = (body: Body | undefined) => body?.tools.map((tool) => tool.function.name);
