import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  deriveFlat,
  deriveGroups,
  UNGROUPED_KEY,
  type SessionRowState,
} from "../src/client/tree.ts";
import { threadTreeOrderSource, workspaceTreeMembers } from "../src/client/thread-tree-order.ts";
import { sidebarWindow } from "../src/client/rows/sidebar-window.ts";
import {
  DEFAULT_HOST_SCOPE_FILTER_STATE,
  HOST_SCOPE_FILTER_STORAGE_KEY,
  assignedSessionIds,
  countSelectedWorkspacesForHost,
  deriveAvailableHosts,
  emptySectionHiddenReason,
  ensureWorkspaceVisibleInHostScope,
  filterSessionsByHostScope,
  filterThreadSectionsByHostScope,
  filterWorkspacesByHostScope,
  hasRemotePeerWorkspaces,
  hasRemoteWorkspaces,
  hostScopeHasMoreSessions,
  hostScopeIncludesLocalSessions,
  hostScopeIncludesUngroupedLocal,
  isHostScopeFiltered,
  loadHostScopeFilter,
  parseHostScopeFilter,
  pruneUnavailableHostScopeFilter,
  reconcileHostScopeFilter,
  reorderHostScopeHosts,
  resetHostScopeFilter,
  resetHostWorkspaceFilters,
  saveHostScopeFilter,
  setHostSelectedWorkspaceIds,
  setHostWorkspaceScopeMode,
  toggleHostWorkspaceSelection,
  type HostScopeFilterState,
} from "../src/client/rows/host-scope-filter.ts";

function makeWorkspace(input: {
  id: string;
  title?: string;
  path?: string;
  sessionIds?: string[];
  remote?: { hostId: string; displayName: string; state: string; color?: string };
}): WorkspaceView {
  return {
    workspaceId: input.id as WorkspaceId,
    title: input.title ?? input.id,
    path: input.path ?? `/work/${input.id}`,
    sessionIds: (input.sessionIds ?? []) as SessionId[],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...(input.remote ? { remote: input.remote } : {}),
  };
}

const sampleWorkspaces = (): WorkspaceView[] => [
  makeWorkspace({ id: "ws-local-1", title: "local-a", sessionIds: ["s-local-1", "s-local-2"] }),
  makeWorkspace({
    id: "ws-us-1",
    title: "us-api",
    sessionIds: ["s-us-1"],
    remote: {
      hostId: "remote-peer:us-vps",
      displayName: "美VPS",
      state: "connected",
      color: "purple",
    },
  }),
  makeWorkspace({ id: "ws-local-2", title: "local-b", sessionIds: ["s-local-3"] }),
  makeWorkspace({
    id: "ws-us-2",
    title: "us-web",
    sessionIds: ["s-us-2"],
    remote: {
      hostId: "remote-peer:us-vps",
      displayName: "美VPS",
      state: "connected",
      color: "purple",
    },
  }),
  makeWorkspace({
    id: "ws-jp-1",
    title: "jp-worker",
    sessionIds: ["s-jp-1"],
    remote: { hostId: "remote-peer:jp-box", displayName: "日VPS", state: "disconnected" },
  }),
];

describe("deriveAvailableHosts", () => {
  it("returns empty list when there are no workspaces", () => {
    assert.deepEqual(deriveAvailableHosts([]), []);
    assert.equal(hasRemoteWorkspaces([]), false);
    assert.equal(hasRemotePeerWorkspaces([]), false);
  });

  it("derives local plus unique remote hosts in stable appearance order", () => {
    const workspaces = sampleWorkspaces();
    const hosts = deriveAvailableHosts(workspaces);
    assert.deepEqual(
      hosts.map((host) => ({
        key: host.key,
        hostId: host.hostId,
        displayName: host.displayName,
        state: host.state,
        color: host.color,
        workspaceCount: host.workspaceCount,
        workspaceIds: host.workspaces.map((w) => w.workspaceId),
      })),
      [
        {
          key: "local",
          hostId: undefined,
          displayName: undefined,
          state: undefined,
          color: undefined,
          workspaceCount: 2,
          workspaceIds: ["ws-local-1", "ws-local-2"],
        },
        {
          key: "remote-peer:us-vps",
          hostId: "remote-peer:us-vps",
          displayName: "美VPS",
          state: "connected",
          color: "purple",
          workspaceCount: 2,
          workspaceIds: ["ws-us-1", "ws-us-2"],
        },
        {
          key: "remote-peer:jp-box",
          hostId: "remote-peer:jp-box",
          displayName: "日VPS",
          state: "disconnected",
          color: undefined,
          workspaceCount: 1,
          workspaceIds: ["ws-jp-1"],
        },
      ],
    );
    assert.equal(hasRemoteWorkspaces(workspaces), true);
    assert.equal(hasRemotePeerWorkspaces(workspaces), true);
  });

  it("includes local even when only remote workspaces exist", () => {
    const remoteOnly = [
      makeWorkspace({
        id: "ws-r1",
        remote: { hostId: "ssh:dev", displayName: "Dev", state: "connecting" },
      }),
    ];
    const hosts = deriveAvailableHosts(remoteOnly);
    assert.equal(hosts.length, 2);
    assert.equal(hosts[0]?.key, "local");
    assert.equal(hosts[0]?.workspaceCount, 0);
    assert.equal(hosts[1]?.key, "ssh:dev");
    assert.equal(hasRemoteWorkspaces(remoteOnly), true);
    assert.equal(hasRemotePeerWorkspaces(remoteOnly), false);
  });

  it("orders hosts by hostOrder, appends unseen hosts, and tolerates disconnected keys", () => {
    const workspaces = sampleWorkspaces();
    const ordered = deriveAvailableHosts(workspaces, [
      "remote-peer:jp-box",
      "remote-peer:offline-gone",
      "local",
    ]);
    assert.deepEqual(
      ordered.map((host) => host.key),
      ["remote-peer:jp-box", "local", "remote-peer:us-vps"],
    );
  });

  it("sinks offline remote hosts below online/connecting hosts by default while honoring explicit hostOrder", () => {
    const mixed = [
      makeWorkspace({ id: "ws-local", title: "local" }),
      makeWorkspace({
        id: "ws-off-1",
        remote: { hostId: "remote-peer:off-a", displayName: "Off A", state: "disconnected" },
      }),
      makeWorkspace({
        id: "ws-conn-1",
        remote: { hostId: "remote-peer:on-a", displayName: "On A", state: "connected" },
      }),
      makeWorkspace({
        id: "ws-off-2",
        remote: { hostId: "remote-peer:off-b", displayName: "Off B", state: "offline" },
      }),
      makeWorkspace({
        id: "ws-connecting",
        remote: { hostId: "remote-peer:mid", displayName: "Mid", state: "connecting" },
      }),
    ];

    // Default order: local first, online/connecting next (stable), offline sunk to bottom (stable).
    assert.deepEqual(
      deriveAvailableHosts(mixed).map((host) => host.key),
      ["local", "remote-peer:on-a", "remote-peer:mid", "remote-peer:off-a", "remote-peer:off-b"],
    );

    // Explicit hostOrder strictly overrides offline sinking for ordered keys,
    // while unseen hosts still append online-first, offline-last.
    assert.deepEqual(
      deriveAvailableHosts(mixed, ["remote-peer:off-b", "local"]).map((host) => host.key),
      ["remote-peer:off-b", "local", "remote-peer:on-a", "remote-peer:mid", "remote-peer:off-a"],
    );
  });
});

