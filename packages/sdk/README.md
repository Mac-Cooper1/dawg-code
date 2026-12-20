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

## Hooks in your process

```ts
import { type HookCallback, query } from "@dawg/sdk";

const noPush: HookCallback = async (input) => {
  if (input.hook_event_name !== "PreToolUse") return {};
  const command = (input.tool_input as { command?: unknown }).command;
  if (typeof command !== "string" || !/\bgit\s+push\b/.test(command)) return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "Pushing is left to a person.",
    },
  };
};

const log: HookCallback = async (input, toolUseID) => {
  console.log(input.hook_event_name, toolUseID);
  return {};
};

for await (const message of query({
  prompt: "Commit the fix",
  options: {
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [noPush], timeout: 30 }],
      PostToolUse: [{ hooks: [log] }],
    },
  },
})) {
  if (message.type === "result") console.log(message.subtype);
}
```

`hooks` maps an event to a list of matchers. Each has an optional `matcher` (a tool name, names
joined with `|`, or a regular expression; left out or `*`, it matches everything), its callbacks,
an optional `timeout` in seconds and an optional `onFailure: "block"`. A callback is called with
the input a command hook in settings gets, the tool call's id (tool events only) and a `signal`,
and answers with the JSON a command hook prints, read exactly as dawg reads that: `continue: false`
stops the turn; PreToolUse's `permissionDecision` (deny wins over ask, ask over allow) and
`updatedInput` (checked against the tool's schema and the permission rules, so a deny rule on the
new input still wins); PostToolUse's `updatedToolOutput`, the result the model gets instead of the
tool's (`updatedMCPToolOutput` does the same for MCP tools only); `additionalContext`,
`systemMessage`, `decision: "block"` and the rest. Callbacks run with the hooks in settings, ahead
of them, and the answers combine by the same rules.

A PreToolUse `allow` skips only the prompt the mode would show. Deny and ask rules still apply,
and so does everything dawg asks about whatever the mode: a protected path (inside `.git`,
settings, credentials, startup files), a write outside the working folders, a removal that must
never go unseen, a command dawg cannot read, a retry outside the sandbox. Those still go to
`canUseTool`, and are refused without it.

Callbacks are your own code: they need no project-code approval, and nothing a project's files
hold can see, change or turn them off (`disableAllHooks` included). The project's own hooks still
wait for approval. Every event dawg runs hooks for can be used, `PreSkillShellCommand` (dawg's own)
included; an event dawg does not run is refused when the query starts, with a sentence saying why.

A callback has a command hook's default timeout (600 s; 30 s for UserPromptSubmit and model
switches; 1.5 s for SessionEnd) unless its matcher sets one. When it runs out, its `signal` is
aborted and the documented outcome follows: the PreToolUse call is refused, the UserPromptSubmit or
UserPromptExpansion prompt is blocked, PostToolUse keeps the result, and other events go on
(PreCompact is blocked with `onFailure: "block"`). An interrupt or the end of the query aborts the
signal too. A callback that throws, returns nothing, or returns something that is not hook output
is skipped with a line on `stderr` and an informational message (`hook_callback_failed`), and the
action goes on; with `onFailure: "block"` the action is blocked, and the model is told the hook
failed but never sees your error (nor does the message: it stays on `stderr`). With
`includeHookEvents: true`, each hook that runs is also a `hook_started` and `hook_response`
message. `{ async: true }` lets
the action go on at once and changes nothing; with `asyncTimeout`, the signal then stays live for
that many milliseconds, or until the query ends (without it, nothing aborts the signal after the
answer).

The engine calls your callbacks through the loopback server your tools use, on a path of their
own, with the same token and checks; nothing else can call or answer them.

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

