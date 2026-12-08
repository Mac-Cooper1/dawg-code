/**
 * Reading the classifier's reply. Only one shape counts: a JSON object with exactly two keys,
 * `decision` ("allow" or "ask") and `reason` (a short non-empty sentence), alone in the reply or
 * in a single ```json block. Anything else is no answer, and no answer means the person is asked.
 */

export interface Verdict {
  decision: "allow" | "ask";
  reason: string;
}

/** The longest reason kept; the person reads it in a prompt or beside a tool call. */
export const REASON_MAX_CHARS = 200;

/** The reply's text without one surrounding ```json block, if it has one. */
function unfenced(text: string): string {
  const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/.exec(text);
  return match === null ? text : (match[1] as string).trim();
}

/**
 * Review (round 7): characters that change how text around them is shown without being seen
 * themselves: direction overrides and isolates (which can make a reason read backwards or hide
 * part of it), direction marks, and zero-width characters.
 */
const INVISIBLE = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

/** One line of plain text: controls and line breaks become spaces, cut to the limit. */
export function cleanReason(text: string): string {
  const flat = text.replace(INVISIBLE, "").replace(CONTROLS, " ").replace(/\s+/g, " ");
  const trimmed = flat.trim();
  return trimmed.length <= REASON_MAX_CHARS
    ? trimmed
    : `${trimmed.slice(0, REASON_MAX_CHARS - 1).trimEnd()}…`;
}

/**
 * Review (round 7): the keys of a JSON object's top level, in order, repeats kept, or null when
 * the text cannot be read that way. JSON.parse keeps only the last of two equal keys, so
 * `{"decision":"ask",...,"decision":"allow"}` would read as allow; a repeat is no answer.
 */
function topLevelKeys(body: string): string[] | null {
  const keys: string[] = [];
  let depth = 0;
  let expectKey = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] as string;
    if (ch === '"') {
      let j = i + 1;
      while (j < body.length && body[j] !== '"') j += body[j] === "\\" ? 2 : 1;
      if (j >= body.length) return null;
      if (depth === 1 && expectKey) {
        try {
          keys.push(JSON.parse(body.slice(i, j + 1)) as string);
        } catch {
          return null;
        }
        expectKey = false;
      }
      i = j;
    } else if (ch === "{" || ch === "[") {
      depth++;
      if (depth === 1 && ch === "{") expectKey = true;
    } else if (ch === "}" || ch === "]") {
      depth--;
    } else if (ch === "," && depth === 1) {
      expectKey = true;
    }
  }
  return keys;
}

/** The verdict in `text`, or null when it is not exactly the shape asked for. */
export function parseVerdict(text: string): Verdict | null {
  const body = unfenced(text.trim());
  if (!body.startsWith("{") || !body.endsWith("}")) return null;
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  const written = topLevelKeys(body);
  if (written === null || new Set(written).size !== written.length) return null;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes("decision") || !keys.includes("reason")) return null;
  const { decision, reason } = value as { decision: unknown; reason: unknown };
  if (decision !== "allow" && decision !== "ask") return null;
  if (typeof reason !== "string") return null;
  const cleaned = cleanReason(reason);
  if (cleaned === "") return null;
  return { decision, reason: cleaned };
}