describe("filterWorkspacesByHostScope", () => {
  it("returns all workspaces when unfiltered", () => {
    const workspaces = sampleWorkspaces();
    assert.equal(isHostScopeFiltered(DEFAULT_HOST_SCOPE_FILTER_STATE, workspaces), false);
    assert.deepEqual(
      filterWorkspacesByHostScope(workspaces, DEFAULT_HOST_SCOPE_FILTER_STATE).map(
        (w) => w.workspaceId,
      ),
      ["ws-local-1", "ws-us-1", "ws-local-2", "ws-us-2", "ws-jp-1"],
    );
  });

  it("filters to local workspaces only", () => {
    const workspaces = sampleWorkspaces();
    const state: HostScopeFilterState = { selectedHost: "local", perHost: {} };
    assert.equal(isHostScopeFiltered(state, workspaces), true);
    assert.deepEqual(
      filterWorkspacesByHostScope(workspaces, state).map((w) => w.workspaceId),
      ["ws-local-1", "ws-local-2"],
    );
  });

  it("filters to a single remote host and respects its selected workspace subset", () => {
    const workspaces = sampleWorkspaces();
    const hostOnly: HostScopeFilterState = {
      selectedHost: "remote-peer:us-vps",
      perHost: {},
    };
    assert.deepEqual(
      filterWorkspacesByHostScope(workspaces, hostOnly).map((w) => w.workspaceId),
      ["ws-us-1", "ws-us-2"],
    );

    const subset: HostScopeFilterState = {
      selectedHost: "remote-peer:us-vps",
      perHost: {
        "remote-peer:us-vps": { mode: "selected", workspaceIds: ["ws-us-2"] },
      },
    };
    assert.deepEqual(
      filterWorkspacesByHostScope(workspaces, subset).map((w) => w.workspaceId),
      ["ws-us-2"],
    );
  });

  it("applies per-host workspace subsets while selectedHost is all", () => {
    const workspaces = sampleWorkspaces();
    const state: HostScopeFilterState = {
      selectedHost: "all",
      perHost: {
        local: { mode: "selected", workspaceIds: ["ws-local-1"] },
        "remote-peer:us-vps": { mode: "selected", workspaceIds: ["ws-us-1"] },
      },
    };
    assert.equal(isHostScopeFiltered(state, workspaces), true);
    assert.deepEqual(
      filterWorkspacesByHostScope(workspaces, state).map((w) => w.workspaceId),
      ["ws-local-1", "ws-us-1", "ws-jp-1"],
    );
  });

  it("returns empty list when all workspaces on the selected host are unchecked", () => {
    const workspaces = sampleWorkspaces();
    const state: HostScopeFilterState = {
      selectedHost: "remote-peer:us-vps",
      perHost: {
        "remote-peer:us-vps": { mode: "selected", workspaceIds: [] },
      },
    };
    assert.deepEqual(filterWorkspacesByHostScope(workspaces, state), []);
  });
});

describe("filterSessionsByHostScope", () => {
  const allSessions = [
    { id: "s-local-1" },
    { id: "s-local-2" },
    { id: "s-local-3" },
    { id: "s-us-1", remote: { hostId: "remote-peer:us-vps" } },
    { id: "s-us-2", remote: { hostId: "remote-peer:us-vps" } },
    { id: "s-jp-1", remote: { hostId: "remote-peer:jp-box" } },
    { id: "s-ungrouped-local" },
    { id: "s-ungrouped-remote", remote: { hostId: "remote-peer:us-vps" } },
  ];

  it("returns all sessions unchanged when unfiltered", () => {
    const workspaces = sampleWorkspaces();
    const visibleIds = new Set(workspaces.map((w) => w.workspaceId));
    assert.deepEqual(
      filterSessionsByHostScope(
        allSessions,
        visibleIds,
        workspaces,
        DEFAULT_HOST_SCOPE_FILTER_STATE,
      ),
      allSessions,
    );
  });

  it("keeps ungrouped local sessions when local is included in all mode", () => {
    const workspaces = sampleWorkspaces();
    const state: HostScopeFilterState = { selectedHost: "local", perHost: {} };
    const visible = filterWorkspacesByHostScope(workspaces, state);
    const result = filterSessionsByHostScope(
      allSessions,
      new Set(visible.map((w) => w.workspaceId)),
      workspaces,
      state,
    );
    assert.deepEqual(
      result.map((s) => s.id),
      ["s-local-1", "s-local-2", "s-local-3", "s-ungrouped-local"],
    );
  });

  it("excludes ungrouped local sessions when local is in selected-workspaces mode", () => {
    const workspaces = sampleWorkspaces();
    const state: HostScopeFilterState = {
      selectedHost: "local",
      perHost: {
        local: { mode: "selected", workspaceIds: ["ws-local-1"] },
      },
    };
    const visible = filterWorkspacesByHostScope(workspaces, state);
    const result = filterSessionsByHostScope(
      allSessions,
      new Set(visible.map((w) => w.workspaceId)),
      workspaces,
      state,
    );
    assert.deepEqual(
      result.map((s) => s.id),
      ["s-local-1", "s-local-2"],
    );
  });

  it("excludes ungrouped local sessions when filtering to a remote host", () => {
    const workspaces = sampleWorkspaces();
    const state: HostScopeFilterState = {
      selectedHost: "remote-peer:us-vps",
      perHost: {
        "remote-peer:us-vps": { mode: "selected", workspaceIds: ["ws-us-1"] },
      },
    };
    const visible = filterWorkspacesByHostScope(workspaces, state);
    const result = filterSessionsByHostScope(
      allSessions.map((s) => s.id),
      visible.map((w) => w.workspaceId),
      workspaces,
      state,
    );
    assert.deepEqual(result, ["s-us-1"]);
  });

  it("keeps ungrouped sessions belonging to the selected remote host in all mode only", () => {
    const workspaces = sampleWorkspaces();
    const allOnUs: HostScopeFilterState = { selectedHost: "remote-peer:us-vps", perHost: {} };
    const visibleAll = filterWorkspacesByHostScope(workspaces, allOnUs);
    assert.deepEqual(
      filterSessionsByHostScope(
        allSessions,
        visibleAll.map((w) => w.workspaceId),
        workspaces,
        allOnUs,
      ).map((s) => s.id),
      ["s-us-1", "s-us-2", "s-ungrouped-remote"],
    );

    const selectedOnUs: HostScopeFilterState = {
      selectedHost: "remote-peer:us-vps",
      perHost: {
        "remote-peer:us-vps": { mode: "selected", workspaceIds: ["ws-us-1"] },
      },
    };
    const visibleSelected = filterWorkspacesByHostScope(workspaces, selectedOnUs);
    assert.deepEqual(
      filterSessionsByHostScope(
        allSessions,
        visibleSelected.map((w) => w.workspaceId),
        workspaces,
        selectedOnUs,
      ).map((s) => s.id),
      ["s-us-1"],
    );
  });
});

