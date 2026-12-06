/**
 * What is taken out of a log line before it is written to disk or put in a diagnostics zip
 * (Phase 5, Part A, "Diagnostics": logs redact secrets and file contents by default).
 *
 * - Secrets: Authorization headers and bearer tokens, values under names that mean a secret
 *   (`apiKey`, `client_secret`, `GITHUB_TOKEN`, `DJANGO_SECRET_KEY`, `NPM_AUTH`, `GH_PAT`,
 *   `password`, a cookie), the whole of a passphrase, OAuth values (`code`, `state`, tokens) in
 *   addresses and fields, a URL's user and password, signed-URL signatures, private key blocks,
 *   and keys of the shapes services hand out (`sk-…`, `sk_live_…`, `ghp_…`, `hf_…`, `AKIA…`,
 *   `ASIA…`, `npm_…`, `pypi-…`, `dckr_pat_…`, SendGrid's `SG.…`, `shpat_…`, `lin_api_…`, JWTs and
 *   the like), an Azure connection string's `AccountKey`, a password glued to `-p` after `mysql`,
 *   `mysqldump`, `mysqladmin` or `mariadb`, and Slack webhook addresses. A value under any other
 *   name is searched too, so a key inside an error message or a tool's output is still found.
 *   Plus any exact strings the caller registers, such as a key it holds. A value that is only
 *   asterisks (GitHub Actions' `***` mask) is already hidden and stays as it is.
 * - File content: prompt and tool text (`content`, `text`, `command`, `old_string` and so on, in
 *   JSON, in JSON inside a JSON string, and as Node prints an object) becomes its length, as does
 *   what follows the description in llama-server's `got exception:` lines; a line is cut before
 *   it is searched and again after, so a log never carries a file or a conversation.
 *
 * It errs on the side of taking out too much: a log line is for finding a fault, and what it
 * loses here can be asked for. It only knows the names and shapes above, though, so the person
 * should still look before they share a log. Unquoted numbers, booleans and null after a colon
 * are kept, so token counts and flags still read.
 *
 * Moved here from the app's diagnostics (round 6) so the engine takes secrets out of a CI log
 * the same way before the person hands it to the agent (engine/src/pull-request/log.ts).
 */

export const REDACTED = "[redacted]";

/** Longer lines are cut: nothing the app logs on purpose is this long. */
export const MAX_LINE_CHARS = 2000;

/** A line is cut to this before it is searched, so a huge line costs no more than this one. */
export const MAX_SCAN_CHARS = 8000;

/** Names that hold a secret (case ignored, except the environment-variable rule). */
const SECRET_NAMES: readonly RegExp[] = [
  /(?:api[_-]?key|apikey|access[_-]?key|account[_-]?key|secret[_-]?key|secret|token|password|passwd|passphrase|private[_-]?key|credentials?|cookie)$/i,
  /(?:^|[_.-])(?:auth|pat)$/i, // NPM_AUTH, SENTRY_AUTH, _auth, GH_PAT
  /^[A-Z][A-Z0-9_]*_KEY$/, // STRIPE_KEY and other environment variables ending in _KEY
];

function isSecretName(name: string): boolean {
  return SECRET_NAMES.some((pattern) => pattern.test(name));
}

/**
 * `name: value`, `name=value`, `"name": "value"`, `\"name\": \"value\"` (JSON inside a JSON
 * string), `'name' => 'value'` (a Map as Node prints it): the name, what joins it to the value,
 * and the value. A quoted value may run to the end of the text, for a line that was cut.
 */
const NAMED_VALUE =
  /(?<![\w.$-])(\\?["']|)([\w.-]{2,64})\1(\s*(?:=>|[:=])\s*)(?:\\"((?:[^\\]|\\\\\\"|\\[^"])*\\?)(\\"|$)|"((?:[^"\\]|\\[\s\S])*\\?)("|$)|'((?:[^'\\]|\\[\s\S])*\\?)('|$)|([^\s,;&"'{}[\]()\\]+))/g;