A chat with a dawg is resumed by its id too, and is that dawg's whatever the query says: see
[Talking with a dawg](#talking-with-a-dawg). `continue` never picks one unless `dawg.handle` names its
dawg. A query that would start a session in a dawg's folder, or name one in `additionalDirectories`,
throws: git there would run what the dawg wrote, as you.

## Talking with a dawg

```ts
import { listDawgs, query } from "@dawg/sdk";

for (const dawg of await listDawgs()) {
  console.log(`@${dawg.handle}: ${dawg.name}, ${dawg.role}, ${dawg.state}`);
}

for await (const message of query({
  prompt: "Which of our dependencies have updates?",
  options: { dawg: { handle: "rex" } },
})) {
  if (message.type === "result" && message.subtype === "success") {
    console.log(message.result);
    console.log(`Go on with: resume: "${message.session_id}"`);
  }
}
```

A dawg is a long-lived helper with a role, instructions, a memory and a folder of its own (Phase 6).
The person makes and changes dawgs, in the app or with `dawg dawgs`; a program lists them and talks
with them. Making or deleting one, and group chats, are not in the library.

- `listDawgs()` gives each dawg's `id`, `name`, `handle`, `role`, `description` and `state`, in the
  order they were made, from the files in the data folder: no engine starts and nothing changes. A dawg
  whose record cannot be read is left out. `listDawgs({ env })` looks where that environment's
  `DAWG_HOME` (or `HOME`) says, as a query with the same `env` does.
- `dawg.handle` (`"rex"`, `"@rex"` or the id) runs the query in a new chat of that dawg. With `resume`
  it is the chat of that id, which must be the dawg's; with `continue`, its latest chat that is not
  archived, or a new one; with `forkSession` too, a copy of either. The dawg remembers across chats as
  it does anywhere.
- **The dawg's own setup holds.** It works in its own home, under its own instructions, grants and
  rules, in its sandbox. `mcpServers`, `strictMcpConfig`, `agents` and `outputFormat` are refused.
  `systemPrompt`, `additionalDirectories`, `allowedTools` (and allow rules in `settings`) and
  `dawg.approveProjectCode` are left out, each with a line on `stderr`. `tools`, `skills`,
  `disallowedTools` and hooks can only take away.
- **The mode is this session's alone.** `permissionMode` and `setPermissionMode()` can make the chat
  stricter than the dawg is; the dawg's own mode, and its other chats, stay as they are. A looser one
  keeps the dawg's, with a line on `stderr`; the init message's `permissionMode` is the one it has.
- **Who answers.** `canUseTool` answers the dawg's ordinary asks, and those of a teammate it hands work
  to, each for that call alone: it gets no `suggestions`, and `updatedPermissions` (a rule to save,
  `setMode`) is not taken, with a line on `stderr`. A yes to a plan ends the plan in this session; where
  the dawg's own mode is plan, for that turn. A card only the person answers (a dawg it suggests or a
  change to itself, a first handoff, a job, a workflow's step to a dawg) never reaches `canUseTool`: it
  is refused at once, the model is told that the person was not asked and where they can answer, and
  the turn goes on.

All of this holds the same for a dawg's chat resumed by its id without `dawg.handle`.

## Structured output

```ts
import { query } from "@dawg/sdk";
import { z } from "zod";

const Exports = z.object({ functions: z.array(z.string()) });

for await (const message of query({
  prompt: "List the exported functions in src/index.ts",
  options: {
    outputFormat: { type: "json_schema", schema: z.toJSONSchema(Exports) },
  },
})) {
  if (message.type === "result" && message.subtype === "success") {
    console.log(Exports.parse(message.structured_output).functions);
  }
}
```

With `outputFormat`, each prompt's answer is a JSON object that follows the schema, in the
success result's `structured_output`. The session gets one more tool, `StructuredOutput` (listed in
the init message's `tools`), whose description holds the schema; the model calls it with the
answer once its work is done. The answer is checked with the JSON Schema draft its `$schema` names:
draft-07 (the default), draft-06, 2019-09 or 2020-12 (`format` is an annotation, not checked): a mismatch goes back to the model as the call's error, listing what is
wrong, and a reply that ends without the call is told the answer is still owed. After
`MAX_STRUCTURED_OUTPUT_RETRIES` misses (from `env` or settings, 1 to 20, default 5) the result is
`error_max_structured_output_retries`. A schema that names another draft (draft-04 or any
other `$schema`), does not compile, or whose root is not an object is refused
before the prompt is sent, naming the problem (so is `$async`). Limits: the schema at most 100,000
characters and 10 seconds to compile, the answer at most 500,000 characters and 64 levels deep, one
second to check it. One answer is checked per reply (another call in it is a miss), and a prompt
has one second of checking per attempt in all, after which answers are misses. Subagents never get
the tool. OpenAPI's `nullable: true` is honoured next to `type`, as Ajv, the checker, always does
(without `type` the schema is refused); an answer key named `__proto__` is dropped from
`structured_output`.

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
`setPermissionMode()`, `setModel()` (from the next turn during one), `setMaxThinkingTokens()`,
`stopTask()` (a background command's, subagent's or workflow's id from `includeEvents`),
`reconnectMcpServer()`, `supportedCommands()`, `supportedModels()`, `supportedAgents()`,
`mcpServerStatus()`, `initializationResult()`, `accountInfo()` (always `{}`) and `close()`.

## Rewinding files

```ts
import { query, type Options } from "@dawg/sdk";

const options: Options = {
  enableFileCheckpointing: true,
  permissionMode: "acceptEdits",
  extraArgs: { "replay-user-messages": null },
};
let sessionId = "";
let promptId = "";
for await (const message of query({ prompt: "Rename the helper in src/util.ts", options })) {
  if (message.type === "user" && message.isReplay === true) promptId = message.uuid ?? "";
  if (message.type === "result") sessionId = message.session_id;
}

const again = query({ prompt: "", options: { ...options, resume: sessionId } });
for await (const _message of again) {
  const result = await again.rewindFiles(promptId);
  console.log(result.canRewind ? result.filesChanged : result.error);
  break;
}
```

dawg keeps a checkpoint of the files each prompt changes. With `extraArgs: { "replay-user-messages":
null }`, each prompt comes back as a user message with `isReplay: true` whose `uuid` names its
checkpoint (the turn's id, not a `uuid` you gave the message). `rewindFiles(id)` puts the files
back as they were before that prompt and leaves the conversation as it is; `{ dryRun: true }` lists
them first. It writes nothing, and answers `canRewind: false` with an `error` naming the files,
when one of them was changed since by something other than dawg's file tools, is no longer a plain
file (a symbolic link, say), or sits in a folder that is now a link; put them back as they were,
or restore them by hand. It also answers `canRewind: false` when `enableFileCheckpointing` is off,
the id is unknown, the checkpoint's saved files are gone, or a turn is running. A prompt of `""` opens a session to resume and yields only its init message, so
methods can be called on it; an empty prompt without `resume` or `continue` is refused.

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
| `handle` | Talk with this dawg: see [Talking with a dawg](#talking-with-a-dawg). |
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
| `stream_event` | Text, thinking and tool-input blocks (`input_json_delta`, as the model writes the arguments). A tool block's `id` is the model's own call id. |
| Subagents' messages (`parent_tool_use_id`) | A user message with the prompt (not for a fork), then each tool call and result, with `parent_tool_use_id` and `agent_id`. Their text and reasoning only with `forwardSubagentText: true`, or for background agents. A workflow's agents are tied to the `Workflow` call that started them; a message whose parent is not known is skipped. `dawg_event` messages stay the main session's. |
| `permissionMode: "bypassPermissions"` | Needs `allowDangerouslySkipPermissions: true`, as documented; `permissions.disableBypassPermissionsMode` still wins. Without the switch nothing in the query runs in that mode: an `agents` entry asking for it is refused, an agent file's or your settings' bypass mode is ignored, and a session saved in it resumes in default mode. |
| `PermissionUpdate` | `addRules` (allow) and `setMode` apply; other kinds are ignored. Saved rules go to `.dawg/settings.local.json` whatever the destination; "session" rules are not saved. |
| `hooks` events | Those dawg does not run (`PermissionDenied`, `Setup`, `TeammateIdle`, `TaskCreated`, `TaskCompleted`, `MessageDisplay`) are refused. `PreSkillShellCommand`, dawg's own, can be used. |
| A hook callback that fails | An `SDKInformationalMessage` (`hook_callback_failed`, level `warning`) in dawg's words, after the init message, and a line on `stderr`. What the callback threw or returned is only on `stderr`. |
| `includeHookEvents` | `hook_started` and `hook_response` for the main session's hooks, both sent once the hook has run; no `hook_progress`. `stdout` is `""` and `output` is dawg's account of the outcome. SessionStart's are always sent; Notification, SessionEnd, PreCompact and PostCompact are not. The hook server's address and token never appear. |
| `settings` | An object, a JSON string, or a file path (read, never written) at the flag level. Applied: `permissions.allow`, `deny`, `defaultMode` (a resumed session's too, unless `permissionMode` is given), `additionalDirectories`, `disableBypassPermissionsMode`, `env`, `model` and `effortLevel`. Refused with an error: hooks, MCP server, plugin, credential-helper, status line, sandbox, auto mode and login keys, and other `permissions` keys. Any other key is noted on `stderr` and has no effect. |
| `tools` | Only the named built-in tools are offered, to every session, subagents too; MCP tools, the tools that come with MCP servers (`ToolSearch`, `CallMcpTool`, `ListMcpResourcesTool`, `ReadMcpResourceTool`) and `StructuredOutput` stay. A name the session does not have is noted on `stderr`. Without `Bash`, skills' `!` commands do not run either: a note takes each one's place in the skill's text. |
| `skills` | Only the named skills are offered to the main session; subagents keep their own. |
| `effort`, `thinking`, `maxThinkingTokens` | Become one of the model's effort levels (that level, or the nearest below it, or else its lowest); a budget maps to a level (up to 4,096 tokens low, 16,384 medium, 32,768 high, 65,536 xhigh, beyond that max), `disabled` to the lowest. A model with no levels ignores them, with a line on `stderr`. |
| `onElicitation` | Gets each MCP server's request for input (at most 64 fields, 256 options a field); the answer is checked against the request, and one that does not fit, or a callback that throws, declines with a line on `stderr`. Without it, requests are declined. |
| `supportedModels()` | The endpoint's models; effort levels are known for the session's model only. |
| `reconnectMcpServer()` | Restarts a server from settings or files; the query's own `mcpServers` cannot be restarted. |
| `toggleMcpServer()`, `setMcpServers()` | Refused with an error: dawg's switch for a server is the person's and lasts beyond the query, and a session's own servers are set when it opens. |
| `extraArgs` | Only `"replay-user-messages"`; anything else is refused. |
| PreToolUse `permissionDecision: "defer"` | Taken as `deny`: dawg does not hand a call back to decide later. |
| A hook callback's `toolUseID` | The call's id for tool events; `undefined` for others, PermissionRequest included. |
| `updatedToolOutput` "must match the tool's output shape" | dawg's tools have results of their own, so any value replaces the output: a string, content blocks, a command's `stdout` (with `stderr`), a file's `content`; anything else as JSON. It is never ignored for not fitting. |
| `interrupt()` | Works with a string prompt too. |
| `setModel()` | During a turn, applies from the next turn. |
| Slash commands in prompts | Only `/compact`, `/clear` and custom commands and skills run; other built-ins get an error result. |
| `mcpServers` keys | Two keys that make the same tool names (`a.b` and `a_b` both give `mcp__a_b__*`) are refused. |
| `outputFormat` | The schema's root must describe an object (the answer is a tool call's input), at most 100,000 characters; the answer at most 500,000. `MAX_STRUCTURED_OUTPUT_RETRIES` counts attempts, replies without the call included. |

Not supported yet: `managedSettings`, `toolAliases`, `permissionPrompts`, `persistSession: false`
(sessions are always saved), `maxBudgetUsd`, `fallbackModel`, `plugins`, session stores
(`sessionStore`), `streamInput()`, `toggleMcpServer()` and `setMcpServers()`. `sandbox` (use
`dawg.sandbox`), `managedSettings`, `toolAliases` (dawg cannot route built-in tools to MCP tools
yet), `plugins` (dawg loads the plugins installed and turned on in settings, not a folder for one
query), `fallbackModel`, `sessionStore`, `permissionPrompts`, `persistSession: false`,
`permissionPromptToolName`, the settings keys above and the options for running Claude Code's
executable are refused with an error naming the reason, since running without them could let
through what they were meant to stop or keep what they were meant not to; any other option dawg
does not know is reported on `stderr` and has no effect.