describe("hostScopeIncludesLocalSessions & hostScopeIncludesUngroupedLocal", () => {
  it("gates local pagination and projectless creation by the active host scope", () => {
    const workspaces = sampleWorkspaces();
    const localOnly = workspaces.filter((w) => w.remote === undefined);

    assert.equal(hostScopeIncludesLocalSessions(DEFAULT_HOST_SCOPE_FILTER_STATE, localOnly), true);
    assert.equal(hostScopeIncludesUngroupedLocal(DEFAULT_HOST_SCOPE_FILTER_STATE, localOnly), true);

    assert.equal(hostScopeIncludesLocalSessions(DEFAULT_HOST_SCOPE_FILTER_STATE, workspaces), true);
    assert.equal(
      hostScopeIncludesUngroupedLocal(DEFAULT_HOST_SCOPE_FILTER_STATE, workspaces),
      true,
    );

    const localHost: HostScopeFilterState = { selectedHost: "local", perHost: {} };
    assert.equal(hostScopeIncludesLocalSessions(localHost, workspaces), true);
    assert.equal(hostScopeIncludesUngroupedLocal(localHost, workspaces), true);

    const localSelectedOne: HostScopeFilterState = {
      selectedHost: "local",
      perHost: { local: { mode: "selected", workspaceIds: ["ws-local-1"] } },
    };
    assert.equal(hostScopeIncludesLocalSessions(localSelectedOne, workspaces), true);
    assert.equal(hostScopeIncludesUngroupedLocal(localSelectedOne, workspaces), false);

    const localSelectedNone: HostScopeFilterState = {
      selectedHost: "local",
      perHost: { local: { mode: "selected", workspaceIds: [] } },
    };
    assert.equal(hostScopeIncludesLocalSessions(localSelectedNone, workspaces), false);
    assert.equal(hostScopeIncludesUngroupedLocal(localSelectedNone, workspaces), false);

    const allWithLocalEmpty: HostScopeFilterState = {
      selectedHost: "all",
      perHost: { local: { mode: "selected", workspaceIds: [] } },
    };
    assert.equal(hostScopeIncludesLocalSessions(allWithLocalEmpty, workspaces), false);
    assert.equal(hostScopeIncludesUngroupedLocal(allWithLocalEmpty, workspaces), false);

    const remoteHost: HostScopeFilterState = {
      selectedHost: "remote-peer:us-vps",
      perHost: {},
    };
    assert.equal(hostScopeIncludesLocalSessions(remoteHost, workspaces), false);
    assert.equal(hostScopeIncludesUngroupedLocal(remoteHost, workspaces), false);
  });
});

describe("reconcileHostScopeFilter", () => {
  it("falls back to all when the selected remote host disappears while preserving perHost config", () => {
    const workspacesWithoutJp = sampleWorkspaces().filter(
      (w) => w.remote?.hostId !== "remote-peer:jp-box",
    );
    const saved: HostScopeFilterState = {
      selectedHost: "remote-peer:jp-box",
      perHost: {
        "remote-peer:jp-box": { mode: "selected", workspaceIds: ["ws-jp-1"] },
      },
    };

    const reconciled = reconcileHostScopeFilter(saved, workspacesWithoutJp);
    assert.equal(reconciled.selectedHost, "all");
    assert.deepEqual(reconciled.perHost, saved.perHost);
    // Disappeared host's saved subset must not mark the effective view as filtered.
    assert.equal(isHostScopeFiltered(saved, workspacesWithoutJp), false);
    assert.equal(
      filterWorkspacesByHostScope(workspacesWithoutJp, saved).length,
      workspacesWithoutJp.length,
    );
  });

  it("keeps selectedHost when the host still exists", () => {
    const workspaces = sampleWorkspaces();
    const state: HostScopeFilterState = { selectedHost: "remote-peer:us-vps", perHost: {} };
    assert.strictEqual(reconcileHostScopeFilter(state, workspaces), state);
  });
});

describe("pruneUnavailableHostScopeFilter", () => {
  it("resets disappeared remote selectedHost to all and drops its stale perHost entry", () => {
    const workspacesWithoutJp = sampleWorkspaces().filter(
      (w) => w.remote?.hostId !== "remote-peer:jp-box",
    );
    const saved: HostScopeFilterState = {
      selectedHost: "remote-peer:jp-box",
      perHost: {
        "remote-peer:jp-box": { mode: "selected", workspaceIds: ["ws-jp-1"] },
        "remote-peer:us-vps": { mode: "selected", workspaceIds: ["ws-us-1", "ws-us-deleted"] },
      },
    };

    const pruned = pruneUnavailableHostScopeFilter(saved, workspacesWithoutJp);
    assert.deepEqual(pruned, {
      selectedHost: "all",
      perHost: {
        "remote-peer:us-vps": { mode: "selected", workspaceIds: ["ws-us-1"] },
      },
    });
  });

  it("keeps the same reference when selectedHost and workspaceIds are still valid", () => {
    const workspaces = sampleWorkspaces();
    const saved: HostScopeFilterState = {
      selectedHost: "remote-peer:us-vps",
      perHost: {
        "remote-peer:us-vps": { mode: "selected", workspaceIds: ["ws-us-1"] },
      },
    };
    assert.strictEqual(pruneUnavailableHostScopeFilter(saved, workspaces), saved);
  });

  it("preserves local selectedHost even when the loaded workspace list is empty", () => {
    const saved: HostScopeFilterState = {
      selectedHost: "local",
      perHost: {
        local: { mode: "selected", workspaceIds: ["ws-local-stale"] },
        "remote-peer:jp-box": { mode: "selected", workspaceIds: ["ws-jp-1"] },
      },
    };
    assert.deepEqual(pruneUnavailableHostScopeFilter(saved, []), {
      selectedHost: "local",
      perHost: {
        local: { mode: "selected", workspaceIds: [] },
      },
    });
  });

  it("preserves perHost workspace presets for newly added hosts not yet synced into workspaces", () => {
    const workspaces = sampleWorkspaces();
    const saved: HostScopeFilterState = {
      selectedHost: "all",
      perHost: {
        "remote-peer:new-box": {
          mode: "selected",
          workspaceIds: ["remote-workspace:new-a", "remote-workspace:new-b"],
        },
        "remote-peer:gone-box": {
          mode: "selected",
          workspaceIds: ["remote-workspace:gone-1"],
        },
      },
    };

    const pruned = pruneUnavailableHostScopeFilter(saved, workspaces, {
      preserveHostKeys: new Set(["remote-peer:new-box"]),
    });
    assert.deepEqual(pruned, {
      selectedHost: "all",
      perHost: {
        "remote-peer:new-box": {
          mode: "selected",
          workspaceIds: ["remote-workspace:new-a", "remote-workspace:new-b"],
        },
      },
    });
  });

  it("preserves perHost workspaceIds while a remote host is connecting or offline", () => {
    for (const state of ["connecting", "disconnected", "offline"] as const) {
      const workspaces = [
        ...sampleWorkspaces(),
        makeWorkspace({
          id: "remote-workspace:placeholder",
          title: "New Box",
          path: "",
          remote: { hostId: "remote-peer:new-box", displayName: "New Box", state },
        }),
      ];
      const saved: HostScopeFilterState = {
        selectedHost: "remote-peer:new-box",
        perHost: {
          "remote-peer:new-box": {
            mode: "selected",
            workspaceIds: ["remote-workspace:new-a", "remote-workspace:new-b"],
          },
        },
      };
      assert.strictEqual(pruneUnavailableHostScopeFilter(saved, workspaces), saved);
    }
  });

  it("drops exhausted non-empty remote subsets back to all while keeping explicit empty Clear", () => {
    const workspaces = sampleWorkspaces();
    const staleRemote: HostScopeFilterState = {
      selectedHost: "remote-peer:us-vps",
      perHost: {
        "remote-peer:us-vps": { mode: "selected", workspaceIds: ["ws-us-deleted"] },
      },
    };
    assert.deepEqual(pruneUnavailableHostScopeFilter(staleRemote, workspaces), {
      selectedHost: "remote-peer:us-vps",
      perHost: {},
    });

    const explicitClear: HostScopeFilterState = {
      selectedHost: "remote-peer:us-vps",
      perHost: {
        "remote-peer:us-vps": { mode: "selected", workspaceIds: [] },
      },
    };
    assert.strictEqual(pruneUnavailableHostScopeFilter(explicitClear, workspaces), explicitClear);
  });
});

