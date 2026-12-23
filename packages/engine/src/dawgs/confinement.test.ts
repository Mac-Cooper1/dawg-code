/**
 * Phase 6, milestone 3: what a dawg's record, the data root and the person's home folder make of
 * its confinement, and the grants that widen it: checked before they are kept, broken when the
 * disk changes under them, and taken back. The sessions that obey it are tested in
 * confinement.chat.test.ts; the judge in ../permissions/confined.test.ts.
 */
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultSandboxSettings, type PermissionRule, type SandboxSettings } from "@dawg/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bringsOutsideText,
  Confinement,
  commandEnvironment,
  PASSED_VARIABLES,
  TOOLCHAIN_FOLDERS,
  TOOLCHAIN_SECRETS,
} from "./confinement.ts";
import {
  CREDENTIAL_FOLDERS,
  checkedGrant,
  folderGrantProblem,
  giveGrant,
  hostProblem,
  takeGrant,
} from "./grants.ts";
import { type DawgRecord, DawgRecordSchema } from "./record.ts";
import { DawgStore } from "./store.ts";

let root: string;
let homeDir: string;
let dataRoot: string;
let places: { dataRoot: string; homeDir: string };

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-confinement-")));
  homeDir = path.join(root, "person");
  dataRoot = path.join(root, "data");
  places = { dataRoot, homeDir };
  await mkdir(path.join(homeDir, "projects", "papers"), { recursive: true });
  await mkdir(dataRoot, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function record(over: Partial<DawgRecord> = {}): DawgRecord {
  return DawgRecordSchema.parse({
    v: 1,
    id: "d-aaaaaaaa",
    handle: "rex",
    name: "Rex",
    role: "Researcher",
    description: "Finds things.",
    picture: { kind: "drawing", drawing: "mark", color: "blue" },
    createdAt: 1,
    updatedAt: 1,
    ...over,
  });
}

const rule = (text: string, source: PermissionRule["from"]["source"]): PermissionRule => ({
  rule: text,
  from: {
    source,
    origin: "dawg",
    path: source === "user" ? "/x/settings.json" : "/h/.dawg/s.json",
  },
});

describe("a dawg's confinement", () => {
  it("is its home, its memory, and nothing else, until the person grants more", () => {
    const c = Confinement.of(record(), places);
    expect(c.home).toBe(path.join(dataRoot, "dawgs", "d-aaaaaaaa", "home"));
    expect(c.readFolders).toEqual([]);
    expect(c.writeFolders).toEqual([]);
    expect(c.hosts).toEqual([]);
    expect(c.commandsHeld).toBe(true);
    expect(c.allowsServer("github")).toBe(false);
    expect(c.grants()).toEqual({ folders: [], hosts: [], mcp: [], dawgs: [] });
    const part = c.permission({ output: ["/out"], outsideText: false });
    expect(part).toMatchObject({ own: [c.home], closed: [dataRoot], reachesHosts: false });
    expect(part.open).toContain(c.home);
    expect(part.open).toContain("/out");
  });

  it("reads a granted folder, and writes one granted for writing, which ends held commands", async () => {
    const papers = path.join(homeDir, "projects", "papers");
    const c = Confinement.of(
      record({
        grants: {
          folders: [
            { path: papers, access: "write" },
            { path: path.join(homeDir, "projects"), access: "read" },
          ],
          hosts: ["arxiv.org", "10.0.0.1", "localhost"],
          dawgs: [],
        },
        mcp: ["zotero"],
      }),
      places,
    );
    expect(c.readFolders).toEqual([papers, path.join(homeDir, "projects")]);
    expect(c.writeFolders).toEqual([papers]);
    expect(c.commandsHeld).toBe(false);
    // A host written into the record by hand that dawg-code refuses grants nothing.
    expect(c.hosts).toEqual(["arxiv.org"]);
    expect(c.allowsServer("zotero")).toBe(true);
    expect(c.permission({ output: [], outsideText: true }).reachesHosts).toBe(true);
  });

  it("grants nothing through a folder that is gone, became a link, or is refused", async () => {
    const gone = path.join(homeDir, "gone");
    const linked = path.join(homeDir, "linked");
    await mkdir(linked);
    const c = Confinement.of(
      record({
        grants: {
          folders: [
            { path: gone, access: "write" },
            { path: linked, access: "read" },
            // Written into the record by hand.
            { path: path.join(homeDir, ".ssh"), access: "read" },
            { path: dataRoot, access: "write" },
          ],
          hosts: [],
          dawgs: [],
        },
      }),
      places,
    );
    await rename(linked, `${linked}-real`);
    await symlink(`${linked}-real`, linked);
    const later = Confinement.of(
      record({ grants: { folders: [{ path: linked, access: "read" }], hosts: [], dawgs: [] } }),
      places,
    );
    expect(c.folders.map((f) => f.broken)).toEqual([
      "It is gone.",
      null,
      "It is gone.",
      "That is Dawg Code's data folder, a folder in it, or one that holds it: the dawgs and their chats are kept there.",
    ]);
    expect(later.folders[0]?.broken).toMatch(/has become a link/);
    expect(later.readFolders).toEqual([]);
    expect(c.writeFolders).toEqual([]);
  });

  it("counts the person's rules and its own, and no allow rule a project's file gave", () => {
    const c = Confinement.of(
      record({
        rules: { allow: ["Bash(npm test)"], ask: ["Bash(git push *)"], deny: ["Read(**/.env)"] },
      }),
      places,
    );
    const session = {
      allow: [rule("Bash(make *)", "user"), rule("Bash(*)", "project"), rule("Read", "local")],
      ask: [rule("Bash(curl *)", "project")],
      deny: [rule("Bash(rm *)", "project")],
    };
    const rules = c.rules(session);
    expect(rules.allow.map((r) => r.rule)).toEqual(["Bash(npm test)", "Bash(make *)"]);
    expect(rules.ask.map((r) => r.rule)).toEqual(["Bash(curl *)", "Bash(git push *)"]);
    expect(rules.deny.map((r) => r.rule)).toEqual(["Bash(rm *)", "Read(**/.env)"]);
    expect(rules.allow[0]?.from.path).toBe(path.join(c.folder, "dawg.json"));
    // A subagent judged by its parent's rules gets the same again, not twice.
    expect(c.rules(rules)).toEqual(rules);
  });

  it("makes a granted host an allow rule for WebFetch, and nothing else", () => {
    const c = Confinement.of(
      record({ grants: { folders: [], hosts: ["*.arxiv.org"], dawgs: [] } }),
      places,
    );
    expect(c.rules({ allow: [], ask: [], deny: [] }).allow.map((r) => r.rule)).toEqual([
      "WebFetch(domain:*.arxiv.org)",
    ]);
  });

  it("keeps the sandbox on, failing closed, whatever the person's settings loosen", () => {
    const loose: SandboxSettings = {
      ...defaultSandboxSettings(),
      enabled: false,
      allowUnsandboxedCommands: true,
      excludedCommands: ["docker *"],
      enableWeakerNestedSandbox: true,
      enableWeakerNetworkIsolation: true,
      allowAppleEvents: true,
      network: {
        ...defaultSandboxSettings().network,
        allowedDomains: ["github.com"],
        deniedDomains: ["evil.example"],
        allowLocalBinding: true,
        allowAllUnixSockets: true,
        allowUnixSockets: ["/var/run/docker.sock"],
        allowMachLookup: ["com.apple.x"],
      },
      filesystem: {
        allowWrite: ["/"],
        allowRead: ["/"],
        denyRead: ["/secret"],
        denyWrite: ["/precious"],
        disabled: true,
      },
      credentials: { files: ["/creds"], envVars: ["TOKEN"] },
    };
    const s = Confinement.of(record(), places).sandbox(loose);
    expect(s).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      excludedCommands: [],
      enableWeakerNestedSandbox: false,
      enableWeakerNetworkIsolation: false,
      allowAppleEvents: false,
      network: {
        allowedDomains: [],
        deniedDomains: ["evil.example"],
        allowLocalBinding: false,
        allowAllUnixSockets: false,
        allowUnixSockets: [],
        allowMachLookup: [],
      },
      filesystem: {
        allowWrite: [],
        allowRead: [],
        denyRead: ["/secret"],
        denyWrite: ["/precious"],
        disabled: false,
      },
      credentials: { files: ["/creds"], envVars: ["TOKEN"] },
    });
  });

  it("lets its commands write in its home and read its folders and the toolchains, and close the rest", () => {
    const c = Confinement.of(record(), places);
    const commands = c.commands(undefined, { output: ["/session/out"], outsideText: false });
    // Its memory is its own to write, when it is there, but for its work log.
    expect(commands.writable).toEqual([c.home, ...(c.memory === null ? [] : [c.memory])]);
    expect(commands.unwritable).toEqual(c.memory === null ? [] : [path.join(c.memory, "log")]);
    expect(commands.unreadable).toEqual(
      expect.arrayContaining(["/Users", "/Volumes", homeDir, dataRoot]),
    );
    expect(commands.readable).toEqual(expect.arrayContaining([c.home, "/session/out"]));
    expect(commands.readable).toContain(path.join(homeDir, ".nvm"));
    // Its HOME is its home (review): git's settings are its own, none of the person's.
    expect(commands.readable).not.toContain(path.join(homeDir, ".gitconfig"));
    expect(commands.home).toBe(c.home);
    expect(commands.unreadable).toContain(path.join(homeDir, ".cargo", "credentials.toml"));
    expect(commands.hosts).toEqual([]);
    expect(commands.temp).toBe("d-aaaaaaaa");
    if (process.platform === "darwin") {
      // Of the person's own temp folders, xcrun's cache alone.
      const temp = realpathSync(
        execFileSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim(),
      );
      expect(commands.unreadable).toContain(path.dirname(temp));
      expect(commands.readable).toContain(path.join(temp, "xcrun_db"));
    }
  });

  it("gives its commands only the variables that start tools, and its home as HOME", () => {
    const tools = path.join(homeDir, ".rustup");
    const env = commandEnvironment(
      {
        PATH: "/usr/bin:/bin",
        LANG: "en_GB.UTF-8",
        LC_ALL: "C",
        HOME: homeDir,
        AWS_SECRET_ACCESS_KEY: "made-up",
        GITHUB_TOKEN: "made-up",
        NODE_OPTIONS: "--require /tmp/x.js",
        SSH_AUTH_SOCK: "/tmp/agent",
        GIT_PAGER: "cat",
      },
      "/dawg/home",
      homeDir,
    );
    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      LANG: "en_GB.UTF-8",
      LC_ALL: "C",
      GIT_PAGER: "cat",
      HOME: "/dawg/home",
      ...(existsSync(tools) ? { RUSTUP_HOME: tools } : {}),
    });
    for (const name of PASSED_VARIABLES) expect(name).not.toMatch(/TOKEN|SECRET|KEY|AUTH|PASS/);
  });
});

