import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { sync } from "./sync.mjs";

const homes = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "desktop-sync-"));
  homes.push(home);
  const scope = "local:" + home;
  const existing = join(home, "Existing");
  const added = join(home, "Project");
  mkdirSync(existing);
  mkdirSync(added);
  const key = randomUUID();
  const nativePath = join(home, "state_5.sqlite");
  const desktopPath = join(home, ".codex-global-state.sqlite");
  const native = new DatabaseSync(nativePath);
  native.exec(
    "CREATE TABLE projects(id,name,metadata,position,created_at_ms,updated_at_ms);" +
      "CREATE TABLE project_roots(project_id,path,position);" +
      "CREATE TABLE project_idempotency_keys(key,project_id);" +
      "CREATE TABLE threads(id,archived,project_id);" +
      "INSERT INTO projects VALUES('a','Existing','{}',0,1,2),('b','Project','{}',1,1,2);" +
      "INSERT INTO threads VALUES('old',0,'a'),('new',0,'b'),('archive',1,'b'),('none',0,NULL)," +
      "('remote',0,'b'),('conflict',0,'b'),('manual',0,'b'),('pending',0,'b');",
  );
  native.prepare("INSERT INTO project_roots VALUES('a',?,0),('b',?,0)").run(existing, added);
  native.prepare("INSERT INTO project_idempotency_keys VALUES('prior','a'),(?,'b')").run(key);
  native.close();
  const db = new DatabaseSync(desktopPath);
  db.exec(
    "PRAGMA user_version=1;CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key)) WITHOUT ROWID",
  );
  const put = (name, value, owner = "global") =>
    db.prepare("INSERT INTO settings VALUES(?,?,?)").run(owner, name, JSON.stringify(value));
  put("electron-renderer-content-owner", "me");
  put("local-projects", { prior: { id: "prior", name: "Custom", rootPaths: [existing] } });
  put("project-order", ["prior"]);
  put("app-server-project-id-by-legacy-project-id-by-host", { [scope]: { prior: "a" } });
  put("electron-owner-value:app-server-projects-migration-by-host:me", {
    [scope]: { version: 1, projectsMigrated: true, pendingThreadAssignmentIds: ["pending"] },
  });
  put("thread-project-assignments", { conflict: { projectKind: "local", projectId: "prior" } });
  put("projectless-thread-ids", ["manual"]);
  put("thread-project-membership-host-ids", { remote: "elsewhere" });
  put(
    "unified-sidebar-project-order-v1",
    ["other", "codex:project:prior"],
    "electron-owner-atoms:me",
  );
  put("unified-sidebar-project-order-v1", ["keep"], "electron-owner-atoms:another");
  db.close();
  function settings() {
    const desktop = new DatabaseSync(desktopPath, { readOnly: true });
    try {
      return Object.fromEntries(
        desktop
          .prepare("SELECT * FROM settings")
          .all()
          .map(({ scope, key, value }) => [scope + "/" + key, JSON.parse(value)]),
      );
    } finally {
      desktop.close();
    }
  }
  return { home, key, settings, desktopPath, nativePath };
}

it("previews without mutation, repairs only explicit local links once and restores both orders", () => {
  const { home, key, settings } = fixture();
  const before = settings();
  const preview = sync(home);
  expect(preview.changes).toEqual([
    { register: false, name: "Existing", threads: 1 },
    { register: true, name: "Project", threads: 1 },
  ]);
  expect(preview.skippedThreads).toBe(4);
  expect(settings()).toEqual(before);
  expect(existsSync(join(home, "desktop-project-sync-backups"))).toBe(false);
  const { backup } = sync(home, { apply: true });
  const after = settings();
  expect(after["global/project-order"]).toEqual(["prior", key]);
  expect(after["global/local-projects"].prior.name).toBe("Custom");
  expect(after["global/local-projects"][key].name).toBe("Project");
  expect(
    after["global/app-server-project-id-by-legacy-project-id-by-host"]["local:" + home][key],
  ).toBe("b");
  expect(after["electron-owner-atoms:me/unified-sidebar-project-order-v1"]).toEqual([
    "other",
    "codex:project:prior",
    "codex:project:" + key,
  ]);
  expect(after["electron-owner-atoms:another/unified-sidebar-project-order-v1"]).toEqual(["keep"]);
  expect(after["global/thread-project-assignments"]).toEqual({
    old: { projectKind: "local", projectId: "prior" },
    new: { projectKind: "local", projectId: key },
    conflict: { projectKind: "local", projectId: "prior" },
  });
  expect(sync(home, { apply: true }).changes).toEqual([]);
  sync(home, { rollback: backup });
  expect(settings()).toEqual(before);
});

it("refuses to roll back over a later sidebar edit without partially changing other records", () => {
  const { home, settings, desktopPath } = fixture();
  const { backup } = sync(home, { apply: true });
  const db = new DatabaseSync(desktopPath);
  db.exec("UPDATE settings SET value='[]' WHERE key='project-order'");
  db.close();
  const edited = settings();
  expect(() => sync(home, { rollback: backup })).toThrow(/newer edits/u);
  expect(settings()).toEqual(edited);
});

it("skips ambiguous roots and refuses unsupported schemas", () => {
  const { home, settings, nativePath, desktopPath } = fixture();
  const before = settings();
  const preview = sync(home);
  const native = new DatabaseSync(nativePath);
  native
    .prepare("UPDATE project_roots SET path=? WHERE project_id='b'")
    .run(toNamespacedPath(join(home, "Existing")));
  native.close();
  expect(() => sync(home, { apply: true, preview })).toThrow(/changed after preview/u);
  expect(sync(home, { apply: true }).skippedProjects).toBe(2);
  const desktop = new DatabaseSync(desktopPath);
  desktop.exec("PRAGMA user_version=2");
  desktop.close();
  expect(() => sync(home, { apply: true })).toThrow(/Unsupported/u);
  expect(settings()).toEqual(before);
});

it("keeps an initially empty project if a new assignment was added after sync", () => {
  const { home, key, settings, nativePath, desktopPath } = fixture();
  const native = new DatabaseSync(nativePath);
  native.exec("DELETE FROM threads");
  native.close();
  const clean = new DatabaseSync(desktopPath);
  clean.exec(
    "DELETE FROM settings WHERE key IN ('projectless-thread-ids','thread-project-membership-host-ids')",
  );
  clean.close();
  const { backup } = sync(home, { apply: true });
  const desktop = new DatabaseSync(desktopPath);
  desktop
    .prepare("UPDATE settings SET value=? WHERE key='thread-project-assignments'")
    .run(JSON.stringify({ later: { projectKind: "local", projectId: key } }));
  desktop.close();
  const edited = settings();
  expect(() => sync(home, { rollback: backup })).toThrow(/newer edits/u);
  expect(settings()).toEqual(edited);
});