describe("persistence & state mutation helpers", () => {
  it("parses valid storage payloads and falls back safely on corrupt data", () => {
    assert.deepEqual(parseHostScopeFilter(null), resetHostScopeFilter());
    assert.deepEqual(parseHostScopeFilter("{not-valid-json"), resetHostScopeFilter());
    assert.deepEqual(parseHostScopeFilter("[]"), resetHostScopeFilter());

    const raw = JSON.stringify({
      selectedHost: "remote-peer:us-vps",
      perHost: {
        "remote-peer:us-vps": { mode: "selected", workspaceIds: ["ws-1", "ws-1", 42] },
        bad: { mode: "unknown", workspaceIds: ["x"] },
      },
    });
    assert.deepEqual(parseHostScopeFilter(raw), {
      selectedHost: "remote-peer:us-vps",
      perHost: {
        "remote-peer:us-vps": { mode: "selected", workspaceIds: ["ws-1"] },
      },
    });
  });

  it("loads and saves through storage safely even if storage throws", () => {
    const store = new Map<string, string>();
    const memoryStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };
    const state: HostScopeFilterState = {
      selectedHost: "local",
      perHost: { local: { mode: "selected", workspaceIds: ["ws-local-1"] } },
    };
    saveHostScopeFilter(state, memoryStorage);
    assert.ok(store.has(HOST_SCOPE_FILTER_STORAGE_KEY));
    assert.deepEqual(loadHostScopeFilter(memoryStorage), state);

    const brokenStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    assert.doesNotThrow(() => saveHostScopeFilter(state, brokenStorage));
    assert.deepEqual(loadHostScopeFilter(brokenStorage), resetHostScopeFilter());
  });

  it("updates per-host mode, toggles selections, and counts visible selected workspaces", () => {
    const workspaces = sampleWorkspaces();
    const usHost = deriveAvailableHosts(workspaces).find((h) => h.key === "remote-peer:us-vps");
    assert.ok(usHost);

    let state = DEFAULT_HOST_SCOPE_FILTER_STATE;
    state = setHostWorkspaceScopeMode(state, usHost.key, "selected", ["ws-us-1", "ws-us-2"]);
    assert.equal(countSelectedWorkspacesForHost(usHost, state.perHost[usHost.key]), 2);

    state = toggleHostWorkspaceSelection(state, usHost.key, "ws-us-1", ["ws-us-1", "ws-us-2"]);
    assert.deepEqual(state.perHost[usHost.key]?.workspaceIds, ["ws-us-2"]);
    assert.equal(countSelectedWorkspacesForHost(usHost, state.perHost[usHost.key]), 1);

    state = setHostSelectedWorkspaceIds(state, usHost.key, []);
    assert.equal(countSelectedWorkspacesForHost(usHost, state.perHost[usHost.key]), 0);

    // Switching back to "all" then returning to "selected" after an empty selection re-seeds all workspaces.
    state = setHostWorkspaceScopeMode(state, usHost.key, "all", ["ws-us-1", "ws-us-2"]);
    state = setHostWorkspaceScopeMode(state, usHost.key, "selected", ["ws-us-1", "ws-us-2"]);
    assert.deepEqual(state.perHost[usHost.key]?.workspaceIds, ["ws-us-1", "ws-us-2"]);
    assert.equal(countSelectedWorkspacesForHost(usHost, state.perHost[usHost.key]), 2);
  });

  it("widens host scope and workspace subset when revealing a cross-host search result", () => {
    const workspaces = sampleWorkspaces();
    const target = workspaces.find((w) => w.workspaceId === "ws-us-2");
    assert.ok(target);

    const narrowed: HostScopeFilterState = {
      selectedHost: "local",
      perHost: {
        "remote-peer:us-vps": { mode: "selected", workspaceIds: ["ws-us-1"] },
      },
    };
    const widened = ensureWorkspaceVisibleInHostScope(narrowed, target, workspaces);
    assert.equal(widened.selectedHost, "all");
    assert.deepEqual(widened.perHost["remote-peer:us-vps"]?.workspaceIds, ["ws-us-1", "ws-us-2"]);

    // Already visible workspace returns the same reference.
    assert.strictEqual(ensureWorkspaceVisibleInHostScope(widened, target, workspaces), widened);
  });

  it("reorders hosts, preserves temporarily disconnected hosts, parses hostOrder, and keeps hostOrder on reset", () => {
    const initial: HostScopeFilterState = {
      selectedHost: "remote-peer:us-vps",
      perHost: { local: { mode: "selected", workspaceIds: ["ws-local-1"] } },
      hostOrder: ["local", "remote-peer:jp-box", "remote-peer:offline-temp", "remote-peer:us-vps"],
    };

    const reordered = reorderHostScopeHosts(initial, [
      "remote-peer:us-vps",
      "local",
      "remote-peer:jp-box",
    ]);
    assert.deepEqual(reordered.hostOrder, [
      "remote-peer:us-vps",
      "local",
      "remote-peer:jp-box",
      "remote-peer:offline-temp",
    ]);

    // Resetting workspace filters clears perHost while keeping selectedHost and hostOrder.
    const clearedWorkspaces = resetHostWorkspaceFilters(reordered);
    assert.deepEqual(clearedWorkspaces, {
      selectedHost: "remote-peer:us-vps",
      perHost: {},
      hostOrder: ["remote-peer:us-vps", "local", "remote-peer:jp-box", "remote-peer:offline-temp"],
    });
    assert.strictEqual(resetHostWorkspaceFilters(clearedWorkspaces), clearedWorkspaces);

    // Full reset clears selectedHost & perHost while keeping the user's hostOrder.
    const reset = resetHostScopeFilter(reordered);
    assert.deepEqual(reset, {
      selectedHost: "all",
      perHost: {},
      hostOrder: ["remote-peer:us-vps", "local", "remote-peer:jp-box", "remote-peer:offline-temp"],
    });

    // Pruning unavailable workspaces also preserves hostOrder.
    const pruned = pruneUnavailableHostScopeFilter(reordered, sampleWorkspaces());
    assert.deepEqual(pruned.hostOrder, reordered.hostOrder);

    // Persisted hostOrder round-trips and filters invalid/"all" entries.
    const parsed = parseHostScopeFilter(
      JSON.stringify({
        selectedHost: "all",
        perHost: {},
        hostOrder: ["all", "remote-peer:jp-box", "local", "local", "", 123],
      }),
    );
    assert.deepEqual(parsed, {
      selectedHost: "all",
      perHost: {},
      hostOrder: ["remote-peer:jp-box", "local"],
    });
  });
});

