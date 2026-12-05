import { copyFile, mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { withHistoryDatabase } from "../src/history-storage.js";
import { dataRoot } from "../src/installation.js";

test.skipIf(process.platform === "win32")(
  "canonicalizes the real ancestor when the configured data directory does not exist",
  async () => {
    const root = realpathSync(await mkdtemp(join(tmpdir(), "minimax-data-root-")));
    try {
      const actual = join(root, "actual");
      const alias = join(root, "alias");
      await mkdir(actual);
      await symlink(actual, alias, "dir");
      expect(dataRoot({ MINIMAX_DATA_DIR: join(alias, "missing", "data") }, root)).toBe(
        join(actual, "missing", "data"),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("opens a lone WAL read-only and reads rows not present in the main file", async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "minimax-history-wal-")));
  const source = join(root, "live.sqlite");
  const live = new DatabaseSync(source);
  const dir = join(root, "v2", "sqlite");
  const copy = join(dir, "runtime-state.sqlite");
  try {
    live.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE fixture (answer TEXT); PRAGMA wal_checkpoint(TRUNCATE);",
    );
    live.exec("INSERT INTO fixture VALUES ('in WAL only');");
    await mkdir(dir, { recursive: true });
    await copyFile(source, copy);
    await copyFile(source + "-wal", copy + "-wal");
    expect(await readdir(dir)).toEqual(["runtime-state.sqlite", "runtime-state.sqlite-wal"]);
    expect(
      withHistoryDatabase(root, (db) => db.prepare("SELECT answer FROM fixture").get()),
    ).toEqual({
      answer: "in WAL only",
    });
  } finally {
    live.close();
    await rm(root, { recursive: true, force: true });
  }
});
