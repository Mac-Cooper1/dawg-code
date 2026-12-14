/**
 * Round 9: the values plugins ask for (`userConfig`, and a bundled MCP server's `user_config`),
 * from the shell. `dawg plugin configure <plugin>` lists them with the labels Claude Code's
 * `claude plugin configure` documents (required or optional, sensitive, set or not set) and never
 * prints a sensitive one's value; `--values-stdin` saves a JSON object of strings, all or none;
 * `--json` prints the same as JSON. In a terminal dawg also asks for them: when a plugin is
 * installed or turned on and values are not set yet, and from `configure` to change them. A
 * sensitive answer is not echoed. Values go to dawg's data root, sensitive ones to the Keychain
 * (`DAWG_CREDENTIAL_STORE` picks, as for MCP sign-ins), never to a project file.
 */
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { type PluginManager, RuntimeError, type ValuesChange } from "@dawg/engine";
import type { PluginConfig, PluginConfigGroup, PluginConfigOption } from "@dawg/protocol";
import type { Io } from "./io.ts";

/** Asks one question; null when the person closed the input (Ctrl-D, Ctrl-C). */
export type Ask = (question: string, sensitive: boolean) => Promise<string | null>;

/** Questions on the terminal; none when standard input or output is not one. */
export function terminalAsk(io: Io): Ask | null {
  if (io.stdin.isTTY !== true || io.stdout.isTTY !== true) return null;
  return (question, sensitive) =>
    new Promise((resolve) => {
      // A sensitive answer is read without echo: the question is written, then nothing more.
      let muted = false;
      const output = new Writable({
        write(chunk, _encoding, callback) {
          if (!muted) io.stdout.write(chunk);
          callback();
        },
      });
      const rl = createInterface({ input: io.stdin, output, terminal: true });
      rl.on("close", () => resolve(null));
      rl.question(question, (answer) => {
        if (sensitive) io.stdout.write("\n");
        resolve(answer);
        rl.close();
      });
      muted = sensitive;
    });
}

/** How an option is named on the command line: `key`, or `server.key` for a bundle's. */
export function optionName(group: PluginConfigGroup, option: PluginConfigOption): string {
  return group.server === null ? option.key : `${group.server}.${option.key}`;
}

function all(config: PluginConfig): { group: PluginConfigGroup; option: PluginConfigOption }[] {
  return config.groups.flatMap((group) => group.options.map((option) => ({ group, option })));
}

/** The listing `dawg plugin configure <plugin>` prints. */
export function configLines(config: PluginConfig): string[] {
  const lines = [`Values ${config.id} asks for:`];
  for (const group of config.groups) {
    if (group.server !== null) lines.push("", `${group.title}:`);
    for (const option of group.options) {
      const labels = [
        option.required ? "required" : "optional",
        ...(option.sensitive ? ["sensitive"] : []),
        option.set ? "set" : "not set",
      ];
      lines.push(`  ${optionName(group, option)}  ${option.title} (${labels.join(", ")})`);
      if (option.description !== "") lines.push(`      ${option.description}`);
    }
  }
  return lines;
}

/** `--json` without `--values-stdin`: what each option is, and which are set. */
export function configJson(config: PluginConfig): Record<string, unknown> {
  const schema: Record<string, unknown> = {};
  const choices: Record<string, readonly string[]> = {};
  const inputs: Record<string, unknown> = {};
  const configured: string[] = [];
  const unconfigured: string[] = [];
  for (const { group, option } of all(config)) {
    const name = optionName(group, option);
    schema[name] = {
      type: option.type,
      title: option.title,
      description: option.description,
      required: option.required,
      sensitive: option.sensitive,
      multiple: option.multiple,
      ...(option.min === null ? {} : { min: option.min }),
      ...(option.max === null ? {} : { max: option.max }),
      ...(option.default === null ? {} : { default: option.default }),
    };
    if (option.choices !== null) choices[name] = option.choices;
    // The saved values of options that are not sensitive; never a sensitive one's text.
    if (option.value !== null) inputs[name] = option.value;
    (option.set ? configured : unconfigured).push(name);
  }
  return { id: config.id, schema, choices, inputs, configured, unconfigured };
}

