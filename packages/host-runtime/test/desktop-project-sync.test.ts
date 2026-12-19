import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createFixture,
  stopFixture,
  writeRequest,
  JsonLineCollector,
} from "./app-server-host-fixture.js";
import { it, expect, afterEach, vi } from "vitest";
import {
  CLIENT_CHANNEL_METHODS,
  DESKTOP_PROJECT_SYNC_METHOD,
  desktopProjectChangeSchema,
} from "@codexhost/shared-contracts";
import { DesktopProjectSync } from "../src/desktop-project-sync.js";
import { readExternalWorkspaceSnapshot } from "../src/native-workspace-snapshot.js";

const homes: string[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});
async function fixture() {
  const home = await mkdtemp(path.join(tmpdir(), "ch-present-"));
  homes.push(home);
  const env = { CODEX_HOME: home };
  const scope = `local:${home}`;
  const project = { id: "native", name: "Studio", rootPaths: [home] };
  const local = { ...project, id: "legacy" };
  const owner = "owner";
  const key = randomUUID();
  const state = (overrides: Record<string, unknown> = {}) =>
    writeFile(
      path.join(home, ".codex-global-state.json"),
      JSON.stringify({
        "electron-renderer-content-owner": owner,
        [`electron-owner-value:app-server-projects-migration-by-host:${owner}`]: {
          [scope]: { projectsMigrated: true },
        },
        "local-projects": {},
        "project-order": [],
        ...overrides,
      }),
    );
  await state();
  const mapped = {
    "local-projects": { legacy: local },
    "project-order": ["legacy"],
    "app-server-project-id-by-legacy-project-id-by-host": { [scope]: { legacy: project.id } },
  };
  const open = () => new DesktopProjectSync(env, home, () => {});
  const sync = open();
  const create = () =>
    sync.committed(
      "project/create",
      { idempotencyKey: key },
      { project: { ...project, roots: [{ path: home }] } },
    );
  return { sync, open, state, project, key, home, scope, mapped, env, create };
}

it("delivers an offline Web create and pin once to the matching Desktop only", async () => {
  const { sync, open, state, project, key, create, scope } = await fixture();
  expect(CLIENT_CHANNEL_METHODS).not.toContain(DESKTOP_PROJECT_SYNC_METHOD);
  await create();
  await sync.present({ projectId: project.id, pinned: true }, [project]);
  const resumed = open();
  const list = async () => [project];
  await state({
    "electron-renderer-content-owner": "different",
    "electron-owner-value:app-server-projects-migration-by-host:different": {
      [scope]: { projectsMigrated: true },
    },
  });
  expect(await resumed.poll({}, list)).toBeNull();
  await state();
  const task = await resumed.poll({}, list);
  expect(task).toMatchObject({ nativeId: project.id, localId: key, register: true, pinned: true });
  expect(await resumed.poll({}, list)).toBeNull();
  await resumed.poll({ receipt: { token: task!.token, outcome: "declined" } }, list);
  expect(await open().poll({}, list)).toBeNull();
});

it("does not revive removed projects, ambiguous roots or pending Desktop deletions", async () => {
  const { sync, open, state, project, create, key, scope } = await fixture();
  await create();
  expect(await open().poll({}, async () => [])).toBeNull();
  await create();
  expect(await open().poll({}, async () => [project, { ...project, id: "other" }])).toBeNull();
  await create();
  await state({
    "electron-owner-value:app-server-pending-project-deletions-by-host:owner": {
      [scope]: { [key]: { projectId: project.id } },
    },
  });
  expect(await sync.poll({}, async () => [project])).toBeNull();
  await state();
  expect(await open().poll({}, async () => [project])).toBeNull();
});

it("reuses the original creation UUID for an explicitly re-added legacy Web folder only", async () => {
  const { sync, home, key, project } = await fixture();
  const db = new DatabaseSync(path.join(home, "state_5.sqlite"));
  try {
    db.exec(`CREATE TABLE projects(id TEXT,created_at_ms INTEGER);
      CREATE TABLE project_roots(project_id TEXT,path TEXT);
      CREATE TABLE project_idempotency_keys(project_id TEXT,key TEXT,created_at_ms INTEGER);
      INSERT INTO projects VALUES ('native',123);`);
    db.prepare("INSERT INTO project_roots VALUES('native',?)").run(home);
    db.prepare("INSERT INTO project_idempotency_keys VALUES('native',?,123)").run(key);
  } finally {
    db.close();
  }
  const request = { projectId: project.id, pinned: true, register: true };
  expect(await sync.present(request, [{ ...project, rootPaths: [home + "-wrong"] }])).toBe(false);
  expect(await sync.poll({}, async () => [project])).toBeNull();
  expect(await sync.present(request, [project])).toBe(true);
  expect(await sync.poll({}, async () => [project])).toMatchObject({
    localId: key,
    nativeId: project.id,
    register: true,
  });
});

