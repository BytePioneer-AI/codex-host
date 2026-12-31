import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DESKTOP_PROJECT_SYNC_CHANGED_METHOD,
  DESKTOP_PROJECT_SYNC_METHOD,
} from "@codexhost/shared-contracts";
import { DesktopProjectSync } from "../src/desktop-project-sync.js";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import { ClientChannelHost } from "../src/client-channel-host.js";
import {
  createFixture,
  method,
  readJsonLine,
  requestId,
  stopFixture,
  writeRequest,
} from "./app-server-host-fixture.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "codexhost-project-sync-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createOfficialStateDb(
  codexHome: string,
  rows: Array<{
    id: string;
    name: string;
    metadata?: string;
    createdAtMs?: number;
    roots: string[];
    keys: Array<{ key: string; createdAtMs?: number }>;
  }>,
): void {
  mkdirSync(codexHome, { recursive: true });
  const db = new DatabaseSync(path.join(codexHome, "state_5.sqlite"));
  try {
    db.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        metadata TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        position INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE project_roots (
        project_id TEXT NOT NULL,
        path TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE project_idempotency_keys (
        project_id TEXT NOT NULL,
        key TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
    `);
    const insertProject = db.prepare(
      "INSERT INTO projects (id, name, metadata, created_at_ms, updated_at_ms, position) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const insertRoot = db.prepare(
      "INSERT INTO project_roots (project_id, path, position) VALUES (?, ?, ?)",
    );
    const insertKey = db.prepare(
      "INSERT INTO project_idempotency_keys (project_id, key, created_at_ms) VALUES (?, ?, ?)",
    );
    for (const [index, row] of rows.entries()) {
      const createdAt = row.createdAtMs ?? 1_700_000_000_000 + index;
      insertProject.run(row.id, row.name, row.metadata ?? "{}", createdAt, createdAt, index);
      row.roots.forEach((rootPath, rootIndex) => insertRoot.run(row.id, rootPath, rootIndex));
      for (const entry of row.keys) {
        insertKey.run(row.id, entry.key, entry.createdAtMs ?? createdAt);
      }
    }
  } finally {
    db.close();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("DesktopProjectSync", () => {
  const uuid1 = "11111111-1111-4111-8111-111111111111";
  const uuid2 = "22222222-2222-4222-8222-222222222222";
  const uuid3 = "33333333-3333-4333-8333-333333333333";

  it("tracks create/rename/delete commits, persists across restart, and ignores non-ordinary projects", async () => {
    const dir = createTempDir();
    const codexHome = path.join(dir, ".codex");
    const env = { CODEX_HOME: codexHome };
    const rootA = path.resolve(dir, "alpha");
    const rootB = path.resolve(dir, "beta");
    const rootC = path.resolve(dir, "gamma");
    const onChanged = vi.fn();
    const notified = vi.fn();

    const sync = new DesktopProjectSync(env, dir, onChanged);
    const unsubscribe = sync.subscribeChanged(notified);

    await sync.onProjectCommitted(
      "project/create",
      { idempotencyKey: uuid1 },
      { project: { id: "native-1", name: "Alpha", roots: [{ path: rootA }] } },
    );
    // Multi-root projects, project/move, and non-UUIDv4 keys must be ignored.
    await sync.onProjectCommitted(
      "project/create",
      { idempotencyKey: uuid2 },
      { project: { id: "native-multi", name: "Multi", roots: [{ path: rootB }, { path: rootC }] } },
    );
    await sync.onProjectCommitted(
      "project/create",
      { idempotencyKey: "not-a-uuid" },
      { project: { id: "native-bad-key", name: "Bad", roots: [{ path: rootC }] } },
    );
    await sync.onProjectCommitted(
      "project/move",
      { projectId: "native-1", beforeProjectId: null },
      {},
    );
    expect(notified).toHaveBeenCalledTimes(1);

    await sync.onProjectCommitted(
      "project/update",
      { projectId: "native-1", name: "Alpha Renamed" },
      { project: { id: "native-1", name: "Alpha Renamed", roots: [{ path: rootA }] } },
    );
    await sync.onProjectCommitted("project/delete", { projectId: "native-deleted" }, {});
    expect(notified).toHaveBeenCalledTimes(3);
    unsubscribe();

    // Re-instantiating from the persisted state reproduces offline backlog after Host restart.
    const reloaded = new DesktopProjectSync(env, dir, onChanged);
    const snapshot = await reloaded.sync({}, async () => [
      { id: "native-1", name: "Alpha Renamed", rootPaths: [rootA] },
      { id: "native-multi", name: "Multi", rootPaths: [rootB, rootC] },
    ]);
    expect(snapshot).toEqual({
      codexHome: path.resolve(codexHome),
      projects: [{ nativeId: "native-1", localId: uuid1, name: "Alpha Renamed", rootPath: rootA }],
      renames: [{ nativeId: "native-1", name: "Alpha Renamed" }],
      removals: [{ nativeId: "native-deleted" }],
    });

    // Stale rename ack for an older name must not clear a newer rename; exact ack clears it.
    await reloaded.sync(
      { ack: { renames: [{ nativeId: "native-1", name: "Older Name" }] } },
      async () => [{ id: "native-1", name: "Alpha Renamed", rootPaths: [rootA] }],
    );
    const afterStaleAck = await reloaded.sync({}, async () => [
      { id: "native-1", name: "Alpha Renamed", rootPaths: [rootA] },
    ]);
    expect(afterStaleAck.renames).toEqual([{ nativeId: "native-1", name: "Alpha Renamed" }]);

    const afterExactAck = await reloaded.sync(
      {
        ack: {
          renames: [{ nativeId: "native-1", name: "Alpha Renamed" }],
          removals: [{ nativeId: "native-deleted" }],
        },
      },
      async () => [{ id: "native-1", name: "Alpha Renamed", rootPaths: [rootA] }],
    );
    expect(afterExactAck.renames).toEqual([]);
    expect(afterExactAck.removals).toEqual([]);
    expect(onChanged).toHaveBeenCalledTimes(1);
    // Host must never create or write Codex Desktop's private SQLite database.
    expect(existsSync(path.join(codexHome, ".codex-global-state.sqlite"))).toBe(false);
  });

  it("backfills pre-existing ordinary local projects from state_5.sqlite while skipping metadata/duplicate/declined entries", async () => {
    const dir = createTempDir();
    const codexHome = path.join(dir, ".codex");
    const rootExisting = path.resolve(dir, "existing");
    const rootCloud = path.resolve(dir, "cloud");
    const rootDup = path.resolve(dir, "dup");

    createOfficialStateDb(codexHome, [
      { id: "native-existing", name: "Existing", roots: [rootExisting], keys: [{ key: uuid1 }] },
      {
        id: "native-cloud",
        name: "Cloud",
        metadata: JSON.stringify({ chatGptProjectId: "cgpt-1" }),
        roots: [rootCloud],
        keys: [{ key: uuid2 }],
      },
      { id: "native-dup-1", name: "Dup1", roots: [rootDup], keys: [{ key: uuid3 }] },
    ]);

    const sync = new DesktopProjectSync({ CODEX_HOME: codexHome }, dir);
    const catalog = [
      { id: "native-existing", name: "Existing", rootPaths: [rootExisting] },
      { id: "native-cloud", name: "Cloud", rootPaths: [rootCloud] },
      { id: "native-dup-1", name: "Dup1", rootPaths: [rootDup] },
      { id: "native-dup-2", name: "Dup2", rootPaths: [rootDup] },
    ];
    const first = await sync.sync({}, async () => catalog);
    expect(first.projects).toEqual([
      { nativeId: "native-existing", localId: uuid1, name: "Existing", rootPath: rootExisting },
    ]);

    // Declining folder permission suppresses repeating that registration until re-created.
    const afterDecline = await sync.sync(
      { ack: { declinedNativeIds: ["native-existing"] } },
      async () => catalog,
    );
    expect(afterDecline.projects).toEqual([]);
  });

  it("degrades silently on corrupt state file and notifies Desktop over AppServerHost while blocking Web/externalOnly access", async () => {
    const dir = createTempDir();
    writeFileSync(path.join(dir, "desktop-project-sync-v1.json"), "{broken json");
    const codexHome = path.join(dir, ".codex");
    const rootProject = path.resolve(dir, "studio");
    const projectSync = new DesktopProjectSync({ CODEX_HOME: codexHome }, dir);

    const desktopFixture = createFixture({
      environment: { CODEX_HOME: codexHome },
      projectSync,
    });
    const externalFixture = createFixture({
      externalOnly: true,
      environment: { CODEX_HOME: codexHome },
      projectSync,
    });

    try {
      await desktopFixture.ready;
      // Initialize official protocol on the local Desktop host so project/list can run.
      writeRequest(desktopFixture.desktopInput, {
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "desktop", version: "1.0.0" },
          capabilities: { experimentalApi: true },
        },
      });
      const initReq = await readJsonLine(desktopFixture.official.stdin);
      desktopFixture.official.stdout.write(
        `${JSON.stringify({ id: initReq.id, result: { userAgent: "fake-codex" } })}\n`,
      );
      await desktopFixture.collector.waitFor((msg) => requestId(msg, 1));
      expect((await readJsonLine(desktopFixture.official.stdin)).method).toBe("initialized");

      // Web/client channel must never be allowed to call desktop/projectSync or forge receipts.
      const webAttempt = await externalFixture.host.handleClientRequest(
        DESKTOP_PROJECT_SYNC_METHOD,
        { ack: { removals: [{ nativeId: "p1" }] } },
      );
      expect(webAttempt).toEqual({
        error: { code: -32601, message: "Client method is not available" },
      });

      // An externalOnly host must also refuse desktop/projectSync.
      writeRequest(externalFixture.desktopInput, {
        id: 10,
        method: DESKTOP_PROJECT_SYNC_METHOD,
        params: {},
      });
      const externalReply = await externalFixture.collector.waitFor((msg) => requestId(msg, 10));
      expect(externalReply.error).toMatchObject({ code: -32601 });

      // Committing a Web project notifies the connected local Desktop immediately.
      await projectSync.onProjectCommitted(
        "project/create",
        { idempotencyKey: uuid1 },
        { project: { id: "native-studio", name: "Studio", roots: [{ path: rootProject }] } },
      );
      await desktopFixture.collector.waitFor((msg) =>
        method(msg, DESKTOP_PROJECT_SYNC_CHANGED_METHOD),
      );

      // Local Desktop pulls the desired snapshot via desktop/projectSync.
      writeRequest(desktopFixture.desktopInput, {
        id: 2,
        method: DESKTOP_PROJECT_SYNC_METHOD,
        params: {},
      });
      const listReq = await readJsonLine(desktopFixture.official.stdin);
      expect(listReq.method).toBe("project/list");
      desktopFixture.official.stdout.write(
        `${JSON.stringify({
          id: listReq.id,
          result: {
            data: [{ id: "native-studio", name: "Studio", roots: [{ path: rootProject }] }],
            nextCursor: null,
          },
        })}\n`,
      );
      const syncReply = await desktopFixture.collector.waitFor((msg) => requestId(msg, 2));
      expect(syncReply.result).toEqual({
        codexHome: path.resolve(codexHome),
        projects: [
          { nativeId: "native-studio", localId: uuid1, name: "Studio", rootPath: rootProject },
        ],
        renames: [],
        removals: [],
      });
    } finally {
      await stopFixture(desktopFixture);
      await stopFixture(externalFixture);
    }
  });

  it("wires Web ClientChannelHost project/* mutations into DesktopProjectSync without blocking on sync failure", async () => {
    const dir = createTempDir();
    const codexHome = path.join(dir, ".codex");
    const rootProject = path.resolve(dir, "web-app");
    const projectSync = new DesktopProjectSync({ CODEX_HOME: codexHome }, dir);
    const notified = vi.fn();
    projectSync.subscribeChanged(notified);

    const nativeRequest = vi.fn(async (rpcMethod: string, params: Record<string, unknown>) => {
      if (rpcMethod === "project/create") {
        return {
          result: {
            project: {
              id: "native-web-1",
              name: String(params.name),
              roots: [{ path: rootProject }],
            },
          },
        };
      }
      if (rpcMethod === "project/update") {
        return {
          result: {
            project: {
              id: String(params.projectId),
              name: String(params.name),
              roots: [{ path: rootProject }],
            },
          },
        };
      }
      return { result: {} };
    });

    const events = new ClientChannelEvents();
    const channel = new ClientChannelHost({
      projectSync,
      events,
      interactions: { list: () => [], respond: async () => false },
      environment: () => ({ CODEX_HOME: codexHome }),
      waitForPlugins: async () => {},
      listRecords: async () => [],
      listSectionPlacements: async () => [],
      locateExternalThread: async () => ({ kind: "official" }),
      loadedThread: () => undefined,
      clientHistoryTurns: () => [],
      queueSnapshot: () => ({ items: [] }),
      submit: async () => ({ error: { code: -32601, message: "unused" } }),
      native: {
        events,
        request: nativeRequest,
        requestWithId: async (rpcMethod, params, onId) => {
          onId(1);
          return nativeRequest(rpcMethod, params);
        },
        respond: async () => {},
      },
    });

    const created = await channel.handleClientRequest("project/create", {
      name: "Web App",
      roots: [{ path: rootProject }],
      idempotencyKey: uuid1,
    });
    expect(created).not.toHaveProperty("error");
    await channel.handleClientRequest("project/update", {
      projectId: "native-web-1",
      name: "Web App v2",
    });
    await vi.waitFor(() => expect(notified).toHaveBeenCalledTimes(2));

    // A slow in-flight Desktop sync catalog read must not block a confirmed Web mutation reply.
    let releaseList: (() => void) | undefined;
    const blockedSync = projectSync.sync(
      {},
      () =>
        new Promise((resolve) => {
          releaseList = () =>
            resolve([{ id: "native-web-1", name: "Web App v2", rootPaths: [rootProject] }]);
        }),
    );
    await vi.waitFor(() => expect(releaseList).toBeDefined());
    const unblockedCreate = await channel.handleClientRequest("project/create", {
      name: "Web App Fast",
      roots: [{ path: path.resolve(dir, "web-app-fast") }],
      idempotencyKey: uuid2,
    });
    expect(unblockedCreate).not.toHaveProperty("error");
    releaseList?.();
    const snap = await blockedSync;
    expect(snap).toEqual({
      codexHome: path.resolve(codexHome),
      projects: [
        { nativeId: "native-web-1", localId: uuid1, name: "Web App v2", rootPath: rootProject },
      ],
      renames: [{ nativeId: "native-web-1", name: "Web App v2" }],
      removals: [],
    });

    // Even if DesktopProjectSync rejects, Web project/delete still succeeds cleanly.
    vi.spyOn(projectSync, "onProjectCommitted").mockRejectedValueOnce(new Error("boom"));
    const deleted = await channel.handleClientRequest("project/delete", {
      projectId: "native-web-1",
    });
    expect(deleted).toEqual({ result: {} });
  });
});
