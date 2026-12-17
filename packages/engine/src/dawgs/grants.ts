/**
 * Grants (Phase 6, milestone 3): what the person lets a dawg touch beside its own folder, checked
 * before it is kept in the record. Only the person gives one (`dawg.grant`, `dawg dawgs grant`);
 * nothing a dawg or a file in its home does reaches here. What a grant then opens is
 * ./confinement.ts's.
 *
 * - A folder is kept by its real path. Refused: `/`, a whole home folder or disk, `~/Library`,
 *   the folders that keep credentials, the data root, anything inside those, and anything that
 *   holds one of them. Paths are compared as the Mac's disks compare names: without regard to
 *   case, to how an accent is written, or to characters some disks ignore.
 * - A host is a name or `*.name` of at least two parts, never an address, this Mac or a name of a
 *   private network.
 * - An MCP server is one of the person's own, in `~/.dawg/mcp.json`.
 * - Milestone 6: a handoff is to a dawg there is, other than itself, or to every one. Taking one
 *   back from a dawg that may hand work to every one is refused: that is taken back whole.
 */
import { realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { readMcpSources } from "@dawg/compat";
import type { DawgGrant } from "@dawg/protocol";
import { folded, within } from "../permissions/confined.ts";
import { acceptedDomains } from "../sandbox/runtime.ts";
import type { ConfinementPlaces } from "./confinement.ts";
import type { DawgRecord, StoredDawg } from "./record.ts";
import { DawgError, type DawgStore } from "./store.ts";
import { GRANTS } from "./words.ts";

/**
 * Folders in the person's home that keep credentials, or the settings that hand them out. Never
 * granted, nor anything inside them or holding them.
 */
export const CREDENTIAL_FOLDERS: readonly string[] = [
  ".aws",
  ".azure",
  ".cargo",
  ".cloudflared",
  ".composer",
  ".config",
  ".docker",
  ".fly",
  ".gem",
  ".gnupg",
  ".gradle",
  ".kube",
  ".local/share/keyrings",
  ".m2",
  ".oci",
  ".password-store",
  ".ssh",
  ".subversion",
  ".terraform.d",
  "Library",
];

/** A path as given, and as it really leads when a link is on the way. */
function spellings(p: string): string[] {
  try {
    const real = realpathSync.native(p);
    return real === p ? [p] : [p, real];
  } catch {
    return [p];
  }
}

/**
 * Why dawg-code will not grant this folder, for a person; null when it may. `real` is absolute
 * and the folder's real path.
 */
export function folderGrantProblem(real: string, places: ConfinementPlaces): string | null {
  if (!path.isAbsolute(real)) return GRANTS.notAbsolute;
  const p = path.resolve(real);
  if (p === "/") return GRANTS.wholeDisk;
  const parts = p.split("/").filter((part) => part !== "");
  const top = folded(parts[0] ?? "");
  // A whole disk, or every one.
  if (top === "volumes" && parts.length <= 2) return GRANTS.wholeDisk;
  const homes = [...spellings(places.homeDir), "/var/root", "/private/var/root"];
  // Any account's home folder, or what holds one.
  if (top === "users" && parts.length <= 2) return GRANTS.wholeHome;
  for (const home of homes) {
    if (within(home, p)) return GRANTS.wholeHome;
  }
  for (const home of spellings(places.homeDir)) {
    for (const name of CREDENTIAL_FOLDERS) {
      const place = path.join(home, name);
      if (within(p, place) || within(place, p)) {
        return name === "Library" ? GRANTS.library : GRANTS.credentials(`~/${name}`);
      }
    }
  }
  for (const root of spellings(places.dataRoot)) {
    if (within(p, root) || within(root, p)) return GRANTS.dataRoot;
  }
  return null;
}

/** Hosts that are this Mac, or names only a private network gives. */
const PRIVATE_NAMES =
  /(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|home\.arpa)$/;

/** A host as it is kept: lower case, without spaces or a final dot. */
export function writtenHost(text: string): string {
  return text.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * Milestone 13 (second look): second-level suffixes whose names belong to many owners, so a
 * wildcard over one ("*.co.uk") would grant every site there. Hand-kept, as asking's look-alike
 * table is (./lookalike.ts): the Public Suffix List that would say it whole is MPL-2.0, which this
 * project's licences do not take. A wildcard's base needs two labels, and three under one of these.
 */
const SHARED_SUFFIXES: ReadonlySet<string> = new Set([
  ...["co.uk", "org.uk", "me.uk", "ltd.uk", "plc.uk", "net.uk", "ac.uk", "gov.uk", "sch.uk"],
  ...["nhs.uk", "police.uk", "com.au", "net.au", "org.au", "edu.au", "gov.au", "asn.au", "id.au"],
  ...["co.nz", "net.nz", "org.nz", "ac.nz", "govt.nz", "co.jp", "ne.jp", "or.jp", "ac.jp"],
  ...["go.jp", "gr.jp", "ed.jp", "co.kr", "or.kr", "ne.kr", "go.kr", "ac.kr", "com.br"],
  ...["net.br", "org.br", "gov.br", "edu.br", "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn"],
  ...["com.hk", "org.hk", "net.hk", "gov.hk", "edu.hk", "com.tw", "org.tw", "net.tw", "gov.tw"],
  ...["edu.tw", "co.in", "net.in", "org.in", "gov.in", "ac.in", "co.za", "org.za", "gov.za"],
  ...["ac.za", "co.il", "org.il", "ac.il", "gov.il", "com.mx", "org.mx", "gob.mx", "com.ar"],
  ...["org.ar", "gob.ar", "com.sg", "org.sg", "gov.sg", "edu.sg", "com.my", "org.my", "gov.my"],
  ...["co.id", "or.id", "go.id", "ac.id", "com.ph", "org.ph", "gov.ph", "com.vn", "gov.vn"],
  ...["com.tr", "org.tr", "gov.tr", "edu.tr", "com.ua", "org.ua", "gov.ua", "com.pl", "org.pl"],
  ...["com.ru", "org.ru", "com.eg", "com.sa", "com.ng", "com.pk", "com.co", "com.pe", "com.ve"],
  ...["co.th", "or.th", "go.th", "ac.th", "com.es", "co.at", "or.at", "gv.at", "co.ke"],
]);

/** Why this is no host a dawg may be granted, for a person; null when it may. */
export function hostProblem(host: string): string | null {
  const wildcard = host.startsWith("*.");
  const name = wildcard ? host.slice(2) : host;
  if (/^\[|:/.test(name) || /^\d{1,3}(\.\d{1,3}){3}$/.test(name) || /^\d+$/.test(name)) {
    return GRANTS.hostAddress;
  }
  const labels = name.split(".");
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (name.length > 253 || !labels.every((part) => label.test(part))) return GRANTS.hostForm;
  // A name of one part is looked up on the local network.
  if (labels.length < 2) return GRANTS.hostPrivate;
  // Second look: a wildcard over a suffix many owners share would grant all their sites.
  if (wildcard && labels.length < 3 && SHARED_SUFFIXES.has(labels.slice(-2).join("."))) {
    return GRANTS.hostShared;
  }
  if (PRIVATE_NAMES.test(name)) return GRANTS.hostPrivate;
  // The sandbox's own rules on what it lets through.
  if (acceptedDomains([host], "allowedDomains").accepted.length === 0) return GRANTS.hostForm;
  return null;
}

/** A grant checked and as it is kept, or a refusal for the person. */
export type CheckedGrant =
  | { kind: "folder"; path: string; access: "read" | "write" }
  | { kind: "host"; host: string }
  | { kind: "mcp"; server: string }
  | { kind: "dawg"; dawgId: string };

const refused = (message: string) => new DawgError("InvalidParams", message);

/** How a grant is given. */
export interface GrantOptions {
  /**
   * Milestone 9 (review): the folder a card showed, by its real path. The look that decides where
   * a folder grant goes must find it there, or nothing is given: a link swapped in after the card
   * was looked at again cannot send the grant elsewhere.
   */
  leadsTo?: string;
}

/** Checks a grant the person asked for. Throws a `DawgError` that says why when it may not be. */
export async function checkedGrant(
  grant: DawgGrant,
  places: ConfinementPlaces,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: GrantOptions = {},
): Promise<CheckedGrant> {
  switch (grant.kind) {
    case "folder": {
      if (!path.isAbsolute(grant.path)) throw refused(GRANTS.notAbsolute);
      const real = await realpath(grant.path).catch(() => null);
      if (real === null) throw refused(GRANTS.noSuchFolder(grant.path));
      if (options.leadsTo !== undefined && real !== options.leadsTo) {
        throw refused(GRANTS.notWhereShown(options.leadsTo));
      }
      if (!(await lstat(real)).isDirectory()) throw refused(GRANTS.notFolder);
      const problem = folderGrantProblem(real, places);
      if (problem !== null) throw refused(problem);
      return { kind: "folder", path: real, access: grant.write === true ? "write" : "read" };
    }
    case "host": {
      const host = writtenHost(grant.host);
      const problem = hostProblem(host);
      if (problem !== null) throw refused(problem);
      return { kind: "host", host };
    }
    case "mcp": {
      const server = grant.server.trim();
      if (!(await personsServers(places.homeDir, env)).includes(server)) {
        throw refused(GRANTS.noSuchServer(server));
      }
      return { kind: "mcp", server };
    }
    // Milestone 6: whether the dawg is there is the store's to say (`giveGrant`).
    case "dawg":
      return { kind: "dawg", dawgId: grant.dawgId };
  }
}

/** The names of the MCP servers the person set up for every project, in `~/.dawg/mcp.json`. */
export async function personsServers(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string[]> {
  const sources = await readMcpSources({ cwd: null, projectDir: null, homeDir, env }).catch(
    () => null,
  );
  return (sources?.definitions ?? [])
    .filter((definition) => definition.scope === "user")
    .map((definition) => definition.name);
}

/** What a record's grants and MCP list become, or null when nothing changes. */
export interface GrantChange {
  grants: DawgRecord["grants"];
  mcp: string[];
}

/** A record with one checked grant added. */
export function withGrant(record: DawgRecord, grant: CheckedGrant): GrantChange | null {
  const { grants } = record;
  switch (grant.kind) {
    case "folder": {
      const found = grants.folders.find((f) => f.path === grant.path);
      if (found !== undefined && (found.access === "write" || grant.access === "read")) return null;
      const folders = [
        ...grants.folders.filter((f) => f.path !== grant.path),
        { path: grant.path, access: grant.access },
      ];
      return { grants: { ...grants, folders }, mcp: [...record.mcp] };
    }
    case "host":
      if (grants.hosts.includes(grant.host)) return null;
      return { grants: { ...grants, hosts: [...grants.hosts, grant.host] }, mcp: [...record.mcp] };
    case "mcp":
      if (record.mcp.includes(grant.server)) return null;
      return { grants, mcp: [...record.mcp, grant.server] };
    case "dawg": {
      if (grants.dawgs === "all") return null;
      if (grant.dawgId === "all")
        return { grants: { ...grants, dawgs: "all" }, mcp: [...record.mcp] };
      if (grants.dawgs.includes(grant.dawgId)) return null;
      const dawgs = [...grants.dawgs, grant.dawgId];
      return { grants: { ...grants, dawgs }, mcp: [...record.mcp] };
    }
  }
}

/**
 * A record with one grant taken back. A folder is named as given, by its real path, or by the
 * path a broken one is shown with. Null when there was nothing to take back.
 */
export async function withoutGrant(
  record: DawgRecord,
  grant: DawgGrant,
): Promise<GrantChange | null> {
  const { grants } = record;
  switch (grant.kind) {
    case "folder": {
      const given = path.resolve(grant.path);
      const real = await realpath(given).catch(() => given);
      const named = (f: { path: string }) => f.path === given || f.path === real;
      const found = grants.folders.find(named);
      if (found === undefined) return null;
      // `write` takes back writing only.
      if (grant.write === true && found.access === "read") return null;
      const folders = grants.folders.flatMap((f) => {
        if (!named(f)) return [f];
        return grant.write === true ? [{ ...f, access: "read" as const }] : [];
      });
      return { grants: { ...grants, folders }, mcp: [...record.mcp] };
    }
    case "host": {
      const host = writtenHost(grant.host);
      if (!grants.hosts.includes(host)) return null;
      const hosts = grants.hosts.filter((h) => h !== host);
      return { grants: { ...grants, hosts }, mcp: [...record.mcp] };
    }
    case "mcp": {
      const server = grant.server.trim();
      if (!record.mcp.includes(server)) return null;
      return { grants, mcp: record.mcp.filter((s) => s !== server) };
    }
    case "dawg": {
      const given = grants.dawgs;
      if (grant.dawgId === "all") {
        return given !== "all" && given.length === 0
          ? null
          : { grants: { ...grants, dawgs: [] }, mcp: [...record.mcp] };
      }
      if (given === "all") throw refused(GRANTS.everyDawg(record.name));
      if (!given.includes(grant.dawgId)) return null;
      const dawgs = given.filter((id) => id !== grant.dawgId);
      return { grants: { ...grants, dawgs }, mcp: [...record.mcp] };
    }
  }
}

/**
 * Gives a dawg one grant, as the person asked for it: checked, then written to its record under
 * the store's lock. The record as it is now, and whether anything changed.
 */
export async function giveGrant(
  store: DawgStore,
  dawgId: string,
  grant: DawgGrant,
  places: ConfinementPlaces,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: GrantOptions = {},
): Promise<{ dawg: StoredDawg; changed: boolean }> {
  const checked = await checkedGrant(grant, places, env, options);
  // Milestone 6: a handoff is to a dawg there is, and not to itself.
  if (checked.kind === "dawg" && checked.dawgId !== "all") {
    if (checked.dawgId === dawgId) throw refused(GRANTS.notItself);
    await store.get(checked.dawgId);
  }
  let changed = false;
  const dawg = await store.confine(dawgId, (record) => {
    const next = withGrant(record, checked);
    changed = next !== null;
    return next;
  });
  return { dawg, changed };
}

/** Takes one grant back from a dawg's record. Whether anything changed with it. */
export async function takeGrant(
  store: DawgStore,
  dawgId: string,
  grant: DawgGrant,
): Promise<{ dawg: StoredDawg; changed: boolean }> {
  let changed = false;
  const dawg = await store.confine(dawgId, async (record) => {
    const next = await withoutGrant(record, grant);
    changed = next !== null;
    return next;
  });
  return { dawg, changed };
}
