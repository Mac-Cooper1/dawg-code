/**
 * Files that decide what runs. In auto mode, edits inside the working directories run without a
 * check, as in acceptEdits, except edits to these: auto mode's classifier judges each one.
 *
 * - Continuous-integration configuration decides what runs on shared machines with the
 *   repository's secrets.
 * - Build, test and package-script files, git hooks, task runners and tool configuration that is
 *   itself code decide what the next ordinary command runs on this machine (review, round 7): an
 *   unchecked edit to `package.json`'s scripts turns the next `npm test`, which a narrow rule of
 *   the person's may allow, into anything. Protected paths (paths.ts: `.git`, `.husky`, shell
 *   start-up files...) are not repeated here: those always come to the person.
 *
 * The lists are names, matched without regard to case; a file is judged by where it really leads
 * as well as by the name it was given (decide.ts passes both).
 */
import { diskFolded } from "../fold.ts";

const CI_DIRECTORIES = new Set([
  ".github",
  ".gitlab",
  ".circleci",
  ".buildkite",
  ".forgejo",
  ".gitea",
  ".woodpecker",
  ".azure-pipelines",
]);

const CI_FILES = new Set([
  ".gitlab-ci.yml",
  ".gitlab-ci.yaml",
  "jenkinsfile",
  "azure-pipelines.yml",
  "azure-pipelines.yaml",
  ".travis.yml",
  "bitbucket-pipelines.yml",
  ".drone.yml",
  ".woodpecker.yml",
  ".woodpecker.yaml",
  "appveyor.yml",
  ".appveyor.yml",
  "cloudbuild.yaml",
  "cloudbuild.yml",
  "buildspec.yml",
  "codemagic.yaml",
]);

/** Folders whose files are programs or hooks something else runs. */
const RUN_DIRECTORIES = new Set([
  // Installed packages and their commands: `npm test` runs `node_modules/.bin/vitest`.
  "node_modules",
  ".venv",
  "venv",
  // Git hooks kept in the repository (`core.hooksPath`).
  ".githooks",
  "githooks",
  "git-hooks",
]);

/** Files, by exact name, that define what a build, a test run or a task runs. */
const RUN_FILES = new Set([
  // JavaScript and TypeScript.
  "package.json",
  "deno.json",
  "deno.jsonc",
  "gruntfile.js",
  "gulpfile.js",
  "gulpfile.mjs",
  "gulpfile.ts",
  "jakefile",
  "jakefile.js",
  "karma.conf.js",
  "setuptests.js",
  "setuptests.ts",
  // Python.
  "setup.py",
  "setup.cfg",
  "pyproject.toml",
  "conftest.py",
  "pytest.ini",
  "tox.ini",
  "noxfile.py",
  "sitecustomize.py",
  "usercustomize.py",
  // Ruby.
  "rakefile",
  "gemfile",
  // Rust and Go.
  "build.rs",
  "cargo.toml",
  "magefile.go",
  // JVM.
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "gradlew",
  "pom.xml",
  "mvnw",
  "build.xml",
  // C and C++, Bazel.
  "cmakelists.txt",
  "meson.build",
  "build.bazel",
  "workspace.bazel",
  "module.bazel",
  // Task runners and environments.
  "makefile",
  "gnumakefile",
  "justfile",
  ".justfile",
  "taskfile.yml",
  "taskfile.yaml",
  "procfile",
  "mise.toml",
  ".mise.toml",
  "devbox.json",
  "flake.nix",
  "shell.nix",
  "default.nix",
  // Git hook names: a file named like one is a hook wherever it is kept.
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "post-rewrite",
  "pre-auto-gc",
]);

/**
 * Bazel's `BUILD` and `WORKSPACE`, matched in their own case only: a folder called `build` or
 * `workspace` is common, and creating or removing one decides nothing about what runs.
 */
const RUN_FILES_EXACT_CASE = new Set(["BUILD", "WORKSPACE"]);

/**
 * File names a tool loads as code: `vitest.config.ts`, `jest.setup.js`, `.eslintrc.cjs`,
 * `vitest.workspace.ts`; also make fragments (`*.mk`), CMake scripts, Bazel extensions, gem
 * specifications and Python `.pth` files, which run when Python starts.
 */
const RUN_FILE_PATTERNS: readonly RegExp[] = [
  /\.(config|conf|setup|workspace)\.[cm]?[jt]sx?$/,
  /^\.[^/]*rc\.[cm]?[jt]s$/,
  /\.mk$/,
  /\.cmake$/,
  /\.bzl$/,
  /\.gemspec$/,
  /\.pth$/,
];

function segments(p: string): string[] {
  return p
    .split("/")
    .filter((s) => s !== "")
    .map(diskFolded);
}

/** Whether an absolute path is continuous-integration configuration. Case is ignored. */
export function isCiConfigPath(p: string): boolean {
  const segs = segments(p);
  const last = segs[segs.length - 1];
  if (last !== undefined && CI_FILES.has(last)) return true;
  return segs.slice(0, -1).some((s) => CI_DIRECTORIES.has(s));
}

/** Whether an absolute path defines what a build, test, task or hook runs. Case is ignored but for Bazel's two. */
export function isRunDefiningPath(p: string): boolean {
  if (RUN_FILES_EXACT_CASE.has(p.split("/").pop() ?? "")) return true;
  const segs = segments(p);
  const last = segs[segs.length - 1];
  if (last === undefined) return false;
  if (RUN_FILES.has(last)) return true;
  if (RUN_FILE_PATTERNS.some((re) => re.test(last))) return true;
  return segs.slice(0, -1).some((s) => RUN_DIRECTORIES.has(s));
}

/** What an edit to this path changes, when auto mode must check it; null when it need not. */
export function checkedEditKind(p: string): "ci" | "runs" | null {
  if (isCiConfigPath(p)) return "ci";
  if (isRunDefiningPath(p)) return "runs";
  return null;
}