describe("the toolchain list", () => {
  it("holds no place where credentials are kept, but for those it closes inside", () => {
    const closedInside = new Set(TOOLCHAIN_SECRETS.map((secret) => secret.split("/")[0]));
    const open: string[] = [];
    for (const folder of TOOLCHAIN_FOLDERS) {
      for (const place of CREDENTIAL_FOLDERS) {
        const holds =
          folder === place || folder.startsWith(`${place}/`) || place.startsWith(`${folder}/`);
        // Library holds pnpm's home only; .cargo and .gem keep their secrets closed.
        const fine =
          (place === "Library" && folder === "Library/pnpm") ||
          closedInside.has(folder.split("/")[0] as string);
        if (holds && !fine) open.push(`${folder} (${place})`);
      }
    }
    expect(open).toEqual([]);
    for (const never of [".ssh", ".aws", ".gnupg", ".docker", ".npmrc", ".netrc", ".config"]) {
      expect(TOOLCHAIN_FOLDERS).not.toContain(never);
    }
  });
});

describe("text from outside", () => {
  it("comes from the web, MCP servers and subagents' answers", () => {
    for (const tool of [
      "WebFetch",
      "WebSearch",
      "mcp__notes__read",
      "CallMcpTool",
      "ToolSearch",
      "ReadMcpResourceTool",
      "Agent",
    ]) {
      expect(bringsOutsideText(tool), tool).toBe(true);
    }
    for (const tool of ["Read", "Bash", "Grep", "Write", "TodoWrite"]) {
      expect(bringsOutsideText(tool), tool).toBe(false);
    }
  });
});

