// Prints how often each sensor reports.
import { readFileSync } from "node:fs";

const file = new URL("../config/sensors.json", import.meta.url);
const { sensors } = JSON.parse(readFileSync(file, "utf8"));
for (const { name, interval_seconds } of sensors) {
  console.log(`${name}: every ${interval_seconds} s`);
}
