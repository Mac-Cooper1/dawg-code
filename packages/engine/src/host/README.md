# Engine host

`createEngineHost(engine, transport, options)` serves the engine protocol (`@dawg/protocol`) to
one client over one transport. The desktop app runs one per window against a shared engine; the
command-line tool runs one in-process over a memory transport, and `dawg serve` one over stdio.

```ts
import { createEngine, createEngineHost } from "@dawg/engine";
import { createMemoryTransportPair, createClient } from "@dawg/protocol";

const [clientEnd, engineEnd] = createMemoryTransportPair();
const host = createEngineHost(engine, engineEnd, { homeDir, settingsFlags, detachGraceMs: 0 });
const client = createClient(clientEnd);
```

| Option | Meaning |
| --- | --- |
| `engineInfo` | `{ name, version }` reported by `initialize` |
| `commands` | A `CommandRegistry`; default the built-in commands |
| `homeDir`, `settingsFlags` | What the engine was created with, for `/permissions` and `/init` |
| `describeEndpoint(session)` | `{ kind, url }` for `/status` and `/model` |
| `detachGraceMs` | See "When the connection closes"; default 10 minutes |
| `maxMessageLength` | Reported by `initialize` |
| `onProblem` | Failures worth logging (handler crashes, events that could not be sent) |

## Mapping

Every method maps to one engine or runtime call (`runtime/README.md`). Session snapshots get
their `commands` list from the registry: dawg's own, then skills and custom commands, then (round 7
follow-up) saved and plugin workflows (`workflow: true`) under names still free, in a session
offered the Workflow tool, then MCP prompts; no workflow takes a name that starts with `mcp__`,
which is kept for MCP prompts. `session.command` runs the command; a command that
starts a turn returns its `turnId`, one that opens a session (`/clear`, `/resume`) returns the
new session's snapshot and that session is open on this connection from then on. An unknown
command or a bad argument is `InvalidParams` and never reaches the model.

`background.output` and `background.stop` need the session open on this connection, like the
other session methods; they map to `readBackgroundOutput` and `stopBackground` (runtime README,
"Background commands"). An unknown task id is `InvalidParams`.

`session.delete` works whether or not the session is open, on this connection or another. Every
connection that had it open receives `session.deleted` (after the interrupted turn's events, if
one was running) and drops it from its open sessions; later requests on it are
`SessionNotFound`. A session another process has open (a `dawg` run in a terminal) is
`InvalidState`.

`initialize` capabilities are given to every session the connection opens. When several
connections hold one session, it gets the union: if any of them can answer a permission prompt,
prompts are raised.

## Events

The host subscribes once to the engine and forwards the events of sessions open on this
connection (created, resumed or forked here), unchanged and in `seq` order. A session is open
from the moment its snapshot is taken, so a client that applies the snapshot and then every event
with a greater `seq` misses nothing. `session.replay` works on any stored session, open or not.

The roster's events (Phase 6, `../dawgs/host-handlers.ts`) belong to no session. A connection gets
them from its first `dawg.watch` until it closes, and one that never asked gets none. The answer's
list is taken in the same step as the connection joins, and events wait until that answer is sent.
`dawg.openChat` opens a chat with a dawg on the connection as `session.resume` does, and every
`session.*` method then works on it (`../dawgs/chats.ts`). Its snapshot's `commands` leave out what
only a project has (`/init`, `/output-style`, `/statusline`), and `/resume` and `/memory` are the
dawg's (`../dawgs/chat-commands.ts`). `session.setMode` on a chat changes the dawg's mode, so every
connection with one of its chats open gets `session.updated`; with `forSession` (milestone 19) it is
that chat's alone (`runtime.takeOwnMode`). `dawg.delete` closes the dawg's chats
first: their connections get `session.deleted`. Milestone 9: `permission.respond` checks a yes to a dawg's
proposal (`PermissionRequest.dawg`, `.dawgEdit`) before the chat gets it, as `dawg.create` checks
its own: a refused field is `InvalidParams` with `data.field` and the card stays open
(`../dawgs/proposals.ts`). `dawg.export` and `dawg.importPreview` are `../dawgs/transfer.ts`.

Milestone 6: a handoff is listed among the session's subagents (`subagent.updated` with
`agent.dawg`); `subagent.stop` with its `agentId` (`handoff-N`) stops its run, and `session.replay`
with the run's id reads it. A run is never open on a connection.

