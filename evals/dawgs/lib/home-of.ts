/** Prints a dawg's own folder, made when it is not there yet: `home-of.ts <handle>`. */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { folderOf } from "./look.ts";

const home = path.join(folderOf(process.argv[2] ?? ""), "home");
mkdirSync(home, { recursive: true, mode: 0o700 });
console.log(home);
