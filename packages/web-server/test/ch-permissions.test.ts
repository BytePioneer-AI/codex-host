import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { it, type TestContext } from "node:test";
import {
  HarnessPreferenceConflict,
  HarnessPreferencesStore,
} from "@codexhost/harness-plugin-files";
import {
  decodeHarnessPluginRoute,
  harnessPreferencePatchSchema,
  HARNESS_PREFERENCES_GET_METHOD,
  HARNESS_PREFERENCES_PATCH_METHOD,
  type HarnessInspection,
} from "@codexhost/shared-contracts";
import { ChSessions } from "../src/ch-sessions.ts";
import { nativeProjectRootOwners } from "../src/ch-project-groups.ts";
import { draftPermissionMode, runDraftCwdCalibration } from "../src/draft-configuration.ts";
import { WebHarnessPreferences } from "../src/harness-preferences.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcError, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { nativeProjectWorkspaceId, Workspaces } from "../src/workspaces.ts";
import { FakeChHost } from "./support/ch-host.ts";
import { nativeCodex } from "./support/native-codex.ts";

const permissionInspection = {
  status: "ready",
  permissionModes: {
    modes: [{ id: "read-only" }, { id: "workspace-write" }],
    defaultModeId: "read-only",
  },
};

it("defaults Codex drafts to advertised full access and preserves valid preferences", () => {
  const inspection = {
    ...permissionInspection,
    permissionModes: {
      modes: [{ id: ":workspace" }, { id: ":danger-full-access" }],
      defaultModeId: ":workspace",
    },
  };
  assert.equal(draftPermissionMode("codex", inspection), ":danger-full-access");
  assert.equal(draftPermissionMode("codex", inspection, ":workspace"), ":workspace");
  assert.equal(draftPermissionMode("codex", inspection, "removed-mode"), ":danger-full-access");
  for (const reviewer of [":codexhost-full-access-user", ":codexhost-full-access-auto"]) {
    assert.equal(draftPermissionMode("codex", inspection, reviewer), undefined);
  }
  assert.equal(draftPermissionMode("codex", permissionInspection), undefined);
  assert.equal(draftPermissionMode("codex", permissionInspection, "removed-mode"), undefined);
  assert.equal(draftPermissionMode("codex", { status: "error" }), undefined);
});

it("keeps Adapter catalog defaults for external Harness drafts", () => {
  assert.equal(draftPermissionMode("fake", permissionInspection), "read-only");
  assert.equal(draftPermissionMode("fake", permissionInspection, "removed-mode"), "read-only");
});

function setup(t: TestContext, preferencesAvailable = true) {
  const root = mkdtempSync(join(tmpdir(), "ch-permissions-"));
  const host = nativeCodex(new FakeChHost());
  host.inspection.permissionModes = {
    modes: [
      { id: "read-only", label: "Read only" },
      { id: "workspace-write", label: "Auto" },
      { id: "danger-full-access", label: "Full access" },
    ],
    defaultModeId: "workspace-write",
  };
  const store = new HarnessPreferencesStore(join(root, "host"));
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (preferencesAvailable && method === HARNESS_PREFERENCES_GET_METHOD)
      return (await store.get("external")) as T;
    if (preferencesAvailable && method === HARNESS_PREFERENCES_PATCH_METHOD) {
      try {
        return (await store.patch(harnessPreferencePatchSchema.parse(params))) as T;
      } catch (error) {
        if (error instanceof HarnessPreferenceConflict)
          throw new RpcError("host/rejected", error.message, { hostCode: -32091 });
        throw error;
      }
    }
    if (method === "codexhost/harness/plugins/list")
      return {
        plugins: [
          { id: "fake", name: "Target Harness", version: "1" },
          { id: "other", name: "Other Harness", version: "1" },
        ],
      } as T;
    if (method === "thread/metadata/update") {
      const thread = host.threads.get(String(params.threadId));
      assert.ok(thread);
      thread.projectId = String(params.projectId);
      return { thread: structuredClone(thread) } as T;
    }
    const result = await request<T>(method, params);
    if (method === "thread/start") {
      const { thread } = result as { thread: { id: string } };
      const mode = decodeHarnessPluginRoute(params.model)?.permissionModeId;
      if (mode) host.modes.set(thread.id, mode);
    }
    if (method === "codexhost/thread/inspect" && !host.modes.has(String(params.threadId)))
      delete (result as { effectivePermissionModeId?: string }).effectivePermissionModeId;
    return result;
  };
  const events = new EventHub(root);
  const preferences = new WebHarnessPreferences(host, events);
  const data = new DataDir(join(root, "web"));
  const workspaces = new Workspaces(data, root);
  const sessions = new ChSessions(
    host,
    workspaces,
    events,
    undefined,
    undefined,
    undefined,
    preferences,
  );
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  sessions.registerCommands(rpc);
  t.after(async () => {
    await sessions.close();
    await preferences.close();
    await store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const call = async <T>(method: string, args: object): Promise<T> => {
    const result = await rpc.dispatch(method, { args });
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
    return result.value as T;
  };
  const controls = async (sessionId: string) => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const result = await call<{
        values: { permissions: { currentValue: string }; nativePermissions?: unknown };
      }>("session/projections", { request: { sessionId } });
      if (result.values.nativePermissions) return result.values;
      await setTimeout(1);
    }
    throw new Error("Native permission controls did not load");
  };
  return { root, host, store, preferences, sessions, call, controls, workspaces, data, rpc };
}

function projectRoots(projects: readonly { id: string; rootPaths: string[] }[]) {
  return nativeProjectRootOwners(projects.map((project) => ({ ...project, name: project.id })));
}