/** Kept as they are, unquoted after a colon: a count or a flag says nothing secret. */
const PLAIN_VALUE = /^(?:true|false|null|undefined|-?\d+(?:\.\d+)?)$/i;
/** A value already masked (GitHub Actions prints a secret as `***`): kept, it says nothing. */
const MASKED_VALUE = /^\*{3,}$/;

/** OAuth's `code` and `state` as fields: kept when they read as an error code or a status. */
const OAUTH_NAME = /^(?:code|state)$/i;
const OAUTH_VALUE = /^(?=[^\s]*\d)[\w.~/+=-]{8,}$/;
const ERROR_CODE = /^[A-Z0-9_]+$/;

/** How deep a value inside a value is searched (JSON in a string in JSON, and so on). */
const MAX_DEPTH = 12;

/** Authorization, Proxy-Authorization and a passphrase: the whole rest of the value goes. */
const WHOLE_VALUE =
  /(?<![A-Za-z])((?:proxy-)?authorization|passphrase)(\\?["']?\s*[:=]\s*\\?["']?)[^"'\\\r\n]*/gi;

const BEARER = /\b(Bearer|bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g;

/**
 * A password glued to `-p` on a MySQL or MariaDB command line (`mysql -uroot -pS3cret`). Only
 * after those programs' names, so `mkdir -p` or `ssh -p 22` are left alone.
 */
const MYSQL_PASSWORD =
  /\b((?:mysql|mysqldump|mysqladmin|mysqlimport|mysqlcheck|mariadb|mariadb-dump)\b[^\r\n|;&]*?\s-p)(?!\s)[^\s'"]+/g;

/** A Slack incoming webhook: its address is the key. */
const SLACK_WEBHOOK =
  /\b(https:\/\/hooks\.slack\.com\/)(?:services|workflows|triggers)\/[A-Za-z0-9_/-]+/g;

/** OAuth values, keys and signatures in an address's query or fragment. */
const URL_PARAM =
  /([?&#;](?:code|state|code_verifier|code_challenge|access_token|refresh_token|id_token|token|private_token|client_secret|client_assertion|key|api_key|apikey|sig|signature|password|auth|x-amz-signature|x-amz-credential|x-amz-security-token)=)[^&#\s"'<>\\]+/gi;

/** `https://user:password@host`. */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"']+:[^\s/@"']+@/gi;

/**
 * A PEM private key block, across lines or on one line with `\n` escapes. One with no end line
 * (a log cut short) loses the lines after it that read as the key's body.
 */
const PRIVATE_KEY_BLOCK =
  /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----(?:[\s\S]*?-----END \1PRIVATE KEY-----|(?:(?:\\[nr]|\r?\n)[A-Za-z0-9+/=]+(?=\\[nr]|\r?\n|$))*)/g;

/** Keys of the shapes services hand out, wherever they appear. */
const KEY_SHAPES: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g, // OpenAI-style and Anthropic-style keys
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g, // Stripe secret and restricted keys
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g, // GitLab
  /\bhf_[A-Za-z0-9]{20,}/g, // Hugging Face
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key ids, long-lived and temporary
  /\bAIza[0-9A-Za-z_-]{30,}/g, // Google API keys
  /\btvly-[A-Za-z0-9_-]{10,}/g, // Tavily
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWTs
  /\bnpm_[A-Za-z0-9]{30,}/g, // npm
  /\bpypi-[A-Za-z0-9_-]{50,}/g, // PyPI
  /\bdckr_pat_[A-Za-z0-9_-]{20,}/g, // Docker Hub
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, // SendGrid
  /\bshp(?:at|ca|pa|ss)_[A-Za-z0-9]{32,}/g, // Shopify
  /\blin_api_[A-Za-z0-9]{32,}/g, // Linear
  /\bya29\.[A-Za-z0-9_-]{20,}/g, // Google OAuth access tokens
];

/** Fields that carry prompt, tool or file text. Their value becomes its length. */
const CONTENT_FIELDS = [
  "content",
  "text",
  "prompt",
  "input",
  "output",
  "command",
  "old_string",
  "new_string",
  "file_text",
  "new_source",
  "arguments",
  "stdout",
  "stderr",
  "query",
  "body",
  "reasoning",
  "reasoning_content",
  "thinking",
  "delta",
  "instructions",
  "system",
  "diff",
  "patch",
  "transcript",
].join("|");

/** `"content": "…"` in JSON and `content: '…'` as Node prints an object. */
const CONTENT_FIELD = new RegExp(
  String.raw`(?<![\w$.\\-])(["']?)(${CONTENT_FIELDS})\1(\s*:\s*)(?:"((?:[^"\\]|\\[\s\S])*\\?)("|$)|'((?:[^'\\]|\\[\s\S])*\\?)('|$))`,
  "g",
);

/** `\"content\": \"…\"`: JSON inside a JSON string. */
const ESCAPED_CONTENT_FIELD = new RegExp(
  String.raw`\\"(${CONTENT_FIELDS})\\"(\s*:\s*)\\"((?:[^\\]|\\\\\\"|\\[^"])*\\?)(\\"|$)`,
  "g",
);

/**
 * llama-server's `got exception: …`, bare or in its `{"code":…,"message":"…"}` wrapper: the
 * message can quote the model's output or the request, so only its description is kept.
 */
const EXCEPTION = /(got exception:\s*)(\{"(?:error":\{")?code":-?\d+,"message":")?([^\r\n]+)/g;
const EXCEPTION_PROSE = /^[A-Za-z0-9 ,.:;()_+/-]*/;
const MAX_EXCEPTION_PROSE = 160;

/** Private key blocks out of a whole text: run before the text is split into lines. */
export function redactPrivateKeys(text: string): string {
  if (!text.includes("PRIVATE KEY-----")) return text;
  return text.replace(PRIVATE_KEY_BLOCK, REDACTED);
}

/** Takes out secrets: see the file's comment. `extra` are exact strings to take out too. */
export function redactSecrets(text: string, extra: readonly string[] = []): string {
  let out = text;
  // Longest first, so a key that holds another goes whole.
  for (const secret of [...extra].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 4) out = out.split(secret).join(REDACTED);
  }
  out = redactPrivateKeys(out);
  out = out.replace(WHOLE_VALUE, (_match, name: string, joiner: string) => {
    return `${name}${joiner}${REDACTED}`;
  });
  out = out.replace(BEARER, (_match, scheme: string) => `${scheme} ${REDACTED}`);
  out = out.replace(MYSQL_PASSWORD, (_match, head: string) => `${head}${REDACTED}`);
  out = out.replace(SLACK_WEBHOOK, (_match, host: string) => `${host}${REDACTED}`);
  out = out.replace(URL_USERINFO, (_match, scheme: string) => `${scheme}${REDACTED}@`);
  out = out.replace(URL_PARAM, (_match, name: string) => `${name}${REDACTED}`);
  out = redactNamedValues(out, 0);
  for (const shape of KEY_SHAPES) out = out.replace(shape, REDACTED);
  return out;
}

function redactNamedValues(text: string, depth: number): string {
  return text.replace(
    NAMED_VALUE,
    (match, quote: string, name: string, joiner: string, ...groups) => {
      const [escaped, escapedClose, double, doubleClose, single, singleClose, bare] = groups as (
        | string
        | undefined
      )[];
      const open =
        escaped !== undefined
          ? '\\"'
          : double !== undefined
            ? '"'
            : single !== undefined
              ? "'"
              : "";
      const inner = escaped ?? double ?? single ?? bare ?? "";
      const close = escapedClose ?? doubleClose ?? singleClose ?? "";
      const head = `${quote}${name}${quote}${joiner}`;
      if (isSecretName(name)) {
        // A count or a flag, unquoted after a colon, is kept; `NAME=123` may be a PIN.
        const typed = !joiner.includes("=") || joiner.includes("=>");
        if (open === "" && typed && PLAIN_VALUE.test(inner)) return match;
        if (MASKED_VALUE.test(inner)) return match;
        return `${head}${open}${REDACTED}${close}`;
      }
      if (OAUTH_NAME.test(name) && OAUTH_VALUE.test(inner) && !ERROR_CODE.test(inner)) {
        return `${head}${open}${REDACTED}${close}`;
      }
      // Any other name: what is inside the value may still hold a secret.
      if (depth >= MAX_DEPTH) return match;
      return `${head}${open}${redactNamedValues(inner, depth + 1)}${close}`;
    },
  );
}

function characters(count: number): string {
  return `[${count} characters]`;
}

/** Takes out prompt, tool and file text: content fields and exception details become lengths. */
export function redactContent(text: string): string {
  return text
    .replace(EXCEPTION, (match, lead: string, wrapper: string | undefined, rest: string) => {
      const prose = EXCEPTION_PROSE.exec(rest)?.[0] ?? "";
      const colon = prose.indexOf(": ");
      const keep = (colon >= 0 ? prose.slice(0, colon + 2) : prose).slice(0, MAX_EXCEPTION_PROSE);
      if (keep.length === rest.length) return match;
      const gap = keep === "" || keep.endsWith(" ") ? "" : " ";
      return `${lead}${wrapper ?? ""}${keep}${gap}${characters(rest.length - keep.length)}`;
    })
    .replace(
      ESCAPED_CONTENT_FIELD,
      (match, field: string, joiner: string, value: string, close: string) => {
        if (value === "") return match;
        return `\\"${field}\\"${joiner}\\"${characters(value.length)}${close}`;
      },
    )
    .replace(
      CONTENT_FIELD,
      (
        match,
        quote: string,
        field: string,
        joiner: string,
        double: string | undefined,
        doubleClose: string | undefined,
        single: string | undefined,
        singleClose: string | undefined,
      ) => {
        const value = double ?? single ?? "";
        if (value === "") return match;
        const mark = double !== undefined ? '"' : "'";
        const close = double !== undefined ? doubleClose : singleClose;
        return `${quote}${field}${quote}${joiner}${mark}${characters(value.length)}${close ?? ""}`;
      },
    );
}

/**
 * Cuts a line that is too long to be anything but content. `alreadyCut` counts characters cut
 * before the line was searched, so the note says how much is missing in all.
 */
export function limitLine(line: string, max = MAX_LINE_CHARS, alreadyCut = 0): string {
  if (line.length <= max && alreadyCut === 0) return line;
  const kept = line.slice(0, max);
  return `${kept} … [${line.length - kept.length + alreadyCut} more characters]`;
}

/** Characters a key can be made of: a cut that lands inside one drops the piece. */
const KEY_CHAR = /[\w.~+/=-]/;
const LONGEST_KEY = 512;

/** The first `max` characters, less a key-like piece the cut lands in. */
function cutForScan(line: string, max: number): string {
  if (line.length <= max) return line;
  let end = max;
  if (KEY_CHAR.test(line.charAt(max))) {
    while (end > max - LONGEST_KEY && end > 0 && KEY_CHAR.test(line.charAt(end - 1))) end -= 1;
    if (end === max - LONGEST_KEY) end = max; // a run this long is not a key someone holds
  }
  return line.slice(0, end);
}

/** Everything a log line goes through before it is written: length, secrets, content, length. */
export function redactLine(line: string, extra: readonly string[] = []): string {
  const scanned = cutForScan(line, MAX_SCAN_CHARS);
  const out = redactContent(redactSecrets(scanned, extra));
  return limitLine(out, MAX_LINE_CHARS, line.length - scanned.length);
}

/** `redactLine` for every line of a whole file's text. */
export function redactText(text: string, extra: readonly string[] = []): string {
  return redactPrivateKeys(text)
    .split("\n")
    .map((line) => redactLine(line, extra))
    .join("\n");
}
