/**
 * A dawg's grants in the mock engine (Phase 6, milestone 3): `dawg.grant`, `dawg.revoke` and the
 * `grants` of `dawg.get`, from memory. A new dawg has none. The engine's checks need the disk
 * (real paths, the person's MCP servers); the mock keeps to what can be told from the words alone,
 * and refuses with the engine's sentences where it can.
 *
 * No Node APIs (the mock runs in a browser tab too).
 */
import {
  type DawgGrant,
  type DawgGrants,
  ErrorCodes,
  type ParsedParams,
  RpcError,
} from "@dawg/protocol";

function refuse(message: string): never {
  throw new RpcError(ErrorCodes.InvalidParams, message);
}

/** A folder no dawg is granted, by its words alone: the disk, a home folder, a place of secrets. */
function folderProblem(folder: string): string | null {
  if (!folder.startsWith("/")) return "Give the folder's whole path, from /.";
  const parts = folder.split("/").filter((part) => part !== "");
  if (parts.length === 0 || (parts[0] === "Volumes" && parts.length <= 2)) {
    return "That is a whole disk. Grant a folder inside it.";
  }
  if (parts[0] === "Users" && parts.length <= 2) {
    return "That is a whole home folder, or holds one. Grant a folder inside it.";
  }
  if (parts[0] === "Users" && parts[2] === "Library") {
    return "~/Library keeps the settings and data of every app, so dawg-code never grants it or a folder in it.";
  }
  if (
    parts[0] === "Users" &&
    [".ssh", ".aws", ".gnupg", ".config", ".docker"].includes(parts[2] ?? "")
  ) {
    return `~/${parts[2]} keeps credentials, so dawg-code never grants it, a folder in it, or one that holds it.`;
  }
  if (parts[0] === "Users" && parts[2] === ".dawg") {
    return "That is dawg-code's data folder, a folder in it, or one that holds it: the dawgs and their chats are kept there.";
  }
  return null;
}

function hostProblem(host: string): string | null {
  const name = host.startsWith("*.") ? host.slice(2) : host;
  if (/^[\d.]+$/.test(name) || name.includes(":"))
    return "Grant a host by its name, not by an address.";
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name)) {
    return "That is not a host name. Give a name like example.com, or *.example.com for every name under it.";
  }
  if (/(^|\.)(localhost|local|internal|lan|home)$/.test(name)) {
    return "That is this Mac or a name on a private network, which a dawg is never granted. Give a name like example.com.";
  }
  return null;
}

export class MockDawgGrants {
  readonly #grants = new Map<string, DawgGrants>();

  of(dawgId: string): DawgGrants {
    const grants = this.#grants.get(dawgId) ?? { folders: [], hosts: [], mcp: [], dawgs: [] };
    const dawgs = grants.dawgs ?? [];
    return {
      folders: grants.folders.map((folder) => ({ ...folder })),
      hosts: [...grants.hosts],
      mcp: [...grants.mcp],
      // Milestone 6: whom it may hand work to.
      dawgs: dawgs === "all" ? "all" : [...dawgs],
    };
  }

  /** Milestone 6: whether a dawg may hand work to another without the person's yes. */
  mayHandTo(dawgId: string, to: string): boolean {
    const dawgs = this.of(dawgId).dawgs ?? [];
    return dawgs === "all" || dawgs.includes(to);
  }

  grant({ dawgId, grant }: ParsedParams<"dawg.grant">): { grants: DawgGrants } {
    const now = this.of(dawgId);
    const checked = checkedGrant(grant);
    if (checked.kind === "folder") {
      const write = checked.write === true;
      const found = now.folders.find((folder) => folder.path === checked.path);
      if (found === undefined) {
        now.folders.push({ path: checked.path, access: write ? "write" : "read", broken: null });
      } else if (write) {
        found.access = "write";
      }
    } else if (checked.kind === "host") {
      if (!now.hosts.includes(checked.host)) now.hosts.push(checked.host);
    } else if (checked.kind === "dawg") {
      if (checked.dawgId === dawgId)
        refuse("A dawg does not hand work to itself. Name a teammate.");
      const given = now.dawgs ?? [];
      if (checked.dawgId === "all") now.dawgs = "all";
      else if (given !== "all" && !given.includes(checked.dawgId)) {
        now.dawgs = [...given, checked.dawgId];
      }
    } else if (!now.mcp.includes(checked.server)) {
      now.mcp.push(checked.server);
    }
    this.#grants.set(dawgId, now);
    return { grants: this.of(dawgId) };
  }

  revoke({ dawgId, grant }: ParsedParams<"dawg.revoke">): { grants: DawgGrants } {
    const now = this.of(dawgId);
    if (grant.kind === "folder") {
      now.folders = now.folders.flatMap((folder) => {
        if (folder.path !== grant.path) return [folder];
        return grant.write === true ? [{ ...folder, access: "read" as const }] : [];
      });
    } else if (grant.kind === "host") {
      const host = grant.host.trim().toLowerCase();
      now.hosts = now.hosts.filter((h) => h !== host);
    } else if (grant.kind === "dawg") {
      const given = now.dawgs ?? [];
      if (grant.dawgId === "all") now.dawgs = [];
      else if (given === "all") {
        refuse(
          "It may hand work to every dawg. Take that back whole (all), then give the ones it may.",
        );
      } else now.dawgs = given.filter((id) => id !== grant.dawgId);
    } else {
      now.mcp = now.mcp.filter((server) => server !== grant.server.trim());
    }
    this.#grants.set(dawgId, now);
    return { grants: this.of(dawgId) };
  }

  /** Phase 6, milestone 4: a team's grants from the start (dawg-team.ts). */
  seed(grants: Readonly<Record<string, DawgGrants>>): void {
    for (const [dawgId, given] of Object.entries(grants)) this.#grants.set(dawgId, given);
  }

  forget(dawgId: string): void {
    this.#grants.delete(dawgId);
  }
}

function checkedGrant(grant: DawgGrant): DawgGrant {
  if (grant.kind === "folder") {
    const problem = folderProblem(grant.path);
    if (problem !== null) refuse(problem);
    return grant;
  }
  if (grant.kind === "host") {
    const host = grant.host.trim().toLowerCase().replace(/\.$/, "");
    const problem = hostProblem(host);
    if (problem !== null) refuse(problem);
    return { kind: "host", host };
  }
  if (grant.kind === "dawg") return grant;
  const server = grant.server.trim();
  if (server === "") refuse("Name one of your MCP servers.");
  return { kind: "mcp", server };
}