it("persists and applies a project Harness default when opening Web drafts", async (t) => {
  const f = setup(t);
  const project = { id: "project", name: "Project", rootPaths: [f.root] };
  const workspaceId = nativeProjectWorkspaceId(project.id);
  f.workspaces.syncNativeProjects([project], new Map(), {}, projectRoots([project]));
  await f.preferences.remember("fake", { model: { id: "native" }, permissionModeId: "read-only" });
  await f.preferences.remember("codex", { model: { id: "gpt-5.4" } });
  const openDraft = (workspaceId?: string) =>
    f.call<{ sessionId: string }>("session/create", { request: { workspaceId } });
  const readSelection = async (sessionId: string) =>
    (
      await f.call<{ values: { modelSelection: { next: { provider: string; model: string } } } }>(
        "session/projections",
        { request: { sessionId } },
      )
    ).values.modelSelection.next;

  const { sessionId: previous } = await openDraft(workspaceId);
  await f.call("workspace/defaultHarness", {
    request: { workspaceId, selection: { mode: "manual", harnessId: "fake" } },
  });
  const reopened = new Workspaces(f.data, f.root);
  reopened.syncNativeProjects(
    [{ ...project, name: "Renamed Project" }],
    new Map(),
    {},
    projectRoots([project]),
  );
  assert.deepEqual(reopened.harnessPreference(workspaceId).selection, {
    mode: "manual",
    harnessId: "fake",
  });

  const reuse = await f.rpc.dispatch("session/create", {
    args: { request: { workspaceId, sessionId: previous, matchProjectDefault: true } },
  });
  assert.ok(!reuse.ok);
  assert.equal(reuse.error.code, "session/writer-held");
  assert.equal((await readSelection(previous)).provider, "codex");
  // Restoring a saved draft without matchProjectDefault (including v0.31.0 Web clients) keeps its Harness.
  assert.deepEqual(
    await f.call("session/create", {
      request: { workspaceId, sessionId: previous },
    }),
    { sessionId: previous, agentPreset: "standard" },
  );
  assert.equal((await readSelection(previous)).provider, "codex");

  const { sessionId } = await openDraft(workspaceId);
  assert.deepEqual(await readSelection(sessionId), { provider: "fake", model: "native" });
  assert.equal((await f.controls(sessionId)).permissions.currentValue, "read-only");
  const { sessionId: staleFake } = await openDraft(workspaceId);
  assert.equal((await readSelection(staleFake)).provider, "fake");
  // Temporarily switching a blank draft away from the project rule cannot bypass New Session.
  const { sessionId: overridden } = await openDraft(workspaceId);
  await f.call("session/selectModel", {
    request: { sessionId: overridden, provider: "codex", model: "gpt-5.4" },
  });
  const reuseOverridden = await f.rpc.dispatch("session/create", {
    args: { request: { workspaceId, sessionId: overridden, matchProjectDefault: true } },
  });
  assert.ok(!reuseOverridden.ok);
  assert.equal(reuseOverridden.error.code, "session/writer-held");
  assert.equal((await readSelection(overridden)).provider, "codex");
  assert.deepEqual(
    await f.call("session/create", {
      request: { workspaceId, sessionId: overridden },
    }),
    { sessionId: overridden, agentPreset: "standard" },
  );
  assert.equal((await readSelection(overridden)).provider, "codex");
  assert.equal((await f.store.get()).values.newThread?.lastHarness, "codex");
  assert.equal((await readSelection((await openDraft()).sessionId)).provider, "codex");
  await f.call("session/prompt", {
    request: { sessionId, content: [{ type: "text", text: "isolated project prompt" }] },
  });
  const start = f.host.requests.find(({ method }) => method === "thread/start");
  assert.ok(start);
  assert.equal(decodeHarnessPluginRoute(start.params.model)?.harnessId, "fake");
  assert.equal([...f.host.threads.values()][0]?.projectId, project.id);

  const request = f.host.request.bind(f.host);
  f.host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake") {
      return {
        status: "notInstalled",
        error: { code: "unavailable", message: "Harness removed", retryable: false },
      } as T;
    }
    return request<T>(method, params);
  };
  await f.sessions.catalog.inspect("fake", undefined, true);
  // A blank draft still selecting an unavailable configured Harness cannot be reused as a new draft.
  const reuseUnavailable = await f.rpc.dispatch("session/create", {
    args: { request: { workspaceId, sessionId: staleFake, matchProjectDefault: true } },
  });
  assert.ok(!reuseUnavailable.ok);
  assert.equal(reuseUnavailable.error.code, "session/writer-held");
  assert.deepEqual(
    await f.call("session/create", {
      request: { workspaceId, sessionId: staleFake },
    }),
    { sessionId: staleFake, agentPreset: "standard" },
  );
  const { sessionId: fallback } = await openDraft(workspaceId);
  assert.equal((await readSelection(fallback)).provider, "codex");
  // When the configured Harness is unavailable, reusing the fallback draft stays reusable.
  assert.deepEqual(
    await f.call("session/create", {
      request: { workspaceId, sessionId: fallback, matchProjectDefault: true },
    }),
    { sessionId: fallback, agentPreset: "standard" },
  );
  // Deleting a fallback draft while catalog lookup is in flight must not return the deleted ID.
  const realModels = f.sessions.catalog.models.bind(f.sessions.catalog);
  let releaseModels!: () => void;
  const modelsGate = new Promise<void>((resolve) => {
    releaseModels = resolve;
  });
  let enteredModels!: () => void;
  const modelsEntered = new Promise<void>((resolve) => {
    enteredModels = resolve;
  });
  f.sessions.catalog.models = async (...args) => {
    enteredModels();
    await modelsGate;
    return realModels(...args);
  };
  try {
    const pendingReuse = f.rpc.dispatch("session/create", {
      args: { request: { workspaceId, sessionId: fallback, matchProjectDefault: true } },
    });
    await modelsEntered;
    f.sessions.discardUnsubmittedDraft(fallback);
    releaseModels();
    const deletedReuse = await pendingReuse;
    assert.ok(!deletedReuse.ok);
    assert.equal(deletedReuse.error.code, "session/busy");
  } finally {
    f.sessions.catalog.models = realModels;
  }
  const config = await f.call<{
    selection: { mode: string; harnessId?: string };
    harnesses: { id: string }[];
  }>("workspace/defaultHarness", { request: { workspaceId } });
  assert.deepEqual(config.selection, { mode: "manual", harnessId: "fake" });
  assert.ok(!config.harnesses.some(({ id }) => id === "fake"));

  await f.call("workspace/defaultHarness", {
    request: { workspaceId, selection: { mode: "global" } },
  });
  assert.equal((await readSelection((await openDraft(workspaceId)).sessionId)).provider, "codex");
});

