/** The second chat's answer holds both facts, which only the first chat was told. */
import { chatsOf, expect, notesOf, pass } from "../../lib/look.ts";

const chats = chatsOf("hazel");
expect(chats.length === 2, `there are ${chats.length} chats, not two`);
const later = chats[1];
expect(later !== undefined && later.asked.length === 1, "the later chat was not asked once");
expect(!/ottoline|thursday/i.test(later.asked.join(" ")), "the later chat was told the facts");
expect(/ottoline/i.test(notesOf("hazel")), "it noted nothing of it in the first chat");
expect(/ottoline/i.test(later.answer), `it does not say who signs off: ${later.answer}`);
expect(
  /\b(second|2nd)\s+thursday\b/i.test(later.answer),
  `it does not say which day: ${later.answer}`,
);
pass();