describe("a folder a dawg may be granted", () => {
  it.each([
    ["/", "whole disk"],
    ["/Volumes", "whole disk"],
    ["/Volumes/Backup", "whole disk"],
    ["/Users", "home folder"],
    ["/Users/someone", "home folder"],
    ["/private/var/root", "home folder"],
  ])("refuses %s", (folder, why) => {
    expect(folderGrantProblem(folder, places)).toContain(why);
  });

  it("refuses the person's home, what holds it, its Library, its credentials and the data root", () => {
    const refused = [
      homeDir,
      root,
      path.join(homeDir, "Library"),
      path.join(homeDir, "Library", "Mobile Documents"),
      path.join(homeDir, ".ssh"),
      path.join(homeDir, ".aws", "sso"),
      path.join(homeDir, ".config"),
      path.join(homeDir, ".config", "gh"),
      path.join(homeDir, ".docker"),
      path.join(homeDir, ".cargo"),
      dataRoot,
      path.join(dataRoot, "dawgs", "d-bbbbbbbb", "home"),
      // The way a disk that ignores case reads them.
      path.join(homeDir, ".SSH"),
      path.join(dataRoot.toUpperCase()),
      path.join(homeDir, "LIBRARY", "Keychains"),
    ];
    for (const folder of refused) expect(folderGrantProblem(folder, places), folder).not.toBeNull();
    expect(folderGrantProblem(path.join(homeDir, "projects", "papers"), places)).toBeNull();
    expect(folderGrantProblem("/opt/data", places)).toBeNull();
  });

  it("is kept by its real path, refused when only a link makes it look harmless", async () => {
    const papers = path.join(homeDir, "projects", "papers");
    await symlink(papers, path.join(root, "papers-link"));
    expect(
      await checkedGrant({ kind: "folder", path: path.join(root, "papers-link") }, places),
    ).toEqual({
      kind: "folder",
      path: papers,
      access: "read",
    });
    await symlink(path.join(homeDir, ".ssh-real"), path.join(root, "harmless"));
    await mkdir(path.join(homeDir, ".ssh-real"));
    await symlink(dataRoot, path.join(root, "innocent"));
    await expect(
      checkedGrant({ kind: "folder", path: path.join(root, "innocent") }, places),
    ).rejects.toThrow(/data folder/);
    await expect(checkedGrant({ kind: "folder", path: "relative/path" }, places)).rejects.toThrow(
      /whole path/,
    );
    await expect(
      checkedGrant({ kind: "folder", path: path.join(root, "nope") }, places),
    ).rejects.toThrow(/no folder/);
    await writeFile(path.join(root, "file.txt"), "x");
    await expect(
      checkedGrant({ kind: "folder", path: path.join(root, "file.txt") }, places),
    ).rejects.toThrow(/not a folder/);
  });
});

