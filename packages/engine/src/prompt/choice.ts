/**
 * How each choice about a session's start is made (./sets.ts, ./project-text.ts): the engine's
 * option, else the first environment that sets the choice's variable to a value there is (`auto`
 * means the model's), else the model's own. `problem` is a sentence for the person about values
 * that were ignored, or null.
 */
export function chooseByVariable<T extends string>(input: {
  variable: string;
  values: readonly T[];
  option: T | undefined;
  environments: readonly Readonly<Record<string, string | undefined>>[];
  profile: T;
}): { id: T; problem: string | null } {
  if (input.option !== undefined) return { id: input.option, problem: null };
  const ignored: string[] = [];
  let chosen: T | undefined;
  for (const environment of input.environments) {
    const given = environment[input.variable]?.trim() ?? "";
    if (given === "") continue;
    const value = given.toLowerCase();
    if (value === "auto") break;
    chosen = input.values.find((id) => id === value);
    if (chosen !== undefined) break;
    ignored.push(JSON.stringify(given.slice(0, 40)));
  }
  const problem =
    ignored.length === 0
      ? null
      : `${input.variable} was ignored: it is set to ${[...new Set(ignored)].join(" and ")}, not to one of ${[...input.values, "auto"].join(", ")}.`;
  return { id: chosen ?? input.profile, problem };
}
