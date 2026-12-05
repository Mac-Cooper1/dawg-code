/**
 * The built-in output styles the docs list (code.claude.com/docs/en/output-styles, "Built-in
 * output styles"): Default, which adds nothing, and four that each keep dawg's own instructions
 * and add their own. Their names are the documented values of `outputStyle` (case-sensitive);
 * their instructions are the engine's, written in dawg's own words (engine/src/output-styles).
 */

/** `outputStyle`'s value for no style, as `/output-style` lists it. */
export const DEFAULT_OUTPUT_STYLE = "default";

export interface BuiltInOutputStyle {
  name: string;
  description: string;
}

export const BUILT_IN_OUTPUT_STYLES: readonly BuiltInOutputStyle[] = [
  {
    name: DEFAULT_OUTPUT_STYLE,
    description: "dawg's own instructions for software work, with nothing added",
  },
  {
    name: "Proactive",
    description: "Starts work at once and makes sensible assumptions about routine choices",
  },
  {
    name: "Concise",
    description: "Leads with the result and leaves out preamble, narration and recaps",
  },
  {
    name: "Explanatory",
    description: "Adds short Insight notes on why the code is written the way it is",
  },
  {
    name: "Learning",
    description: "Explains its choices and leaves small pieces of code for you to write",
  },
];

/** The built-in style with this exact name, if any. */
export function builtInOutputStyle(name: string): BuiltInOutputStyle | null {
  return BUILT_IN_OUTPUT_STYLES.find((style) => style.name === name) ?? null;
}