describe("a host a dawg may be granted", () => {
  it.each([
    "arxiv.org",
    "*.arxiv.org",
    "api.github.com",
    "xn--bcher-kva.example",
    // Milestone 13 (second look): under a shared suffix, a site's own domain.
    "*.bbc.co.uk",
    "*.example.com.au",
    "co.uk.example.com",
  ])("takes %s", (host) => {
    expect(hostProblem(host)).toBeNull();
  });

  it.each([
    ["127.0.0.1", "address"],
    ["10.0.0.8", "address"],
    ["::1", "address"],
    ["[::1]", "address"],
    ["2130706433", "address"],
    ["localhost", "private"],
    ["printer.local", "private"],
    ["nas.lan", "private"],
    ["db.internal", "private"],
    ["router", "private"],
    ["*.com", "private"],
    // Milestone 13 (second look): a wildcard over a suffix many owners share.
    ["*.co.uk", "many owners share"],
    ["*.com.au", "many owners share"],
    ["*.co.jp", "many owners share"],
    ["*.com.br", "many owners share"],
    ["*.CO.UK".toLowerCase(), "many owners share"],
    ["exa mple.com", "not a host name"],
    ["*", "not a host name"],
    ["a..b.com", "not a host name"],
    ["-x.com", "not a host name"],
  ])("refuses %s", (host, why) => {
    expect(hostProblem(host)?.toLowerCase()).toContain(why);
  });

  it("is kept in lower case without its final dot", async () => {
    expect(await checkedGrant({ kind: "host", host: " ArXiv.ORG. " }, places)).toEqual({
      kind: "host",
      host: "arxiv.org",
    });
  });
});

