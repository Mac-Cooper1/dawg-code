// A small language server for tests: it speaks LSP over stdio and knows a toy language.
//
// - A line holding "ERROR:<words>" is an error there, "WARN:<words>" a warning, "INFO:<words>"
//   information (which dawg leaves out after edits).
// - "function <name>" defines <name>; any other use of the name is a reference. Hover quotes the
//   line that defines the name, as real servers show a declaration.
// - Problems are published after every didOpen and didChange, with the document's version, unless
//   --pull is given: then the server offers `textDocument/diagnostic` and publishes nothing.
//
// Options (arguments): --log=<file> appends one JSON line per message received, and the
// environment's names on initialize; --hang never answers initialize; --crash-file=<file> with
// --crashes=<n> exits after a didOpen while <file> holds fewer than <n> lines (one per crash);
// --garbage writes something that is not LSP; --slow=<ms> waits before publishing; --index reads
// the root folder's .fake files on initialize, as a real server indexes its workspace.
// Round 9: --notebook declares notebook document sync for Jupyter notebooks' python cells, and
// keeps each cell as a document of its own (problems are published per cell); --notebook-all
// takes every cell.
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = new Map(
  process.argv.slice(2).map((arg) => {
    const [key, ...rest] = arg.replace(/^--/, "").split("=");
    return [key, rest.length === 0 ? "true" : rest.join("=")];
  }),
);
const log = args.get("log");
const pull = args.has("pull");
const slow = Number(args.get("slow") ?? "0");

function note(entry) {
  if (log !== undefined) appendFileSync(log, `${JSON.stringify(entry)}\n`);
}

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

/** uri → { text, version } */
const docs = new Map();

function problems(text) {
  const out = [];
  text.split(/\r\n|\r|\n/).forEach((line, index) => {
    for (const [tag, severity] of [
      ["ERROR:", 1],
      ["WARN:", 2],
      ["INFO:", 3],
    ]) {
      const at = line.indexOf(tag);
      if (at >= 0) {
        out.push({
          range: { start: { line: index, character: at }, end: { line: index, character: line.length } },
          severity,
          source: "fake",
          code: tag === "ERROR:" ? "E1" : undefined,
          message: line.slice(at + tag.length).trim(),
        });
      }
    }
  });
  return out;
}

function publish(uri) {
  if (pull) return;
  const doc = docs.get(uri);
  if (doc === undefined) return;
  const go = () =>
    send({
      method: "textDocument/publishDiagnostics",
      params: { uri, version: doc.version, diagnostics: problems(doc.text) },
    });
  if (slow > 0) setTimeout(go, slow);
  else go();
}

function wordAt(uri, position) {
  const doc = docs.get(uri);
  const line = doc?.text.split(/\r\n|\r|\n/)[position.line] ?? "";
  let start = position.character;
  let end = position.character;
  while (start > 0 && /\w/.test(line[start - 1])) start -= 1;
  while (end < line.length && /\w/.test(line[end])) end += 1;
  return line.slice(start, end);
}

function occurrences(word) {
  const out = [];
  for (const [uri, doc] of docs) {
    doc.text.split(/\r\n|\r|\n/).forEach((line, index) => {
      const pattern = new RegExp(`\\b${word}\\b`, "g");
      for (const match of line.matchAll(pattern)) {
        out.push({
          uri,
          range: {
            start: { line: index, character: match.index },
            end: { line: index, character: match.index + word.length },
          },
          definition: line.slice(0, match.index).endsWith("function "),
        });
      }
    });
  }
  return out;
}

function symbolsOf(uri) {
  const doc = docs.get(uri);
  const out = [];
  doc?.text.split(/\r\n|\r|\n/).forEach((line, index) => {
    const match = /function (\w+)/.exec(line);
    if (match) {
      const range = {
        start: { line: index, character: match.index + 9 },
        end: { line: index, character: match.index + 9 + match[1].length },
      };
      out.push({ name: match[1], kind: 12, range, selectionRange: range, children: [] });
    }
  });
  return out;
}