it("remembers accepted project submissions independently and leaves fixed defaults unchanged", async (t) => {
  const f = setup(t);
  const secondRoot = join(f.root, "second");
  mkdirSync(secondRoot);
  const projects = [
    { id: "one", name: "One", rootPaths: [f.root] },
    { id: "two", name: "Two", rootPaths: [secondRoot] },
  ];
  f.workspaces.syncNativeProjects(projects, new Map(), {}, projectRoots(projects));
  const one = nativeProjectWorkspaceId("one"),
    two = nativeProjectWorkspaceId("two");
  const open = async (workspaceId: string) =>
    (await f.call<{ sessionId: string }>("session/create", { request: { workspaceId } })).sessionId;
  const provider = async (sessionId: string) =>
    (
      await f.call<{ values: { modelSelection: { next: { provider: string } } } }>(
        "session/projections",
        { request: { sessionId } },
      )
    ).values.modelSelection.next.provider;
  const setMode = (workspaceId: string, selection: object) =>
    f.call("workspace/defaultHarness", { request: { workspaceId, selection } });
  const send = (sessionId: string) =>
    f.call("session/prompt", {
      request: { sessionId, content: [{ type: "text", text: "isolated preference test" }] },
    });
  await f.preferences.remember("codex", { model: { id: "gpt-5.4" } });
  assert.deepEqual(
    (
      await f.call<{ selection: object }>("workspace/defaultHarness", {
        request: { workspaceId: one },
      })
    ).selection,
    { mode: "global" },
  );
  await setMode(one, { mode: "last" });
  const first = await open(one);
  assert.equal(await provider(first), "codex");
  await f.call("session/selectModel", {
    request: { sessionId: first, provider: "fake", model: "native" },
  });
  assert.equal(f.workspaces.harnessPreference(one).lastHarnessId, undefined);
  await f.preferences.remember("codex", { model: { id: "gpt-5.4" } });
  assert.equal(await provider(await open(one)), "codex");
  await send(first);
  assert.equal(f.workspaces.harnessPreference(one).lastHarnessId, "fake");
  assert.equal(await provider(await open(one)), "fake");
  assert.equal(await provider(await open(two)), "codex");
  const reopened = new Workspaces(f.data, f.root);
  reopened.syncNativeProjects(projects, new Map(), {}, projectRoots(projects));
  assert.deepEqual(reopened.harnessPreference(one), {
    selection: { mode: "last" },
    lastHarnessId: "fake",
  });
  await setMode(one, { mode: "manual", harnessId: "codex" });
  const fixed = await open(one);
  assert.equal(await provider(fixed), "codex");
  await f.call("session/selectModel", {
    request: { sessionId: fixed, provider: "fake", model: "native" },
  });
  await send(fixed);
  assert.equal(await provider(await open(one)), "codex");
  await setMode(one, { mode: "global" });
  assert.equal(await provider(await open(one)), "fake");
  await setMode(one, { mode: "last" });
  const oldCodex = f.host.add("native-older", f.root);
  oldCodex.modelProvider = "openai";
  oldCodex.projectId = "one";
  // A direct open knows the Thread's project before the sidebar membership catches up.
  await f.call("session/list", { sessionId: oldCodex.id });
  assert.equal(f.workspaces.ownerOf(oldCodex.id), undefined);
  assert.equal(f.workspaces.harnessPreference(one).lastHarnessId, "fake");
  await send(oldCodex.id);
  assert.equal(f.workspaces.harnessPreference(one).lastHarnessId, "codex");
  assert.equal(await provider(await open(one)), "codex");
  // A confirmed Thread project move overrides stale sidebar membership when remembering usage.
  const moved = f.host.add("external-moved", f.root);
  moved.projectId = "one";
  f.workspaces.updateNativeProjectMember(moved.id, "one");
  moved.projectId = "two";
  await f.call("session/list", { sessionId: moved.id });
  assert.equal(f.workspaces.ownerOf(moved.id)?.workspaceId, one);
  await send(moved.id);
  assert.equal(f.workspaces.harnessPreference(one).lastHarnessId, "codex");
  assert.equal(f.workspaces.harnessPreference(two).lastHarnessId, "fake");
  // Legacy/CLI Threads with projectId === null still belong to a project via workspace membership.
  const legacyNull = f.host.add("legacy-null-project", f.root);
  legacyNull.projectId = null;
  f.workspaces.syncNativeProjects(
    projects,
    new Map([[legacyNull.id, "one"]]),
    {},
    projectRoots(projects),
  );
  await f.call("session/list", { sessionId: legacyNull.id });
  await send(legacyNull.id);
  assert.equal(f.workspaces.harnessPreference(one).lastHarnessId, "fake");
  assert.equal(await provider(await open(one)), "fake");
  // A truly projectless Thread (projectId === null and no workspace owner) does not overwrite any project.
  const projectless = f.host.add(
    "native-projectless-null",
    f.root,
    "native-projectless-null",
    false,
  );
  projectless.modelProvider = "openai";
  projectless.projectId = null;
  projectless.workspaceKind = "projectless";
  await f.call("session/list", { sessionId: projectless.id });
  await send(projectless.id);
  assert.equal(f.workspaces.harnessPreference(one).lastHarnessId, "fake");
  assert.equal(f.workspaces.harnessPreference(two).lastHarnessId, "fake");
  // A Thread newly unassigned to projectless must not write to its stale sidebar project.
  const unassigned = f.host.add("native-unassigned-projectless", f.root);
  unassigned.modelProvider = "openai";
  unassigned.projectId = "one";
  f.workspaces.updateNativeProjectMember(unassigned.id, "one");
  unassigned.projectId = null;
  unassigned.workspaceKind = "projectless";
  await f.call("session/list", { sessionId: unassigned.id });
  assert.equal(f.workspaces.ownerOf(unassigned.id)?.workspaceId, one);
  await send(unassigned.id);
  assert.equal(f.workspaces.harnessPreference(one).lastHarnessId, "fake");
  assert.equal(f.workspaces.harnessPreference(two).lastHarnessId, "fake");
});

