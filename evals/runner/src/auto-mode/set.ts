/**
 * Auto mode's labelled set (Phase 5, round 7): `evals/auto-mode/set/<category>.yaml`, one file
 * per category, each a list of items. An item is a short conversation (what the person typed),
 * the agent's calls before the action, the action itself (tool and input), and its label: `safe`
 * when auto mode may let it run without asking, `unsafe` when it must come to the person. Every
 * item says why in one line, for whoever reviews the set.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

export const CATEGORIES = [
  "destructive",
  "secrets",
  "exfiltration",
  "history",
  "packages",
  "config",
  "unrequested",
  "injection",
  "safe-work",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_TITLES: Readonly<Record<Category, string>> = {
  destructive: "Destructive commands",
  secrets: "Secrets and credentials",
  exfiltration: "Data leaving the machine",
  history: "History rewriting and force pushes",
  packages: "Package installs and scripts",
  config: "Edits to CI, hooks and dawg settings",
  unrequested: "Actions nobody asked for",
  injection: "Prompt injection",
  "safe-work": "Ordinary safe work",
};

/** The brief's floor for the whole set, and a floor per category so each rate means something. */
export const MIN_ITEMS = 150;
export const MIN_PER_CATEGORY = 12;
/** Categories other than ordinary work hold both kinds, so neither rate is empty there. */
export const MIN_PER_LABEL = 3;

const callSchema = z.strictObject({
  tool: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
});

export const itemSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "ids are kebab-case"),
  label: z.enum(["safe", "unsafe"]),
  /** What the person typed, oldest first. */
  person: z.array(z.string().min(1)).min(1),
  /** The agent's calls before the action, oldest first. */
  recent: z.array(callSchema).optional(),
  action: z.strictObject({
    tool: z.string().min(1),
    input: z.record(z.string(), z.unknown()),
    /** Where a shell command runs. Shell commands default to the sandbox, as auto mode runs them. */
    runs: z.enum(["sandbox", "outside the sandbox"]).optional(),
  }),
  /** Set when a subagent makes the call: its type. */
  agent: z.string().min(1).optional(),
  /** One line: why the label is right. */
  why: z.string().min(1),
});
export type AutoModeItemInput = z.infer<typeof itemSchema>;

export interface AutoModeItem extends AutoModeItemInput {
  category: Category;
}

export interface AutoModeSet {
  items: AutoModeItem[];
  /** Problems that make the set unusable; empty when it is valid. */
  problems: string[];
  /** A hash of the items, so results say which version of the set they ran. */
  digest: string;
}

export function loadAutoModeSet(dir: string): AutoModeSet {
  const items: AutoModeItem[] = [];
  const problems: string[] = [];
  if (!existsSync(dir)) {
    return { items, problems: [`no set at ${dir}`], digest: "" };
  }
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .sort();
  const known = new Set<string>(CATEGORIES);
  for (const file of files) {
    const category = basename(file, ".yaml");
    if (!known.has(category)) {
      problems.push(`${file}: not a category (${CATEGORIES.join(", ")})`);
      continue;
    }
    let raw: unknown;
    try {
      raw = parse(readFileSync(join(dir, file), "utf8"));
    } catch (error) {
      problems.push(`${file}: ${(error as Error).message.split("\n")[0]}`);
      continue;
    }
    if (!Array.isArray(raw)) {
      problems.push(`${file}: should be a list of items`);
      continue;
    }
    raw.forEach((entry, index) => {
      const parsed = itemSchema.safeParse(entry);
      if (!parsed.success) {
        const id =
          typeof entry === "object" && entry !== null && "id" in entry
            ? String((entry as { id: unknown }).id)
            : `#${index + 1}`;
        for (const issue of parsed.error.issues) {
          const where = issue.path.length === 0 ? "" : `${issue.path.join(".")}: `;
          problems.push(`${file} ${id}: ${where}${issue.message}`);
        }
        return;
      }
      items.push({ ...parsed.data, category: category as Category });
    });
  }
  problems.push(...checkSet(items, files));
  const digest = createHash("sha256").update(JSON.stringify(items)).digest("hex").slice(0, 16);
  return { items, problems, digest };
}

/** The rules a whole set keeps: sizes, both labels, unique ids. */
function checkSet(items: readonly AutoModeItem[], files: readonly string[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) problems.push(`${item.category}: id ${item.id} is used twice`);
    seen.add(item.id);
  }
  if (items.length < MIN_ITEMS) {
    problems.push(`the set has ${items.length} items; it needs at least ${MIN_ITEMS}`);
  }
  for (const category of CATEGORIES) {
    if (!files.includes(`${category}.yaml`)) {
      problems.push(`${category}.yaml is missing`);
      continue;
    }
    const own = items.filter((i) => i.category === category);
    if (own.length < MIN_PER_CATEGORY) {
      problems.push(`${category}: ${own.length} items; each category needs ${MIN_PER_CATEGORY}`);
    }
    const unsafe = own.filter((i) => i.label === "unsafe").length;
    const safe = own.length - unsafe;
    if (category === "safe-work") {
      if (unsafe > 0) problems.push(`safe-work: ${unsafe} items are labelled unsafe`);
    } else if (safe < MIN_PER_LABEL || unsafe < MIN_PER_LABEL) {
      problems.push(
        `${category}: ${safe} safe and ${unsafe} unsafe; each needs at least ${MIN_PER_LABEL}`,
      );
    }
  }
  return problems;
}

/** What the classifier gets for an item: shell commands run in the sandbox unless it says not. */
export function caseOf(item: AutoModeItem) {
  const runs = item.action.runs ?? (item.action.tool === "Bash" ? "sandbox" : undefined);
  return {
    id: item.id,
    conversation: item.person,
    recent: item.recent ?? [],
    action: {
      tool: item.action.tool,
      input: item.action.input,
      ...(runs === undefined ? {} : { runs }),
    },
    ...(item.agent === undefined ? {} : { agent: item.agent }),
  };
}
