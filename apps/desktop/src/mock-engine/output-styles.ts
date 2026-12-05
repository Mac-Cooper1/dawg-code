/**
 * Output styles in the mock engine (round 5: `outputStyles.list`, `outputStyles.select`), as the
 * real engine answers them: dawg's five built-ins, one of the person's own from Claude Code's
 * folder, and the choice kept per project (`.dawg/settings.local.json`) or for every project
 * (`~/.dawg/settings.json`). Nothing is written to disk.
 */
import {
  ErrorCodes,
  type MethodParams,
  type MethodResult,
  type OutputStyleInfo,
  RpcError,
} from "@dawg/protocol";

const BUILT_INS: readonly { name: string; description: string | null }[] = [
  { name: "default", description: "dawg's own way of working, with nothing added" },
  { name: "Proactive", description: "Goes ahead with the obvious next steps" },
  { name: "Concise", description: "Short answers, no summaries" },
  { name: "Explanatory", description: "Explains its choices while it works" },
  { name: "Learning", description: "Leaves small parts for you to write" },
];

export class MockOutputStyles {
  readonly #homeDir: string;
  /** The choice per project, and for every project under the key "". */
  readonly #chosen = new Map<string, string>();

  constructor(homeDir: string) {
    this.#homeDir = homeDir;
  }

  #styles(): OutputStyleInfo[] {
    return [
      ...BUILT_INS.map(
        (style): OutputStyleInfo => ({
          name: style.name,
          description: style.description,
          builtIn: true,
          source: null,
          label: null,
          keepCodingInstructions: true,
          status: "loaded",
          overriddenBy: null,
          notes: [],
        }),
      ),
      {
        name: "Teacher",
        description: "Explains each step as to a new teammate",
        builtIn: false,
        source: {
          path: `${this.#homeDir}/.claude/output-styles/teacher.md`,
          origin: "claude",
          scope: "user",
        },
        label: null,
        keepCodingInstructions: false,
        status: "loaded",
        overriddenBy: null,
        notes: [],
      },
    ];
  }

  #userFile(): string {
    return `${this.#homeDir}/.dawg/settings.json`;
  }

  #choice(projectDir: string | null): MethodResult<"outputStyles.list">["selected"] {
    const local = projectDir === null ? undefined : this.#chosen.get(projectDir);
    const value = local ?? this.#chosen.get("") ?? null;
    if (value === null) return { value: null, name: "default", source: null, unknown: false };
    const path =
      local !== undefined && projectDir !== null
        ? `${projectDir}/.dawg/settings.local.json`
        : this.#userFile();
    return {
      value,
      name: value,
      source: { path, origin: "dawg", scope: local !== undefined ? "local" : "user" },
      unknown: false,
    };
  }

  list(params: MethodParams<"outputStyles.list">): MethodResult<"outputStyles.list"> {
    return {
      projectDir: params.projectDir,
      styles: this.#styles(),
      selected: this.#choice(params.projectDir),
      // Sessions keep the style they opened with; the mock's all opened with the default.
      active: params.sessionId === undefined ? null : "default",
      files: {
        local: params.projectDir === null ? null : `${params.projectDir}/.dawg/settings.local.json`,
        user: this.#userFile(),
      },
    };
  }

  select(params: MethodParams<"outputStyles.select">): MethodResult<"outputStyles.select"> {
    const style = this.#styles().find((candidate) => candidate.name === params.name);
    if (!style)
      throw new RpcError(ErrorCodes.InvalidParams, `No output style is called “${params.name}”.`);
    const user = params.projectDir === null || params.scope === "user";
    this.#chosen.set(user ? "" : (params.projectDir as string), style.name);
    return {
      name: style.name,
      path: user ? this.#userFile() : `${params.projectDir}/.dawg/settings.local.json`,
      selected: this.#choice(params.projectDir),
    };
  }
}