it("coalesces confirmed moves and renames and prevents empty-catalog fallback after Web deletion", async () => {
  const { sync, project, mapped, state, env } = await fixture();
  await state(mapped);
  await sync.committed("project/update", { projectId: project.id, name: "Updated" }, {});
  await sync.committed("project/move", { projectId: project.id, beforeProjectId: null }, {});
  const change = await sync.poll({}, async () => [{ ...project, name: "Updated" }]);
  expect(change).toMatchObject({ localId: "legacy", name: "Updated", before: null });
  await sync.committed("project/delete", { projectId: project.id }, {});
  const snapshot = await readExternalWorkspaceSnapshot(env, [], [], [], [], [], true, sync);
  expect(snapshot).toMatchObject({ projects: [], nativeProjects: true });
  expect(
    await sync.poll({ receipt: { token: change!.token, outcome: "applied" } }, async () => []),
  ).toMatchObject({ localId: "legacy", remove: true });
});

it("keeps a declined registration declined even if Web pinned it during confirmation", async () => {
  const { sync, project, create } = await fixture();
  const list = async () => [project];
  await create();
  const change = await sync.poll({}, list);
  await sync.present({ projectId: project.id, pinned: true }, [project]);
  const receipt = { token: change!.token, outcome: "declined" };
  expect(await sync.poll({ receipt }, list)).toBeNull();
  expect(await sync.poll({}, list)).toBeNull();
});

it("routes confirmed creates from the Web owner only to a local Desktop session", async () => {
  const { sync, project, env, key, home } = await fixture();
  const web = createFixture({ externalOnly: true, projectSync: sync, environment: env });
  const desktop = createFixture({ projectSync: sync, environment: env });
  try {
    const native = {
      id: project.id,
      name: project.name,
      roots: [{ path: home }],
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    };
    for (const f of [web, desktop]) {
      const official = new JsonLineCollector(f.official.stdin);
      f.official.stdin.on("data", () => {
        for (const { id, method } of official.messages.splice(0)) {
          if (id === undefined) continue;
          const result =
            method === "initialize"
              ? { userAgent: "demo" }
              : method === "project/list"
                ? { data: [native], nextCursor: null }
                : method === "project/create"
                  ? { project: native }
                  : {};
          writeRequest(f.official.stdout, { id, result });
        }
      });
    }
    await vi.waitFor(async () => expect(await web.mappingStore.listThreads()).toEqual([]));
    await desktop.ready;
    writeRequest(desktop.desktopInput, {
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "demo", version: "1" },
        capabilities: { experimentalApi: true },
      },
    });
    await desktop.collector.waitFor((message) => message.id === 1);
    const create = await web.host.handleClientRequest("project/create", {
      name: project.name,
      roots: native.roots,
      idempotencyKey: key,
    });
    expect(create).toMatchObject({ result: { project: native } });
    expect(
      await web.host.handleClientRequest("codexhost/workspace/present", {
        projectId: project.id,
        pinned: true,
      }),
    ).toEqual({ result: { queued: true } });
    expect(await web.host.handleClientRequest(DESKTOP_PROJECT_SYNC_METHOD, {})).toMatchObject({
      error: { code: -32601 },
    });
    writeRequest(desktop.desktopInput, { id: 2, method: DESKTOP_PROJECT_SYNC_METHOD, params: {} });
    const delivery = await desktop.collector.waitFor((message) => message.id === 2);
    expect(delivery).toMatchObject({
      result: { register: true, localId: key, nativeId: project.id, pinned: true },
    });
    const task = desktopProjectChangeSchema.parse(delivery.result);
    writeRequest(desktop.desktopInput, {
      id: 3,
      method: DESKTOP_PROJECT_SYNC_METHOD,
      params: { validate: task.token },
    });
    expect(await desktop.collector.waitFor((message) => message.id === 3)).toMatchObject({
      result: true,
    });
  } finally {
    await Promise.all([stopFixture(web), stopFixture(desktop)]);
  }
});

it("rebases a newer rename after the delivered rename succeeds", async () => {
  const { sync, project, mapped, state } = await fixture();
  await state(mapped);
  await sync.committed("project/update", { projectId: project.id, name: "First" }, {});
  const first = await sync.poll({}, async () => [{ ...project, name: "First" }]);
  await sync.committed("project/update", { projectId: project.id, name: "Latest" }, {});
  await state({
    ...mapped,
    "local-projects": { legacy: { ...project, id: "legacy", name: "First" } },
  });
  const next = await sync.poll(
    { receipt: { token: first!.token, outcome: "applied" } },
    async () => [{ ...project, name: "Latest" }],
  );
  expect(next).toMatchObject({ name: "Latest", previousName: "First" });
});