describe("host scope filter with delegation thread trees", () => {
  const peerHost = {
    hostId: "remote-peer:us-vps",
    displayName: "美VPS",
    state: "connected",
    color: "purple",
  };
  const rowState: SessionRowState = {
    pinnedSessionIds: [],
    archivedSessionIds: [],
    archivedFilter: "default",
  };

  function makeSummary(input: {
    id: string;
    hostId?: string;
    parent?: string | null;
    running?: boolean;
    updatedAt?: number;
  }): SessionSummary {
    const sid = SessionId(input.id);
    return {
      id: sid,
      title: input.id,
      displayTitle: input.id,
      running: input.running ?? false,
      blank: false,
      retainedBy: {},
      updatedAt: input.updatedAt ?? 100,
      projectionValues: {
        threadTreeParent: input.parent ?? null,
        threadReference: { hostId: input.hostId ?? "local", threadId: input.id },
        ...(input.hostId ? { remoteHost: { ...peerHost, hostId: input.hostId } } : {}),
      },
    };
  }

  function buildScopedView(
    list: SessionListState,
    rawWorkspaces: WorkspaceView[],
    filterState: HostScopeFilterState,
  ) {
    const order = threadTreeOrderSource(list, rowState);
    const orderedWorkspaces = rawWorkspaces.map((workspace) => ({
      ...workspace,
      sessionIds: workspaceTreeMembers(workspace.sessionIds, order).memberIds,
    }));
    const scopedWorkspaces = filterWorkspacesByHostScope(orderedWorkspaces, filterState);
    const visibleWorkspaceIdSet = new Set<string>(scopedWorkspaces.map((w) => w.workspaceId));
    const allowedIds = new Set(
      filterSessionsByHostScope(
        list.ids.map((id) => ({
          id,
          remote: list.byId[id]?.projectionValues?.remoteHost ?? undefined,
        })),
        visibleWorkspaceIdSet,
        orderedWorkspaces,
        filterState,
        order.rootOf,
      ).map((entry) => entry.id),
    );
    const scopedList: SessionListState = {
      ...list,
      ids: list.ids.filter((id) => allowedIds.has(id)),
    };
    return { order, orderedWorkspaces, scopedWorkspaces, scopedList };
  }

  it("retains remote peer delegated children and running counts under single-host and workspace-subset filters", () => {
    const rows = [
      makeSummary({ id: "local-root", updatedAt: 10 }),
      makeSummary({ id: "local-child", parent: "local-root", running: true, updatedAt: 20 }),
      makeSummary({ id: "peer-parent", hostId: peerHost.hostId, updatedAt: 30 }),
      makeSummary({
        id: "peer-child-same",
        hostId: peerHost.hostId,
        parent: "peer-parent",
        running: true,
        updatedAt: 40,
      }),
      makeSummary({
        id: "peer-child-worktree",
        hostId: peerHost.hostId,
        parent: "peer-parent",
        running: false,
        updatedAt: 50,
      }),
      makeSummary({ id: "peer-other-parent", hostId: peerHost.hostId, updatedAt: 15 }),
      makeSummary({
        id: "peer-other-child",
        hostId: peerHost.hostId,
        parent: "peer-other-parent",
        running: true,
        updatedAt: 25,
      }),
    ];
    const list: SessionListState = {
      ids: rows.map((r) => r.id),
      byId: Object.fromEntries(rows.map((r) => [r.id, r])),
      phase: "ready",
      projectionsBySession: {},
    };
    const workspaces = [
      makeWorkspace({ id: "ws-local", sessionIds: ["local-root", "local-child"] }),
      makeWorkspace({
        id: "ws-peer-main",
        sessionIds: ["peer-parent", "peer-child-same"],
        remote: peerHost,
      }),
      makeWorkspace({
        id: "ws-peer-fallback",
        sessionIds: ["peer-child-worktree"],
        remote: peerHost,
      }),
      makeWorkspace({
        id: "ws-peer-other",
        sessionIds: ["peer-other-parent", "peer-other-child"],
        remote: peerHost,
      }),
    ];

    // 1. Filtering to a single remote peer host keeps delegated children and running activity.
    const singleHost = buildScopedView(list, workspaces, {
      selectedHost: peerHost.hostId,
      perHost: {},
    });
    const singleHostGroups = deriveGroups(
      singleHost.scopedList,
      singleHost.scopedWorkspaces,
      rowState,
      new Map(),
      { expandedGroups: ["ws-peer-main", ""] },
    );
    const mainGroup = singleHostGroups.find((g) => g.key === "ws-peer-main");
    const parentNode = mainGroup?.sessions.find((s) => s.id === "peer-parent");
    assert.ok(parentNode, "remote parent must appear in its workspace group");
    assert.equal(parentNode.tree?.descendantCount, 2);
    assert.equal(parentNode.tree?.activity.running, 1);
    assert.deepEqual([...(parentNode.tree?.descendantIds ?? [])].sort(), [
      "peer-child-same",
      "peer-child-worktree",
    ]);

    // 2. Selecting a subset of workspaces on the remote peer while selectedHost="all" keeps
    //    delegated children (including worktree children) of selected roots and hides unselected trees.
    const subsetFilter: HostScopeFilterState = {
      selectedHost: "all",
      perHost: {
        [peerHost.hostId]: { mode: "selected", workspaceIds: ["ws-peer-main"] },
      },
    };
    const subset = buildScopedView(list, workspaces, subsetFilter);
    const flatRoots = deriveFlat(
      subset.scopedList,
      subset.scopedList.ids.filter((id) => subset.order.rootIds.has(id)),
      rowState,
      new Map(),
    );
    const subsetParent = flatRoots.find((n) => n.id === "peer-parent");
    assert.ok(subsetParent);
    assert.equal(subsetParent.tree?.descendantCount, 2);
    assert.equal(subsetParent.tree?.activity.running, 1);
    assert.equal(
      flatRoots.some((n) => n.id === "peer-other-parent" || n.id === "peer-other-child"),
      false,
    );

    // 3. Selecting only the child's workspace (linkedRoot) retains both the linked root and its descendants.
    const linked = buildScopedView(list, workspaces, {
      selectedHost: peerHost.hostId,
      perHost: {
        [peerHost.hostId]: { mode: "selected", workspaceIds: ["ws-peer-fallback"] },
      },
    });
    const linkedGroups = deriveGroups(
      linked.scopedList,
      linked.scopedWorkspaces,
      rowState,
      new Map(),
      { expandedGroups: ["ws-peer-fallback"] },
    );
    const linkedParent = linkedGroups
      .find((g) => g.key === "ws-peer-fallback")
      ?.sessions.find((s) => s.id === "peer-parent");
    assert.ok(linkedParent, "linked root must appear in child's workspace");
    assert.equal(linkedParent.tree?.descendantCount, 2);
    assert.equal(linkedParent.tree?.activity.running, 1);

    // 4. Local workspace subset filter also preserves local delegated children.
    const localSubset = buildScopedView(list, workspaces, {
      selectedHost: "local",
      perHost: {
        local: { mode: "selected", workspaceIds: ["ws-local"] },
      },
    });
    const localGroups = deriveGroups(
      localSubset.scopedList,
      localSubset.scopedWorkspaces,
      rowState,
      new Map(),
      { expandedGroups: ["ws-local"] },
    );
    const localRoot = localGroups
      .find((g) => g.key === "ws-local")
      ?.sessions.find((s) => s.id === "local-root");
    assert.ok(localRoot);
    assert.equal(localRoot.tree?.descendantCount, 1);
    assert.equal(localRoot.tree?.activity.running, 1);
  });

  it("retains project-owned sessions in Recents across local, all, and remote host scopes without leaking local hasMore", () => {
    const jpHost = {
      hostId: "remote-peer:jp-box",
      displayName: "日VPS",
      state: "connected",
    };
    const rows: SessionSummary[] = [
      makeSummary({ id: "local-proj-1", updatedAt: 500 }),
      makeSummary({ id: "local-pinned", updatedAt: 600 }),
      { ...makeSummary({ id: "local-blank", updatedAt: 700 }), blank: true },
      { ...makeSummary({ id: "local-subagent", updatedAt: 650 }), origin: "subagent" },
      makeSummary({ id: "local-ungrouped", updatedAt: 300 }),
      makeSummary({ id: "peer-proj-1", hostId: peerHost.hostId, updatedAt: 550 }),
      makeSummary({ id: "peer-proj-2", hostId: peerHost.hostId, updatedAt: 450 }),
      makeSummary({ id: "peer-ungrouped", hostId: peerHost.hostId, updatedAt: 400 }),
      makeSummary({ id: "jp-proj-1", hostId: jpHost.hostId, updatedAt: 580 }),
    ];
    const list: SessionListState = {
      ids: rows.map((r) => r.id),
      byId: Object.fromEntries(rows.map((r) => [r.id, r])),
      phase: "ready",
      hasMore: true,
      loading: true,
      projectionsBySession: {},
    };
    const workspaces = [
      makeWorkspace({
        id: "ws-local",
        sessionIds: ["local-proj-1", "local-pinned", "local-blank"],
      }),
      makeWorkspace({ id: "ws-peer-1", sessionIds: ["peer-proj-1"], remote: peerHost }),
      makeWorkspace({ id: "ws-peer-2", sessionIds: ["peer-proj-2"], remote: peerHost }),
      makeWorkspace({ id: "ws-jp-1", sessionIds: ["jp-proj-1"], remote: jpHost }),
      makeWorkspace({ id: "ws-jp-empty", sessionIds: [], remote: jpHost }),
    ];
    const pinnedRowState: SessionRowState = {
      pinnedSessionIds: [SessionId("local-pinned")],
      archivedSessionIds: [],
      archivedFilter: "default",
    };

    // 1. All-hosts view keeps project-owned, pinned, and ungrouped sessions in Recents in
    //    chronological order (even when projects are collapsed), excluding blank drafts and subagents.
    const allGroups = deriveGroups(list, workspaces, pinnedRowState, new Map(), {
      expandedGroups: [UNGROUPED_KEY],
      excludePinned: true,
    });
    const allRecents = allGroups.find((g) => g.key === UNGROUPED_KEY);
    assert.ok(allRecents);
    assert.deepEqual(
      sidebarWindow(allRecents.sessions, 10, undefined, undefined, { keepPinned: false }).rows.map(
        (s) => s.id,
      ),
      [
        "local-pinned",
        "jp-proj-1",
        "peer-proj-1",
        "local-proj-1",
        "peer-proj-2",
        "peer-ungrouped",
        "local-ungrouped",
      ],
    );

    // The remote fallback bucket contains sessions without a real workspace.
    const withFallback = [
      ...workspaces,
      makeWorkspace({ id: "fallback", path: "", sessionIds: ["peer-ungrouped"], remote: peerHost }),
    ];
    for (const expandedGroups of [[UNGROUPED_KEY], [UNGROUPED_KEY, "ws-local"]]) {
      const filtered = deriveGroups(list, withFallback, pinnedRowState, new Map(), {
        expandedGroups,
        excludePinned: true,
        excludedFromRecents: assignedSessionIds(withFallback),
      });
      assert.deepEqual(
        filtered.find((g) => g.key === UNGROUPED_KEY)?.sessions.map((s) => s.id),
        ["peer-ungrouped", "local-ungrouped"],
      );
      assert.deepEqual(
        filtered.find((g) => g.key === "ws-local")?.sessions.map((s) => s.id),
        expandedGroups.includes("ws-local") ? ["local-proj-1"] : [],
      );
    }

    // 2. Single remote host view shows only that remote host's recent sessions in Recents
    //    and suppresses local hasMore / loading / projectless creation.
    const remoteFilter: HostScopeFilterState = {
      selectedHost: peerHost.hostId,
      perHost: {},
    };
    const remoteView = buildScopedView(list, workspaces, remoteFilter);
    const localPagination = hostScopeIncludesLocalSessions(
      remoteFilter,
      remoteView.orderedWorkspaces,
      remoteView.scopedWorkspaces,
    );
    const remoteScopedList: SessionListState = {
      ...remoteView.scopedList,
      ...(localPagination ? {} : { hasMore: false, loading: false }),
    };
    assert.equal(remoteScopedList.hasMore, false);
    assert.equal(remoteScopedList.loading, false);
    assert.equal(
      hostScopeIncludesUngroupedLocal(remoteFilter, remoteView.orderedWorkspaces),
      false,
    );
    const remoteGroups = deriveGroups(
      remoteScopedList,
      remoteView.scopedWorkspaces,
      pinnedRowState,
      new Map(),
      { expandedGroups: [UNGROUPED_KEY], excludePinned: true },
    );
    const remoteRecents = remoteGroups.find((g) => g.key === UNGROUPED_KEY);
    assert.ok(remoteRecents, "remote host Recents must contain its recent sessions");
    const remoteWindow = sidebarWindow(remoteRecents.sessions, 5);
    assert.deepEqual(
      remoteWindow.rows.map((s) => s.id),
      ["peer-proj-1", "peer-proj-2", "peer-ungrouped"],
    );
    assert.equal(remoteWindow.hiddenCount, 0);

    // 3. Remote host with selected-workspaces filter shows only selected workspaces' sessions in Recents.
    const remoteSubsetFilter: HostScopeFilterState = {
      selectedHost: peerHost.hostId,
      perHost: {
        [peerHost.hostId]: { mode: "selected", workspaceIds: ["ws-peer-1"] },
      },
    };
    const remoteSubset = buildScopedView(list, workspaces, remoteSubsetFilter);
    const remoteSubsetGroups = deriveGroups(
      remoteSubset.scopedList,
      remoteSubset.scopedWorkspaces,
      pinnedRowState,
      new Map(),
      { expandedGroups: [UNGROUPED_KEY], excludePinned: true },
    );
    assert.deepEqual(
      remoteSubsetGroups.find((g) => g.key === UNGROUPED_KEY)?.sessions.map((s) => s.id),
      ["peer-proj-1"],
    );

    // 4. Remote host filtered to an empty workspace emits no Recents group and no local hasMore.
    const emptyRemoteFilter: HostScopeFilterState = {
      selectedHost: jpHost.hostId,
      perHost: {
        [jpHost.hostId]: { mode: "selected", workspaceIds: ["ws-jp-empty"] },
      },
    };
    const emptyRemote = buildScopedView(list, workspaces, emptyRemoteFilter);
    assert.equal(
      hostScopeIncludesLocalSessions(
        emptyRemoteFilter,
        emptyRemote.orderedWorkspaces,
        emptyRemote.scopedWorkspaces,
      ),
      false,
    );
    const emptyRemoteGroups = deriveGroups(
      { ...emptyRemote.scopedList, hasMore: false, loading: false },
      emptyRemote.scopedWorkspaces,
      pinnedRowState,
      new Map(),
      { expandedGroups: [UNGROUPED_KEY], excludePinned: true },
    );
    assert.equal(
      emptyRemoteGroups.some((g) => g.key === UNGROUPED_KEY),
      false,
    );
  });
});

