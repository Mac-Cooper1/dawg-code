# @dawg/cli: the `dawg` command

A coding agent for local models, on the command line. The engine runs in this process and the
command talks to it through the engine protocol (a protocol client and the engine host joined by
an in-memory transport), so it exercises exactly the path the desktop app uses.

```
dawg [options] [prompt]          interactive session, optionally starting with a prompt
dawg -p [options] [prompt]       one unattended turn; prints the result and exits
dawg serve [options]             the engine protocol on standard input and output
dawg acp [options]               the Agent Client Protocol on standard input and output, for editors
dawg compat [path] [--json]      what dawg makes of a Claude Code setup
dawg plugin <command>            install and manage plugins and marketplaces
dawg dawgs <command>             make, list, change and delete dawgs
dawg dawgs chat <handle>         talk with a dawg
dawg dawgs grant <handle> ...    let a dawg read a folder, reach a host or use an MCP server
dawg dawgs send <handle> <text>  leave a message a dawg works on with nobody watching
dawg dawgs runs | log | jobs     what the dawgs did by themselves, one run whole, and their jobs
dawg dawgs groups [command]      the group chats: list, show, make, change and delete
dawg dawgs host                  run the dawgs' work with nobody there, for a Mac with no app open
dawg auto-mode <command>         show, review and reset auto mode's rules
```

Run it from a checkout with `pnpm dawg ...` (or `node packages/cli/src/main.ts ...`).

## Where the model comes from

One of:

| Source | How |
| --- | --- |
| `--endpoint <url>` | Any OpenAI-compatible root, e.g. `http://127.0.0.1:8080/v1` (a `/v1` left off is tried once). The models are listed, and the real context window is taken from what the server reports: llama-server's `/props`, the model listing, or, when the listing says nothing, Ollama's or LM Studio's own API on the same host. `--model` picks the model; it is required when the server lists several and none is loaded. |
| `--model-file <path.gguf>` | Runs the file with the bundled llama-server under the runtime supervisor, on 127.0.0.1 with a per-launch key, and stops it on every way out (normal exit, error, Ctrl+C, SIGTERM; the supervisor's watchdog covers a killed process). `--context-size <tokens>` sets the window per conversation (default 32768). The server gets two slots on one shared (unified) cache: conversations get the whole window, titles a reserve of 8192 tokens beside it, so `-c` is the window plus 8192. Sessions running at once (several clients of `dawg serve`) take turns on the conversation slot: the engine schedules it, and a session that waits shows as queued (`session.status` with `queuePosition`). If the runtime has not been fetched: `pnpm fetch-runtime`, or set `DAWG_RUNTIME_BIN`. |
| neither | `DAWG_ENDPOINT` is used as `--endpoint`; without it the command explains what to pass and exits 2. |

**The helper model.** When the app has downloaded the catalog's helper model (MiniCPM5 1B, into the
shared Hugging Face cache) and it is not turned off (Settings → Models in the app, saved in
`<data root>/helper-model.json`), the command line starts it too, beside either kind of model, in a
second bundled llama-server with one 32K slot and its own logs (`helper-*.log` in the data root's
`logs`). Session titles and WebFetch's page summaries then go to it instead of the model. Nothing
waits for it: until it is ready, or if it fails, they go to the model as before, and `--verbose`
says so.

**The API key** comes from `DAWG_API_KEY` only, never from a flag. It is given to the HTTP client
and nothing else: it is not printed, logged or written, and it is removed from the environment
before any tool runs, so the agent's commands cannot read it.

**Web search** has no built-in service. WebSearch is offered to the model only when one is set:

| Variable | Meaning |
| --- | --- |
| `DAWG_SEARCH_PROVIDER` | `brave` (Brave Search), `tavily` (Tavily) or `searxng` (a SearXNG instance) |
| `DAWG_SEARCH_API_KEY` | Your key for Brave Search or Tavily. Like `DAWG_API_KEY`, it is removed from the environment before any tool runs |
| `DAWG_SEARXNG_URL` | The SearXNG instance's address, e.g. `http://localhost:8888`; its JSON format must be on (`search.formats` in its settings.yml) |

Without `DAWG_SEARCH_PROVIDER`, the service chosen in the app's Settings → Web is used
(`<data root>/web-search.json`, which never holds a key); a key still has to come from
`DAWG_SEARCH_API_KEY`, since the app's copy is in the Keychain. A service asked for without
what it needs is reported once on standard error and left off. WebFetch needs no setup.

The model profile (sampling, output limit, template options) is chosen from the model id by
family (`qwen3.8`, `qwen3.6`, `laguna-xs-2.1`, `gpt-oss`), else the default profile.

## Options