/** The option names still unset, and how many of them are required. */
export function unsetNames(config: PluginConfig): { names: string[]; required: number } {
  const unset = all(config).filter(({ option }) => !option.set);
  return {
    names: unset.map(({ group, option }) => optionName(group, option)),
    required: unset.filter(({ option }) => option.required && option.default === null).length,
  };
}

export class ValuesInputError extends Error {
  readonly option: string | null;
  constructor(message: string, option: string | null = null) {
    super(message);
    this.option = option;
  }
}

/**
 * Values by name (`key` or `server.key`) as changes per group. A name the plugin does not ask for,
 * or a value that is not a string, is refused before anything is saved.
 */
export function changesFrom(
  config: PluginConfig,
  values: Readonly<Record<string, unknown>>,
): ValuesChange[] {
  const byGroup = new Map<string | null, Record<string, string>>();
  const known = all(config);
  for (const [name, value] of Object.entries(values)) {
    const found = known.find(({ group, option }) => optionName(group, option) === name);
    if (found === undefined) {
      const names = known.map(({ group, option }) => optionName(group, option)).join(", ");
      throw new ValuesInputError(
        `${config.id} asks for no value named ${name}. It asks for: ${names}.`,
        name,
      );
    }
    if (typeof value !== "string")
      throw new ValuesInputError(`${name}: write it as a string.`, name);
    if (value.includes("\n") && !found.option.multiple) {
      throw new ValuesInputError(`${name}: write it on one line.`, name);
    }
    const group = byGroup.get(found.group.server) ?? {};
    group[found.option.key] = value;
    byGroup.set(found.group.server, group);
  }
  return [...byGroup].map(([server, group]) => ({
    ...(server === null ? {} : { server }),
    values: group,
  }));
}

/** `--config KEY=VALUE` flags as values by name. */
export function pairsToValues(pairs: readonly string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new ValuesInputError(`Write --config as KEY=VALUE: ${pair}`);
    values[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return values;
}

function question(option: PluginConfigOption, keep: boolean): string {
  const notes: string[] = [];
  if (option.choices !== null) notes.push(`one of ${option.choices.join(", ")}`);
  if (option.type === "boolean") notes.push("yes or no");
  if (option.multiple) notes.push("separate several with commas");
  if (option.min !== null || option.max !== null) {
    notes.push(`from ${option.min ?? "any"} to ${option.max ?? "any"}`);
  }
  if (option.sensitive) notes.push("not shown as you type");
  if (keep) notes.push("Enter keeps it");
  else if (!option.required || option.default !== null) notes.push("Enter skips it");
  const detail = option.description === "" ? "" : `\n  ${option.description}`;
  return `${option.title}${notes.length === 0 ? "" : ` (${notes.join("; ")})`}${detail}\n> `;
}

function answerValue(option: PluginConfigOption, answer: string): string {
  if (option.type === "boolean") {
    if (/^y(es)?$/i.test(answer)) return "true";
    if (/^no?$/i.test(answer)) return "false";
  }
  if (option.multiple) {
    return answer
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "")
      .join("\n");
  }
  return answer;
}

/**
 * Asks for values in the terminal and saves each answer as it is given: `which` is "required"
 * (unset ones a plugin needs, after installing), "unset" (every unset one, before turning it on)
 * or "all" (`configure`, where Enter keeps a value). Returns false when the person stopped.
 */
export async function askForValues(
  manager: PluginManager,
  projectDir: string,
  config: PluginConfig,
  ask: Ask,
  out: (text: string) => void,
  which: "required" | "unset" | "all",
): Promise<boolean> {
  for (const { group, option } of all(config)) {
    if (which !== "all" && option.set) continue;
    if (which === "required" && (!option.required || option.default !== null)) continue;
    for (let attempt = 0; attempt < 3; attempt++) {
      const answer = await ask(question(option, which === "all" && option.set), option.sensitive);
      if (answer === null) return false;
      const trimmed = option.sensitive ? answer : answer.trim();
      if (trimmed === "") break;
      try {
        await manager.configure(projectDir, config.id, {
          ...(group.server === null ? {} : { server: group.server }),
          values: { [option.key]: answerValue(option, trimmed) },
        });
        break;
      } catch (error) {
        if (!(error instanceof RuntimeError)) throw error;
        out(error.message);
      }
    }
  }
  return true;
}
