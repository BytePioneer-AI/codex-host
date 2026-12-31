import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopProjectSyncAck,
  DesktopProjectSyncParams,
  DesktopProjectSyncSnapshot,
} from "@codexhost/shared-contracts";
import {
  applyDesktopProjectSync,
  installDesktopProjectSync,
  type DesktopLocalProject,
  type DesktopProjectServices,
  type RendererDesktopProjectSyncMethods,
} from "../src/desktop-project-sync.js";

const uuid1 = "11111111-1111-4111-8111-111111111111";
const uuid2 = "22222222-2222-4222-8222-222222222222";
const uuid3 = "33333333-3333-4333-8333-333333333333";

function createDesktopFixture(options?: {
  home?: string;
  owner?: string;
  migrated?: boolean;
  initialProjects?: Record<string, DesktopLocalProject>;
  aliases?: Record<string, string>;
  pendingDeletions?: Record<string, unknown>;
  onUpsert?: (projectId: string) => boolean | Promise<boolean>;
}) {
  const home = options?.home ?? "/demo/.codex";
  const scope = `local:${home}`;
  const projects: Record<string, DesktopLocalProject> = structuredClone(
    options?.initialProjects ?? {},
  );
  const aliases: Record<string, string> = { ...(options?.aliases ?? {}) };
  const pendingDeletions: Record<string, unknown> = { ...(options?.pendingDeletions ?? {}) };
  const state: Record<string, unknown> = {
    "electron-renderer-content-owner": options?.owner ?? "user-1",
    "app-server-projects-migration-by-host": {
      [scope]: { projectsMigrated: options?.migrated ?? true },
    },
    "app-server-project-id-by-legacy-project-id-by-host": { [scope]: aliases },
    "app-server-pending-project-deletions-by-host": { [scope]: pendingDeletions },
  };
  const upsertCalls: Array<{ projectId: string; name: string; sources: string[]; reason: string }> =
    [];
  const renameCalls: Array<{ projectId: string; name: string }> = [];
  const removeCalls: string[] = [];

  const api: DesktopProjectServices = {
    executionPaths: {
      async readCodexHome() {
        return home;
      },
    },
    applicationState: {
      async read(key) {
        return { value: state[key] };
      },
    },
    projectCatalog: {
      async readLocalProjects() {
        return structuredClone(projects);
      },
    },
    projects: {
      async upsertLocal(input, reason) {
        upsertCalls.push({ ...input, reason });
        if (options?.onUpsert) {
          const accepted = await options.onUpsert(input.projectId);
          if (!accepted) return false;
        }
        projects[input.projectId] = {
          id: input.projectId,
          name: input.name,
          rootPaths: [...input.sources],
        };
        return true;
      },
      async renameLocal(input) {
        renameCalls.push(input);
        const existing = projects[input.projectId];
        if (existing) existing.name = input.name;
      },
      async removeLocal(id) {
        removeCalls.push(id);
        delete projects[id];
      },
    },
  };

  return { api, projects, aliases, pendingDeletions, state, upsertCalls, renameCalls, removeCalls };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("applyDesktopProjectSync", () => {
  it("registers missing ordinary local projects, renames legacy-mapped projects, and removes deleted projects", async () => {
    const { api, projects, aliases, upsertCalls, renameCalls, removeCalls } = createDesktopFixture({
      initialProjects: {
        "legacy-rename": { id: "legacy-rename", name: "Old Name", rootPaths: ["/demo/rename"] },
        "legacy-delete": { id: "legacy-delete", name: "To Delete", rootPaths: ["/demo/delete"] },
      },
      aliases: {
        "legacy-rename": "native-rename",
        "legacy-delete": "native-delete",
      },
    });

    const snapshot: DesktopProjectSyncSnapshot = {
      codexHome: "/demo/.codex",
      projects: [
        { nativeId: "native-new", localId: uuid1, name: "Studio", rootPath: "/demo/studio" },
      ],
      renames: [{ nativeId: "native-rename", name: "New Name" }],
      removals: [{ nativeId: "native-delete" }],
    };

    const ack = await applyDesktopProjectSync(api, snapshot);
    expect(upsertCalls).toEqual([
      { projectId: uuid1, name: "Studio", sources: ["/demo/studio"], reason: "sync" },
    ]);
    expect(renameCalls).toEqual([{ projectId: "legacy-rename", name: "New Name" }]);
    expect(removeCalls).toEqual(["legacy-delete"]);
    expect(projects[uuid1]).toEqual({ id: uuid1, name: "Studio", rootPaths: ["/demo/studio"] });
    expect(projects["legacy-rename"]?.name).toBe("New Name");
    expect(projects["legacy-delete"]).toBeUndefined();
    expect(ack).toEqual({
      renames: [{ nativeId: "native-rename", name: "New Name" }],
      removals: [{ nativeId: "native-delete" }],
      declinedNativeIds: [],
    });

    // Re-running with the same snapshot is idempotent and never duplicates registrations.
    aliases[uuid1] = "native-new";
    upsertCalls.length = 0;
    await applyDesktopProjectSync(api, snapshot);
    expect(upsertCalls).toEqual([]);
  });

  it("isolates permission declines and individual errors so remaining projects still sync", async () => {
    const { api, projects } = createDesktopFixture({
      onUpsert: (id) => {
        if (id === uuid1) return false;
        if (id === uuid2) throw new Error("Simulated folder error");
        return true;
      },
    });

    const ack = await applyDesktopProjectSync(api, {
      codexHome: "/demo/.codex",
      projects: [
        { nativeId: "native-declined", localId: uuid1, name: "Declined", rootPath: "/demo/a" },
        { nativeId: "native-failed", localId: uuid2, name: "Failed", rootPath: "/demo/b" },
        { nativeId: "native-ok", localId: uuid3, name: "Healthy", rootPath: "/demo/c" },
      ],
      renames: [],
      removals: [],
    });

    expect(projects[uuid1]).toBeUndefined();
    expect(projects[uuid2]).toBeUndefined();
    expect(projects[uuid3]).toEqual({ id: uuid3, name: "Healthy", rootPaths: ["/demo/c"] });
    expect(ack.declinedNativeIds).toEqual(["native-declined"]);
  });

  it("skips ChatGPT-backed projects, multi-root projects, duplicate roots, and unmigrated/mismatched Desktop", async () => {
    const { api, projects, upsertCalls, renameCalls, removeCalls } = createDesktopFixture({
      initialProjects: {
        "cloud-local": {
          id: "cloud-local",
          name: "Cloud",
          rootPaths: ["/demo/cloud"],
          chatGptBacking: { id: "cgpt-1" },
        },
        "multi-local": {
          id: "multi-local",
          name: "Multi",
          rootPaths: ["/demo/m1", "/demo/m2"],
        },
        "existing-root": {
          id: "existing-root",
          name: "Already Here",
          rootPaths: ["/demo/dup"],
        },
      },
      aliases: {
        "cloud-local": "native-cloud",
        "multi-local": "native-multi",
      },
    });

    const ack = await applyDesktopProjectSync(api, {
      codexHome: "/demo/.codex",
      projects: [{ nativeId: "native-dup", localId: uuid1, name: "Dup", rootPath: "/demo/dup" }],
      renames: [{ nativeId: "native-cloud", name: "Renamed Cloud" }],
      removals: [{ nativeId: "native-multi" }],
    });

    expect(upsertCalls).toEqual([]);
    expect(renameCalls).toEqual([]);
    expect(removeCalls).toEqual([]);
    expect(projects["cloud-local"]?.name).toBe("Cloud");
    expect(projects["multi-local"]).toBeDefined();
    expect(ack).toEqual({
      renames: [{ nativeId: "native-cloud", name: "Renamed Cloud" }],
      removals: [{ nativeId: "native-multi" }],
      declinedNativeIds: [],
    });

    // Unmigrated Desktop or mismatched CODEX_HOME does nothing at all.
    const unmigrated = createDesktopFixture({ migrated: false });
    await applyDesktopProjectSync(unmigrated.api, {
      codexHome: "/demo/.codex",
      projects: [{ nativeId: "native-new", localId: uuid1, name: "Studio", rootPath: "/demo/s" }],
      renames: [],
      removals: [],
    });
    expect(unmigrated.upsertCalls).toEqual([]);
  });
});

describe("installDesktopProjectSync", () => {
  it("reconciles on connect, resyncs on changed notification (even during an in-flight dialog), and degrades on -32601", async () => {
    vi.useFakeTimers();
    const { api, projects, aliases } = createDesktopFixture();
    let releaseDialog: ((accepted: boolean) => void) | undefined;
    const origUpsert = api.projects.upsertLocal;
    api.projects.upsertLocal = async (input, reason) => {
      if (input.projectId === uuid1) {
        const accepted = await new Promise<boolean>((resolve) => {
          releaseDialog = resolve;
        });
        if (!accepted) return false;
      }
      const ok = await origUpsert(input, reason);
      if (ok && input.projectId === uuid1) aliases[uuid1] = "native-1";
      return ok;
    };

    let notifyChanged: (() => void) | undefined;
    let deletedWhileOpen = false;
    const acks: DesktopProjectSyncAck[] = [];
    const client: RendererDesktopProjectSyncMethods = {
      syncDesktopProjects: vi.fn(async (params: DesktopProjectSyncParams = {}) => {
        if (params.ack) acks.push(params.ack);
        return deletedWhileOpen
          ? {
              codexHome: "/demo/.codex",
              projects: [],
              renames: [],
              removals: [{ nativeId: "native-1" }],
            }
          : {
              codexHome: "/demo/.codex",
              projects: [
                { nativeId: "native-1", localId: uuid1, name: "Studio", rootPath: "/demo/studio" },
              ],
              renames: [],
              removals: [],
            };
      }),
      subscribeDesktopProjectSyncChanged: vi.fn((listener: () => void) => {
        notifyChanged = listener;
        return () => {
          notifyChanged = undefined;
        };
      }),
    };

    const relay = installDesktopProjectSync({} as Window, {
      initialDelayMs: 100,
      coalesceDelayMs: 20,
      retryDelaysMs: [50],
      loadServices: async () => api,
    });
    relay.connect(client);
    await vi.advanceTimersByTimeAsync(100);
    expect(releaseDialog).toBeDefined();

    // While the folder permission dialog is open, Web deletes the project and notifies Desktop.
    deletedWhileOpen = true;
    notifyChanged?.();
    releaseDialog?.(true);
    await vi.advanceTimersByTimeAsync(50);

    // Follow-up reconcile removes the cancelled project and acks the removal.
    expect(projects[uuid1]).toBeUndefined();
    expect(acks).toContainEqual({
      renames: [],
      removals: [{ nativeId: "native-1" }],
      declinedNativeIds: [],
    });

    // Older Host returning -32601 degrades quietly without retry loops.
    const unsupportedClient: RendererDesktopProjectSyncMethods = {
      syncDesktopProjects: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error("Method not found"), { code: -32601 })),
      subscribeDesktopProjectSyncChanged: vi.fn(() => () => {}),
    };
    relay.connect(unsupportedClient);
    await vi.advanceTimersByTimeAsync(500);
    expect(unsupportedClient.syncDesktopProjects).toHaveBeenCalledTimes(1);

    relay.dispose();
  });

  it("stops remaining reconciliation items once disposed or switched to a new client", async () => {
    vi.useFakeTimers();
    const { api, upsertCalls } = createDesktopFixture();
    let releaseFirst: ((accepted: boolean) => void) | undefined;
    const origUpsert = api.projects.upsertLocal;
    api.projects.upsertLocal = async (input, reason) => {
      if (input.projectId === uuid1) {
        const accepted = await new Promise<boolean>((resolve) => {
          releaseFirst = resolve;
        });
        if (!accepted) return false;
      }
      return origUpsert(input, reason);
    };

    const client: RendererDesktopProjectSyncMethods = {
      syncDesktopProjects: vi.fn(async () => ({
        codexHome: "/demo/.codex",
        projects: [
          { nativeId: "native-1", localId: uuid1, name: "First", rootPath: "/demo/one" },
          { nativeId: "native-2", localId: uuid2, name: "Second", rootPath: "/demo/two" },
        ],
        renames: [],
        removals: [],
      })),
      subscribeDesktopProjectSyncChanged: vi.fn(() => () => {}),
    };

    const relay = installDesktopProjectSync({} as Window, {
      initialDelayMs: 50,
      retryDelaysMs: [100],
      loadServices: async () => api,
    });
    relay.connect(client);
    await vi.advanceTimersByTimeAsync(50);
    expect(releaseFirst).toBeDefined();

    // Dispose while the first dialog is open; completing it must not proceed to the second project.
    relay.dispose();
    releaseFirst?.(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(upsertCalls.map((call) => call.projectId)).toEqual([uuid1]);
  });

  it("exhausts retry delays on persistent ack failures instead of looping forever", async () => {
    vi.useFakeTimers();
    const startTime = Date.now();
    const { api } = createDesktopFixture();
    const callTimes: number[] = [];
    const client: RendererDesktopProjectSyncMethods = {
      syncDesktopProjects: vi.fn(async (params: DesktopProjectSyncParams = {}) => {
        if (params.ack) {
          callTimes.push(Date.now() - startTime);
          throw new Error("ack failed");
        }
        return {
          codexHome: "/demo/.codex",
          projects: [],
          renames: [],
          removals: [{ nativeId: "native-gone" }],
        };
      }),
      subscribeDesktopProjectSyncChanged: vi.fn(() => () => {}),
    };

    const relay = installDesktopProjectSync({} as Window, {
      initialDelayMs: 10,
      retryDelaysMs: [20, 50, 150],
      loadServices: async () => api,
    });
    relay.connect(client);
    await vi.advanceTimersByTimeAsync(10_000);
    // 1 initial ack at 10ms + 3 retries with delays [20, 50, 150], then stopped.
    expect(callTimes).toEqual([10, 30, 80, 230]);
    expect(vi.getTimerCount()).toBe(0);
    relay.dispose();
  });

  it("splits acks into batches of at most 512 items and retries only unsent batches", async () => {
    vi.useFakeTimers();
    const { api } = createDesktopFixture();
    const removalIds = Array.from({ length: 513 }, (_, index) => `native-${index}`);
    const receivedBatches: number[] = [];
    let failSecondBatchOnce = true;

    const client: RendererDesktopProjectSyncMethods = {
      syncDesktopProjects: vi.fn(async (params: DesktopProjectSyncParams = {}) => {
        if (params.ack) {
          const count = params.ack.removals?.length ?? 0;
          receivedBatches.push(count);
          if (count === 1 && failSecondBatchOnce) {
            failSecondBatchOnce = false;
            throw new Error("transient batch failure");
          }
          return { codexHome: "/demo/.codex", projects: [], renames: [], removals: [] };
        }
        return {
          codexHome: "/demo/.codex",
          projects: [],
          renames: [],
          removals: removalIds.map((nativeId) => ({ nativeId })),
        };
      }),
      subscribeDesktopProjectSyncChanged: vi.fn(() => () => {}),
    };

    const relay = installDesktopProjectSync({} as Window, {
      initialDelayMs: 10,
      retryDelaysMs: [20, 50],
      loadServices: async () => api,
    });
    relay.connect(client);
    await vi.advanceTimersByTimeAsync(100);
    // First batch (512) succeeds; second batch (1) fails once and is retried without resending 512.
    expect(receivedBatches).toEqual([512, 1, 1]);
    expect(vi.getTimerCount()).toBe(0);
    relay.dispose();
  });
});
