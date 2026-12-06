/**
 * Language servers dawg looks for on the person's Mac (Phase 5 spec, "Notebook editing and LSP
 * diagnostics"): a small table of well-known servers, the file types each handles, and the files
 * at a project's root that show it uses that language. None is bundled: each is found where its
 * own installer puts it, and runs only with the person's consent for the project.
 *
 * The binaries are those code.claude.com/docs/en/plugins/code-intelligence lists for its
 * plugins; the arguments are each server's own documented way to speak LSP over stdio.
 */

export interface KnownServer {
  /** Its program's name, which is also the name it is shown under. */
  name: string;
  /** The languages, for people: "TypeScript and JavaScript". */
  label: string;
  args: readonly string[];
  /** File extension (with its dot, lower case) to LSP language id. */
  extensions: Readonly<Record<string, string>>;
  /** Files at a project's root that show it uses the language. */
  markers: readonly string[];
  /** How to install it, for the report. */
  install: string;
  /**
   * Review (round 6): what the server may run or fetch beyond reading the project's files, as
   * its own documentation describes, for the consent note: "runs the project's build scripts".
   */
  runs?: string;
}

export const KNOWN_SERVERS: readonly KnownServer[] = [
  {
    name: "typescript-language-server",
    label: "TypeScript and JavaScript",
    args: ["--stdio"],
    extensions: {
      ".ts": "typescript",
      ".tsx": "typescriptreact",
      ".mts": "typescript",
      ".cts": "typescript",
      ".js": "javascript",
      ".jsx": "javascriptreact",
      ".mjs": "javascript",
      ".cjs": "javascript",
    },
    markers: ["tsconfig.json", "jsconfig.json", "package.json"],
    install: "npm install -g typescript-language-server typescript",
    runs: "runs the TypeScript in the project's node_modules when the project has one",
  },
  {
    name: "pyright-langserver",
    label: "Python",
    args: ["--stdio"],
    extensions: { ".py": "python", ".pyi": "python" },
    markers: [
      "pyproject.toml",
      "setup.py",
      "setup.cfg",
      "requirements.txt",
      "Pipfile",
      "pyrightconfig.json",
    ],
    install: "npm install -g pyright (or pip install pyright)",
    runs: "runs the project's Python interpreter to find the packages it imports",
  },
  {
    name: "gopls",
    label: "Go",
    args: ["serve"],
    extensions: { ".go": "go" },
    markers: ["go.mod", "go.work"],
    install: "go install golang.org/x/tools/gopls@latest",
    runs: "runs the go command, which may download the project's modules over the network",
  },
  {
    name: "rust-analyzer",
    label: "Rust",
    args: [],
    extensions: { ".rs": "rust" },
    markers: ["Cargo.toml"],
    install: "rustup component add rust-analyzer",
    runs: "runs cargo, which may download crates and runs the project's build scripts and procedural macros",
  },
  {
    name: "clangd",
    label: "C, C++ and Objective-C",
    args: [],
    extensions: {
      ".c": "c",
      ".h": "c",
      ".cc": "cpp",
      ".cpp": "cpp",
      ".cxx": "cpp",
      ".hh": "cpp",
      ".hpp": "cpp",
      ".m": "objective-c",
      ".mm": "objective-cpp",
    },
    markers: ["compile_commands.json", "compile_flags.txt", ".clangd", "CMakeLists.txt"],
    install: "xcode-select --install, or brew install llvm",
    runs: "reads the compile commands the project gives, and the .clangd file it may hold",
  },
  {
    name: "sourcekit-lsp",
    label: "Swift",
    args: [],
    extensions: { ".swift": "swift" },
    markers: ["Package.swift"],
    install: "it comes with Xcode and the Swift toolchain",
    runs: "runs the Swift package manager, which runs Package.swift and may download dependencies",
  },
  {
    name: "ruby-lsp",
    label: "Ruby",
    args: [],
    extensions: { ".rb": "ruby" },
    markers: ["Gemfile"],
    install: "gem install ruby-lsp",
    runs: "runs bundle install for the project's Gemfile, which may download gems and run their install steps, and loads add-ons from the project's gems",
  },
  {
    name: "intelephense",
    label: "PHP",
    args: ["--stdio"],
    extensions: { ".php": "php" },
    markers: ["composer.json"],
    install: "npm install -g intelephense",
    runs: "reads the project's PHP files and the packages under vendor",
  },
  {
    name: "lua-language-server",
    label: "Lua",
    args: [],
    extensions: { ".lua": "lua" },
    markers: [".luarc.json"],
    install: "brew install lua-language-server",
    runs: "may run a plugin script the project's .luarc.json names",
  },
];

/** The report's and consent's name for a language server: "Language server: gopls". */
export function languageServerItemName(server: string): string {
  return `Language server: ${server}`;
}

/** The server's name back from an item name, or null when it is not a language server's. */
export function languageServerFromItemName(name: string): string | null {
  const match = /^Language server: (.+)$/.exec(name);
  return match?.[1] ?? null;
}