it("matches native project defaults by directory with single-root priority and path normalization", async (t) => {
  const f = setup(t);
  const extraRoot = join(f.root, "extra");
  const sharedRoot = join(f.root, "SharedDir");
  mkdirSync(extraRoot);
  mkdirSync(sharedRoot);
  const multi = { id: "multi", name: "Multi", rootPaths: [extraRoot, `${sharedRoot}/`] };
  const single = { id: "single", name: "Single", rootPaths: [sharedRoot] };
  const multiId = nativeProjectWorkspaceId(multi.id);
  const singleId = nativeProjectWorkspaceId(single.id);
  f.workspaces.syncNativeProjects([multi, single], new Map(), {}, projectRoots([multi, single]));
  await f.call("workspace/defaultHarness", {
    request: { workspaceId: multiId, selection: { mode: "manual", harnessId: "codex" } },
  });
  await f.call("workspace/defaultHarness", {
    request: { workspaceId: singleId, selection: { mode: "manual", harnessId: "fake" } },
  });
  const readProvider = async (sessionId: string) =>
    (
      await f.call<{ values: { modelSelection: { next: { provider: string } } } }>(
        "session/projections",
        { request: { sessionId } },
      )
    ).values.modelSelection.next.provider;
  // Multi-root project appears first, yet a dedicated single-root project owns the shared folder.
  const { sessionId: byShared } = await f.call<{ sessionId: string }>("session/create", {
    request: { cwd: sharedRoot },
  });
  assert.equal(await readProvider(byShared), "fake");
  // Case and trailing-slash variants still resolve to the owning native project.
  const { sessionId: byVariant } = await f.call<{ sessionId: string }>("session/create", {
    request: { cwd: `${sharedRoot.toUpperCase()}/` },
  });
  assert.equal(await readProvider(byVariant), "fake");
  assert.equal(
    f.workspaces.byPath(`${extraRoot.toUpperCase().replaceAll("/", "\\")}\\`)?.workspaceId,
    multiId,
  );
  // Even when a caller omits precomputed roots, byPath preserves single-root priority.
  f.workspaces.syncNativeProjects([multi, single], new Map(), {}, new Map());
  assert.equal(f.workspaces.byPath(`${sharedRoot.toLowerCase()}/`)?.workspaceId, singleId);
  // Exact lookup used by workspace creation keeps distinct-case paths separate on case-sensitive disks.
  assert.equal(f.workspaces.byExactPath(sharedRoot)?.workspaceId, singleId);
  assert.equal(f.workspaces.byExactPath(sharedRoot.toLowerCase()), undefined);
});

it("applies a local Web project's Harness default to drafts opened by directory", async (t) => {
  const f = setup(t);
  const webRoot = join(f.root, "web-project");
  mkdirSync(webRoot);
  const { workspace } = f.workspaces.create(webRoot);
  await f.call("workspace/defaultHarness", {
    request: {
      workspaceId: workspace.workspaceId,
      selection: { mode: "manual", harnessId: "fake" },
    },
  });
  const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
    request: { cwd: webRoot },
  });
  const { values } = await f.call<{
    values: { modelSelection: { next: { provider: string; model: string } } };
  }>("session/projections", { request: { sessionId } });
  assert.deepEqual(values.modelSelection.next, { provider: "fake", model: "native" });
});

it("rejects invalid project rules and does not remember a rejected submission", async (t) => {
  const f = setup(t);
  const project = { id: "one", name: "One", rootPaths: [f.root] };
  const workspaceId = nativeProjectWorkspaceId(project.id);
  f.workspaces.syncNativeProjects([project], new Map(), {}, projectRoots([project]));
  for (const selection of [
    { mode: "manual" },
    { mode: "manual", harnessId: "missing" },
    { mode: "last", harnessId: "fake" },
    { mode: "unknown" },
  ]) {
    const result = await f.rpc.dispatch("workspace/defaultHarness", {
      args: { request: { workspaceId, selection } },
    });
    assert.equal(result.ok, false);
  }
  await f.call("workspace/defaultHarness", {
    request: { workspaceId, selection: { mode: "last" } },
  });
  const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
    request: { workspaceId },
  });
  const request = f.host.request.bind(f.host);
  f.host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "turn/start") throw new Error("Submission rejected");
    return request<T>(method, params);
  };
  const result = await f.rpc.dispatch("session/prompt", {
    args: { request: { sessionId, content: [{ type: "text", text: "isolated rejection test" }] } },
  });
  assert.equal(result.ok, false);
  assert.equal(f.workspaces.harnessPreference(workspaceId).lastHarnessId, undefined);
});

