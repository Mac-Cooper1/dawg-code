import { describe, expect, it } from "vitest";
import {
  addressFromInput,
  consoleForComposer,
  createUrlScanner,
  findLoopbackUrls,
  isLoopbackHostname,
  type PreviewConsoleEntry,
  previewNavigation,
  previewViewBounds,
  REFUSED_CREDENTIALS,
  REFUSED_HOST,
  REFUSED_SCHEME,
  SCANNER_MAX_PORTS,
  stripTerminalControls,
} from "./preview.ts";

describe("isLoopbackHostname", () => {
  it.each([
    ["localhost", true],
    ["LocalHost", true],
    ["localhost.", true],
    ["app.localhost", true],
    ["127.0.0.1", true],
    ["[::1]", true],
    ["127.0.0.2", false],
    ["0.0.0.0", false],
    ["localhost.example.com", false],
    ["mylocalhost", false],
    ["example.com", false],
    ["192.168.1.10", false],
  ])("%s → %s", (host, expected) => {
    expect(isLoopbackHostname(host)).toBe(expected);
  });
});

describe("previewNavigation", () => {
  it.each([
    ["http://localhost:5173/", "main", null],
    ["https://app.localhost:8443/login?next=/", "main", null],
    ["http://127.0.0.1:8000/", "main", null],
    ["http://[::1]:3000/", "main", null],
    ["http://localhost/", "main", null],
    ["about:blank", "main", null],
    ["https://example.com/", "main", REFUSED_HOST],
    ["http://localhost.evil.com:3000/", "main", REFUSED_HOST],
    ["http://192.168.1.10:3000/", "main", REFUSED_HOST],
    ["http://0.0.0.0:3000/", "main", REFUSED_HOST],
    ["http://user:pw@localhost:3000/", "main", REFUSED_CREDENTIALS],
    ["file:///etc/passwd", "main", REFUSED_SCHEME],
    ["ftp://localhost/", "main", REFUSED_SCHEME],
    ["javascript:alert(1)", "main", REFUSED_SCHEME],
    ["data:text/html,hi", "main", REFUSED_SCHEME],
    ["chrome://settings", "main", REFUSED_SCHEME],
    ["about:srcdoc", "main", REFUSED_SCHEME],
    ["not a url", "main", REFUSED_SCHEME],
    ["about:srcdoc", "frame", null],
    ["blob:http://localhost:5173/0b0e7f6c", "frame", null],
    ["blob:https://example.com/0b0e7f6c", "frame", REFUSED_HOST],
    ["http://localhost:6006/iframe.html", "frame", null],
    ["https://www.youtube.com/embed/x", "frame", REFUSED_HOST],
    ["data:text/html,hi", "frame", REFUSED_SCHEME],
  ] as const)("%s in the %s frame", (url, target, reason) => {
    expect(previewNavigation(url, target)).toEqual(
      reason === null ? { allowed: true } : { allowed: false, reason },
    );
  });
});

describe("addressFromInput", () => {
  it.each([
    ["5173", "http://localhost:5173/"],
    [":3000", "http://localhost:3000/"],
    [":3000/admin", "http://localhost:3000/admin"],
    ["localhost:8080", "http://localhost:8080/"],
    ["127.0.0.1:8000/docs", "http://127.0.0.1:8000/docs"],
    ["https://app.localhost:8443", "https://app.localhost:8443/"],
    ["example.com", "http://example.com/"],
    ["  localhost:1  ", "http://localhost:1/"],
    ["file:///etc/hosts", "file:///etc/hosts"],
  ])("%s → %s", (typed, url) => {
    expect(addressFromInput(typed)).toBe(url);
  });

  it.each(["", "   ", "99999", "two words", "http://"])("%j is not an address", (typed) => {
    expect(addressFromInput(typed)).toBeNull();
  });
});

