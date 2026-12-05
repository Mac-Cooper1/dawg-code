/**
 * What a log line loses before it is written or exported: secrets and prompt or file text. The
 * values here are made up, in the shapes the real ones have. Each key-shaped one is joined from
 * pieces when the test runs, so the source never holds a whole one: secret scanners (GitHub's
 * among them) read the source and can't tell a made-up key from a leaked one.
 */
import { describe, expect, it } from "vitest";
import {
  limitLine,
  MAX_LINE_CHARS,
  MAX_SCAN_CHARS,
  REDACTED,
  redactContent,
  redactLine,
  redactSecrets,
  redactText,
} from "./redact.ts";

const OPENAI_STYLE = ["sk-proj-", "AbCdEfGhIjKlMnOpQrStUv0123456789"].join("");
const GITHUB = ["ghp_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("");
const JWT = [
  "eyJhbGciOiJIUzI1NiJ9",
  ".eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36P",
].join("");
const HUGGING_FACE = ["hf_", "abcdefghijklmnopqrstuvwxyz"].join("");
const AWS = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
const AWS_TEMPORARY = ["ASIA", "ABCDEFGHIJKLMNOP"].join("");
const STRIPE = ["sk_live_", "abcdef1234567890"].join("");
const STRIPE_RESTRICTED = ["rk_live_", "abcdef1234567890"].join("");
/** The middle of a private key block's first and last lines. */
const PRIVATE_KEY = ["PRIVATE", " KEY"].join("");

describe("redactSecrets", () => {
  it("takes out Authorization headers, in a header line and in JSON", () => {
    expect(redactSecrets("Authorization: Bearer abc.def.ghi-jkl")).toBe(
      `Authorization: ${REDACTED}`,
    );
    expect(redactSecrets('{"authorization":"Basic dXNlcjpwYXNz","accept":"*/*"}')).toBe(
      `{"authorization":"${REDACTED}","accept":"*/*"}`,
    );
    expect(redactSecrets("proxy-authorization=Token 0123456789abcdef")).toBe(
      `proxy-authorization=${REDACTED}`,
    );
  });

  it("takes out bearer tokens wherever they are", () => {
    expect(redactSecrets("retrying with Bearer 0123456789abcdefXYZ after 401")).toBe(
      `retrying with Bearer ${REDACTED} after 401`,
    );
  });

  it("takes out values under names that mean a secret, and keeps counts and flags", () => {
    expect(redactSecrets('{"apiKey":"abc123def456","model":"qwen"}')).toBe(
      `{"apiKey":"${REDACTED}","model":"qwen"}`,
    );
    expect(redactSecrets("GITHUB_TOKEN=abcdef123456 PATH=/usr/bin")).toBe(
      `GITHUB_TOKEN=${REDACTED} PATH=/usr/bin`,
    );
    expect(redactSecrets("client_secret: 'shh-it-is-secret'")).toBe(`client_secret: '${REDACTED}'`);
    expect(redactSecrets('{"password":"hunter22","cookie":"sid=1"}')).toBe(
      `{"password":"${REDACTED}","cookie":"${REDACTED}"}`,
    );
    // Not secrets: a count, a flag, a name that only contains a secret word.
    const kept = '{"max_tokens":4096,"hasKey":true,"refresh_token":null,"tokenizer":"bpe"}';
    expect(redactSecrets(kept)).toBe(kept);
  });

  it("takes out OAuth values and keys in addresses, and a URL's user and password", () => {
    expect(
      redactSecrets("GET http://127.0.0.1:53111/callback?code=4/0AbCdEf&state=xyz123&scope=read"),
    ).toBe(`GET http://127.0.0.1:53111/callback?code=${REDACTED}&state=${REDACTED}&scope=read`);
    expect(redactSecrets("https://example.com/v1?key=AIzaFAKE&alt=json")).toBe(
      `https://example.com/v1?key=${REDACTED}&alt=json`,
    );
    expect(redactSecrets("connecting to https://me:pa55word@llm.example.com/v1")).toBe(
      `connecting to https://${REDACTED}@llm.example.com/v1`,
    );
  });

  it("takes out keys of the shapes services hand out", () => {
    const line = `tried ${OPENAI_STYLE}, then ${GITHUB}, then ${JWT}, then ${HUGGING_FACE}`;
    const out = redactSecrets(line);
    for (const secret of [OPENAI_STYLE, GITHUB, JWT, HUGGING_FACE]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toBe(`tried ${REDACTED}, then ${REDACTED}, then ${REDACTED}, then ${REDACTED}`);
    expect(redactSecrets(`${AWS} is AWS`)).toBe(`${REDACTED} is AWS`);
  });

  it("searches inside a value whose name is not a secret's", () => {
    expect(redactSecrets('{"output":"OPENAI_API_KEY=abcdef1234567890\\nPATH=/bin"}')).toBe(
      `{"output":"OPENAI_API_KEY=${REDACTED}\\nPATH=/bin"}`,
    );
    expect(redactSecrets('{"error":"bad header X-Api-Key: abcdef1234567890"}')).toBe(
      `{"error":"bad header X-Api-Key: ${REDACTED}"}`,
    );
    expect(redactSecrets('{"message":"login failed for password=hunter2hunter2","n":1}')).toBe(
      `{"message":"login failed for password=${REDACTED}","n":1}`,
    );
    expect(redactSecrets("PATH=/usr/bin:FOO_TOKEN=abcdef123")).toBe(
      `PATH=/usr/bin:FOO_TOKEN=${REDACTED}`,
    );
    // JSON inside a JSON string, and a Map as Node prints it.
    expect(redactSecrets('"{\\"apiKey\\":\\"abcdef1234567890\\"}"')).toBe(
      `"{\\"apiKey\\":\\"${REDACTED}\\"}"`,
    );
    expect(redactSecrets("Map(1) { 'token' => 'abcdef1234567890' }")).toBe(
      `Map(1) { 'token' => '${REDACTED}' }`,
    );
  });

  it("keeps only unquoted numbers and flags after a colon", () => {
    expect(redactSecrets('{"password":"12345678"}')).toBe(`{"password":"${REDACTED}"}`);
    expect(redactSecrets("DB_PASSWORD=73915508")).toBe(`DB_PASSWORD=${REDACTED}`);
    expect(redactSecrets('{"token":true,"secret":4096}')).toBe('{"token":true,"secret":4096}');
  });

  it("knows more names: *_SECRET_KEY, *_AUTH, *_PAT, *_KEY, and a passphrase's every word", () => {
    const env = [
      "DJANGO_SECRET_KEY=django-insecure-abcdefghijklmnop",
      "NPM_AUTH=abcdef1234567890",
      "SENTRY_AUTH=sntrys_abcdefghijklmnop",
      "GH_PAT=abcdef1234567890xyz",
      "STRIPE_KEY=whsec_abcdefghij",
      "GPG_PASSPHRASE=correct horse battery staple",
      "passphrase: correct horse battery staple",
    ];
    expect(env.map((line) => redactSecrets(line))).toEqual([
      `DJANGO_SECRET_KEY=${REDACTED}`,
      `NPM_AUTH=${REDACTED}`,
      `SENTRY_AUTH=${REDACTED}`,
      `GH_PAT=${REDACTED}`,
      `STRIPE_KEY=${REDACTED}`,
      `GPG_PASSPHRASE=${REDACTED}`,
      `passphrase: ${REDACTED}`,
    ]);
    // Names that only end like one stay: a compat flag, a sort key in lower case.
    const kept = '{"compat":"yes","sort_key":"name","oauth_state":"done"}';
    expect(redactSecrets(kept)).toBe(kept);
  });

  it("takes out OAuth codes and states as fields too, and keeps error codes and statuses", () => {
    expect(redactSecrets('{"code":"4/0AdQt8qh-abcdef","state":"xyz123abc"}')).toBe(
      `{"code":"${REDACTED}","state":"${REDACTED}"}`,
    );
    const kept = '{"code":"ENOENT","state":"loading","error":{"code":"ERR_HTTP2_STREAM_ERROR"}}';
    expect(redactSecrets(kept)).toBe(kept);
    expect(redactSecrets('{"code":500}')).toBe('{"code":500}');
  });

  it("takes out signed-URL signatures and GitLab's private_token", () => {
    expect(
      redactSecrets("https://s3/x?X-Amz-Credential=AKIA%2Fabc&X-Amz-Signature=deadbeef&a=1"),
    ).toBe(`https://s3/x?X-Amz-Credential=${REDACTED}&X-Amz-Signature=${REDACTED}&a=1`);
    expect(redactSecrets("https://gitlab.example/x?private_token=abcdef12345")).toBe(
      `https://gitlab.example/x?private_token=${REDACTED}`,
    );
  });

  it("takes out Stripe keys, temporary AWS keys and private key blocks", () => {
    expect(redactSecrets(`${STRIPE} ${STRIPE_RESTRICTED}`)).toBe(`${REDACTED} ${REDACTED}`);
    expect(redactSecrets(`id ${AWS_TEMPORARY}`)).toBe(`id ${REDACTED}`);
    // On one line with escaped line breaks, as in a JSON string.
    expect(
      redactSecrets(
        `{"output":"-----BEGIN RSA ${PRIVATE_KEY}-----\\nMIIEowFAKE\\n-----END RSA ${PRIVATE_KEY}-----\\nnext"}`,
      ),
    ).toBe(`{"output":"${REDACTED}\\nnext"}`);
  });

  it("takes out exact strings the caller names", () => {
    expect(redactSecrets("the key is plain-old-word", ["plain-old-word"])).toBe(
      `the key is ${REDACTED}`,
    );
    // Too short to be a secret: taking it out would blank out ordinary words.
    expect(redactSecrets("abc", ["abc"])).toBe("abc");
    // One that holds another goes whole.
    expect(redactSecrets("x long-word-key y", ["word", "long-word-key"])).toBe(`x ${REDACTED} y`);
  });

  it("leaves ordinary lines alone", () => {
    const line = "[engine-host] session s1: turn finished in 4.2 s (812 tokens)";
    expect(redactSecrets(line)).toBe(line);
  });
});

describe("redactContent", () => {
  it("replaces prompt, tool and file text with its length", () => {
    const line = JSON.stringify({
      type: "tool_use",
      input: { command: "cat ~/.ssh/id_rsa", old_string: "a", new_string: "" },
      text: "Here is the file you asked for",
    });
    expect(redactContent(line)).toBe(
      '{"type":"tool_use","input":{"command":"[17 characters]","old_string":"[1 characters]","new_string":""},"text":"[30 characters]"}',
    );
  });

  it("measures content as Node prints an object, and in JSON inside a JSON string", () => {
    expect(redactContent("{ role: 'user', content: 'secret prompt text' }")).toBe(
      "{ role: 'user', content: '[18 characters]' }",
    );
    expect(redactContent(`{ text: "it's secret" }`)).toBe('{ text: "[11 characters]" }');
    expect(redactContent('"{\\"content\\":\\"my secret prompt\\"}"')).toBe(
      '"{\\"content\\":\\"[16 characters]\\"}"',
    );
    // Not a content field: a name that only contains one.
    expect(redactContent("{ context: 'kept' }")).toBe("{ context: 'kept' }");
  });

  it("keeps only the description of llama-server's exceptions", () => {
    expect(
      redactContent(
        'srv  operator(): got exception: Failed to parse tool call arguments as JSON: {"file_path":"/x","content":"PRIVATE',
      ),
    ).toBe(
      "srv  operator(): got exception: Failed to parse tool call arguments as JSON: [36 characters]",
    );
    expect(
      redactContent(
        'got exception: {"code":500,"message":"Failed to parse input: PRIVATE FILE TEXT","type":"server_error"}',
      ),
    ).toBe('got exception: {"code":500,"message":"Failed to parse input: [41 characters]');
    expect(redactContent("got exception: Connection refused")).toBe(
      "got exception: Connection refused",
    );
  });

  it("keeps escaped quotes inside the value it measures", () => {
    // `say \"hi\"` as written in the JSON: ten characters.
    expect(redactContent('{"prompt":"say \\"hi\\""}')).toBe('{"prompt":"[10 characters]"}');
  });
});

describe("redactLine and redactText", () => {
  it("cuts a line that is too long to be anything but content", () => {
    const long = "x".repeat(MAX_LINE_CHARS + 50);
    expect(limitLine(long)).toBe(`${"x".repeat(MAX_LINE_CHARS)} … [50 more characters]`);
    expect(limitLine("short")).toBe("short");
  });

  it("searches only the first part of a huge line, and never leaves half a key", () => {
    const apiKey = ["sk-", "abcdefghijklmnopqrstu"].join("");
    const content = `{"content":"${"y".repeat(MAX_SCAN_CHARS + 1000)}","apiKey":"${apiKey}"}`;
    const out = redactLine(content);
    expect(out).toMatch(/^\{"content":"\[\d+ characters\] … \[\d+ more characters\]$/);
    expect(out).not.toContain("yyyy");
    // A key the cut lands in goes whole, not in a piece too short to look like a key.
    const key = ["sk-", "abcdefghijklmnopqrstuvwxyz0123"].join("");
    const padded = `${"x ".repeat((MAX_SCAN_CHARS - 10) / 2)}${key}`;
    expect(redactLine(padded, [])).not.toContain("sk-abc");
    expect(redactLine(padded)).toContain(`more characters]`);
  });

  it("takes out secrets, then content, line by line", () => {
    const text = [
      `{"role":"user","content":"my key is ${OPENAI_STYLE}"}`,
      "Authorization: Bearer abcdefghijklmnop",
      "loaded the model in 3.1 s",
    ].join("\n");
    expect(redactText(text)).toBe(
      [
        `{"role":"user","content":"[${`my key is ${REDACTED}`.length} characters]"}`,
        `Authorization: ${REDACTED}`,
        "loaded the model in 3.1 s",
      ].join("\n"),
    );
    expect(redactLine(`x ${GITHUB}`)).toBe(`x ${REDACTED}`);
  });

  it("takes out a private key block that spans lines, or that has no end line", () => {
    const pem = `-----BEGIN OPENSSH ${PRIVATE_KEY}-----\nb3BlbnNzaC1rZXk\nAAAA==`;
    expect(redactText(`before\n${pem}\n-----END OPENSSH ${PRIVATE_KEY}-----\nafter`)).toBe(
      `before\n${REDACTED}\nafter`,
    );
    expect(redactText(`before\n${pem}\n2026-12-05T10:00:00.000Z next`)).toBe(
      `before\n${REDACTED}\n2026-12-05T10:00:00.000Z next`,
    );
  });
});