describe("filterThreadSectionsByHostScope", () => {
  const sections = [
    { id: "sec-local-1", threadIds: ["t1" as SessionId, "t2" as SessionId] },
    { id: "sec-local-2", threadIds: ["t3" as SessionId] },
  ];
  const remoteWorkspaces = [
    makeWorkspace({
      id: "ws-r1",
      remote: { hostId: "remote-a", displayName: "A", state: "connected" },
    }),
  ];
  const remoteScope: HostScopeFilterState = {
    selectedHost: "remote-a",
    perHost: {},
  };

  it("keeps sections unchanged when scope covers all hosts", () => {
    const result = filterThreadSectionsByHostScope(
      sections,
      DEFAULT_HOST_SCOPE_FILTER_STATE,
      remoteWorkspaces,
      new Set<SessionId>([]),
    );
    assert.deepEqual(
      result.map((s) => s.id),
      ["sec-local-1", "sec-local-2"],
    );
  });

  it("hides sections whose sessions are all outside a narrowed host scope", () => {
    const result = filterThreadSectionsByHostScope(
      sections,
      remoteScope,
      remoteWorkspaces,
      new Set<SessionId>(["r1" as SessionId]),
    );
    assert.deepEqual(
      result.map((s) => s.id),
      [],
    );
  });

  it("keeps sections with at least one visible session under the scope", () => {
    const result = filterThreadSectionsByHostScope(
      sections,
      remoteScope,
      remoteWorkspaces,
      new Set<SessionId>(["t1" as SessionId]),
    );
    assert.deepEqual(
      result.map((s) => s.id),
      ["sec-local-1"],
    );
  });

  it("treats pinned sessions as not keeping a section visible", () => {
    const result = filterThreadSectionsByHostScope(
      sections,
      remoteScope,
      remoteWorkspaces,
      new Set<SessionId>(["t3" as SessionId]),
      { pinnedSessionIds: new Set<SessionId>(["t3" as SessionId]) },
    );
    assert.deepEqual(
      result.map((s) => s.id),
      [],
    );
  });

  it("hides sections whose only sessions are archived unless the archive filter shows them", () => {
    const hidden = filterThreadSectionsByHostScope(
      sections,
      remoteScope,
      remoteWorkspaces,
      new Set<SessionId>(["t3" as SessionId]),
      { archivedSessionIds: new Set<SessionId>(["t3" as SessionId]) },
    );
    assert.deepEqual(
      hidden.map((s) => s.id),
      [],
    );
    const shown = filterThreadSectionsByHostScope(
      sections,
      remoteScope,
      remoteWorkspaces,
      new Set<SessionId>(["t3" as SessionId]),
      {
        archivedSessionIds: new Set<SessionId>(["t3" as SessionId]),
        archivedFilter: "show",
      },
    );
    assert.deepEqual(
      shown.map((s) => s.id),
      ["sec-local-2"],
    );
  });

  it("keeps truly empty sections and visible-workspace sections under a local subset while hiding non-empty filtered sections", () => {
    const localWorkspaces = [makeWorkspace({ id: "ws-l1" }), makeWorkspace({ id: "ws-l2" })];
    const withWorkspaces = [
      { id: "sec-ws-visible", threadIds: [] as SessionId[], workspaceIds: ["ws-l1"] },
      { id: "sec-ws-hidden", threadIds: [] as SessionId[], workspaceIds: ["ws-l2"] },
      { id: "sec-empty", threadIds: [] as SessionId[], workspaceIds: [] },
    ];
    const localSelected: HostScopeFilterState = {
      selectedHost: "local",
      perHost: { local: { mode: "selected", workspaceIds: ["ws-l1"] } },
    };
    const result = filterThreadSectionsByHostScope(
      withWorkspaces,
      localSelected,
      localWorkspaces,
      new Set<SessionId>([]),
      { visibleWorkspaceIds: new Set(["ws-l1"]) },
    );
    assert.deepEqual(
      result.map((s) => s.id),
      ["sec-ws-visible", "sec-empty"],
    );
  });

  it("keeps truly empty sections under local + subset while hiding non-empty sections whose members are filtered out", () => {
    const localWorkspaces = [makeWorkspace({ id: "ws-l1" })];
    const mixedSections = [...sections, { id: "sec-new-empty", threadIds: [] as SessionId[] }];
    const unnarrowed = filterThreadSectionsByHostScope(
      mixedSections,
      { selectedHost: "local", perHost: {} },
      localWorkspaces,
      new Set<SessionId>([]),
    );
    assert.deepEqual(
      unnarrowed.map((s) => s.id),
      ["sec-local-1", "sec-local-2", "sec-new-empty"],
    );
    const narrowed = filterThreadSectionsByHostScope(
      mixedSections,
      { selectedHost: "local", perHost: { local: { mode: "selected", workspaceIds: ["ws-l1"] } } },
      localWorkspaces,
      new Set<SessionId>([]),
    );
    assert.deepEqual(
      narrowed.map((s) => s.id),
      ["sec-new-empty"],
    );
  });

  it("keeps truly empty sections under all + remote or local workspace subset while hiding non-empty filtered sections", () => {
    const mixedWorkspaces = [makeWorkspace({ id: "ws-l1" }), ...remoteWorkspaces];
    const mixedSections = [
      ...sections,
      { id: "sec-new-empty", threadIds: [] as SessionId[] },
      { id: "sec-new-empty-ws", threadIds: [] as SessionId[], workspaceIds: [] },
    ];
    const remoteSubset = filterThreadSectionsByHostScope(
      mixedSections,
      {
        selectedHost: "all",
        perHost: { "remote-a": { mode: "selected", workspaceIds: ["ws-r1"] } },
      },
      mixedWorkspaces,
      new Set<SessionId>([]),
    );
    assert.deepEqual(
      remoteSubset.map((s) => s.id),
      ["sec-new-empty", "sec-new-empty-ws"],
    );

    const localSubset = filterThreadSectionsByHostScope(
      mixedSections,
      { selectedHost: "all", perHost: { local: { mode: "selected", workspaceIds: ["ws-l1"] } } },
      mixedWorkspaces,
      new Set<SessionId>([]),
    );
    assert.deepEqual(
      localSubset.map((s) => s.id),
      ["sec-new-empty", "sec-new-empty-ws"],
    );
  });

  it("hides truly empty sections on a pure remote host tab", () => {
    const mixedSections = [
      ...sections,
      { id: "sec-new-empty", threadIds: [] as SessionId[] },
      { id: "sec-new-empty-ws", threadIds: [] as SessionId[], workspaceIds: [] },
    ];
    const result = filterThreadSectionsByHostScope(
      mixedSections,
      remoteScope,
      remoteWorkspaces,
      new Set<SessionId>(["r1" as SessionId]),
    );
    assert.deepEqual(
      result.map((s) => s.id),
      [],
    );
  });

  it("keeps pinned-and-archived sections visible when the archive filter shows them", () => {
    const result = filterThreadSectionsByHostScope(
      sections,
      remoteScope,
      remoteWorkspaces,
      new Set<SessionId>(["t3" as SessionId]),
      {
        pinnedSessionIds: new Set<SessionId>(["t3" as SessionId]),
        archivedSessionIds: new Set<SessionId>(["t3" as SessionId]),
        archivedFilter: "show",
      },
    );
    assert.deepEqual(
      result.map((s) => s.id),
      ["sec-local-2"],
    );
  });
});

