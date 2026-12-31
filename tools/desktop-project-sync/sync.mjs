import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { planSync, requireState } from "./plan.mjs";

const keys = {
  projects: "local-projects",
  order: "project-order",
  sidebar: "unified-sidebar-project-order-v1",
  mappings: "app-server-project-id-by-legacy-project-id-by-host",
  assignments: "thread-project-assignments",
};
const digest = (value) => createHash("sha256").update(value).digest("hex");

function open(file, readOnly) {
  requireState(lstatSync(file).isFile());
  const db = new DatabaseSync(file, { readOnly, allowExtension: false });
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=500");
  return db;
}

function readCatalog(home) {
  // 升级后旧数据库可能仍存在，不能把旧项目当成当前目录。
  requireState(
    !readdirSync(home).some((name) => {
      const match = /^state_(\d+)\.sqlite$/u.exec(name);
      return match && Number(match[1]) > 5;
    }),
  );
  const db = open(join(home, "state_5.sqlite"), true);
  try {
    db.exec("BEGIN");
    const projects = db
      .prepare(
        "SELECT id,name,metadata,created_at_ms AS createdAt,updated_at_ms AS updatedAt FROM projects ORDER BY position,id",
      )
      .all();
    const rows = new Map(
      projects.map((p) => [
        p.id,
        { ...p, metadata: JSON.parse(p.metadata), roots: [], keys: [], threads: [] },
      ]),
    );
    for (const { project_id, path } of db
      .prepare("SELECT project_id,path FROM project_roots ORDER BY position")
      .all())
      rows.get(project_id)?.roots.push(path);
    for (const { project_id, key } of db
      .prepare("SELECT project_id,key FROM project_idempotency_keys")
      .all())
      rows.get(project_id)?.keys.push(key);
    for (const { id, project_id } of db
      .prepare(
        "SELECT id,project_id FROM threads WHERE archived=0 AND project_id IS NOT NULL ORDER BY id",
      )
      .all())
      rows.get(project_id)?.threads.push(id);
    return [...rows.values()];
  } finally {
    db.close();
  }
}

function readDesktop(db) {
  requireState(db.prepare("PRAGMA user_version").get().user_version === 1);
  requireState(
    !db.prepare("SELECT 1 FROM sqlite_schema WHERE tbl_name='settings' AND type='trigger'").get(),
  );
  const select = db.prepare("SELECT value FROM settings WHERE scope=? AND key=?");
  const get = (key, scope = "global", fallback) => {
    const row = select.get(scope, key);
    if (!row && fallback !== undefined) return fallback;
    if (typeof row?.value !== "string")
      throw new Error("Missing Desktop setting: " + key.split(":")[0]);
    return row.value;
  };
  const owner = JSON.parse(get("electron-renderer-content-owner"));
  requireState(typeof owner === "string" && owner.length > 0);
  const ownerScope = "electron-owner-atoms:" + owner;
  const entries = Object.entries(keys).map(([field, key]) => {
    const scope = field === "sidebar" ? ownerScope : "global";
    const before = get(key, scope);
    const value = JSON.parse(before);
    return { field, scope, key, before, value, canonical: JSON.stringify(value) };
  });
  return { owner, entries, get };
}

function prepare(home, db, desktop) {
  const { owner, entries, get } = desktop;
  // 删除队列尚未清空时不要把刚移除的项目重新登记。
  const deletions = db
    .prepare(
      "SELECT value FROM settings WHERE key LIKE '%app-server-pending-project-deletions-by-host%'",
    )
    .all();
  for (const { value } of deletions) {
    const queues = JSON.parse(value);
    requireState(
      queues &&
        typeof queues === "object" &&
        Object.values(queues).every(
          (queue) => queue && typeof queue === "object" && Object.keys(queue).length === 0,
        ),
    );
  }
  const state = Object.fromEntries(entries.map((e) => [e.field, e.value]));
  state.projectless = JSON.parse(get("projectless-thread-ids", "global", "[]"));
  state.hosts = JSON.parse(get("thread-project-membership-host-ids", "global", "{}"));
  state.migration = JSON.parse(
    get("electron-owner-value:app-server-projects-migration-by-host:" + owner),
  );
  const catalog = readCatalog(home);
  const result = planSync(home, state, catalog);
  const updates = entries.flatMap(({ field, canonical, before, value }) => {
    const after = JSON.stringify(value);
    return after === canonical ? [] : [{ field, before, after }];
  });
  return { catalog, result, updates };
}

function saveBackup(dir, { owner, entries }, updates) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  requireState(lstatSync(dir).isDirectory());
  const id = randomUUID();
  // 即使只补回空项目，也要保护用户随后为该项目添加的会话。
  const rows = entries.map(({ field, before }) => {
    const change = updates.find((row) => row.field === field);
    return { field, before: change?.before, expected: digest(change?.after ?? before) };
  });
  writeFileSync(join(dir, id + ".json"), JSON.stringify({ version: 1, owner, rows }), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  return id;
}

function restore(dir, id, { owner, entries }) {
  requireState(/^[0-9a-f-]{36}$/u.test(id));
  const file = join(dir, id + ".json");
  requireState(lstatSync(dir).isDirectory() && lstatSync(file).isFile());
  const backup = JSON.parse(readFileSync(file, "utf8"));
  requireState(
    backup.version === 1 &&
      backup.owner === owner &&
      Array.isArray(backup.rows) &&
      backup.rows.length === entries.length,
  );
  return backup.rows.flatMap(({ field, before, expected }, index) => {
    const entry = entries[index];
    requireState(entry.field === field);
    if (digest(entry.before) !== expected) {
      throw new Error("Desktop changed after sync. Refusing to overwrite newer edits.");
    }
    if (before === undefined) return [];
    requireState(typeof before === "string" && JSON.parse(before) !== null);
    return [{ field, before: entry.before, after: before }];
  });
}

// 只更新已有行。拿到锁后再规划，不把预览当作可重放的写入指令。
export function sync(home, { apply = false, rollback, preview } = {}) {
  const write = apply || rollback !== undefined;
  const db = open(join(home, ".codex-global-state.sqlite"), !write);
  const dir = join(home, "desktop-project-sync-backups");
  try {
    db.exec(write ? "BEGIN EXCLUSIVE" : "BEGIN");
    const desktop = readDesktop(db);
    let updates, result;
    if (rollback !== undefined) {
      updates = restore(dir, rollback, desktop);
      result = { restored: updates.length };
    } else {
      const plan = prepare(home, db, desktop);
      result = plan.result;
      result.revision = digest(JSON.stringify([desktop.owner, plan.updates]));
      if (preview && preview.revision !== result.revision)
        throw new Error("Project data changed after preview. Run the preview again.");
      if (!apply || !plan.updates.length) return result;
      updates = plan.updates;
      result.backup = saveBackup(dir, desktop, updates);
      requireState(JSON.stringify(readCatalog(home)) === JSON.stringify(plan.catalog));
    }
    const update = db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=? AND value=?");
    for (const { field, before, after } of updates) {
      const { scope, key } = desktop.entries.find((e) => e.field === field);
      requireState(update.run(after, scope, key, before).changes === 1);
    }
    requireState(db.prepare("PRAGMA quick_check").get().quick_check === "ok");
    db.exec("COMMIT");
    return result;
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
}