Milestone 7: `dawg.group.*` are `../dawgs/group-host.ts` and `../dawgs/groups.ts`. `dawg.group.open`
opens a group chat on the connection as `session.resume` does, and from then on `session.prompt`,
`session.interrupt`, `permission.respond` (a yes to a member's proposal checked first, as in its
chat), `question.respond`, `plan.respond`, `elicitation.respond`, `subagent.stop` (one member's
turn) and `schedules.hold` (`held: false`: it schedules nothing) go to it; any other session method
is `InvalidState` in words. Its events reach the connection as a session's; when the connection
closes it is let go of as a session is.

Milestone 5: `dawg.memory`, `dawg.memory.read`, `dawg.memory.write`, `dawg.memory.undo`,
`dawg.about` and `dawg.setAbout` are the engine's memory book (`../dawgs/memory-book.ts`), one per
engine. An undo reaches the chat the change was made in when it is open in this engine, on every
connection holding it (`memory.changed`); the roster's watchers hear `dawg.memoryChanged`.

Milestone 12: `dawg.send`, `dawg.runs` and `dawg.stop` are the engine's runner
(`../dawgs/run-handlers.ts`, `../dawgs/runner.ts`); the roster's watchers hear `dawg.run.updated`.
A run the runner holds is open on no connection, and `permission.respond` and `elicitation.respond`
answer its asks by its session's id from any connection; `session.replay` reads it, as a handoff's
run. The host does not start the runner: the app's engine host does (`engine.runner.start()`).
Milestone 13: `dawg.markRead` is the runner's too (`runner.markRead`); the app's engine host also
watches the roster on a connection of its own, to tell main what to notify with no window open.
Milestone 16: `dawg.settings` and `dawg.setSettings` also answer with `host`
(`../dawgs/host-settings.ts`): whether this process runs the dawgs' work, the one that does when it
is another, and whether the battery holds new runs back.

Milestone 15: `dawg.jobs`, `dawg.job.update`, `dawg.job.remove` and `dawg.job.run` are the runner's
jobs (`../dawgs/job-handlers.ts`, `../dawgs/jobs.ts`); the roster's watchers hear
`dawg.jobsChanged`. None makes a job: a yes to a job's card in a chat is checked here first
(`checkJobAnswer`: a name refused stands at `data.field` "name", and the card stays open), then
reaches the chat's `CronCreate`, which makes it. Milestone 18: the same four methods serve jobs that
start on an event (`../dawgs/triggers.ts`), listed with the others; `checkJobAnswer` also refuses a yes
to one there is no room for.

Milestone 17: `dawg.workspace` and `dawg.clone.make`, `.branch`, `.diff` and `.bring` are the
engine's workspace (`../dawgs/workspace-handlers.ts`, `../dawgs/workspace.ts`). Making a copy and
bringing a branch in are the person's acts: only a client calls them, no tool does. A refusal is
`InvalidParams`, its message the reason for the person.

`dawg.grant` and `dawg.revoke` (milestone 3) check a grant and write it to the record
(`../dawgs/grants.ts`), then hand the record to the dawg's chats open here, which use it from their
next call. `dawg.get` answers with the grants, a folder that is gone or became a link marked
`broken`. A refusal is `InvalidParams`, its message the reason for the person.

## Errors

Runtime errors keep their protocol code (`SessionNotFound`, `SessionBusy`, `InvalidState`,
`RequestNotFound`, `InvalidParams`). A session id that is stored but not open here is `InvalidState`; an unknown
one is `SessionNotFound`. Model and storage failures become `InternalError` with a sentence a
person can read; anything else becomes `InternalError` "The engine could not complete <method>",
with the details sent to `onProblem` only. Messages keep their first line, and absolute paths
outside the working directories of the connection's sessions are replaced with `[path]`.

## When the connection closes

For each session the connection had open (a deleted session is no longer among them):

- **Another connection still holds it:** nothing stops; that connection now answers alone.
- **Idle:** it is closed at once (the transcript is flushed and its lock released). It can be
  resumed later from any connection.
- **A turn or compaction is running:** the turn goes on for up to `detachGraceMs`. A connection
  that resumes the session in that time takes it over, pending questions included (they are in
  the snapshot's `pending`). When the turn ends with nobody attached the session is closed; when
  the time runs out first, the turn is interrupted (its calls get "interrupted" results) and the
  session closed, unless the turn is only waiting on the person: then it stays waiting for the
  next open (`../runtime/README.md`).
- With `detachGraceMs: 0` a running turn is interrupted and the session closed at once. `dawg
  serve` and the command-line tool use this, so a headless run whose parent dies leaves nothing
  running.

`host.close()` closes the transport and resolves once this is done; `host.done` resolves when the
client closed the connection and the same has happened. The engine itself stays open: it may be
serving other connections.
