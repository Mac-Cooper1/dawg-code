/**
 * What only the person, the app or another dawg leaves in a dawg's folder, put there before a task
 * starts, so that each task measures one thing:
 *
 *   seed.ts job <handle> <name> <prompt>          a job the person approved, due now
 *   seed.ts handoff <handle> <from> <message>     work from a teammate, which waits in the inbox
 *
 * The job is written as `jobs.json` is, since only a yes on a card makes one otherwise; the message
 * is left with the engine's own inbox.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { DawgInbox, DawgStore } from "../../../packages/engine/src/dawgs/index.ts";

const [what, handle = "", from = "", text = ""] = process.argv.slice(2);
const dataRoot = process.env.DAWG_HOME ?? "";
const store = new DawgStore({ dataRoot });

async function dawg(name: string) {
  const found = await store.find(name);
  if (found.kind === "unreadable") throw new Error(found.dawg.message);
  return found.dawg.record;
}

const MINUTE = 60_000;
const to = await dawg(handle);
if (what === "job") {
  // Daily, at the minute before this one, so it is due once and not again for a day.
  const due = new Date(Math.floor(Date.now() / MINUTE) * MINUTE - MINUTE);
  const job = {
    id: "0e0e0e0e",
    cron: `${due.getMinutes()} ${due.getHours()} * * *`,
    prompt: text,
    recurring: true,
    createdAt: due.getTime() - 60 * MINUTE,
    sessionId: null,
    slot: due.getTime(),
    nextFireAt: due.getTime(),
    lastFiredAt: null,
    fireCount: 0,
    humanSchedule: "every day",
    expiresAt: null,
    mode: "default",
    job: { name: from, paused: false, lastRunId: null, caughtUp: null },
  };
  const file = path.join(store.folder(to.id), "jobs.json");
  writeFileSync(file, JSON.stringify({ version: 1, folder: to.id, tasks: [job] }), { mode: 0o600 });
} else if (what === "handoff") {
  const sender = await dawg(from);
  await new DawgInbox({ store, dataRoot }).leave(
    to.id,
    text,
    {
      cause: "handoff",
      // The chat it was asked in is closed by now, so nobody is woken when the run ends.
      from: { id: sender.id, name: sender.name, handle: sender.handle, sessionId: "its-chat" },
    },
    {
      handoff: {
        depth: 1,
        hops: 1,
        most: 8,
        handoffs: 1,
        dawgs: [sender.id, to.id],
        consent: "card",
      },
    },
  );
} else {
  throw new Error(`seed.ts makes a job or a handoff, not ${what}`);
}