it.each([false, true])(
  "keeps deletion while an earlier registration is delivered (restart=%s)",
  async (restart) => {
    const { sync, open, project, create, key, state, scope } = await fixture();
    await create();
    const first = await sync.poll({}, async () => [project]);
    await sync.present({ projectId: project.id, pinned: true }, [project]);
    const active = restart ? open() : sync;
    await active.committed("project/delete", { projectId: project.id }, {});
    await state({
      "local-projects": { [key]: { ...project, id: key } },
      "app-server-project-id-by-legacy-project-id-by-host": { [scope]: { [key]: project.id } },
    });
    const cleanup = await active.poll(
      { receipt: { token: first!.token, outcome: "applied" } },
      async () => [],
    );
    expect(cleanup).toMatchObject({ localId: key, remove: true });
  },
);

it("serializes presentation catalogue reads before a newer pin intent", async () => {
  const { sync, project, mapped, state } = await fixture();
  await state(mapped);
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  const { promise: entered, resolve: started } = Promise.withResolvers<void>();
  const first = sync.present({ projectId: project.id, pinned: true }, async () => {
    started();
    await gate;
    return [project];
  });
  await entered;
  const latest = sync.present({ projectId: project.id, pinned: false }, async () => [project]);
  release();
  await Promise.all([first, latest]);
  expect(await sync.poll({}, async () => [project])).toMatchObject({ pinned: false });
});

it("revalidates a claimed registration across restart and rejects a later deletion", async () => {
  const { sync, open, create, project } = await fixture();
  await create();
  const task = await sync.poll({}, async () => [project]);
  const resumed = open();
  expect(await resumed.validate(task!.token, async () => [project])).toBe(true);
  await expect(resumed.validate(task!.token, async () => undefined)).rejects.toThrow(/unavailable/);
  await resumed.committed("project/delete", { projectId: project.id }, {});
  expect(await resumed.validate(task!.token, async () => [project])).toBe(false);
});

it("acknowledges only the newest confirmed pin intent after deferred layout delivery", async () => {
  const { sync, open, project, state, mapped, env } = await fixture();
  const firstToken = randomUUID();
  const lastToken = randomUUID();
  await state({ ...mapped, "pinned-project-ids": [] });
  await sync.present({ projectId: project.id, pinned: true, pinToken: firstToken }, [project]);
  const first = await sync.poll({}, async () => [project]);
  await sync.present({ projectId: project.id, pinned: false, pinToken: lastToken }, [project]);
  await state({ ...mapped, "pinned-project-ids": ["legacy"] });
  const next = await sync.poll(
    { receipt: { token: first!.token, outcome: "applied" } },
    async () => [project],
  );
  expect(next).toMatchObject({ pinToken: lastToken, pinned: false });
  expect(
    (await readExternalWorkspaceSnapshot(env, [], [], [], [project], [], true, sync))
      .desktopProjectPinAcknowledgements,
  ).toEqual({});
  await state({ ...mapped, "pinned-project-ids": [] });
  await sync.poll({ receipt: { token: next!.token, outcome: "deferred" } }, async () => [project]);
  expect(
    (await readExternalWorkspaceSnapshot(env, [], [], [], [project], [], true, open()))
      .desktopProjectPinAcknowledgements,
  ).toEqual({ native: lastToken });
});

it("reads the previous array journal without losing a pending Web project", async () => {
  const { sync, create, open, home, project, key } = await fixture();
  await create();
  const file = path.join(home, "desktop-project-sync-v1.json");
  const saved = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify(saved.changes));
  expect(await open().poll({}, async () => [project])).toMatchObject({
    localId: key,
    register: true,
  });
});

it("retains cancellation for every delivery when a folder dialog outlives its lease", async () => {
  const { sync, open, create, project, state, scope, key } = await fixture();
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    await create();
    const first = await sync.poll({}, async () => [project]);
    clock.mockReturnValue(130000);
    const second = await sync.poll({}, async () => [project]);
    expect(first?.token).not.toBe(second?.token);
    await sync.committed("project/delete", { projectId: project.id }, {});
    await state({
      "local-projects": { [key]: { ...project, id: key } },
      "app-server-project-id-by-legacy-project-id-by-host": { [scope]: { [key]: project.id } },
    });
    const cleanup = await sync.poll(
      { receipt: { token: second!.token, outcome: "applied" } },
      async () => [],
    );
    expect(cleanup).toMatchObject({ remove: true });
    await state();
    await sync.poll({ receipt: { token: cleanup!.token, outcome: "applied" } }, async () => []);
    const resumed = open();
    expect(await resumed.validate(first!.token, async () => [project])).toBe(false);
    clock.mockReturnValue(200000);
    expect(
      await resumed.poll({ receipt: { token: first!.token, outcome: "stale" } }, async () => []),
    ).toMatchObject({ remove: true });
  } finally {
    clock.mockRestore();
  }
});