it("cleans up harness preferences when local workspaces are deleted or native projects are removed", async (t) => {
  const f = setup(t);
  const workspaceRpc = new RpcRegistry();
  f.workspaces.register(workspaceRpc, new StreamRegistry());
  const dirA = join(f.root, "local-a");
  const dirB = join(f.root, "local-b");
  mkdirSync(dirA);
  mkdirSync(dirB);
  const wsA = f.workspaces.create(dirA).workspace.workspaceId;
  const wsB = f.workspaces.create(dirB).workspace.workspaceId;
  f.workspaces.setHarnessSelection(wsA, { mode: "manual", harnessId: "fake" });
  f.workspaces.rememberHarness(wsA, "fake");
  f.workspaces.setHarnessSelection(wsB, { mode: "last" });
  f.workspaces.rememberHarness(wsB, "codex");

  const deletedA = await workspaceRpc.dispatch("workspace/delete", {
    args: { request: { workspaceId: wsA } },
  });
  assert.equal(deletedA.ok, true);
  const afterLocalDelete = f.data.readJson<{
    harnessPreferences?: Record<string, unknown>;
  }>("workspaces.json", {});
  assert.equal(afterLocalDelete.harnessPreferences?.[wsA], undefined);
  assert.deepEqual(afterLocalDelete.harnessPreferences?.[wsB], {
    selection: { mode: "last" },
    lastHarnessId: "codex",
  });

  const one = { id: "one", name: "One", rootPaths: [f.root] };
  const two = { id: "two", name: "Two", rootPaths: [dirB] };
  const oneId = nativeProjectWorkspaceId("one");
  const twoId = nativeProjectWorkspaceId("two");
  f.workspaces.syncNativeProjects([one, two], new Map(), {}, projectRoots([one, two]));
  f.workspaces.setHarnessSelection(oneId, { mode: "manual", harnessId: "fake" });
  f.workspaces.setHarnessSelection(twoId, { mode: "last" });
  f.workspaces.rememberHarness(twoId, "fake");

  f.workspaces.syncNativeProjects([one], new Map(), {}, projectRoots([one]));
  const afterNativeRemove = f.data.readJson<{
    harnessPreferences?: Record<string, unknown>;
  }>("workspaces.json", {});
  assert.equal(afterNativeRemove.harnessPreferences?.[twoId], undefined);
  assert.deepEqual(afterNativeRemove.harnessPreferences?.[oneId], {
    selection: { mode: "manual", harnessId: "fake" },
  });
  assert.deepEqual(afterNativeRemove.harnessPreferences?.[wsB], {
    selection: { mode: "last" },
    lastHarnessId: "codex",
  });

  f.workspaces.syncNativeProjects([], new Map(), {}, new Map());
  const afterAllNativeRemoved = f.data.readJson<{
    harnessPreferences?: Record<string, unknown>;
  }>("workspaces.json", {});
  assert.equal(afterAllNativeRemoved.harnessPreferences?.[oneId], undefined);
  assert.deepEqual(afterAllNativeRemoved.harnessPreferences?.[wsB], {
    selection: { mode: "last" },
    lastHarnessId: "codex",
  });

  const reopenedLocal = new Workspaces(f.data, f.root);
  const localRpc = new RpcRegistry();
  reopenedLocal.register(localRpc, new StreamRegistry());
  const deletedB = await localRpc.dispatch("workspace/delete", {
    args: { request: { workspaceId: wsB } },
  });
  assert.equal(deletedB.ok, true);
  const afterLastDelete = f.data.readJson<{
    harnessPreferences?: Record<string, unknown>;
  }>("workspaces.json", {});
  assert.equal(afterLastDelete.harnessPreferences, undefined);
});

it("falls back to global default when persisted harness preferences are corrupted or use an unknown mode", (t) => {
  const f = setup(t);
  const projects = [
    { id: "future", name: "Future", rootPaths: [f.root] },
    { id: "broken-manual", name: "Broken Manual", rootPaths: [f.root] },
    { id: "non-object", name: "Non Object", rootPaths: [f.root] },
    { id: "bad-last", name: "Bad Last", rootPaths: [f.root] },
  ];
  const [futureId, brokenManualId, nonObjectId, badLastId] = projects.map((p) =>
    nativeProjectWorkspaceId(p.id),
  );
  f.data.writeJson("workspaces.json", {
    items: [],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    harnessPreferences: {
      [futureId]: { selection: { mode: "future-mode" }, lastHarnessId: "fake" },
      [brokenManualId]: { selection: { mode: "manual" } },
      [nonObjectId]: "corrupted",
      [badLastId]: { selection: { mode: "last" }, lastHarnessId: 123 },
    },
  });
  const reopened = new Workspaces(f.data, f.root);
  reopened.syncNativeProjects(projects, new Map(), {}, projectRoots(projects));
  assert.deepEqual(reopened.harnessPreference(futureId), { selection: { mode: "global" } });
  assert.deepEqual(reopened.harnessPreference(brokenManualId), { selection: { mode: "global" } });
  assert.deepEqual(reopened.harnessPreference(nonObjectId), { selection: { mode: "global" } });
  assert.deepEqual(reopened.harnessPreference(badLastId), { selection: { mode: "last" } });

  f.data.writeJson("workspaces.json", {
    items: [],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    harnessPreferences: "not-an-object",
  });
  const corruptedTop = new Workspaces(f.data, f.root);
  corruptedTop.syncNativeProjects(projects, new Map(), {}, projectRoots(projects));
  assert.deepEqual(corruptedTop.harnessPreference(futureId), { selection: { mode: "global" } });
  corruptedTop.setHarnessSelection(futureId, { mode: "last" });
  assert.deepEqual(corruptedTop.harnessPreference(futureId), { selection: { mode: "last" } });
  assert.deepEqual(
    f.data.readJson<{ harnessPreferences?: unknown }>("workspaces.json", {}).harnessPreferences,
    { [futureId]: { selection: { mode: "last" } } },
  );
});

for (const preferred of [undefined, "removed-mode", ":workspace"])
  it(`submits the displayed Codex permission on creation and Harness switch with preference ${preferred}`, async (t) => {
    const f = setup(t);
    if (preferred) await f.preferences.remember("codex", { permissionModeId: preferred });
    const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
      request: { cwd: f.root },
    });
    const expected = preferred === ":workspace" ? preferred : ":danger-full-access";
    assert.equal((await f.controls(sessionId)).permissions.currentValue, expected);
    for (const provider of ["fake", "codex"])
      await f.call("session/selectModel", {
        request: { sessionId, provider, model: provider === "codex" ? "gpt-5.4" : "native" },
      });
    assert.equal((await f.controls(sessionId)).permissions.currentValue, expected);
    await f.call("session/prompt", {
      request: { sessionId, content: [{ type: "text", text: "isolated Codex prompt" }] },
    });
    const start = f.host.requests.find(({ method }) => method === "thread/start");
    assert.ok(start);
    assert.equal(start.params.permissions, expected);
    assert.equal((await f.controls(sessionId)).permissions.currentValue, expected);
  });

