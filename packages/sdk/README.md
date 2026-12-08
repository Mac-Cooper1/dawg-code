# @dawg/sdk

dawg as a library. `query()` runs a conversation with dawg's engine and yields its messages as
they come; `tool()` and `createSdkMcpServer()` give the model tools that run in your own process.

The API follows the TypeScript API of the Claude Agent SDK
(code.claude.com/docs/en/agent-sdk/typescript) wherever it applies to a local engine, so code
written for it ports with few changes. What dawg adds is under `options.dawg` and in the
`dawg_event` message; [How it differs](#how-it-differs-from-the-agent-sdk) lists the rest.

The package is private to this repository for now.

## A one-shot prompt

```ts
import { query } from "@dawg/sdk";

for await (const message of query({
  prompt: "List the TODO comments under src/",
  options: { cwd: "/Users/me/code/app", dawg: { endpoint: "http://127.0.0.1:8080/v1" } },
})) {
  if (message.type === "assistant") {
    for (const block of message.message.content) {
      if (block.type === "text") console.log(block.text);
    }
  }
  if (message.type === "result" && message.subtype === "success") {
    console.log(`Done in ${message.num_turns} model requests: ${message.result}`);
  }
}
```

The first message is `system`/`init` (the session's id, tools, model and mode). Then come
`assistant` messages (the model's text and reasoning, then one per tool call as it starts),
`user` messages (each tool's result), and last a `result`. A one-prompt query that ends in an
error result throws after yielding it, as the Agent SDK does, unless you stopped it yourself.

## Tools in your process

```ts
import { createSdkMcpServer, query, tool } from "@dawg/sdk";
import { z } from "zod";

const weather = createSdkMcpServer({
  name: "weather",
  version: "1.0.0",
  tools: [
    tool(
      "get_temperature",
      "The temperature in a city now, in degrees Celsius",
      { city: z.string().describe("The city's name") },
      async ({ city }) => ({ content: [{ type: "text", text: `It is 21 °C in ${city}.` }] }),
    ),
  ],
});

for await (const message of query({
  prompt: "How warm is it in Lisbon?",
  options: {
    mcpServers: { weather },
    allowedTools: ["mcp__weather__get_temperature"],
  },
})) {
  if (message.type === "result") console.log(message.subtype);
}
```

The model calls the tool as `mcp__weather__get_temperature`, and permission rules, hooks and
modes apply to it as to any MCP tool: without an allow rule (or `canUseTool`), a call is denied.
Input schemas are zod shapes (or any Standard Schema that converts to JSON Schema). The handler
gets input already checked against the schema; a call whose input fails it, a handler that
throws, and a result that is not a tool result all reach the model as tool errors. Text beyond
1,000,000 characters, or a result over 16 MiB as JSON, is cut, with a note saying so.

The engine reaches your tools over a loopback HTTP server that only it can use: it listens on
127.0.0.1, takes a random token known only to the engine of that query, and refuses requests
from browsers. The server stops with the query.

## A permission callback

```ts
import { type CanUseTool, query } from "@dawg/sdk";

const canUseTool: CanUseTool = async (toolName, input, { suggestions }) => {
  const command = typeof input.command === "string" ? input.command : "";
  if (toolName === "Bash" && /\brm\b/.test(command)) {
    return { behavior: "deny", message: "Nothing is deleted in this run." };
  }
  if (toolName === "Write") {
    // Run it with a header added to the file.
    return { behavior: "allow", updatedInput: { ...input, content: `// generated\n${input.content}` } };
  }
  return suggestions === undefined
    ? { behavior: "allow" }
    : { behavior: "allow", updatedPermissions: suggestions };
};

for await (const message of query({ prompt: "Tidy up the build folder", options: { canUseTool } })) {
  if (message.type === "result") console.log(message.permission_denials);
}
```

`canUseTool` is called only for calls dawg would otherwise ask a person about: rules, the mode and
hooks decide the rest first. An `updatedInput` is checked against the tool's schema and the
permission rules before the call runs: one the tool does not accept, or one a deny rule covers, is
refused, and one dawg would ask about itself (a protected path such as `.git/hooks`, an ask rule,
a folder outside the working ones, or anything the mode asks about) comes back to `canUseTool` as a
new request with that input, so the callback sees what will run; an answer to that request that
changes the input again is refused. `deny` with `interrupt: true` also stops the turn. `updatedPermissions` with `addRules` saves allow rules to the project's
`.dawg/settings.local.json` (rules for "session" allow this call only); `setMode` changes the
session's mode. The `signal` is aborted when the request no longer needs an answer.

`AskUserQuestion` and `ExitPlanMode` go through `canUseTool` too. For a question, allow with
`updatedInput.answers` mapping each question's text to the chosen label (labels joined by ", " for
several); deny dismisses it. For a plan, allow approves it and deny rejects it with your message.

Without `canUseTool`, a call that would ask is denied, questions are dismissed and plans rejected,
as with `dawg -p`.

## Resuming a session

```ts
import { type Options, query } from "@dawg/sdk";

const options: Options = { cwd: "/Users/me/code/app" };
let sessionId = "";
for await (const message of query({ prompt: "Read package.json and note its name", options })) {
  if (message.type === "system" && message.subtype === "init") sessionId = message.session_id;
}

for await (const message of query({
  prompt: "What was the package called?",
  options: { ...options, resume: sessionId },
})) {
  if (message.type === "result" && message.subtype === "success") console.log(message.result);
}
```

`continue: true` reopens the latest session in `cwd` (or starts one). With `forkSession: true`,
`resume` or `continue` work in a copy, and the original stays as it was.

## Several prompts, and steering

```ts
import { query, type SDKUserMessage } from "@dawg/sdk";

async function* prompts(): AsyncGenerator<SDKUserMessage> {
  yield { type: "user", message: { role: "user", content: "Run the tests" }, parent_tool_use_id: null };
  yield { type: "user", message: { role: "user", content: "Fix the first failure" }, parent_tool_use_id: null };
}

const q = query({ prompt: prompts(), options: { permissionMode: "acceptEdits" } });
const timer = setTimeout(() => void q.interrupt(), 120_000);
for await (const message of q) {
  if (message.type === "result") console.log(message.subtype, message.num_turns);
}
clearTimeout(timer);
```

Each user message runs as one turn, with a `result` at its end. A prompt may come from anyone
(your app's users, a file, another model), so a prompt that names a slash command runs it only if
it is safe with nobody at the keyboard: `/compact`, `/clear`, and the project's and the person's
own commands and skills (`.dawg/commands`, `.dawg/skills`, `~/.dawg/...`, MCP prompts). Any other
built-in command (`/mode`, `/model`, `/add-dir`, `/export`, `/permissions` and the rest) is not
run: the prompt gets an error result saying so, and its options or methods do the same jobs.
`supportedCommands()` lists what a prompt can run. Steering while it runs: `interrupt()`,
`setPermissionMode()`, `setModel()` (from the next turn during one), `supportedCommands()`,
`mcpServerStatus()` and `close()`.

## Ending a query

Whichever way a query ends (its last result, an error, `interrupt()`, `abortController.abort()`,
`close()`, or `break` out of the loop), the session is closed (a running turn is interrupted and
saved first) and the engine and everything it started (shell commands, background tasks, MCP
servers, the bundled runtime) are stopped before the generator finishes. Aborting throws
`AbortError`. The session can be resumed afterwards.

The library writes nothing to standard output or error (pass `stderr` to see the engine's
diagnostics), installs no signal handlers and never exits your process.

## dawg's own options

Under `options.dawg`:

| Option | What it does |
| --- | --- |
| `endpoint` | An OpenAI-compatible root, such as `http://127.0.0.1:8080/v1`. Default `DAWG_ENDPOINT` from `env`. Give this, `DAWG_ENDPOINT` or `modelFile`. |
| `apiKey` | The endpoint's key. Default `DAWG_API_KEY` from `env`. It and `DAWG_SEARCH_API_KEY` reach the engine on a private channel, never in its environment, so commands the agent runs cannot read them (not even with `ps -E`). |
| `modelFile` | A GGUF file to run with the bundled runtime instead of an endpoint. |
| `contextSize` | The context window for `modelFile`, in tokens. |
| `approveProjectCode` | Approve the project's code before the session opens (see below). |
| `sandbox` | Run shell commands in the macOS sandbox, as `--sandbox` does. |
| `includeEvents` | Also yield each of the engine's protocol events as a `dawg_event` message. |

### Project code

Code a project supplies (its hooks, its MCP servers, skills that run shell, and the rest) does not
run until someone approves it, and a query has no one to ask. By default it is skipped, with a
line on `stderr`. `dawg: { approveProjectCode: true }` approves the project's code as it is now,
before the session opens, as `dawg -p --approve-project-code` does; the approval is kept, and code
that changes later needs approving again. Use it only for projects you control.

## How it differs from the Agent SDK

| Agent SDK | dawg |
| --- | --- |
| Runs Claude Code as a child process. | Runs a dawg engine process per query (`process.execPath`), so `env` and `cwd` are that query's alone. |
| `systemPrompt` omitted: a minimal prompt. | Omitted: dawg's own instructions. A string takes the place of dawg's instructions; tool guidance, instruction files, skills and memory still follow. The preset form (`"dawg"`, or `"claude_code"` for ports) appends. With `systemPrompt` set, a new session runs as no agent: an `agent` named in settings is not used for it (subagents still are). A resumed session keeps the agent it was created with, whose instructions then take the place of `systemPrompt` (a line on `stderr` says so). |
| `settingSources` chooses what is read; `[]` reads none. | dawg always reads user, project and local settings, the documented default. A list naming fewer is refused, not ignored. |
| `total_cost_usd`, `costUSD` | Always 0: a local model costs nothing per token. |
| `apiKeySource` | Always `"none"`. |
| `claude_code_version` | dawg's version. |
| `duration_api_ms` | The same as `duration_ms`. |
| `cache_creation_input_tokens`, `maxOutputTokens` | 0: endpoints do not report them. |
| `ThinkingBlock.signature` | `""`: local models sign nothing. |
| Assistant messages | One for a reply's text and reasoning, then one per tool call as it starts (same `message.id`). |
| `stream_event` | Text and thinking blocks only; tool calls are not streamed (`input_json_delta`). |
| Subagents' messages (`parent_tool_use_id`) | Not yielded; `parent_tool_use_id` is always null. See them with `includeEvents`. |
| `permissionMode: "bypassPermissions"` | Needs `allowDangerouslySkipPermissions: true`, as documented; `permissions.disableBypassPermissionsMode` still wins. Without the switch nothing in the query runs in that mode: an `agents` entry asking for it is refused, an agent file's or your settings' bypass mode is ignored, and a session saved in it resumes in default mode. |
| `PermissionUpdate` | `addRules` (allow) and `setMode` apply; other kinds are ignored. Saved rules go to `.dawg/settings.local.json` whatever the destination; "session" rules are not saved. |
| `interrupt()` | Works with a string prompt too. |
| `setModel()` | During a turn, applies from the next turn. |
| Slash commands in prompts | Only `/compact`, `/clear` and custom commands and skills run; other built-ins get an error result. |
| `mcpServers` keys | Two keys that make the same tool names (`a.b` and `a_b` both give `mcp__a_b__*`) are refused. |

Not supported yet: the `hooks` option (programmatic hooks), `tools`, `outputFormat` (structured
output), `settings` and `managedSettings`, `skills`, `toolAliases`, `permissionPrompts`,
`persistSession: false` (sessions are always saved), `maxBudgetUsd`, `maxThinkingTokens` and
`setMaxThinkingTokens()`, `fallbackModel`, `plugins`, `rewindFiles()`, `onElicitation` (MCP
elicitation requests are declined), session stores, `streamInput()`, `supportedModels()`,
`supportedAgents()`, `accountInfo()`, and the remaining control methods. `hooks`, `tools`,
`sandbox` (use `dawg.sandbox`), `outputFormat`, `settings`, `managedSettings`, `skills`,
`toolAliases`, `permissionPrompts`, `persistSession: false`, `permissionPromptToolName`,
`extraArgs` and the options for running Claude Code's executable are refused with an error, since
running without them could let through what they were meant to stop or keep what they were meant
not to; any other option dawg does not know is reported on `stderr` and has no effect.