describe("finding servers in output", () => {
  it.each([
    ["  ➜  Local:   http://localhost:5173/", "http://localhost:5173/"],
    ["- Local:        http://localhost:3000", "http://localhost:3000/"],
    ["Starting development server at http://127.0.0.1:8000/", "http://127.0.0.1:8000/"],
    ["Serving HTTP on :: port 8000 (http://[::]:8000/) ...", "http://localhost:8000/"],
    ["Serving HTTP on 0.0.0.0 port 8080 (http://0.0.0.0:8080/) ...", "http://localhost:8080/"],
    ["Listening on http://[::1]:4000.", "http://[::1]:4000/"],
    [
      "Open https://app.localhost:8443/?token=abc, then sign in",
      "https://app.localhost:8443/?token=abc",
    ],
    ["Jupyter at http://localhost:8888/lab?token=f00", "http://localhost:8888/lab?token=f00"],
  ])("%s", (line, url) => {
    expect(findLoopbackUrls(line).map((server) => server.url)).toEqual([url]);
  });

  it.each([
    "Network: http://192.168.1.4:5173/",
    "see https://example.com:443/docs",
    "postgres on 127.0.0.1:5432",
    "http://localhost/ has no port",
    "http://notlocalhost:3000/",
    "http://localhost:0/",
    "http://localhost:70000/",
  ])("ignores %s", (line) => {
    expect(findLoopbackUrls(line)).toEqual([]);
  });

  it("strips terminal colors and cursor moves", () => {
    const colored =
      "\u001b[32m➜\u001b[39m  \u001b[1mLocal\u001b[22m: \u001b[36mhttp://localhost:\u001b[1m5173\u001b[22m/\u001b[39m";
    expect(stripTerminalControls(colored)).toBe("➜  Local: http://localhost:5173/");
    expect(stripTerminalControls("\u001b]0;title\u0007ok\u001b[2K")).toBe("ok");
  });

  it("reads lines across chunks, once per port", () => {
    const scanner = createUrlScanner({ terminal: true });
    expect(scanner.push("Local: http://local")).toEqual([]);
    expect(scanner.push("host:51")).toEqual([]);
    expect(scanner.push("73/\r\nNetwork: http://10.0.0.2:5173/\n")).toEqual([
      { url: "http://localhost:5173/", port: 5173 },
    ]);
    expect(scanner.push("again http://127.0.0.1:5173/\n")).toEqual([]);
    expect(scanner.push("api on http://localhost:8787")).toEqual([]);
    expect(scanner.flush()).toEqual([{ url: "http://localhost:8787/", port: 8787 }]);
  });

  it("stops after a few ports", () => {
    const scanner = createUrlScanner();
    const lines = Array.from({ length: 40 }, (_, i) => `http://localhost:${3000 + i}/`).join("\n");
    expect(scanner.push(`${lines}\n`)).toHaveLength(SCANNER_MAX_PORTS);
    expect(scanner.push("http://localhost:9999/\n")).toEqual([]);
  });
});

describe("previewViewBounds", () => {
  const content = { width: 1200, height: 800 };

  it("rounds each edge and scales by the zoom", () => {
    expect(previewViewBounds({ x: 640.4, y: 80.6, width: 559.2, height: 600 }, 1, content)).toEqual(
      { x: 640, y: 81, width: 560, height: 600 },
    );
    expect(previewViewBounds({ x: 100, y: 50, width: 200, height: 100 }, 1.5, content)).toEqual({
      x: 150,
      y: 75,
      width: 300,
      height: 150,
    });
  });

  it("keeps the view inside the window", () => {
    expect(previewViewBounds({ x: 1000, y: 700, width: 500, height: 500 }, 1, content)).toEqual({
      x: 1000,
      y: 700,
      width: 200,
      height: 100,
    });
    expect(previewViewBounds({ x: -50, y: -10, width: 100, height: 100 }, 1, content)).toEqual({
      x: 0,
      y: 0,
      width: 50,
      height: 90,
    });
  });

  it("hides a view with nothing to show", () => {
    expect(previewViewBounds({ x: 10, y: 10, width: 0, height: 300 }, 1, content)).toBeNull();
    expect(previewViewBounds({ x: 1300, y: 10, width: 100, height: 300 }, 1, content)).toBeNull();
    expect(previewViewBounds({ x: 10, y: 10, width: 100, height: 0.2 }, 1, content)).toBeNull();
  });

  it("treats a bad zoom as 1", () => {
    expect(previewViewBounds({ x: 1, y: 2, width: 3, height: 4 }, 0, content)).toEqual({
      x: 1,
      y: 2,
      width: 3,
      height: 4,
    });
  });
});

describe("consoleForComposer", () => {
  const entry = (patch: Partial<PreviewConsoleEntry>): PreviewConsoleEntry => ({
    id: 1,
    kind: "message",
    level: "info",
    text: "",
    source: "",
    line: 0,
    at: 0,
    ...patch,
  });

  it("fences the lines under where they came from, sources shortened", () => {
    const text = consoleForComposer(
      [
        entry({
          level: "error",
          text: "Uncaught TypeError: x is undefined",
          source: "http://localhost:5173/src/main.ts?t=1",
          line: 12,
        }),
        entry({ text: "ready" }),
        entry({ kind: "navigation", text: "http://localhost:5173/about" }),
        entry({
          level: "warning",
          text: "from a CDN",
          source: "https://cdn.example/x.js",
          line: 3,
        }),
      ],
      "http://localhost:5173/",
    );
    expect(text).toBe(
      [
        "Console output from the preview (http://localhost:5173/):",
        "",
        "```",
        "[error] Uncaught TypeError: x is undefined (/src/main.ts?t=1:12)",
        "[info] ready",
        "— Opened http://localhost:5173/about",
        "[warning] from a CDN (https://cdn.example/x.js:3)",
        "```",
        "",
      ].join("\n"),
    );
  });

  it("uses a longer fence than any backticks inside", () => {
    const text = consoleForComposer([entry({ text: "```js\nx\n```" })], null);
    expect(text.split("\n")[2]).toBe("````");
    expect(text.startsWith("Console output from the preview:")).toBe(true);
  });
});