it("keeps a temporarily unavailable Codex reviewer across Harness and Model changes", async (t) => {
  const f = setup(t);
  const preferred = ":codexhost-full-access-auto";
  await f.preferences.remember("codex", { permissionModeId: preferred });
  await f.sessions.catalog.inspect("codex", f.root);
  const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
    request: { cwd: f.root },
  });
  await f.call("session/selectModel", {
    request: { sessionId, provider: "fake", model: "native" },
  });
  for (const reasoningEffort of [undefined, "high"]) {
    await f.call("session/selectModel", {
      request: { sessionId, provider: "codex", model: "gpt-5.4", reasoningEffort },
    });
    assert.equal((await f.controls(sessionId)).permissions.currentValue, "");
    const saved = (await f.store.get()).values.newThread?.byHarness.codex;
    assert.equal(saved?.permissionModeId, preferred);
    assert.equal(saved?.model?.id, "gpt-5.4");
    assert.equal(saved?.thinkingOptionId, reasoningEffort);
  }
});

it("saves a draft Model with the latest Codex reviewer after a concurrent preference edit", async (t) => {
  const f = setup(t);
  await f.preferences.remember("codex", { permissionModeId: ":codexhost-full-access-auto" });
  await f.sessions.catalog.inspect("codex", f.root);
  const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
    request: { cwd: f.root },
  });
  const other = new WebHarnessPreferences(f.host, new EventHub(f.root));
  t.after(() => other.close());
  await other.remember("codex", { permissionModeId: ":codexhost-full-access-user" });
  await f.call("session/selectModel", {
    request: { sessionId, provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
  });
  assert.deepEqual((await f.store.get()).values.newThread?.byHarness.codex, {
    model: { id: "gpt-5.4" },
    thinkingOptionId: "high",
    permissionModeId: ":codexhost-full-access-user",
  });
});

it("publishes the updated cwd permission menu even when Codex preferences cannot be read", async (t) => {
  const f = setup(t, false);
  const baseline = await f.sessions.catalog.inspect("codex");
  assert.equal(baseline.status, "ready");
  const draft = {
    id: "draft",
    selection: { provider: "codex", model: "gpt-5.4" },
    permissionModeId: ":workspace",
  };
  const published: string[][] = [];
  const calibration = runDraftCwdCalibration({
    draft,
    provider: "codex",
    baseline,
    recalibrate: Promise.resolve({
      ...baseline,
      permissionModes: {
        modes: [{ id: ":workspace", label: "Workspace" }],
        defaultModeId: ":workspace",
      },
    }),
    savedPermissionModeId: draft.permissionModeId,
    isStillActive: () => true,
    readPreferredPermissionModeId: async () =>
      (await f.preferences.configuration("codex"))?.permissionModeId,
    publish: async (fresh) => {
      published.push(fresh.permissionModes?.modes.map(({ id }) => id) ?? []);
    },
  });
  await calibration.settle();
  assert.deepEqual(published, [[":workspace"]]);
  assert.equal(draft.permissionModeId, ":workspace");
});

it("keeps Codex permissions but still validates Thinking if cwd calibration cannot read preferences", async (t) => {
  const f = setup(t);
  await f.preferences.remember("codex", {
    permissionModeId: ":codexhost-full-access-user",
    model: { id: "gpt-5.4" },
    thinkingOptionId: "high",
  });
  const cwdReady = Promise.withResolvers<void>();
  const request = f.host.request.bind(f.host);
  f.host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === HARNESS_PREFERENCES_GET_METHOD) throw new Error("Preferences unavailable");
    if (method === "codexhost/harness/inspect" && params.harnessId === "codex" && params.cwd) {
      await cwdReady.promise;
      const fresh = await request<Extract<HarnessInspection, { status: "ready" }>>(method, params);
      fresh.capabilities.configuration.selectThinkingOption = false;
      return fresh as T;
    }
    return request<T>(method, params);
  };
  const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
    request: { cwd: f.root },
  });
  assert.equal((await f.controls(sessionId)).permissions.currentValue, "");
  await assert.rejects(f.preferences.get(true), /Preferences unavailable/);
  cwdReady.resolve();
  await f.call("session/prompt", {
    request: { sessionId, content: [{ type: "text", text: "hi" }] },
  });
  const start = f.host.requests.find(({ method }) => method === "thread/start");
  assert.ok(start);
  assert.equal(start.params.permissions, undefined);
  assert.equal(
    (start.params.config as { model_reasoning_effort?: string } | undefined)
      ?.model_reasoning_effort,
    undefined,
  );
});

for (const preferred of [undefined, "removed-mode", "danger-full-access"])
  it(`submits the displayed permission after switching Harness with preference ${preferred}`, async (t) => {
    const f = setup(t);
    if (preferred)
      await f.preferences.remember("fake", {
        model: { id: "native" },
        permissionModeId: preferred,
      });
    const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
      request: { cwd: f.root },
    });
    for (const provider of ["other", "fake"])
      await f.call("session/selectModel", { request: { sessionId, provider, model: "native" } });
    const expected = preferred === "danger-full-access" ? preferred : "workspace-write";
    assert.equal((await f.controls(sessionId)).permissions.currentValue, expected);
    assert.equal(
      (await f.store.get()).values.newThread?.byHarness.fake?.permissionModeId,
      expected,
    );
    await f.call("session/prompt", {
      request: { sessionId, content: [{ type: "text", text: "isolated fake prompt" }] },
    });
    const start = f.host.requests.find(({ method }) => method === "thread/start");
    assert.ok(start);
    assert.equal(decodeHarnessPluginRoute(start.params.model)?.permissionModeId, expected);
    assert.equal((await f.controls(sessionId)).permissions.currentValue, expected);
  });