| Option | Meaning |
| --- | --- |
| `-p`, `--print` | Run one turn unattended and exit. The prompt is the arguments, or standard input when there are none (up to 10 MB). A prompt that starts with a known slash command (`/init`, `/status`, ...) runs that command. |
| `--output-format text\|json\|stream-json` | With `-p`. See below. |
| `--json-schema <JSON or @file>` | With `-p` only: structured output. The turn's answer must be a JSON object that follows this JSON Schema (draft-07, or the draft its `$schema` names: 2019-09, 2020-12, draft-06), given inline or, with `@path`, read from a file relative to the working directory. A schema dawg cannot use exits 2 with `Error: --json-schema is not a valid JSON Schema: ` and why. See "Structured output" below. |
| `--endpoint <url>`, `--model <id>`, `--model-file <path>`, `--context-size <n>` | See above. When the model's context window is under 32,768 tokens, a warning on standard error says how much of it every request starts with: dawg's instructions, instruction files and memory, and the definitions of every tool the session is offered, as the engine counts them. |
| `--effort <level>` | Reasoning effort for the session, from the levels the model's chat template offers (for example `low`, `medium`, `xhigh`). A level the model lacks exits 2 and names the ones it has. With `--continue` or `--resume` it replaces the session's stored effort. Lower effort is the biggest speed lever on slow hardware. |
| `--prompt-set <auto\|full\|lean>` | What sessions start with. `full` is all of dawg's instructions and tools. `lean` offers ten tools (files, search, Bash, the task list, questions, plans) and leaves out memory, skills the model loads itself, web, scheduling, agent and workflow tools, so a small model answers sooner and keeps more of its window. `auto`, the default, goes by `DAWG_PROMPT_SET` (the same values, in the environment or the settings' `env`), then by the model: `lean` for Qwen3.5 and Ornith 1.5, `full` for all others. It holds while the session is open, whatever model it switches to, and is chosen again when the session is resumed. A chat with a dawg has no set. A lean session says so when it starts (with `-p`, only with `--verbose`) and in `/status` and `/context`. |
| `--project-text <auto\|start\|note>` | Where sessions have the project's own text: its instruction files, yours, and the project's memory. `start` puts it in the system message. `note` puts it in the session's first note, so the system message is the same in every project (but for a project's own skills, agents, MCP servers and output style). `auto`, the default, goes by `DAWG_PROJECT_TEXT` (the same values, in the environment or the settings' `env`), then by the model: `start` for all of them for now. It holds while the session is open and is chosen again when the session is resumed. A chat with a dawg does not take it. |
| `--permission-mode <mode>` | `default`, `acceptEdits`, `plan`, `dontAsk`, `bypassPermissions` (`manual` means `default`). Refused (exit 2) when settings turn bypass off. |
| `--dangerously-skip-permissions` | The same as `--permission-mode bypassPermissions`. |
| `--allowedTools <rules...>`, `--allowed-tools` | Allow rules in the documented form: `Read`, `Bash(npm test *)`, `"Bash,Edit"`. Several words may follow one flag; words that are not shaped like rules (a prompt) end the list. |
| `--disallowedTools <rules...>`, `--disallowed-tools` | Deny rules, same form. Deny rules apply in every mode, bypass included. |
| `--max-turns <n>` | Most model requests in one turn (default 200). |
| `-c`, `--continue` | Continue the most recent session in the working directory (a new one if there is none). |
| `-r`, `--resume <id>` | Resume a session by id, from any directory. It runs in its own working directory. |
| `--cwd <dir>` | The working directory (default: the current one). |
| `--add-dir <dir...>` | More directories the agent may read and edit. Several may follow one flag. |
| `--verbose` | Diagnostics on standard error: the endpoint chosen, one line per tool call, protocol problems. |
| `--approve-project-code` | Approve the hooks, skills and MCP servers the project defines now, without asking (see "Project code"). |
| `--mcp-config <file or JSON...>` | The session's own MCP servers: a file, or a JSON string, holding an `mcpServers` object as `.mcp.json` does. Repeatable (and several may follow one flag); a later one wins for a name. They come before the project's and yours and need no approval. With `--resume` or `--continue` they apply to the resumed session for this run only. |
| `--strict-mcp-config` | Only the `--mcp-config` servers, none of the project's or yours. |
| `--agents <JSON>` | The session's own subagents, in the documented JSON shape (`{"name": {"description": …, "prompt": …, "tools": …, "model": …}}`). A file path works only with `-p`, as in Claude Code. They win over agent files of the same name and need no approval. With `--resume` or `--continue` they apply to the resumed session for this run only. |
| `-h`, `--help`; `-v`, `--version` | |

Settings are layered as the engine's spec says (flags, then `.dawg/settings.local.json`, then
`.dawg/settings.json`, then `~/.dawg/settings.json`, with the `.claude` files read alongside).
Data goes under `$DAWG_HOME`, else `~/.dawg`.

## Output with `-p`

Standard output holds the result and nothing else; everything else goes to standard error.

- `text`: the final message of the turn.
- `json`: one line, one object:

  ```json
  { "type": "result", "subtype": "success", "result": "Fixed the rounding.", "stopReason": "completed",
    "isError": false, "error": null, "sessionId": "...", "turnId": "turn-4", "numRequests": 5,
    "durationMs": 8123,
    "usage": { "contextWindow": 32768, "contextUsed": 9120, "last": { ... }, "totals": { ... },
               "compactAt": 21299, "breakdown": { "systemPrompt": ..., "instructions": ..., ... } } }
  ```

  `subtype` is `success`, `error_max_turns`, `error_max_structured_output_retries` or
  `error_during_execution`, as Claude Code's and the Agent SDK's results have it (round 8).
  `stopReason` is `completed`, `turn_limit`, `interrupted` or `error`; `error` is the protocol's
  `ErrorInfo` when it is `error`. `numRequests` counts this run's model requests; `usage` is the
  session's (totals include earlier runs of a resumed session), in the protocol's `Usage` shape.
