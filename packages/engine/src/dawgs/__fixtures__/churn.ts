/**
 * Another process that changes dawgs, as `dawg dawgs` in a terminal does while the app is open.
 *
 *   node churn.ts <data root> make <count>   makes that many dawgs, all called Rex
 *   node churn.ts <data root> forever        makes, changes and deletes dawgs until it is killed
 */
import { DawgStore } from "../store.ts";

const [, , dataRoot = "", what = "", count = "0"] = process.argv;
const store = new DawgStore({ dataRoot });
const rex = { name: "Rex", role: "Builder", description: "Builds things." };

if (what === "make") {
  for (let i = 0; i < Number(count); i += 1) await store.create(rex);
} else {
  for (;;) {
    const { record } = await store.create({ ...rex, instructions: "x".repeat(20_000) });
    await store.setInstructions(record.id, "y".repeat(20_000));
    await store.update(record.id, { role: "Reviewer" });
    await store.delete(record.id);
    process.stdout.write("round\n");
  }
}