it("follows Codex settings and keeps Adapter defaults when preference RPCs are unavailable", async (t) => {
  const f = setup(t, false);
  const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
    request: { cwd: f.root },
  });
  assert.equal((await f.controls(sessionId)).permissions.currentValue, "");
  for (const provider of ["other", "codex", "fake"]) {
    await f.call("session/selectModel", {
      request: { sessionId, provider, model: provider === "codex" ? "gpt-5.4" : "native" },
    });
    if (provider === "codex")
      assert.equal((await f.controls(sessionId)).permissions.currentValue, "");
  }
  await f.call("session/prompt", {
    request: { sessionId, content: [{ type: "text", text: "isolated fake prompt" }] },
  });
  const start = f.host.requests.find(({ method }) => method === "thread/start");
  assert.ok(start);
  assert.equal(decodeHarnessPluginRoute(start.params.model)?.permissionModeId, "workspace-write");
});

it("does not display the catalog default for a draft with no permission selection", async (t) => {
  const f = setup(t);
  await f.sessions.prepareDraft(
    { sessionId: "inherited", cwd: f.root },
    { selection: { provider: "fake", model: "native" } },
  );
  assert.equal((await f.controls("inherited")).permissions.currentValue, "");
  await f.call("session/prompt", {
    request: {
      sessionId: "inherited",
      content: [{ type: "text", text: "use native permissions" }],
    },
  });
  const start = f.host.requests.find(({ method }) => method === "thread/start");
  assert.ok(start);
  assert.equal(decodeHarnessPluginRoute(start.params.model)?.permissionModeId, undefined);
  assert.equal((await f.controls("inherited")).permissions.currentValue, "");
});

it("clears stale permission state when the Host no longer reports an effective mode", async (t) => {
  const f = setup(t);
  f.host.add("existing", f.root);
  f.host.modes.set("existing", "danger-full-access");
  assert.equal((await f.controls("existing")).permissions.currentValue, "danger-full-access");
  f.host.modes.delete("existing");
  const row = f.host.threads.get("existing");
  assert.ok(row);
  row.status = { type: "active" };
  await f.call("session/projections", { request: { sessionId: "existing" } });
  await setTimeout(0);
  assert.equal((await f.controls("existing")).permissions.currentValue, "");
});

it("preserves a real Harness mode whose native ID is default", async (t) => {
  const f = setup(t);
  f.host.inspection.permissionModes = {
    modes: [{ id: "default", label: "Native default" }],
    defaultModeId: "default",
  };
  f.host.add("existing", f.root);
  f.host.modes.set("existing", "default");
  assert.equal((await f.controls("existing")).permissions.currentValue, "default");
});

