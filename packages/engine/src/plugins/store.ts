/**
 * dawg's own plugin records, written under `<data root>/plugins` (compat's plugins/store.ts
 * reads them): installed plugins, the marketplaces dawg added, and the person's approval of each
 * plugin's code. Never Claude Code's files. Each write replaces the file whole, one at a time.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CONSENT_FILE,
  INSTALLED_FILE,
  type InstallRecord,
  type KnownMarketplace,
  MARKETPLACES_FILE,
  pluginStoreDir,
} from "@dawg/compat";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class PluginStore {
  readonly dir: string;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(storeRoot: string) {
    this.dir = pluginStoreDir(storeRoot);
  }

  get installedFile(): string {
    return path.join(this.dir, INSTALLED_FILE);
  }

  get marketplacesFile(): string {
    return path.join(this.dir, MARKETPLACES_FILE);
  }

  get consentFile(): string {
    return path.join(this.dir, CONSENT_FILE);
  }

  async #readObject(file: string): Promise<Record<string, unknown>> {
    try {
      const data = JSON.parse(await readFile(file, "utf8"));
      return isObject(data) ? data : {};
    } catch {
      return {};
    }
  }

  async #write(file: string, data: unknown): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temp, file);
  }

  /** Runs one change after the ones before it. */
  #serial<T>(change: () => Promise<T>): Promise<T> {
    const step = this.#queue.then(change);
    this.#queue = step.catch(() => {});
    return step;
  }

  /** Changes the install records of one id: `edit` gets them and answers the new list. */
  editInstalls(id: string, edit: (records: InstallRecord[]) => InstallRecord[]): Promise<void> {
    return this.#serial(async () => {
      const data = await this.#readObject(this.installedFile);
      const plugins = isObject(data.plugins) ? data.plugins : {};
      const current = Array.isArray(plugins[id]) ? (plugins[id] as InstallRecord[]) : [];
      const next = edit(current.map((record) => ({ ...record })));
      if (next.length === 0) delete plugins[id];
      else plugins[id] = next;
      await this.#write(this.installedFile, { version: 1, plugins });
    });
  }

  /** Adds, replaces or (with null) removes one marketplace record. */
  setMarketplace(name: string, record: Omit<KnownMarketplace, "name"> | null): Promise<void> {
    return this.#serial(async () => {
      const data = await this.#readObject(this.marketplacesFile);
      if (record === null) delete data[name];
      else data[name] = record;
      await this.#write(this.marketplacesFile, data);
    });
  }

  /** Records (or, with null, forgets) the person's approval of a plugin's code. */
  setApproval(id: string, hash: string | null): Promise<void> {
    return this.#serial(async () => {
      const data = await this.#readObject(this.consentFile);
      const approved = isObject(data.approved) ? data.approved : {};
      if (hash === null) delete approved[id];
      else approved[id] = hash;
      await this.#write(this.consentFile, { version: 1, approved });
    });
  }
}
