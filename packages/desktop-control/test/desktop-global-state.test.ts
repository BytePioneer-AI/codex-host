import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeDesktopGlobalStateDatabase } from "../../../tests/fixtures/desktop-global-state.js";
import { readDesktopGlobalState } from "../src/desktop-global-state.js";

const MAX_STATE_BYTES = 32 * 1024 * 1024;

describe("Desktop global state read limits", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "desktop-global-state-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("reads current SQLite settings when free pages exceed the file size limit", async () => {
    writeDesktopGlobalStateDatabase(home, [
      ["global", "project-order", ["current"]],
      ["atom", "sidebar", { expanded: true }],
    ]);
    await writeFile(
      join(home, ".codex-global-state.json"),
      JSON.stringify({ "project-order": ["stale"] }),
    );
    const file = join(home, ".codex-global-state.sqlite");
    const database = new DatabaseSync(file);
    try {
      database.exec(`
        INSERT INTO settings (scope, key, value)
          VALUES ('global', 'deleted', json_quote(hex(zeroblob(17 * 1024 * 1024))));
        DELETE FROM settings WHERE key = 'deleted';
      `);
    } finally {
      database.close();
    }
    const before = await stat(file);
    expect(before.size).toBeGreaterThan(MAX_STATE_BYTES);

    await expect(readDesktopGlobalState(home)).resolves.toEqual({
      "project-order": ["current"],
      "electron-persisted-atom-state": { sidebar: { expanded: true } },
    });
    expect((await stat(file)).size).toBe(before.size);
  });

  it.each(["JSON", "SQLite"])("rejects oversized %s state payloads", async (source) => {
    const value = "界".repeat(6 * 1024 * 1024);
    if (source === "SQLite") {
      writeDesktopGlobalStateDatabase(home, [
        ["global", "first", value],
        ["atom", "second", value],
      ]);
    } else {
      await writeFile(
        join(home, ".codex-global-state.json"),
        JSON.stringify({ first: value, second: value }),
      );
    }

    await expect(readDesktopGlobalState(home)).rejects.toThrow(/global state/);
  });

  it("caches unchanged SQLite snapshots across calls and invalidates on WAL updates", async () => {
    writeDesktopGlobalStateDatabase(home, [["global", "project-order", ["first"]]]);
    const file = join(home, ".codex-global-state.sqlite");
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA journal_mode = WAL;");
    } finally {
      db.close();
    }

    const firstRead = await readDesktopGlobalState(home);
    const secondRead = await readDesktopGlobalState(home);
    expect(firstRead).toEqual({ "project-order": ["first"] });
    // Cache hit returns the exact frozen snapshot object without reopening SQLite.
    expect(secondRead).toBe(firstRead);

    // Keep an uncheckpointed WAL write open so the main file is unchanged while `-wal` changes.
    const writer = new DatabaseSync(file);
    try {
      writer.exec(`
        PRAGMA wal_autocheckpoint = 0;
        UPDATE settings SET value = '["updated"]' WHERE scope = 'global' AND key = 'project-order';
      `);
      const thirdRead = await readDesktopGlobalState(home);
      expect(thirdRead).toEqual({ "project-order": ["updated"] });
      expect(thirdRead).not.toBe(firstRead);
    } finally {
      writer.close();
    }
  });

  it("returns stale cached snapshot instead of throwing when SQLite is exclusively locked", async () => {
    writeDesktopGlobalStateDatabase(home, [["global", "project-order", ["cached"]]]);
    const file = join(home, ".codex-global-state.sqlite");
    const initial = await readDesktopGlobalState(home);
    expect(initial).toEqual({ "project-order": ["cached"] });

    // Hold an exclusive transaction in rollback journal mode and mutate the file mtime to force a cache miss.
    const blocker = new DatabaseSync(file);
    try {
      blocker.exec("BEGIN EXCLUSIVE;");
      blocker.exec(
        `UPDATE settings SET value = '["uncommitted"]' WHERE scope = 'global' AND key = 'project-order';`,
      );
      const result = await readDesktopGlobalState(home);
      expect(result).toEqual({ "project-order": ["cached"] });
    } finally {
      blocker.exec("ROLLBACK;");
      blocker.close();
    }
  });
});
