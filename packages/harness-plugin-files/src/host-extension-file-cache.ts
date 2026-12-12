import { lstat } from "node:fs/promises";
import path from "node:path";
import { readHostFile } from "./host-extension-io.js";

type Fingerprints = Map<string, string>;

async function fingerprint(file: string, directory: boolean): Promise<string> {
  const info = await lstat(file, { bigint: true });
  if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n)
    throw new Error(`Unsafe extension path: ${file}`);
  if (process.getuid && (info.uid !== BigInt(process.getuid()) || (info.mode & 0o022n) !== 0n))
    throw new Error(`Unsafe extension permissions: ${file}`);
  const identity = `${info.dev}:${info.ino}:${info.uid}:${info.mode}`;
  return directory ? identity : `${identity}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`;
}

async function unchanged(files: Fingerprints, directories: Fingerprints): Promise<boolean> {
  try {
    // Check ancestors before their children so a replaced directory misses the cache.
    for (const [directory, previous] of directories) {
      if ((await fingerprint(directory, true)) !== previous) return false;
    }
    for (const [file, previous] of files) {
      if ((await fingerprint(file, false)) !== previous) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Reuses a validated disk read only while the files and their directories match. */
export class HostExtensionFileCache<T> {
  readonly #entries = new Map<
    string,
    { value: T; files: Fingerprints; directories: Fingerprints }
  >();

  async read(
    root: string,
    key: string,
    load: (read: typeof readHostFile) => Promise<T>,
  ): Promise<T> {
    const entry = this.#entries.get(key);
    if (entry?.directories.has(root) && (await unchanged(entry.files, entry.directories))) {
      return entry.value;
    }
    this.#entries.delete(key);
    const files: Fingerprints = new Map();
    const directories: Fingerprints = new Map();
    let cacheable = true;
    const value = await load(async (directory, relative, limit) => {
      const file = path.join(directory, relative);
      try {
        const ancestors = path.relative(root, path.dirname(file)).split(path.sep).filter(Boolean);
        let parent = root;
        for (const name of ["", ...ancestors]) {
          parent = path.join(parent, name);
          if (!directories.has(parent)) directories.set(parent, await fingerprint(parent, true));
        }
        if (!files.has(file)) files.set(file, await fingerprint(file, false));
      } catch {
        cacheable = false;
      }
      return readHostFile(directory, relative, limit);
    });
    if (cacheable && files.size > 0 && (await unchanged(files, directories))) {
      this.#entries.set(key, { value, files, directories });
    }
    return value;
  }

  retain(keys: ReadonlySet<string>): void {
    for (const key of this.#entries.keys()) {
      if (!keys.has(key)) this.#entries.delete(key);
    }
  }
}