describe("emptySectionHiddenReason", () => {
  const mixedWorkspaces = [
    makeWorkspace({ id: "ws-l1" }),
    makeWorkspace({
      id: "ws-r1",
      remote: { hostId: "remote-a", displayName: "A", state: "connected" },
    }),
  ];

  it("returns null for all/local scopes even with workspace subsets when archivedFilter is not only", () => {
    assert.equal(
      emptySectionHiddenReason(
        {
          selectedHost: "all",
          perHost: { "remote-a": { mode: "selected", workspaceIds: ["ws-r1"] } },
        },
        mixedWorkspaces,
        "default",
      ),
      null,
    );
    assert.equal(
      emptySectionHiddenReason(
        {
          selectedHost: "local",
          perHost: { local: { mode: "selected", workspaceIds: ["ws-l1"] } },
        },
        mixedWorkspaces,
        "show",
      ),
      null,
    );
  });

  it("reports remoteHost, archivedOnly, and remoteHostAndArchivedOnly accurately", () => {
    assert.equal(
      emptySectionHiddenReason(
        { selectedHost: "remote-a", perHost: {} },
        mixedWorkspaces,
        "default",
      ),
      "remoteHost",
    );
    assert.equal(
      emptySectionHiddenReason(DEFAULT_HOST_SCOPE_FILTER_STATE, mixedWorkspaces, "only"),
      "archivedOnly",
    );
    assert.equal(
      emptySectionHiddenReason({ selectedHost: "remote-a", perHost: {} }, mixedWorkspaces, "only"),
      "remoteHostAndArchivedOnly",
    );
  });

  it("returns null when a stale remote selectedHost falls back to all", () => {
    assert.equal(
      emptySectionHiddenReason(
        { selectedHost: "remote-gone", perHost: {} },
        [makeWorkspace({ id: "ws-l1" })],
        "default",
      ),
      null,
    );
  });
});

