// Prints what is on each shelf of the seed library, and which seeds run low.
import { readFileSync } from "node:fs";

const file = new URL("../data/packets.csv", import.meta.url);
const [, ...lines] = readFileSync(file, "utf8").trim().split("\n");
const rows = lines.map((line) => {
  const [shelf, seed, packets, gramsEach] = line.split(",");
  return { shelf, seed, packets: Number(packets), grams: Number(packets) * Number(gramsEach) };
});
const sum = (list, key) => list.reduce((total, row) => total + row[key], 0);

console.log(`Seed library: ${rows.length} kinds, ${sum(rows, "packets")} packets`);
for (const shelf of new Set(rows.map((row) => row.shelf))) {
  const here = rows.filter((row) => row.shelf === shelf);
  console.log(`Shelf ${shelf}: ${sum(here, "packets")} packets, ${sum(here, "grams")} g`);
}
const low = rows.filter((row) => row.packets < 8).map((row) => row.seed);
console.log(`Running low: ${low.sort().join(", ")}`);

// Printed at the end so that two copies of the report can be compared at a glance.
let check = 7;
for (const row of rows) check = (check * 31 + row.packets * 17 + row.grams) % 99991;
console.log(`Check number: ${check}`);
