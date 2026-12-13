import { randomBytes } from "node:crypto";
import { renameSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function ownerAlive(owner: Owner, self: Owner): boolean {
  if (Math.abs(owner.boot - self.boot) > 5) return false;
  return owner.pid === self.pid || processAlive(owner.pid);
}

interface Owner {
  pid: number;
  boot: number;
}
export type RecordStore<T> = Pick<OwnedRecordFileStore<T>, "adopt" | "save" | "remove">;

/** Atomically publishes records and serializes orphan adoption and removal per file. */
export class OwnedRecordFileStore<T> {
  readonly #owner = { pid: process.pid, boot: Math.round(Date.now() / 1000 - os.uptime()) };

  constructor(
    private readonly directory: string,
    private readonly field: string,
    private readonly id: (record: T) => string,
    private readonly parse: (value: unknown) => T,
    private readonly diagnose: (error: unknown) => void = () => undefined,
  ) {}

  async adopt(): Promise<T[]> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const adopted: T[] = [];
    for (const name of names) {
      const match = /^(.+\.json)(?:\.claim-(\d+)(?:\.[a-f0-9]+)?)?$/u.exec(name);
      if (!match || (match[2] && processAlive(Number(match[2])))) continue;
      const watch = await this.#adoptFile(name, match[1]!).catch((error: unknown) => {
        this.diagnose(error);
        return undefined;
      });
      if (watch) adopted.push(watch);
    }
    return adopted;
  }

  /** Reads the canonical record without changing its Runtime owner. */
  async read(id: string): Promise<T | undefined> {
    if (!id || path.basename(id) !== id) throw new Error("Invalid record identifier");
    const canonical = this.#recordPath(id);
    let text: string;
    try {
      text = await readFile(canonical, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const file = this.#decode(text, canonical);
    if (!file) throw new Error("Unsupported record version");
    return file.record;
  }

  async save(watch: T, beforePublish?: () => void): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const target = this.#recordPath(this.id(watch));
    const file = { formatVersion: 1, owner: this.#owner, [this.field]: watch };
    const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(file)}\n`, { mode: 0o600, flag: "wx" });
      if (beforePublish) {
        // Publish in the same event-loop turn as the deadline check.
        beforePublish();
        renameSync(temporary, target);
      } else await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(this.diagnose);
      throw error;
    }
  }

  async remove(id: string): Promise<void> {
    const canonical = this.#recordPath(id);
    try {
      const release = await this.#lock(canonical);
      try {
        await rm(canonical, { force: true });
      } finally {
        await release();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async #adoptFile(name: string, filename: string): Promise<T | undefined> {
    const source = path.join(this.directory, name);
    const canonical = path.join(this.directory, filename);
    const release = await this.#lock(canonical);
    try {
      const text = await readFile(source, "utf8");
      let file: { record: T; owner: Owner } | undefined;
      try {
        file = this.#decode(text, canonical);
        if (!file) return;
      } catch (error) {
        await rename(source, source + "." + Date.now() + ".invalid");
        throw error;
      }
      const { record, owner } = file;
      if (source === canonical && ownerAlive(owner, this.#owner)) return;
      if (source !== canonical) {
        // Legacy orphan claims must never overwrite a newer canonical record.
        try {
          await readFile(canonical);
          await rm(source);
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await rename(source, canonical);
      }
      await this.save(record);
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      await release();
    }
  }

  #decode(text: string, canonical: string): { record: T; owner: Owner } | undefined {
    const value = JSON.parse(text);
    if (typeof value?.formatVersion === "number" && value.formatVersion > 1) return;
    const owner = value?.owner as Owner | undefined;
    if (
      value?.formatVersion !== 1 ||
      !owner ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 ||
      !Number.isFinite(owner.boot)
    )
      throw new Error("Invalid record owner or version");
    const record = this.parse(value[this.field]);
    if (this.#recordPath(this.id(record)) !== canonical)
      throw new Error("Record identifier does not match record name");
    return { record, owner };
  }

  #lock(canonical: string) {
    return lockfile.lock(canonical, {
      realpath: false,
      lockfilePath: canonical + ".lock",
      retries: { retries: 30, minTimeout: 50, maxTimeout: 500 },
    });
  }

  #recordPath(id: string): string {
    return path.join(this.directory, `${id}.json`);
  }
}