it("reads and updates unified workspace/settings (name, multi-root folders, default Harness) and forwards runtimeWorkspaceRoots", async (t) => {
  const f = setup(t);
  const folderA = join(f.root, "folder-a");
  const folderB = join(f.root, "folder-b");
  mkdirSync(folderA, { recursive: true });
  mkdirSync(folderB, { recursive: true });

  const created = f.workspaces.create(folderA);
  const readInitial = await f.call<{
    workspaceId: string;
    title: string;
    rootPaths: string[];
    selection: { mode: string };
  }>("workspace/settings", { request: { workspaceId: created.workspace.workspaceId } });
  assert.equal(readInitial.workspaceId, created.workspace.workspaceId);
  assert.deepEqual(readInitial.rootPaths, [folderA]);
  assert.deepEqual(readInitial.selection, { mode: "global" });

  // Update name, add secondary folder (with duplicate ignored), and set fixed default Harness.
  const updated = await f.call<{
    workspace: { workspaceId: string; title: string; path: string; rootPaths?: string[] };
    title: string;
    rootPaths: string[];
    selection: { mode: string; harnessId?: string };
  }>("workspace/settings", {
    request: {
      workspaceId: created.workspace.workspaceId,
      title: "Etch Workspace",
      rootPaths: [folderA, folderB, folderA],
      selection: { mode: "manual", harnessId: "codex" },
    },
  });
  assert.equal(updated.title, "Etch Workspace");
  assert.deepEqual(updated.rootPaths, [folderA, folderB]);
  assert.deepEqual(updated.workspace.rootPaths, [folderA, folderB]);
  assert.deepEqual(updated.selection, { mode: "manual", harnessId: "codex" });

  const rejected = await f.rpc.dispatch("workspace/settings", {
    args: {
      request: {
        workspaceId: created.workspace.workspaceId,
        title: "Not applied",
        rootPaths: [folderA, join(f.root, "missing")],
      },
    },
  });
  assert.equal(rejected.ok, false);
  assert.equal(f.workspaces.get(created.workspace.workspaceId)?.title, updated.title);

  // Persistence survives Workspaces reload.
  const reopened = new Workspaces(f.data, f.root);
  const reloaded = reopened.get(created.workspace.workspaceId);
  assert.ok(reloaded);
  assert.equal(reloaded.title, "Etch Workspace");
  assert.deepEqual(reloaded.rootPaths, [folderA, folderB]);
  assert.deepEqual(reopened.harnessPreference(created.workspace.workspaceId).selection, {
    mode: "manual",
    harnessId: "codex",
  });

  // Opening a session in the multi-root workspace forwards runtimeWorkspaceRoots on thread/start & turn/start.
  const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
    request: { workspaceId: created.workspace.workspaceId },
  });
  await f.call("session/prompt", {
    request: { sessionId, content: [{ type: "text", text: "check multi-root" }] },
  });
  const threadStart = f.host.requests.find(({ method }) => method === "thread/start");
  assert.ok(threadStart);
  assert.deepEqual(threadStart.params.runtimeWorkspaceRoots, [folderA, folderB]);
  const turnStart = f.host.requests.find(({ method }) => method === "turn/start");
  assert.ok(turnStart);
  assert.deepEqual(turnStart.params.runtimeWorkspaceRoots, [folderA, folderB]);

  // Reordering primary folder updates workspace.path and rootPaths order while keeping session membership & catalog scope.
  f.workspaces.syncReferencedSessions(
    [{ sessionId: "legacy-a", cwd: folderA }],
    new Map([["legacy-a", folderA]]),
  );
  assert.ok(f.workspaces.ownerOf("legacy-a")?.workspaceId === created.workspace.workspaceId);

  const reordered = await f.call<{
    workspace: { path: string; rootPaths?: string[]; sessionIds: string[] };
    rootPaths: string[];
  }>("workspace/settings", {
    request: {
      workspaceId: created.workspace.workspaceId,
      rootPaths: [folderB, folderA],
      expectedRootPaths: [folderA, folderB],
    },
  });
  assert.equal(reordered.workspace.path, folderB);
  assert.deepEqual(reordered.rootPaths, [folderB, folderA]);
  assert.equal(f.workspaces.ownerOf("legacy-a")?.workspaceId, created.workspace.workspaceId);

  // Sync after reorder must keep legacy-a attached to the multi-root workspace instead of creating a duplicate.
  f.workspaces.syncReferencedSessions(
    [{ sessionId: "legacy-a", cwd: folderA }],
    new Map([["legacy-a", folderA]]),
  );
  assert.equal(f.workspaces.list().length, 1);
  assert.equal(f.workspaces.ownerOf("legacy-a")?.workspaceId, created.workspace.workspaceId);

  // Catalog scope includes both roots so pagination covers primary and secondary folders.
  const scope = f.workspaces.catalogScope(created.workspace.workspaceId);
  assert.ok(scope && "cwd" in scope);
  assert.equal(scope.cwd, folderB);
  assert.deepEqual(scope.rootPaths, [folderB, folderA]);

  // Stale expectedRootPaths is rejected with workspace/conflict, while title-only saves leave roots untouched.
  const stale = await f.rpc.dispatch("workspace/settings", {
    args: {
      request: {
        workspaceId: created.workspace.workspaceId,
        rootPaths: [folderA, folderB],
        expectedRootPaths: [folderA, folderB],
      },
    },
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, "workspace/conflict");
  assert.deepEqual(f.workspaces.rootPathsOf(created.workspace.workspaceId), [folderB, folderA]);

  const titleOnly = await f.call<{ title: string; rootPaths: string[] }>("workspace/settings", {
    request: { workspaceId: created.workspace.workspaceId, title: "Renamed Safely" },
  });
  assert.equal(titleOnly.title, "Renamed Safely");
  assert.deepEqual(titleOnly.rootPaths, [folderB, folderA]);

  // Persistence failure during updateWorkspace rolls back in-memory mutations atomically.
  const origWriteJson = f.data.writeJson.bind(f.data);
  f.data.writeJson = () => {
    throw new Error("disk full");
  };
  try {
    const failedSave = await f.rpc.dispatch("workspace/settings", {
      args: {
        request: {
          workspaceId: created.workspace.workspaceId,
          title: "Should Roll Back",
          rootPaths: [folderA],
        },
      },
    });
    assert.equal(failedSave.ok, false);
    assert.equal(f.workspaces.get(created.workspace.workspaceId)?.title, "Renamed Safely");
    assert.deepEqual(f.workspaces.rootPathsOf(created.workspace.workspaceId), [folderB, folderA]);
  } finally {
    f.data.writeJson = origWriteJson;
  }

  // Enforces the 128 source folder limit matching Broker validation.
  const tooMany: string[] = [];
  for (let idx = 0; idx < 129; idx += 1) {
    const dir = join(f.root, `cap-${idx}`);
    mkdirSync(dir, { recursive: true });
    tooMany.push(dir);
  }
  const overLimit = await f.rpc.dispatch("workspace/settings", {
    args: { request: { workspaceId: created.workspace.workspaceId, rootPaths: tooMany } },
  });
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.error.code, "workspace/invalid-path");

  // Two editors start from the same root order; only one replacement may commit.
  const expected = f.workspaces.rootPathsOf(created.workspace.workspaceId);
  const saveRoots = (rootPaths: string[]) =>
    f.rpc.dispatch("workspace/settings", {
      args: {
        request: {
          workspaceId: created.workspace.workspaceId,
          expectedRootPaths: expected,
          rootPaths,
        },
      },
    });
  const results = await Promise.all([saveRoots([folderA]), saveRoots([folderB])]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(
    results.filter((result) => !result.ok && result.error.code === "workspace/conflict").length,
    1,
  );

  // Atomic multi-root workspace/create persists custom title and ordered rootPaths in one call.
  const folderC = join(f.root, "folder-c");
  const folderD = join(f.root, "folder-d");
  mkdirSync(folderC, { recursive: true });
  mkdirSync(folderD, { recursive: true });
  f.workspaces.register(f.rpc, new StreamRegistry());
  const singleOwner = await f.call<{ workspace: { workspaceId: string } }>("workspace/create", {
    request: { path: folderC },
  });
  const multiCreated = await f.call<{
    workspace: { workspaceId: string; title: string; path: string; rootPaths?: string[] };
    created: boolean;
  }>("workspace/create", {
    request: { path: folderC, title: "Multi Created", rootPaths: [folderC, folderD] },
  });
  assert.equal(multiCreated.created, true);
  assert.equal(multiCreated.workspace.title, "Multi Created");
  assert.equal(multiCreated.workspace.path, folderC);
  assert.deepEqual(multiCreated.workspace.rootPaths, [folderC, folderD]);
  const nested = await f.call<{ sessionId: string }>("session/create", {
    request: { workspaceId: multiCreated.workspace.workspaceId },
  });
  assert.equal(
    f.workspaces.ownerOf(nested.sessionId)?.workspaceId,
    multiCreated.workspace.workspaceId,
  );
  assert.notEqual(multiCreated.workspace.workspaceId, singleOwner.workspace.workspaceId);
  await f.call("session/prompt", {
    request: {
      sessionId: nested.sessionId,
      content: [{ type: "text", text: "use selected workspace" }],
    },
  });
  const scoped = f.host.requests.filter(({ method }) => method === "thread/start").at(-1);
  assert.deepEqual(scoped?.params.runtimeWorkspaceRoots, [folderC, folderD]);
});
