import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** The live catalog omits archived Codex rows. Only project IDs already in the local tree. */
export function localArchivedChildren(parents: Readonly<Record<string, string>>): Set<string> {
  const ids = new Set<string>();
  if (!Object.keys(parents).length) return ids;
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  try {
    const db = new DatabaseSync(join(home, "state_5.sqlite"), { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 60");
      for (const { id } of db.prepare("SELECT id FROM threads WHERE archived = 1").all()) {
        if (typeof id === "string" && Object.hasOwn(parents, id)) ids.add(id);
      }
    } finally {
      db.close();
    }
  } catch {
    // Missing, busy or incompatible native state leaves catalog and thread/read in charge.
  }
  return ids;
}
