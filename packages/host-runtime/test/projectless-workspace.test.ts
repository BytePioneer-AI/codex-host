import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MappingStore,
  storedThreadCoreV1Schema,
  storedThreadRecordV1Schema,
} from "@codexhost/mapping-store";
import { clientWorkspaceSnapshotSchema, hostThreadIdSchema } from "@codexhost/shared-contracts";
import * as desktopControl from "@codexhost/desktop-control";
import { writeDesktopGlobalStateDatabase } from "../../../tests/fixtures/desktop-global-state.js";
import { startClientChannelServer } from "../src/client-channel-server.js";
import { PINNED_THREAD_SECTION_ID } from "../src/external-thread-pins.js";
import {
  allocateProjectlessWorkspace,
  ProjectlessWorkspaceSettingsStore,
} from "../src/projectless-workspace.js";
import { readExternalWorkspaceSnapshot } from "../src/native-workspace-snapshot.js";
import {
  closeFixture,
  createFixture,
  JsonLineCollector,
  stopFixture,
} from "./app-server-host-fixture.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function homeDirectory() {
  const home = await mkdtemp(path.join(tmpdir(), "ch-projectless-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  return home;
}

describe("owner-allocated projectless execution directories", () => {
  it("matches date/slug/ordinal layout and keeps cwd at the session root", async () => {
    const home = await homeDirectory();
    const environment = { HOME: home, USERPROFILE: home };
    const options = { now: new Date(2026, 9, 10, 12) };
    const first = await allocateProjectlessWorkspace(
      environment,
      "Review the API / add focused tests safely!",
      options,
    );
    expect(first).toEqual({
      workspaceRoot: path.join(home, "Documents", "Codex"),
      cwd: path.join(home, "Documents", "Codex", "2026-10-10", "review-the-api-add-focused-tests"),
      outputDirectory: path.join(
        home,
        "Documents",
        "Codex",
        "2026-10-10",
        "review-the-api-add-focused-tests",
        "outputs",
      ),
    });
    expect(await readdir(first.cwd)).toEqual(["outputs", "work"]);
    const second = await allocateProjectlessWorkspace(
      environment,
      "Review the API / add focused tests safely!",
      options,
    );
    expect(second.cwd).toBe(first.cwd + "-2");
    const fallback = await allocateProjectlessWorkspace(environment, "你好 / ../../", options);
    expect(path.basename(fallback.cwd)).toBe("new-chat");
  });

  it("allocates independent paths concurrently without overwriting an existing entry", async () => {
    const home = await homeDirectory();
    const environment = { HOME: home, USERPROFILE: home };
    const workspaces = await Promise.all(
      Array.from({ length: 8 }, () => allocateProjectlessWorkspace(environment, "Same task")),
    );
    expect(new Set(workspaces.map((workspace) => workspace.cwd)).size).toBe(8);
    const first = workspaces[0];
    if (!first) throw new Error("Missing allocated workspace");
    const marker = path.join(first.cwd, "keep.txt");
    await writeFile(marker, "existing user file");
    await allocateProjectlessWorkspace(environment, "Same task");
    expect(await readFile(marker, "utf8")).toBe("existing user file");
  });

  it("reads, persists, allocates and resets a preference under the supplied home", async () => {
    const home = await homeDirectory();
    const environment = { HOME: home, USERPROFILE: home };
    const defaultRoot = path.join(home, "Documents", "Codex");
    const store = new ProjectlessWorkspaceSettingsStore(environment);
    await expect(store.get()).resolves.toEqual({ root: null, defaultRoot });

    const existingCwd = path.join(defaultRoot, "existing-session");
    const existingMarker = path.join(existingCwd, "keep.txt");
    await mkdir(existingCwd, { recursive: true });
    await writeFile(existingMarker, "existing session");

    const customRoot = path.join(home, "data-drive");
    await mkdir(customRoot);
    await expect(store.set(customRoot)).resolves.toEqual({ root: customRoot, defaultRoot });
    const preferenceFile = path.join(home, ".codexhost", "projectless-workspace-settings-v1.json");
    expect(JSON.parse(await readFile(preferenceFile, "utf8"))).toEqual({ root: customRoot });

    const allocated = await allocateProjectlessWorkspace(environment, "New task", {
      now: new Date(2026, 9, 10, 12),
    });
    expect(allocated.workspaceRoot).toBe(customRoot);
    expect(allocated.cwd).toBe(path.join(customRoot, "2026-10-10", "new-task"));
    expect(await readFile(existingMarker, "utf8")).toBe("existing session");

    await expect(store.set(null)).resolves.toEqual({ root: null, defaultRoot });
    await expect(readFile(preferenceFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const reset = await allocateProjectlessWorkspace(environment, "Reset task", {
      now: new Date(2026, 9, 10, 12),
    });
    expect(reset.workspaceRoot).toBe(defaultRoot);
  });

  it("prefers an explicit data directory without leaking home preferences", async () => {
    const home = await homeDirectory();
    const dataDirectory = path.join(home, "host-data");
    const environment = {
      HOME: home,
      USERPROFILE: home,
      CODEXHOST_DATA_DIR: dataDirectory,
    };
    const defaultRoot = path.join(home, "Documents", "Codex");
    const customRoot = path.join(home, "custom-root");
    await mkdir(customRoot);

    const store = new ProjectlessWorkspaceSettingsStore(environment);
    await expect(store.set(customRoot)).resolves.toEqual({ root: customRoot, defaultRoot });
    expect(
      JSON.parse(
        await readFile(path.join(dataDirectory, "projectless-workspace-settings-v1.json"), "utf8"),
      ),
    ).toEqual({ root: customRoot });
    await expect(
      readFile(path.join(home, ".codexhost", "projectless-workspace-settings-v1.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const withDataDirectory = await allocateProjectlessWorkspace(environment, "Configured task", {
      now: new Date(2026, 9, 10, 12),
    });
    expect(withDataDirectory.workspaceRoot).toBe(customRoot);

    const homeOnlyEnvironment = { HOME: home, USERPROFILE: home };
    const homeOnly = new ProjectlessWorkspaceSettingsStore(homeOnlyEnvironment);
    await expect(homeOnly.get()).resolves.toEqual({ root: null, defaultRoot });
    const homeOnlyAllocation = await allocateProjectlessWorkspace(
      homeOnlyEnvironment,
      "Isolated task",
      { now: new Date(2026, 9, 10, 12) },
    );
    expect(homeOnlyAllocation.workspaceRoot).toBe(defaultRoot);
  });

  it("rejects a non-directory root, and symlink roots where supported", async () => {
    const home = await homeDirectory();
    const root = path.join(home, "file");
    await writeFile(root, "not a directory");
    await expect(allocateProjectlessWorkspace({}, "task", { root })).rejects.toThrow();
    if (process.platform !== "win32") {
      const alias = path.join(home, "alias");
      await symlink(home, alias, "dir");
      await expect(allocateProjectlessWorkspace({}, "task", { root: alias })).rejects.toThrow(
        "real directory",
      );
    }
  });

  it("retains requested native project assignments without importing or rewriting them", async () => {
    const home = await homeDirectory();
    const file = path.join(home, ".codex-global-state.json");
    const original = JSON.stringify({
      "project-order": ["project"],
      "local-projects": { project: { id: "project", name: "Product", rootPaths: ["/product"] } },
      "thread-project-assignments": {
        "native-worktree": { projectKind: "local", projectId: "project" },
        "not-requested": { projectKind: "local", projectId: "project" },
      },
      "projectless-thread-ids": ["native-projectless", "other-projectless"],
    });
    await writeFile(file, original);
    const snapshot = await readExternalWorkspaceSnapshot(
      { CODEX_HOME: home },
      [],
      [],
      ["native-worktree", "native-projectless"],
    );
    expect(snapshot.assignments).toEqual({ "native-worktree": "project" });
    expect(snapshot.projectless).toEqual(["native-projectless"]);
    expect(await readFile(file, "utf8")).toBe(original);
  });

  it.each([
    { name: "unique local alias", localAliases: { migrated: "stored-id" }, owner: "migrated" },
    {
      name: "two local aliases",
      localAliases: { migrated: "stored-id", second: "stored-id" },
      owner: "current",
    },
    {
      name: "three local aliases",
      localAliases: { migrated: "stored-id", second: "stored-id", third: "stored-id" },
      owner: "current",
    },
    { name: "another scope's alias", localAliases: { migrated: "other-id" }, owner: "current" },
    {
      name: "unknown native ID",
      localAliases: { migrated: "other-id" },
      storedId: "unknown-id",
      owner: "current",
    },
  ])(
    "recovers the Desktop view after an empty native response ($name)",
    async ({ localAliases, storedId = "stored-id", owner }) => {
      const home = await homeDirectory();
      const file = path.join(home, ".codex-global-state.json");
      const localProjects = Object.fromEntries(
        ["current", "second", "third", "migrated"].map((id) => [
          id,
          { id, name: id, rootPaths: [path.join(home, id)] },
        ]),
      );
      const hostThreadId = hostThreadIdSchema.parse("ch-worktree");
      const projectless = "unassigned";
      const timestamp = "2026-12-09T00:00:00.000Z";
      const original = JSON.stringify({
        "project-order": ["current", "second", "third"],
        "local-projects": localProjects,
        "app-server-project-id-by-legacy-project-id-by-host": {
          [`local:${path.resolve(home)}`]: localAliases,
          [`local:${path.join(home, "another-host")}`]: { migrated: "stored-id" },
        },
        "thread-project-assignments": {
          [hostThreadId]: { projectKind: "local", projectId: "current" },
          "unrequested-thread": { projectKind: "local", projectId: "current" },
        },
        "projectless-thread-ids": [hostThreadId, projectless, "unrequested-projectless"],
        "pinned-project-ids": ["migrated", "current"],
        "electron-renderer-content-owner": "owner",
        "electron-owner-atoms:owner": {
          "sidebar-custom-sections-v3": {
            account: {
              sections: [
                {
                  hostSectionIds: { local: "research" },
                  itemKeys: ["codex:project:migrated", "codex:project:current"],
                },
              ],
            },
          },
        },
      });
      await writeFile(file, original);
      const readState = vi.spyOn(desktopControl, "readDesktopGlobalState");
      cleanup.push(() => {
        readState.mockRestore();
      });
      const snapshot = await readExternalWorkspaceSnapshot(
        { CODEX_HOME: home },
        [
          storedThreadRecordV1Schema.parse({
            formatVersion: 1,
            revision: 1,
            hostThreadId,
            createRequestId: "create-worktree-thread",
            harnessId: "pi",
            state: "ready",
            nativeSessionRef: { harnessId: "pi", nativeSessionId: "worktree", formatVersion: 1 },
            cwd: path.join(home, "worktrees", "branch"),
            title: "Worktree review",
            archived: false,
            transportModelId: "codexhost/pi-native",
            ephemeral: false,
            historyMode: "legacy",
            turnMappings: [],
            projectId: storedId,
            createdAt: timestamp,
            updatedAt: timestamp,
          }),
        ],
        [
          {
            hostThreadId,
            section: { id: PINNED_THREAD_SECTION_ID, name: "Pinned", appearance: null },
            enteredAt: timestamp,
            beforeThreadId: null,
          },
        ],
        [projectless],
        [],
        [],
        true,
      );
      expect(clientWorkspaceSnapshotSchema.parse(snapshot)).toEqual({
        projects: Object.values(localProjects),
        nativeProjectsEmpty: true,
        assignments: { [hostThreadId]: owner },
        projectless: [projectless],
        pinned: [hostThreadId],
        pinnedProjects: ["migrated", "current"],
        sectionProjects: { research: ["migrated", "current"] },
      });
      expect(readState).toHaveBeenCalledExactlyOnceWith(home);
      expect(await readFile(file, "utf8")).toBe(original);
    },
  );

  it("keeps an authoritative empty native catalog when Desktop has no projects", async () => {
    const home = await homeDirectory();
    await expect(
      readExternalWorkspaceSnapshot({ CODEX_HOME: home }, [], [], [], [], [], true),
    ).resolves.toEqual({
      projects: [],
      nativeProjects: true,
      assignments: {},
      projectless: [],
      pinned: [],
    });
  });

  it("returns a legacy fallback for an empty native catalog only when the client opts in", async () => {
    const home = await homeDirectory();
    const legacy = { id: "legacy", name: "Desktop", rootPaths: [home] };
    const stateFile = path.join(home, ".codex-global-state.json");
    const state = JSON.stringify({
      "project-order": [legacy.id],
      "local-projects": { [legacy.id]: legacy },
      "pinned-project-ids": [legacy.id],
    });
    await writeFile(stateFile, state);
    const fixture = createFixture({
      externalOnly: true,
      environment: { CODEX_HOME: home },
      mappingStoreDirectory: path.join(home, "store"),
    });
    cleanup.push(() => stopFixture(fixture));
    const official = new JsonLineCollector(fixture.official.stdin);
    fixture.official.stdin.on("data", () => {
      for (const { id } of official.messages.splice(0)) {
        fixture.official.stdout.write(
          `${JSON.stringify({ id, result: { data: [], nextCursor: null } })}\n`,
        );
      }
    });
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));

    const read = (params: Record<string, boolean>) =>
      fixture.host.handleClientRequest("codexhost/workspace/read", {
        nativeProjects: true,
        ...params,
      });
    const empty = { result: { nativeProjects: true, projects: [], pinnedProjects: [] } };
    const old = await read({});
    expect(old).toMatchObject(empty);
    expect(old).not.toHaveProperty("result.nativeProjectsEmpty");
    expect(await read({ allowEmptyNativeFallback: false })).toEqual(old);
    const capable = await read({ allowEmptyNativeFallback: true });
    expect(capable).toMatchObject({
      result: { nativeProjectsEmpty: true, projects: [legacy], pinnedProjects: [legacy.id] },
    });
    expect(capable).not.toHaveProperty("result.nativeProjects");
    expect(await readFile(stateFile, "utf8")).toBe(state);
  });

  it("falls back to Desktop global state when codex rejects project/list with -32600 unknown variant", async () => {
    const home = await homeDirectory();
    const legacy = { id: "legacy", name: "Desktop", rootPaths: [home] };
    const stateFile = path.join(home, ".codex-global-state.json");
    const state = JSON.stringify({
      "project-order": [legacy.id],
      "local-projects": { [legacy.id]: legacy },
      "pinned-project-ids": [legacy.id],
    });
    await writeFile(stateFile, state);
    const fixture = createFixture({
      externalOnly: true,
      environment: { CODEX_HOME: home },
      mappingStoreDirectory: path.join(home, "store"),
    });
    cleanup.push(() => stopFixture(fixture));
    const official = new JsonLineCollector(fixture.official.stdin);
    fixture.official.stdin.on("data", () => {
      for (const { id, method } of official.messages.splice(0)) {
        if (id === undefined) continue;
        fixture.official.stdout.write(
          `${JSON.stringify(
            method === "project/list"
              ? {
                  id,
                  error: {
                    code: -32600,
                    message:
                      "Invalid request: unknown variant `project/list`, expected one of `initialize`, `server/diagnostics`, `thread/start`",
                  },
                }
              : { id, result: {} },
          )}\n`,
        );
      }
    });
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));

    const reply = await fixture.host.handleClientRequest("codexhost/workspace/read", {
      nativeProjects: true,
    });
    expect(reply).toMatchObject({
      result: { projects: [legacy], pinnedProjects: [legacy.id] },
    });
    expect(reply).not.toHaveProperty("result.nativeProjects");
    expect(await readFile(stateFile, "utf8")).toBe(state);
  });

  it("reads section projects, assignments and projectless IDs from SQLite after migration", async () => {
    const home = await homeDirectory();
    const nativeProject = { id: "native-project", name: "Project", rootPaths: [home] };
    await writeFile(
      path.join(home, ".codex-global-state.json"),
      JSON.stringify({
        "thread-project-assignments": {
          previous: { projectKind: "local", projectId: nativeProject.id },
        },
        "projectless-thread-ids": ["moved"],
      }),
    );
    writeDesktopGlobalStateDatabase(home, [
      ["global", "electron-renderer-content-owner", "owner"],
      ["global", "electron-owner-atoms:owner", {}],
      [
        "global",
        "local-projects",
        { legacy: { id: "legacy", name: "Desktop title", rootPaths: [home] } },
      ],
      [
        "global",
        "app-server-project-id-by-legacy-project-id-by-host",
        {
          [`local:${path.resolve(home)}`]: { legacy: nativeProject.id },
        },
      ],
      [
        "global",
        "thread-project-assignments",
        { moved: { projectKind: "local", projectId: "legacy" } },
      ],
      ["global", "projectless-thread-ids", ["previous"]],
      [
        "electron-owner-atoms:owner",
        "sidebar-custom-sections-v3",
        {
          account: {
            sections: [
              { hostSectionIds: { local: "section" }, itemKeys: ["codex:project:legacy"] },
            ],
          },
        },
      ],
    ]);
    const snapshot = await readExternalWorkspaceSnapshot(
      { CODEX_HOME: home },
      [],
      [],
      ["previous", "moved"],
      [nativeProject],
    );
    expect(snapshot).toEqual({
      projects: [nativeProject],
      nativeProjects: true,
      sectionProjects: { section: [nativeProject.id] },
      assignments: { moved: nativeProject.id },
      projectless: ["previous"],
      pinned: [],
    });
  });

  it("uses Desktop pin order and display names without replacing the native catalog", async () => {
    const home = await homeDirectory();
    const atlas = { id: "atlas", name: "atlas", rootPaths: ["/atlas", "/extra"] };
    const boreal = { id: "boreal", name: "Native rename", rootPaths: ["/boreal"] };
    const other = { id: "other", name: "other", rootPaths: ["/other"] };
    writeDesktopGlobalStateDatabase(home, [
      ["global", "electron-renderer-content-owner", "current"],
      ["global", "pinned-project-ids", ["boreal", "old", "atlas"]],
      [
        "global",
        "app-server-project-id-by-legacy-project-id-by-host",
        {
          [`local:${path.resolve(home)}`]: { old: atlas.id },
        },
      ],
      [
        "global",
        "local-projects",
        {
          old: { id: "old", name: "My Atlas", rootPaths: ["/atlas"] },
          boreal: { ...boreal, name: "Old name" },
          other: { ...other, name: "Wrong root", rootPaths: ["/different"] },
        },
      ],
      [
        "electron-owner-atoms:previous",
        "unified-sidebar-pinned-order-v1",
        ["codex:project:boreal"],
      ],
      [
        "electron-owner-atoms:current",
        "unified-sidebar-pinned-order-v1",
        [
          "codex:thread:local:boreal",
          "chatgpt:project:boreal",
          null,
          "codex:project:other",
          "codex:project:old",
          "codex:project:atlas",
        ],
      ],
    ]);
    const snapshot = await readExternalWorkspaceSnapshot(
      { CODEX_HOME: home },
      [],
      [],
      [],
      [boreal, atlas, other],
    );
    expect(snapshot).toMatchObject({
      pinnedProjects: [atlas.id, boreal.id],
      projects: [boreal, { ...atlas, name: "My Atlas" }, other],
    });
  });

  it("separates the current Desktop sidebar from native-only projects without losing assignments", async () => {
    const home = await homeDirectory();
    const project = (id: string) => ({ id, name: id, rootPaths: [path.join(home, id)] });
    const projects = ["extra", "alpha", "beta", "pinned", "section"].map(project);
    const state = {
      "electron-renderer-content-owner": "current",
      "electron-owner-atoms:other": { "unified-sidebar-project-order-v1": ["codex:project:extra"] },
      "electron-owner-atoms:current": {
        "unified-sidebar-project-order-v1": [
          "chatgpt:project:extra",
          "codex:project:removed",
          "codex:project:old",
          "codex:project:beta",
        ],
        "sidebar-custom-sections-v3": {
          account: {
            sections: [{ hostSectionIds: { local: "tools" }, itemKeys: ["codex:project:section"] }],
          },
        },
      },
      "local-projects": {
        alpha: project("alpha"),
        old: { ...project("beta"), id: "old", name: "My Beta" },
        pinned: project("pinned"),
        section: project("section"),
      },
      "app-server-project-id-by-legacy-project-id-by-host": {
        [`local:${path.resolve(home)}`]: { old: "beta" },
      },
      "project-order": ["alpha", "old"],
      "pinned-project-ids": ["pinned"],
      "thread-project-assignments": { saved: { projectKind: "local", projectId: "extra" } },
    };
    const file = path.join(home, ".codex-global-state.json");
    const read = () =>
      readExternalWorkspaceSnapshot({ CODEX_HOME: home }, [], [], ["saved"], projects);
    await writeFile(file, JSON.stringify(state));
    const snapshot = await read();
    expect(snapshot.projects.map(({ id }) => id)).toEqual(projects.map(({ id }) => id));
    expect(snapshot.assignments).toEqual({ saved: "extra" });
    expect(snapshot.desktopSidebarProjectIds).toEqual(["beta", "alpha", "pinned", "section"]);
    expect(snapshot.projects.find(({ id }) => id === "beta")?.name).toBe("My Beta");

    // A partial migration is not evidence that the other projects should disappear.
    await writeFile(
      file,
      JSON.stringify({ ...state, "app-server-project-id-by-legacy-project-id-by-host": {} }),
    );
    expect((await read()).desktopSidebarProjectIds).toBeUndefined();
  });

  it("reads legacy JSON until Desktop migrates a version 0 database", async () => {
    const home = await homeDirectory();
    await writeFile(path.join(home, ".codex-global-state.sqlite"), "");
    const file = path.join(home, ".codex-global-state.json");
    await writeFile(file, JSON.stringify({ "projectless-thread-ids": ["legacy-thread"] }));
    const snapshot = () =>
      readExternalWorkspaceSnapshot({ CODEX_HOME: home }, [], [], ["legacy-thread"]);
    expect((await snapshot()).projectless).toEqual(["legacy-thread"]);
    await rm(file);
    expect((await snapshot()).projectless).toEqual([]);
  });

  it("rejects SQLite version 2 even when valid legacy JSON exists", async () => {
    const home = await homeDirectory();
    await writeFile(path.join(home, ".codex-global-state.json"), "{}");
    writeDesktopGlobalStateDatabase(home, [], 2);
    await expect(readExternalWorkspaceSnapshot({ CODEX_HOME: home }, [], [])).rejects.toThrow(
      "Unsupported global state database version: 2",
    );
  });

  it("keeps no-project affiliation in the canonical store across reload, not GUI metadata", async () => {
    const home = await homeDirectory();
    const codexHome = path.join(home, ".codex");
    await mkdir(codexHome);
    const nativeFile = path.join(codexHome, ".codex-global-state.json");
    const native = JSON.stringify({
      "project-order": ["parent-project"],
      "local-projects": {
        "parent-project": { id: "parent-project", name: "Parent", rootPaths: [home] },
      },
      "thread-project-assignments": {},
      "projectless-thread-ids": [],
    });
    await writeFile(nativeFile, native);
    const environment = { HOME: home, USERPROFILE: home, CODEX_HOME: codexHome };
    const fixture = createFixture({ environment, mappingStoreDirectory: path.join(home, "store") });
    cleanup.push(() => stopFixture(fixture));
    await fixture.ready;
    const open = vi.spyOn(fixture.adapter, "open");
    const results = await Promise.all(
      [1, 2].map(() =>
        fixture.host.handleClientRequest("thread/start", {
          model: "codexhost/pi-native",
          projectlessWorkspace: { prompt: "Independent task" },
        }),
      ),
    );
    const threads = results.map((result) => {
      if (!("result" in result)) throw new Error(result.error.message);
      return (
        result.result as {
          thread: { id: string; cwd: string; projectId: null; workspaceKind: string };
        }
      ).thread;
    });
    expect(threads[0]?.cwd).not.toBe(threads[1]?.cwd);
    for (const thread of threads) {
      expect(thread).toMatchObject({ workspaceKind: "projectless", projectId: null });
      expect(path.basename(thread.cwd)).toMatch(/^independent-task(?:-2)?$/u);
      expect(await readdir(thread.cwd)).toEqual(["outputs", "work"]);
    }
    expect(open.mock.calls.map(([input]) => input.cwd)).toEqual(
      expect.arrayContaining(threads.map((thread) => thread.cwd)),
    );
    for (const thread of threads) {
      expect(
        await fixture.host.handleClientRequest("turn/start", {
          threadId: thread.id,
          input: [{ type: "text", text: "First accepted task" }],
        }),
      ).toHaveProperty("result");
    }
    for (const session of fixture.adapter.sessions) session.succeedTurn();
    const workspaceReply = await fixture.host.handleClientRequest("codexhost/workspace/read", {});
    if (!("result" in workspaceReply)) throw new Error(workspaceReply.error.message);
    expect(clientWorkspaceSnapshotSchema.parse(workspaceReply.result)).toMatchObject({
      assignments: {},
      projectless: expect.arrayContaining(threads.map((thread) => thread.id)),
    });
    expect(await readFile(nativeFile, "utf8")).toBe(native);
    await closeFixture(fixture);
    const store = new MappingStore({ directory: path.join(home, "store") });
    cleanup.push(() => store.close());
    await store.initialize();
    const records = await store.listThreads();
    expect(records).toHaveLength(2);
    expect(
      (await readExternalWorkspaceSnapshot(environment, records, [])).projectless.sort(),
    ).toEqual(threads.map((thread) => thread.id).sort());
    for (const record of records) {
      expect(record.projectId).toBeUndefined();
      expect(record.projectlessWorkspace?.outputDirectory).toBe(path.join(record.cwd, "outputs"));
      const core = JSON.parse(
        await readFile(path.join(home, "store", "threads", `${record.hostThreadId}.json`), "utf8"),
      );
      expect(storedThreadCoreV1Schema.safeParse(core).success).toBe(true);
    }
    const id = hostThreadIdSchema.parse(threads[0]?.id);
    await store.updateMetadata(id, { projectId: "parent-project" });
    const assigned = await readExternalWorkspaceSnapshot(
      environment,
      await store.listThreads(),
      [],
    );
    expect(assigned.assignments[id]).toBe("parent-project");
    expect(assigned.projectless).not.toContain(id);
    expect(await readFile(nativeFile, "utf8")).toBe(native);
  });

  it("projects the same no-project Thread to two authenticated clients without a second Adapter", async () => {
    const home = await homeDirectory();
    const fixture = createFixture({
      environment: { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex") },
    });
    cleanup.push(() => stopFixture(fixture));
    await fixture.ready;
    const server = await startClientChannelServer({
      target: fixture.host,
      environment: {},
      directory: path.join(home, "control"),
    });
    cleanup.push(() => server.close());
    const a = new desktopControl.HostClientChannel(path.join(home, "control"), server.descriptor);
    const b = new desktopControl.HostClientChannel(path.join(home, "control"), server.descriptor);
    cleanup.push(() => {
      a.close();
      b.close();
    });
    await Promise.all([a.start(), b.start()]);
    const result = (await a.request("thread/start", {
      model: "codexhost/pi-native",
      projectlessWorkspace: { prompt: "Shared task" },
    })) as { thread: { id: string; cwd: string } };
    const first = clientWorkspaceSnapshotSchema.parse(
      await a.request("codexhost/workspace/read", {}),
    );
    const second = clientWorkspaceSnapshotSchema.parse(
      await b.request("codexhost/workspace/read", {}),
    );
    expect(first.projectless).toEqual([result.thread.id]);
    expect(second).toEqual(first);
    expect(first.projects).toEqual([]);
    expect(first.assignments).toEqual({});
    expect(fixture.adapter.sessions).toHaveLength(1);
    expect(path.dirname(result.thread.cwd)).toContain(path.join(home, "Documents", "Codex"));
  });

  it("rejects ambiguous or malformed choices before creating any directory or Session", async () => {
    const home = await homeDirectory();
    const fixture = createFixture({
      environment: { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex") },
    });
    cleanup.push(() => stopFixture(fixture));
    await fixture.ready;
    for (const params of [
      { cwd: home, projectlessWorkspace: {} },
      { projectlessWorkspace: true },
      { projectlessWorkspace: { prompt: "task", cwd: home } },
      { projectlessWorkspace: {}, ephemeral: true },
    ])
      expect(
        await fixture.host.handleClientRequest("thread/start", {
          model: "codexhost/pi-native",
          ...params,
        }),
      ).toMatchObject({ error: { code: -32602 } });
    expect(await readdir(home)).toEqual([]);
    expect(fixture.adapter.sessions).toHaveLength(0);
  });
});
