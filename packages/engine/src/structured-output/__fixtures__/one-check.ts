/**
 * Round 8 review fix: a process that compiles one output schema, checks one good answer, says so
 * on stdout and then does nothing more, so that ../checker.test.ts can see it end on its own.
 */
import { compileOutputSchema } from "../schema.ts";

const compiled = await compileOutputSchema({
  type: "object",
  properties: { name: { type: "string" } },
  required: ["name"],
});
if (!compiled.ok) throw new Error(compiled.problem);
const checked = await compiled.schema.check({ name: "Rex" });
if (!checked.ok) throw new Error("the answer was refused");
process.stdout.write("checked\n");
