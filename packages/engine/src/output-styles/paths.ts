import path from "node:path";

/**
 * A path as a person reads it: relative inside the working directory, `~/` inside home, else
 * absolute. The same rule as the built-in commands' `showPath`, kept here so this folder does not
 * import the command list that imports it.
 */
export function displayFile(file: string, cwd: string, homeDir: string): string {
  const abs = path.resolve(file);
  const rel = path.relative(cwd, abs);
  if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel;
  const fromHome = path.relative(homeDir, abs);
  if (fromHome !== "" && !fromHome.startsWith("..") && !path.isAbsolute(fromHome)) {
    return `~/${fromHome}`;
  }
  return abs;
}