- `stream-json`: every protocol event of the session, one JSON object per line, exactly as the
  protocol sends it: `{"event": "message.delta", "payload": {"sessionId": ..., "seq": ..., ...}}`
  (see `packages/protocol/README.md`). The last turn event is `turn.finished`. Then one result
  line, `{"type": "result", "subtype": ..., ...}`, in the shape of the Agent SDK's result message
  (round 9): `session_id`, `is_error`, `num_turns` (this run's model requests), `duration_ms`,
  `result` or `errors`, `stop_reason`, `usage` and `modelUsage` (this run's tokens),
  `permission_denials` (the tool calls refused), `structured_output`, and `total_cost_usd` 0.
  A reader can find it by `type`, as Claude Code's docs advise; it has no `event` field. A run
  stopped by SIGTERM writes none.

Nobody can answer during a `-p` run: a permission request is denied unless a rule or the mode
allows it, and the question and plan tools are told that nobody can answer. No title is generated
for the session (it would cost a model request after the turn).

### Structured output (`--json-schema`)

```sh
dawg -p "List the exported functions in src/index.ts" --output-format json \
  --json-schema '{"type":"object","properties":{"functions":{"type":"array","items":{"type":"string"}}},"required":["functions"]}' \
  | jq .structured_output
```

`--json-schema @schemas/exports.json` reads the same from a file (at most 1,000,000 bytes, read
once at the start; a missing file, one too large or one that is not JSON exits 2).

The session gets one more tool, `StructuredOutput`, whose description holds the schema. The model
works as usual, then calls it with the answer as the call's input. dawg checks the answer against
the schema (JSON Schema draft-07 unless `$schema` names 2019-09, 2020-12 or draft-06; draft-04 and
others are refused; `format` is an annotation, not checked): an answer that matches
ends the turn; one that does not goes back to the model as the call's error, listing what is
wrong, and the model tries again. A reply that ends without the call is told the answer is still
owed. Each miss counts: after `MAX_STRUCTURED_OUTPUT_RETRIES` of them (an environment or settings
`env` variable, 1 to 20, default 5, the one Workflows read) the turn ends in error (exit 1, error
kind `invalid_model_output`).

- `text`: the answer, as one line of JSON, and nothing else (nothing when there is none).
- `json`: the answer in `structured_output`, the name Claude Code's docs use, absent when there is
  none; `result` is still the final message, and `subtype` is `error_max_structured_output_retries`
  when the attempts ran out.
- `stream-json`: `turn.finished` carries `structuredOutput: {output?, rejected, limitReached}`,
  and the result line `structured_output` (and `subtype` as for `json`).

Limits, since the answer is the model's: the schema at most 100,000 characters and 100 levels
deep, its root an object (the answer is a tool call's input), and at most 10 seconds to compile;
the answer at most 500,000 characters and 64 levels deep; one second to check it (a `pattern` that
backtracks without end is stopped); at most 20 problems listed back to the model. Compiling and
checking run in a worker thread with its own time and memory limits, so neither holds the run nor
grows its memory. One answer is
checked per reply: another `StructuredOutput` call in the same reply is a miss, not checked. A
turn has one second of checking per attempt in all; once that is used, answers are misses without
a check. Subagents never get the tool. The interactive `dawg`, `dawg serve` and `dawg acp` refuse
the flag.

With the bundled runtime, a schema simple enough for its grammar (no `allOf`, `not`,
`if`/`then` and the like; a `pattern` only when anchored with `^...$` and in the forms its grammar
reads as JavaScript does; `prefixItems` only in 2020-12 with the length fixed; references nested
and recursive within limits) is also sent as the tool's parameters, so the model's answer is held
to it as it is written, and the request after a reply without the answer forces a tool call. With
Ollama (not its cloud models) and LM Studio, that request instead goes without tools and with the
schema as `response_format`, and the reply's text is taken as the answer. If the server refuses
any of these, the run says so once and goes on without them. Other servers get neither.

Two behaviours of the checker to know: OpenAPI's `nullable: true` is honoured next to `type` (null
is allowed too; without `type` the schema is refused), as Ajv, the checker, always does; and
`$async` is refused. An answer key named `__proto__` is checked, but it is dropped on the way to
the output, as the protocol reads objects.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The turn completed (or the command answered) |
| 1 | A model or engine error: endpoint unreachable, the model failed, the turn ended in error; or a dawg's chat stopped at a question only the person may answer |
| 2 | Bad usage: unknown or conflicting flags, no prompt, no model configured, unknown session, a refused mode |
| 3 | The turn stopped at the `--max-turns` limit; or, with `dawg dawgs send --wait`, the run stopped at one of its limits |
| 4 | `dawg dawgs send --wait` alone: the dawg finished, and something of it needs you |
| 129 | The terminal closed (SIGHUP) |
| 130 | Interrupted by SIGINT (Ctrl+C) |
| 143 | Stopped by SIGTERM |

The first SIGINT interrupts the turn cleanly (the transcript records it, every tool call gets a
result) and the command exits 130; a second one exits at once. SIGTERM does the same with 143.

When the terminal closes (SIGHUP), in any mode (`dawg serve` too), dawg quits: a running turn is
interrupted and saved, and the monitors, background commands, hooks and language servers it
started are stopped, within 5 seconds and without waiting on the terminal; then the command exits
129. Those processes run in process groups of their own, which the terminal's hangup does not
reach, so they would otherwise outlive dawg.

## Interactive mode

`dawg` without `-p`. Lines you type are prompts; lines starting with `/` are slash commands
(`/help` lists them; `/exit` quits). The reply streams as it is written, each tool call gets one
line with its outcome, and edits show a compact diff. Permission requests ask
`y` (allow once), `a` (allow always: a rule is saved to `.dawg/settings.local.json`) or
`n [reason]`; questions take an option number or free text; plans take `y` (approve; the prompt
names the mode that follows), `e` (approve and accept edits) or `n [feedback]`. Ctrl+C interrupts a running turn; a second Ctrl+C, or one at the
prompt, quits. Plain text only: no colours or cursor movement, so it works through pipes, where the
answers to prompts are simply the next lines of input. The end of input quits after the running
turn, answering anything still asked with "no".

Scheduled prompts, loops (`/loop`) and monitors start turns by themselves between your prompts,
each under a line that says where it came from. `/tasks` lists them and `/tasks cancel <id>`
cancels one. Workflows (round 7 follow-up): a saved workflow runs as `/<name> args` after the
same permission prompt as when the model runs it; `/workflows` lists the session's runs with
their status, phase and agents (and names any workflow left without a command because its name
starts with `mcp__`, kept for MCP prompts), and `/workflows stop <id>` stops one (the app's live list keys do
not apply in this line-based view). While a self-paced loop waits for its next run, Ctrl+C or Esc at an empty prompt
cancels that run instead of quitting. `-p` never schedules. At a terminal, nothing starts by
itself while the prompt line holds text, and a line typed before a question appears is not taken
as its answer. Through a pipe, a turn dawg started takes no answers from input: its permission
requests are denied and its questions dismissed, each with a line saying why, and the next line
is your next prompt.
A card only the person answers (a dawg it suggests or a change to itself, a first handoff, a job, a
workflow's step to a dawg) is never answered by a line from a pipe, in any turn: it is shown, left
waiting, and dawg ends there with exit code 1 (see `dawg dawgs chat`). A workflow's step does not
wait: its workflow stops with the session, and is run again at a terminal. At a terminal each is asked
as ever.

`/rewind` lists the points the conversation can go back to, newest first (each message, its time
and the files its turn changed), and asks which one, then what to do: restore files and
conversation, restore the conversation, restore files, or summarise from there. A file changed
outside dawg's file tools since asks before it is overwritten; changes made by shell commands are
not tracked. Restoring the conversation moves the session to a fork from before that message (the
original is kept), and the message comes back on the input line. `/memory` prints where the
project's memory folder and the instruction files are, making MEMORY.md if there is none, and at
a terminal opens MEMORY.md in `$VISUAL` or `$EDITOR`.

## `dawg serve`

The engine protocol over standard input and output as newline-delimited JSON, for another process
to drive (`createNdjsonTransport` and `createClient` from `@dawg/protocol` on the other end).
Standard output carries protocol messages only. Takes the model and settings options; sessions,
prompts and modes come from the client. When the input ends, every session is closed (a running
turn is interrupted first) and the process exits 0.

## `dawg acp`

The Agent Client Protocol, version 1, on standard input and output, for editors that run agents
this way, such as Zed. The editor starts `dawg acp` and sends the folder, the prompts and its own
MCP servers, so the command takes only the model, permission and settings options,
`--approve-project-code` and `--verbose`, and refuses the rest (`-p`, a prompt, `--cwd`,
`--continue`, `--resume`, `--mcp-config`, `--agents`, `--json-schema` and the like). Standard output carries ACP
messages only; diagnostics go to standard error.

- Sessions: new, load (the conversation is replayed to the editor), resume, list, close and
  delete. Each is a dawg session under the same id, so one started in `dawg` or the app opens in
  the editor and the other way round, from its own folder only.
- Closing a session cancels its turn, as Cancel does, and stops what it started (monitors,
  background commands), as quitting the editor does; it stays stored, and can be loaded again.
- Deleting a session removes it for good, as deleting it in the app does: there is no undo. It
  takes any session the list shows; one open in this editor is closed first, and one open in
  another dawg process (a terminal, the app, another editor) is refused.
- Each session's model, reasoning effort (when the model has levels) and mode are config options
  the editor can show and change. The models are those the endpoint serves, as the app's picker
  lists them. A change made inside dawg (`/model`, `/effort`, an approved plan, auto mode turning
  off) is shown in the editor too.
- Prompts take text, attached files and embedded context, and images when the model reads them.
  An attached file that your deny rules keep the agent from reading is left out. An image sent
  after a switch to a model that cannot read images is not sent: the prompt ends with a refusal
  that says why.
- The editor shows the reply as it streams, each tool call with its diff, the plan, the mode,
  dawg's slash commands, and the permission requests and plans to answer. Cancel interrupts the
  turn.
- A card only the person answers (a workflow's step to a dawg, a job a dawg asks for) is not put to the editor: it is
  refused at once, and the editor and the model are told where you can answer it, the Dawg Code app
  or `dawg` at a terminal. A dawg's other asks are allowed once, with no "Always allow": its rules are
  yours to change.
- Questions (AskUserQuestion) and MCP servers' requests for input go to an editor that shows ACP
  forms (`elicitation`), labelled with the server that asks; a page an MCP server asks you to open
  goes only to an editor that opens pages. When the server waits until you are done on that page,
  an editor that shows forms then asks "Done on the page?" (the server's own word that it is done,
  when it can give one, takes the question back); one that does not waits for the server at most
  10 minutes, or not at all when the server cannot say, then dawg calls again. Only a turn you started from the editor asks: a turn dawg starts by itself (a
  background agent finishing) gets "nobody can answer", as `dawg -p` does. A subagent's form can
  still be answered after the prompt ends, until you cancel or close the session. An answer that
  is cancelled, malformed or late is a decline. An editor without forms gets "nobody can answer"
  for all of them. Scheduled prompts, loops and monitors are off.
- Project code runs only once you have approved it in `dawg` or the app (below).
  `--approve-project-code` approves what each folder the editor opens defines, for this process
  only: nothing is saved, and the editor is told what was approved.
- Not supported: the editor's own file and terminal methods (dawg reads files and runs commands
  itself), ACP's unstable methods, and compaction progress.

Zed, for example, takes it in `settings.json` (`node` runs the command from a checkout):

```json
{
  "agent_servers": {
    "dawg": {
      "type": "custom",
      "command": "node",
      "args": ["/path/to/dawg-code/packages/cli/src/main.ts", "acp", "--endpoint", "http://127.0.0.1:8080/v1"],
      "env": {}
    }
  }
}
```

## Project code: hooks, skills and MCP servers

Hooks in a project's settings files and in Claude Code's own `~/.claude/settings.json`, a
project's skills and commands that run shell commands or allow tools, and its `.mcp.json`
servers run code on your Mac, so they run only once you approve them (Phase 4, principle 3).
Approval is kept in the data root (`trust.json`), shared with the app, under a hash of the
definitions: any change asks again. Your own `~/.dawg/settings.json` hooks need none.

- Interactive `dawg` lists what waits and asks once, before the first prompt: `y` approves,
  anything else keeps it off for this run (the next run asks again).
- `dawg -p` never runs unapproved code; it says once on standard error that hooks were held
  back. `--approve-project-code` approves what the project defines now, before the session
  opens (so its SessionStart hooks run too), and says what it approved. Use it only in projects
  you trust.
- Hooks that run show as one line each (interactive), or with `--verbose` (`-p`).

## Signing in to MCP servers

A remote server that wants a sign-in shows as "needs sign-in" in `/mcp`. `/mcp login <name>`
starts an OAuth sign-in (PKCE, with dynamic registration when the server offers it): dawg prints
the address and opens it with `open` (or `$BROWSER`; `BROWSER=none` only prints it), waits five
minutes for the browser to come back to `http://localhost:<port>/callback`, and connects.
`/mcp logout <name>` forgets the tokens and the registration. A `-p` run never starts a sign-in;
it says on standard error which servers it went without.

Tokens are kept in the Keychain (macOS), shared with the app; `DAWG_CREDENTIAL_STORE=file` keeps
them in `<data root>/mcp-credentials.json` (readable by you alone) instead, and `memory` for the
run only. A definition's `oauth` object takes Claude Code's fields: `clientId` and `callbackPort`
for a client registered in advance (its secret from `MCP_CLIENT_SECRET` when you sign in),
`authServerMetadataUrl` and `scopes`.

## `dawg compat`

The compatibility report (Phase 4 spec, "Compatibility report") for a folder (default: the
current one) and your home folder: every instruction file, settings file, skill, command,
subagent, hook and MCP server a Claude Code (or dawg) setup holds, and what dawg does with each.
It is printed in sections, Loaded, Needs approval, Partly supported, Not supported and Invalid,
each item with its source path (`~` for your home) and notes naming what is ignored and why,
then the consent the setup's code has. `--json` prints the report as the protocol's
`CompatReport` instead, with absolute paths. No model is needed: the report comes through the
engine's `project.inspect`, as the app gets it. Exit code 0 when the report was made, 2 when the
path is not a folder, 1 when the engine failed. `.claude` files are only read; nothing is written.

## `dawg plugin`

Plugins and marketplaces (Phase 5 spec, "Plugins and marketplaces"), with the commands of Claude
Code's `claude plugin`: `install` (also `i`), `uninstall` (also `remove`, `rm`, with
`--keep-data`), `enable`, `disable` (`-a` for all), `update`, `list` (`--json`), `validate <path>`
and `marketplace add | list | update | remove`. dawg adds `approve <plugin>`, for the code of a
plugin Claude Code installed or one whose update changed it, and `marketplace browse <name>`.
`-s`/`--scope` takes user (the default), project or local. A plugin is a marketplace name
(`name` or `name@marketplace`), a folder, a git URL, a GitHub `owner/repo` or an npm package.
`install` prints what the plugin holds and asks first; when standard input or output is not a
terminal it needs `--yes`, which is the approval. Installs go under `$DAWG_HOME/plugins`, and on
and off are written to `.dawg` settings files; Claude Code's own installs are read in place and
never changed. Git and npm run only for install, update and adding or updating a marketplace. Exit
code 0 on success, 2 for bad usage or an unknown plugin, 1 when the work failed.

`configure <plugin>` (round 9) lists the values a plugin asks for and which are set. In a terminal
it then asks for each one, Enter keeping a value; a sensitive one is not shown as you type and is
kept in the Keychain. `--values-stdin` saves a JSON object of strings from standard input, all or
none, and `--json` prints the list as JSON, never a sensitive value. `install --config KEY=VALUE`
(`server.KEY=VALUE` for a bundled MCP server's) sets values while installing. In a terminal,
`install` and `enable` ask for values still missing, and `install` offers each plugin this one
needs.

## `dawg dawgs`

Dawgs (Phase 6 spec): long-lived helpers, each with a name, a role and instructions of its own. They
are kept under `$DAWG_HOME/dawgs`, and an open app sees a change within about a second. No engine is
started, but for `chat` and for `send --wait` with no Dawg Code open: the commands use the engine's
stores directly (`packages/engine/src/dawgs`, `desk.ts` first).

| Command | Does |
| --- | --- |
| `list` | Every dawg: its handle, name, role and state, and its description. Then any that cannot be used, with why. The state is what its files tell: a chat at work in another process is not seen |
| `show <handle>` | One dawg, with its limits and its instructions |
| `new <name>` | Makes one, from `--role` and `--description`, or `--from` a starting role (`lead`, `researcher`, `writer`, `reviewer`, `planner`, `builder`) or a dawg to copy. `--handle` and `--instructions <file or ->` are optional |
| `edit <handle>` | Changes `--name`, `--role`, `--description`, `--handle` or `--instructions`; or a limit of its own: `--run-minutes`, `--run-tokens`, `--day-minutes`, `--day-runs` (whole numbers) and `--disk` (`500MB`, `20GB`). `default` puts a limit back to the Dawgs settings' |
| `rm <handle>` | Says what goes, asks, and deletes the dawg's whole folder |
| `pause <handle>`, `resume <handle>` | Paused, nothing of it starts by itself and no teammate can hand it work; a chat with it works on |
| `export <handle> [folder]` | Writes the dawg's record and instructions as a folder, `./<handle>` when none is given (milestone 9). Never its memory, chats, home or grants |
| `import <folder>` | Shows the dawg an export holds, whole and written out, and asks before making it. It starts in `default` mode with nothing granted. `--handle` and `--name` stand in for its own (a taken handle is refused); `-y` (`--yes`) makes it without asking |

A handle works as `rex` or `@rex`, and so does a dawg's id. With `--from`, a bare word that is both a
starting role and a handle means the starting role. In a terminal `new` asks for what is missing and
`rm` asks first; with nobody to ask, what is missing is bad usage and `rm` needs `-y` (`--yes`). With
`--json` every command prints one JSON value (the protocol's shapes) and asks nothing. Commands that
list or show (`list`, `show`, `runs`, `log`, `jobs`, `groups`, `groups show`, `grant <handle>`) write
nothing, not even the data root. What another process wrote (instructions, the data
root's path) reaches the terminal with control and invisible characters written out: as `\u{…}` in
text, as `\u` escapes in JSON. Answers typed or pasted ahead of their questions are kept. A model
that runs `dawg dawgs` to change a dawg is asked about every time, whatever rule or mode it has
(packages/engine/src/runtime/README.md, "Dawgs").

Exit code 0 when done (also a declined `rm`), 2 for bad usage, a name or a handle that cannot be
used, or an unknown dawg, 1 when a dawg cannot be used (made by a newer Dawg Code, or broken), there
are 24 already, or the disk refused, 130 for Ctrl+C at a question.

## `dawg dawgs send`

`dawg dawgs send <handle> <message>` leaves a message in a dawg's inbox (Phase 6, milestone 12). No
engine starts: the message is a file under `$DAWG_HOME/dawgs/<id>/inbox/`, and the app's engine,
while the app is open (with a window or without), makes it a run: a session of the dawg's own in its
`runs/`, in its home, under its mode, rules, grants and limits, with nobody watching. Its report is a
line of the dawg's `activity.jsonl`. Words after the handle are the message; `-` reads it from
standard input (at most 20,000 characters). `--json` prints the run (`DawgRunInfo`). The message is
not the person's word to the dawg: it approves nothing, and nothing it mentions is read. A paused
dawg, or "Pause all", keeps it waiting, and the command says so. Exit codes as `dawg dawgs`.

`--wait` (milestone 19) waits for the run to end and prints its report, in `-p`'s output formats:

- `--output-format text` (default): the dawg's last message on standard output, and the rest of the
  report on standard error (how it ended and why, the work, files changed, what was remembered, what
  nobody answered, what did not run).
- `json` (or `--json`): one object with `-p`'s fields (`type`, `subtype`, `result`, `stopReason`,
  `isError`, `error`, `sessionId`, `turnId`, `numRequests`, `durationMs`, `usage`) and the run's own:
  `outcome` (finished, needs-you, failed, limit, stopped), `limit`, `run`, the whole `DawgRunInfo`
  with its report, `wait` and `why`.
- `stream-json`: the run's session's events as its log keeps them (no deltas), a `dawg.run.updated`
  each time the run moves on, and last `-p`'s result line with `outcome`, `limit`, `run` and `wait`.

`json` always prints its one object, and `stream-json` its last line, report or not. `wait` says how
the wait ended: `report`; `not-sent` (nothing was left: `run` is null); `not-run` (it may not run here
now, and waits in the inbox); `left` (you stopped waiting, and it goes on or stays); `taken-back` (you
stopped waiting, and nobody had started it); `gone`; `failed`. Without a report `outcome` is null, `run`
is the run as it stands, and `why` (in `errors` with `stream-json`) says why in words.

Who works on it: while the app, or `dawg dawgs host` in another terminal, runs the dawgs' work (it holds
`$DAWG_HOME/dawgs/host.lock`), the run is that one's, and no model starts here. With neither, the
command runs that one message itself, with the model `dawg -p` would use (`--endpoint`, `--model`,
`--model-file`, `--context-size`, `DAWG_ENDPOINT`); other messages in the inbox stay there. If the one
that had it quits before the run has begun, or leaves it waiting on you, the command takes it on after 5
seconds; a run that quitting stopped is over, and its report says so. The inbox's lock makes sure one
process alone runs it: a second terminal says that it waits for the first, and an app opened while this
terminal works leaves the run to it. In a run here nobody can answer an ask, so each is refused at once
and listed in the report; in another's, the command says when the dawg needs you and where to answer.
Work a run here hands to a teammate without waiting stays in the teammate's inbox, and the command says
so.

Ctrl-C leaves another's run going (exit code 130) and stops one working here, whose report is printed. A
message in the inbox of whoever runs the dawgs' work stays there; one that nobody runs is taken back,
also while the model here is still loading for it. The command says which it was. A paused dawg, "Pause
all" or a day's limit leaves nothing: the command says why and exits 1. On battery, with the app's
"Pause on battery" on, whoever hosts starts nothing by itself: the command says so and waits. A run here
starts all the same, since you asked for it.

Exit codes with `--wait`: 0 it finished, 1 it failed or nothing ran, 2 bad usage or no model, 3 it stopped at a
limit, 4 it finished and something needs you, 130 it was stopped or you stopped waiting, 143 SIGTERM.

## `dawg dawgs runs`, `log`, `jobs` and `groups`

Milestone 19. Each reads and changes the files the app does, with no engine.

| Command | Does |
| --- | --- |
| `runs <handle>` | What the dawg did with nobody watching, newest first: each run's id, when, how it ended or where it is, and what started it |
| `log <run>` | One run: its report first, then its transcript as text. Thinking is left out, and a tool's input or result beyond 2,000 characters is cut; `--json` has them whole (`transcript`: `kind`, `time`, `text`, `tool?`, `failed?`) |
| `jobs <handle>` | Its jobs: id, name, schedule, next run, mode, what it does, its last run. One that starts on an event has that in place of its schedule, whole (the folder, every line of the command, or the pull request), who watches for it, and when it last started by itself. This command watches nothing, so in JSON `trigger.watching` is false and `trigger.why` says who does |
| `jobs <handle> pause\|resume\|rm <id>` | Changes one, as the app's Jobs view does. Pausing or deleting takes a run of it out of the inbox before it starts, and stops the command it watches with, in Dawg Code or `dawg dawgs host`, within about a second; resuming starts it there. `rm` asks, or `--yes` |
| `jobs <handle> run <id>` | Leaves a run of it in the inbox now, as Run now does, and says when it starts |
| `groups` | Every group chat: its id, name, members and state |
| `groups show <group>` | Its members and limits, and everything said in it, each message under its member's name |
| `groups new <name> --members <handles>` | Makes one: `rex,scout`. `--lead`, `--answers lead\|everyone`, `--rounds`, `--turns` |
| `groups edit <group>` | The same options, and `--name`, `--add` and `--remove` |
| `groups rm <group>` | Deletes it, what was said in it and its members' sessions in it. Asks, or `--yes` |

A job and a group chat go by their id, or by their name when no other has it. What a job does changes in
a chat with the dawg, on its card. A group chat's members and its lead change only while no process has
it open; talking in one is the app's. Reading a report here leaves it unread in the app.

A transcript holds what a model read and wrote. It is printed as text, with control, direction and
invisible characters written out, each part indented under the line that says whose it is. At a terminal
a long line is wrapped to its width under that indent, so nothing in it can move the cursor, change a
colour, or stand at the left edge, where only Dawg Code's own lines do. Through a pipe or into a file
lines are written as they are: what shows them later wraps them its own way. Exit codes as `dawg dawgs`; a
jobs file that cannot be read is 1, with why.

## `dawg dawgs host`

`dawg dawgs host [model options]` runs the dawgs' work with nobody there from this terminal, for a
Mac with no Dawg Code open (Phase 6, milestone 16). It is the app's runner in this process: each
message left in a dawg's inbox, and each job as it comes due or (milestone 18) its event happens,
becomes a run, and a line is printed as each run starts and ends (the time, the dawg, what started
it, a job by its name, how it ended), never what it was asked nor its report. It keeps the jobs'
watch commands running meanwhile, and stops them with itself.

Only one process runs this work: the one holding `$DAWG_HOME/dawgs/host.lock` (the process id, the
Mac's name, when, and whether it is the app or a terminal). It refuses, with exit code 1 and a
sentence naming the holder, while Dawg Code or another terminal holds it; the app, opened while it
runs, takes the lock over as soon as it stops. Ctrl-C stops it as quitting Dawg Code completely
does: the engine closes, a run at work ends stopped, one waiting on you is left waiting for the
next host, and messages stay in their inboxes. A second Ctrl-C meanwhile only says that it still
stops. It exits 130 (143 for SIGTERM).

"Pause all" holds here as in the app. So does the app's "Pause on battery" (`desktop.pauseOnBattery`
in `$DAWG_HOME/settings.json`, on unless it says false, read again each time): with no Electron to
ask, the power is read from `/usr/bin/pmset -g ps` every 30 seconds, and while the Mac runs on
battery no run starts by itself, and a job that is due waits. A run at work goes on.

The model options are `dawg`'s; anything else is refused. `--model-file` is refused while another
process holds the host lock, and so is `dawg dawgs chat --model-file`: a second copy of the model
would not fit in memory beside the one the app runs. A server named with `--endpoint` (or
`DAWG_ENDPOINT`) is fine.

## `dawg dawgs chat`

`dawg dawgs chat <handle> [message]` is interactive mode in a chat with a dawg (Phase 6): its main
chat, the one that goes on from last time, or with `--new` another beside it. The first line says
who you are talking with. The model options are `dawg`'s (`--endpoint`, `--model`, `--model-file`,
`--context-size`, `--effort`); what would give the chat a folder, rules or a mode of its own
(`--cwd`, `--add-dir`, `--permission-mode`, `--allowedTools`, `--resume`, `-p` and the like) is
refused, since the dawg has its own. `/resume` lists and opens its other chats, `/memory` shows
where it keeps what it remembers, `/clear` starts a new chat (a new main chat, from the main one),
and `/init`, `/output-style` and `/statusline` say they are for coding sessions. A chat is also
opened, as its dawg's, by `dawg --resume <id>`; `--continue` never picks one.

Milestone 9: what a dawg suggests (a new dawg, or a change to itself) is shown whole and written
out, and answered `y` or `n` (`n <reason>` says why). A yes takes it as shown, with no grant given:
nothing on the card can be changed here, and one Dawg Code would refuse as it stands can only be
answered not now. The app's card can change it.

Milestone 15: so is a job a dawg asks for (`CronCreate` with `durable: true`): its name, its
schedule in words and in cron, and its whole prompt. `y` makes it under the name shown; its name is
changed in the app. Jobs are listed and managed in the app's Jobs view, or with `dawg dawgs jobs`.
Milestone 18: one that starts on an event shows the event in place of the schedule: the folder, the
whole command, or the repository and pull request, with what a yes to it means.

A suggested dawg, a change to one, a job and a first handoff are answered only at a terminal
(standard input is a TTY) or in the app. With piped or redirected input the chat shows the card, says
so and ends there with exit code 1: the card waits in that chat for the person, and what was left of
the input is not sent. Messages and other answers are piped as before. A `-p` run in a dawg's chat
(`--resume`) ends the same way for a suggested dawg, a change to one and a job, the card on standard
error. A first handoff needs no card there: with nobody to ask, the dawg is told so and goes on.

## `dawg dawgs grant` and `revoke`

A dawg works in its own folder and asks before anything else (Phase 6, milestone 3). `dawg dawgs
grant <handle>` lets it do one thing more, and `revoke` takes it back, from its chats' next step:

- `--folder <path>` lets it read a folder, and with `--write` change it too; its commands are then
  judged by its mode and rules. A path is kept by where it really leads. A whole home folder or
  disk, `~/Library`, the folders that keep credentials (`~/.ssh`, `~/.aws`, `~/.config` and the
  like) and Dawg Code's data folder are refused, with what is inside them or holds them.
  `revoke --folder <path> --write` takes back writing alone.
- `--host <host>` lets its commands reach a host, and WebFetch fetch from it without asking: a name,
  or `*.name` for every name under it; never an address or a name on a private network.
- `--mcp <server>` lets it use one of your servers in `~/.dawg/mcp.json`. The server runs outside
  the sandbox, as you, and the command says so.

With none of them, `grant` lists the dawg's grants (`--json` for JSON). Exit codes are `EXIT`'s: a
refusal is bad usage (2), and its reason is on standard error.

## `dawg auto-mode`

Auto mode's rules (Phase 5 spec, "Auto mode"), with the subcommands code.claude.com documents for
`claude auto-mode`:

- `defaults` prints dawg's built-in rules as one JSON object with four lists of prose rules,
  `allow`, `soft_deny`, `hard_deny` and `environment`: the ones the check is built with
  (engine `permissions/auto/defaults.ts`), in dawg's own words. `--label <prefix>` keeps only the
  rules whose label (the words before the first colon) starts with the prefix, in any case; the
  other lists print empty, and when nothing matches standard error lists dawg's labels, which
  are not Claude Code's.
- `config` prints the same object with your `autoMode` settings applied: each list on its own,
  `"$defaults"` replaced by dawg's list where you put it, a list without it in place of dawg's.
  It reads settings exactly as a session does: only your own files, `~/.dawg/settings.json` and
  `~/.claude/settings.json`, whose entries are combined (dawg's first). Standard error names the
  files, what each sets and anything wrong in them, any project file whose `autoMode` was not
  used, `classifyAllShell` and `permissions.disableAutoMode`. A list that is not a list (such
  as `"hard_deny": "Never X"`) is named there and read as if it were not there, so dawg's
  defaults for it stay; an empty list (`[]`) replaces them with nothing, as documented.
- `critique` sends the entries you wrote (not `"$defaults"`, not a project's) to the model with
  dawg's own instructions, and prints what it says about entries that are ambiguous, redundant
  or likely to misfire, then a note for each list that replaces dawg's defaults. It takes the
  model options (`--endpoint`, `--model-file`, `--context-size`, `--model`, `--verbose`) and
  uses the helper model when there is one, waiting up to 60 seconds for it to load. One request,
  bounded: 80 entries, 1,200 characters each, 24,000 in all (the rest are counted and not sent),
  4,096 output tokens, 2 minutes. The review is printed without escape sequences or invisible
  characters, cut at 12,000 characters. With no entries of your own it says so and sends
  nothing, without a model, and still notes each list you emptied.
- `reset` removes the `autoMode` section from `~/.dawg/settings.json` after printing it and
  asking; `-y` (`--yes`) does not ask, and with nobody to ask (standard input or output is not a
  terminal) it needs `--yes`. At the question Ctrl+C stops with exit code 130 and Ctrl+D is no.
  It writes through compat's settings writer, so only dawg's file: never into Claude Code's
  folder or files, whatever links lead there (`~/.claude` under another name, both folders one
  folder, both files one file), never a file it cannot parse. A link to a file elsewhere (your
  dotfiles) is written through and kept. Every other key stays, and the file keeps its permission
  bits, but it is written back as 2-space JSON: its own layout goes, and so does the precision of
  a number JSON cannot hold exactly (a 20-digit integer). A section that changed after it was
  shown is left alone, and so is the file when another program writes it at the same moment
  (the write starts over on its new content, up to 3 times). Claude Code's
  `~/.claude/settings.json` is read only to say whether it has an `autoMode` section, which stays
  and goes on applying.

Exit code 0 when done or when there is nothing to do (also a declined reset), 1 when the model
failed or took too long, or the file could not be changed, 2 for bad usage, no model configured,
or a reset with nobody to ask; 130 and 143 when interrupted.

## Examples

```sh
# Against the scripted mock server (prints {"event":"listening",...,"baseUrl":...})
node packages/mock-model/src/cli.ts --script script.json --port 0 &
pnpm dawg -p "write hello.txt" --endpoint http://127.0.0.1:<port>/v1 --allowedTools Write

# Against a real endpoint
export DAWG_API_KEY=...      # only if the server wants one
pnpm dawg -p "fix the failing test" --endpoint http://127.0.0.1:8080/v1 \
  --permission-mode acceptEdits --allowedTools "Bash(npm test *)" --output-format json

# Continue, resume, pipe
pnpm dawg -p "now run the linter" -c --endpoint "$DAWG_ENDPOINT"
git diff | pnpm dawg -p --endpoint "$DAWG_ENDPOINT"

# A local model file with the bundled runtime
pnpm dawg --model-file ~/models/Qwen3.8-27B-UD-Q4_K_M.gguf --context-size 65536
```