function handle(message) {
  note({ method: message.method ?? null, id: message.id ?? null, params: message.params ?? null });
  const { method, id, params } = message;
  if (method === undefined) return;
  const reply = (result) => send({ id, result });
  switch (method) {
    case "initialize":
      note({ env: Object.keys(process.env).sort(), cwd: process.cwd() });
      if (args.has("index") && typeof params?.rootUri === "string") {
        const dir = fileURLToPath(params.rootUri);
        for (const name of readdirSync(dir)) {
          if (!name.endsWith(".fake")) continue;
          const file = path.join(dir, name);
          docs.set(pathToFileURL(file).href, { text: readFileSync(file, "utf8"), version: 0 });
        }
      }
      if (args.has("hang")) return;
      if (args.has("garbage")) {
        process.stdout.write("this is not LSP\r\n\r\n");
        return;
      }
      reply({
        capabilities: {
          textDocumentSync: { openClose: true, change: 1, save: { includeText: false } },
          definitionProvider: true,
          referencesProvider: true,
          hoverProvider: true,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
          callHierarchyProvider: true,
          ...(args.has("notebook") || args.has("notebook-all")
            ? {
                notebookDocumentSync: {
                  notebookSelector: [
                    args.has("notebook-all")
                      ? { notebook: { notebookType: "jupyter-notebook", pattern: "**/*.ipynb" } }
                      : { notebook: "jupyter-notebook", cells: [{ language: "python" }] },
                  ],
                  save: true,
                },
              }
            : {}),
          ...(pull ? { diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } } : {}),
        },
        serverInfo: { name: "fake" },
      });
      return;
    case "initialized":
      // Asks for its settings, as many servers do.
      send({ id: "config-1", method: "workspace/configuration", params: { items: [{ section: "fake" }] } });
      return;
    case "textDocument/didOpen": {
      const { uri, text, version } = params.textDocument;
      docs.set(uri, { text, version });
      const crashFile = args.get("crash-file");
      const crashes = Number(args.get("crashes") ?? "0");
      if (crashFile !== undefined) {
        const done = existsSync(crashFile) ? readFileSync(crashFile, "utf8").split("\n").filter(Boolean).length : 0;
        if (done < crashes) {
          appendFileSync(crashFile, "crash\n");
          process.exit(3);
        }
      }
      publish(uri);
      return;
    }
    case "textDocument/didChange": {
      const { uri, version } = params.textDocument;
      const text = params.contentChanges.at(-1)?.text ?? "";
      docs.set(uri, { text, version });
      publish(uri);
      return;
    }
    case "textDocument/didClose":
      docs.delete(params.textDocument.uri);
      return;
    case "notebookDocument/didOpen":
      for (const cell of params.cellTextDocuments) {
        docs.set(cell.uri, { text: cell.text, version: cell.version });
        publish(cell.uri);
      }
      return;
    case "notebookDocument/didChange": {
      const cells = params.change.cells ?? {};
      for (const closed of cells.structure?.didClose ?? []) docs.delete(closed.uri);
      for (const opened of cells.structure?.didOpen ?? []) {
        docs.set(opened.uri, { text: opened.text, version: opened.version });
        publish(opened.uri);
      }
      for (const change of cells.textContent ?? []) {
        const text = change.changes.at(-1)?.text ?? "";
        docs.set(change.document.uri, { text, version: change.document.version });
        publish(change.document.uri);
      }
      return;
    }
    case "notebookDocument/didClose":
      for (const cell of params.cellTextDocuments) docs.delete(cell.uri);
      return;
    case "textDocument/diagnostic": {
      const doc = docs.get(params.textDocument.uri);
      reply({ kind: "full", items: doc === undefined ? [] : problems(doc.text) });
      return;
    }
    case "textDocument/definition": {
      const word = wordAt(params.textDocument.uri, params.position);
      const found = occurrences(word).filter((o) => o.definition);
      reply(found.map(({ uri, range }) => ({ uri, range })));
      return;
    }
    case "textDocument/references": {
      const word = wordAt(params.textDocument.uri, params.position);
      reply(occurrences(word).map(({ uri, range }) => ({ uri, range })));
      return;
    }
    case "textDocument/hover": {
      const word = wordAt(params.textDocument.uri, params.position);
      // Quotes the definition's line, as real servers show a declaration.
      const def = word === "" ? undefined : occurrences(word).find((o) => o.definition);
      const declared = def === undefined ? "" : `\n\n\`${docs.get(def.uri)?.text.split(/\r\n|\r|\n/)[def.range.start.line] ?? ""}\``;
      reply(word === "" ? null : { contents: { kind: "markdown", value: `**${word}**: a fake symbol${declared}` } });
      return;
    }
    case "textDocument/documentSymbol":
      reply(symbolsOf(params.textDocument.uri));
      return;
    case "workspace/symbol": {
      const out = [];
      for (const uri of docs.keys()) {
        for (const symbol of symbolsOf(uri)) {
          if (symbol.name.includes(params.query)) {
            out.push({ name: symbol.name, kind: 12, location: { uri, range: symbol.range } });
          }
        }
      }
      reply(out);
      return;
    }
    case "textDocument/prepareCallHierarchy": {
      const word = wordAt(params.textDocument.uri, params.position);
      const def = occurrences(word).find((o) => o.definition);
      reply(
        def === undefined
          ? null
          : [{ name: word, kind: 12, uri: def.uri, range: def.range, selectionRange: def.range }],
      );
      return;
    }
    case "callHierarchy/incomingCalls": {
      const uses = occurrences(params.item.name).filter((o) => !o.definition);
      reply(
        uses.map((use) => ({
          from: { name: "caller", kind: 12, uri: use.uri, range: use.range, selectionRange: use.range },
          fromRanges: [use.range],
        })),
      );
      return;
    }
    case "callHierarchy/outgoingCalls":
      reply([]);
      return;
    case "shutdown":
      reply(null);
      return;
    case "exit":
      process.exit(0);
      return;
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: `unknown ${method}` } });
  }
}

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const header = buffer.subarray(0, end).toString("ascii");
    const length = Number(/Content-Length: (\d+)/i.exec(header)?.[1] ?? "0");
    if (buffer.length < end + 4 + length) return;
    const body = buffer.subarray(end + 4, end + 4 + length).toString("utf8");
    buffer = buffer.subarray(end + 4 + length);
    const message = JSON.parse(body);
    // Answers to its own requests (workspace/configuration) are only logged.
    if (message.method === undefined && message.id !== undefined) {
      note({ answer: message.id, result: message.result ?? null });
      continue;
    }
    handle(message);
  }
});
process.stdin.on("end", () => process.exit(0));
