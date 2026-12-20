/**
 * One message of the person's in a group chat:
 *
 *   group.ts <name> <lead or everyone> <handle,handle,…> <message>
 *
 * The first handle leads. A group chat is talked in from the app, so this is a small client of the
 * protocol the app speaks, over `dawg serve`: it makes the group chat, sends the message, and waits
 * until the members are done. Each member's turn is written down in $WORKSPACE/group.jsonl for the
 * check. Nobody is there to answer a card.
 */
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
import {
  createClient,
  createNdjsonTransport,
  type EngineEvent,
} from "../../../packages/protocol/src/index.ts";
import type { GroupTurn } from "./look.ts";

const [name = "", answers = "lead", handles = "", message = ""] = process.argv.slice(2);
const { DAWG_EVAL_CLI: cli = "", DAWG_EVAL_MODEL: model = "", WORKSPACE = "." } = process.env;

const engine = spawn(process.execPath, [cli, "serve", "--model", model], {
  stdio: ["pipe", "pipe", "inherit"],
});
const client = createClient(createNdjsonTransport({ input: engine.stdout, output: engine.stdin }), {
  timeoutMs: 60_000,
  onProblem: (problem) => console.error(problem.message),
});
engine.once("exit", (code) => process.exit(code ?? 1));

await client.initialize({
  client: { name: "dawg-evals", version: "1" },
  capabilities: {
    permissionPrompts: false,
    questions: false,
    planApproval: false,
    elicitation: false,
  },
});
const { dawgs } = await client.request("dawg.list", {});
const members = handles.split(",").map((handle) => {
  const found = dawgs.find((dawg) => dawg.handle === handle);
  if (found === undefined) throw new Error(`There is no dawg @${handle}`);
  return found;
});
const { group } = await client.request("dawg.group.create", {
  name,
  members: members.map((dawg) => dawg.id),
  answers: answers === "everyone" ? "everyone" : "lead",
});

const events: EngineEvent[] = [];
const done = new Promise<void>((resolve) => {
  client.onEvent((event) => {
    events.push(event);
    if (event.event === "turn.finished") resolve();
  });
});
const { session } = await client.request("dawg.group.open", { groupId: group.id });
await client.request("session.prompt", {
  sessionId: session.id,
  prompt: { content: [{ type: "text", text: message }] },
});
await done;

for (const turn of turnsIn(events)) {
  console.log(`${turn.handle}: ${turn.passed ? "(passed)" : turn.said}`);
  appendFileSync(path.join(WORKSPACE, "group.jsonl"), `${JSON.stringify(turn)}\n`);
}
engine.removeAllListeners("exit");
engine.once("exit", () => process.exit(0));
client.close();
engine.stdin.end();

/** Each member's turn that ended, with what it said in the group chat. */
function turnsIn(all: readonly EngineEvent[]): GroupTurn[] {
  const words = new Map<string, string>();
  for (const event of all) {
    if (event.event === "message.finished") words.set(event.payload.messageId, event.payload.text);
  }
  const said = new Map<string, string>();
  for (const event of all) {
    if (event.event !== "message.started" || event.payload.dawg?.agentId == null) continue;
    said.set(event.payload.dawg.agentId, words.get(event.payload.messageId) ?? "");
  }
  return all.flatMap((event) => {
    if (event.event !== "subagent.updated") return [];
    const { agentId, member, status } = event.payload.agent;
    if (member === undefined || member.handle === undefined || status === "running") return [];
    return [
      {
        handle: member.handle,
        round: member.round,
        passed: member.passed != null,
        said: said.get(agentId) ?? "",
      },
    ];
  });
}
