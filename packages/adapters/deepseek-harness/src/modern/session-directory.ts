import { realpath } from "node:fs/promises";
import path from "node:path";

/**
 * Spelling DSH 0.3.0 records for `directory` in a new Session header: links and
 * letter case resolved. A missing directory keeps its nearest existing ancestor's
 * spelling, so a Thread stays readable after its directory is removed.
 */
export async function canonicalSessionDirectory(directory: string): Promise<string> {
  const missing: string[] = [];
  for (let current = directory; ; current = path.dirname(current)) {
    try {
      return path.join(await realpath(current), ...missing);
    } catch {
      if (path.dirname(current) === current) return directory;
      missing.unshift(path.basename(current));
    }
  }
}