describe("hostScopeHasMoreSessions", () => {
  it("preserves hasMore when a single remote host tab still has unloaded remote sessions", () => {
    const usHost = { hostId: "remote-peer:us-vps", displayName: "美VPS", state: "connected" };
    const workspaces = [
      makeWorkspace({ id: "ws-local-1", sessionIds: ["s-local-1"] }),
      makeWorkspace({
        id: "ws-us-1",
        sessionIds: ["s-us-1", "s-us-unloaded", "s-us-archived"],
        remote: usHost,
      }),
      makeWorkspace({
        id: "ws-jp-1",
        sessionIds: ["s-jp-1"],
        remote: { hostId: "remote-peer:jp-box", displayName: "日VPS", state: "connected" },
      }),
    ];
    const usScope: HostScopeFilterState = { selectedHost: "remote-peer:us-vps", perHost: {} };
    const usVisible = filterWorkspacesByHostScope(workspaces, usScope);
    const archivedSet = new Set(["s-us-archived"]);

    // Local pagination is out of scope, yet remote-peer:us-vps has unloaded s-us-unloaded -> keep hasMore: true.
    assert.equal(hostScopeIncludesLocalSessions(usScope, workspaces, usVisible), false);
    assert.equal(
      hostScopeHasMoreSessions(
        usScope,
        workspaces,
        usVisible,
        { hasMore: true, byId: { "s-us-1": {} } },
        { archivedSessionIds: archivedSet, archivedFilter: "default" },
      ),
      true,
    );

    // With the unassigned filter, only remote fallback rows can extend Recents on this host.
    const fallback = makeWorkspace({
      id: "fallback",
      path: "",
      remote: usHost,
      sessionIds: ["unassigned"],
    });
    for (const visible of [usVisible, [...usVisible, fallback]]) {
      assert.equal(
        hostScopeHasMoreSessions(
          usScope,
          [...workspaces, fallback],
          visible,
          {
            hasMore: true,
            byId: { "s-us-1": {} },
          },
          { unassignedOnly: true },
        ),
        visible.includes(fallback),
      );
    }

    // Once all unarchived sessions of the selected remote host are loaded, default view returns false.
    assert.equal(
      hostScopeHasMoreSessions(
        usScope,
        workspaces,
        usVisible,
        { hasMore: true, byId: { "s-us-1": {}, "s-us-unloaded": {} } },
        { archivedSessionIds: archivedSet, archivedFilter: "default" },
      ),
      false,
    );

    // With archivedFilter="show" or "only", the unloaded archived remote session keeps hasMore: true.
    assert.equal(
      hostScopeHasMoreSessions(
        usScope,
        workspaces,
        usVisible,
        { hasMore: true, byId: { "s-us-1": {}, "s-us-unloaded": {} } },
        { archivedSessionIds: archivedSet, archivedFilter: "show" },
      ),
      true,
    );
    assert.equal(
      hostScopeHasMoreSessions(
        usScope,
        workspaces,
        usVisible,
        { hasMore: true, byId: { "s-us-1": {}, "s-us-unloaded": {} } },
        { archivedSessionIds: archivedSet, archivedFilter: "only" },
      ),
      true,
    );

    // Selecting a remote host whose sessions are all loaded or with zero workspaces checked returns false.
    const jpScope: HostScopeFilterState = { selectedHost: "remote-peer:jp-box", perHost: {} };
    const jpVisible = filterWorkspacesByHostScope(workspaces, jpScope);
    assert.equal(
      hostScopeHasMoreSessions(jpScope, workspaces, jpVisible, {
        hasMore: true,
        byId: { "s-jp-1": {} },
      }),
      false,
    );
    const emptyUsScope: HostScopeFilterState = {
      selectedHost: "remote-peer:us-vps",
      perHost: { "remote-peer:us-vps": { mode: "selected", workspaceIds: [] } },
    };
    assert.equal(
      hostScopeHasMoreSessions(
        emptyUsScope,
        workspaces,
        filterWorkspacesByHostScope(workspaces, emptyUsScope),
        { hasMore: true, byId: { "s-us-1": {} } },
      ),
      false,
    );

    // When list.hasMore itself is false, always returns false.
    assert.equal(
      hostScopeHasMoreSessions(usScope, workspaces, usVisible, {
        hasMore: false,
        byId: { "s-us-1": {} },
      }),
      false,
    );
  });
});