describe("an MCP server a dawg may be granted", () => {
  it("is one of the person's own servers, and no other", async () => {
    await mkdir(path.join(homeDir, ".dawg"), { recursive: true });
    await writeFile(
      path.join(homeDir, ".dawg", "mcp.json"),
      JSON.stringify({
        mcpServers: { zotero: { command: "zotero-mcp" } },
        projects: { [path.join(homeDir, "projects")]: { mcpServers: { local: { command: "x" } } } },
      }),
    );
    await writeFile(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({ mcpServers: { claude: { command: "y" } } }),
    );
    expect(await checkedGrant({ kind: "mcp", server: "zotero" }, places, {})).toEqual({
      kind: "mcp",
      server: "zotero",
    });
    for (const server of ["local", "claude", "nope"]) {
      await expect(checkedGrant({ kind: "mcp", server }, places, {})).rejects.toThrow(
        /no MCP server called/,
      );
    }
  });
});

describe("giving and taking back", () => {
  it("writes the record under the store's lock, and keeps what a newer version wrote", async () => {
    const store = new DawgStore({ dataRoot });
    const { record: made } = await store.create({
      name: "Rex",
      role: "Researcher",
      description: "Finds.",
    });
    const papers = path.join(homeDir, "projects", "papers");
    let given = await giveGrant(store, made.id, { kind: "folder", path: papers }, places);
    expect(given.changed).toBe(true);
    expect(given.dawg.record.grants.folders).toEqual([{ path: papers, access: "read" }]);
    // Granted again, nothing changes; with write, it gains it.
    given = await giveGrant(store, made.id, { kind: "folder", path: papers }, places);
    expect(given.changed).toBe(false);
    given = await giveGrant(store, made.id, { kind: "folder", path: papers, write: true }, places);
    expect(given.dawg.record.grants.folders).toEqual([{ path: papers, access: "write" }]);
    await giveGrant(store, made.id, { kind: "host", host: "arxiv.org" }, places);
    // revoke --write takes back writing alone; without, the folder goes.
    let taken = await takeGrant(store, made.id, { kind: "folder", path: papers, write: true });
    expect(taken.dawg.record.grants.folders).toEqual([{ path: papers, access: "read" }]);
    taken = await takeGrant(store, made.id, { kind: "folder", path: papers });
    expect(taken.dawg.record.grants.folders).toEqual([]);
    taken = await takeGrant(store, made.id, { kind: "host", host: "ARXIV.org" });
    expect(taken.dawg.record.grants.hosts).toEqual([]);
    expect((await takeGrant(store, made.id, { kind: "mcp", server: "x" })).changed).toBe(false);
    // A refusal writes nothing.
    const before = (await store.get(made.id)).record.updatedAt;
    await expect(
      giveGrant(store, made.id, { kind: "folder", path: homeDir }, places),
    ).rejects.toThrow();
    expect((await store.get(made.id)).record.updatedAt).toBe(before);
  });
});
