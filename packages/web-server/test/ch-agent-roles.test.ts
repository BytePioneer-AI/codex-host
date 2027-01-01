import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
  HARNESS_PREFERENCES_PATCH_METHOD,
  ROLES_CATALOG_METHOD,
  ROLES_CHANGED_EVENT,
  ROLES_DELETE_METHOD,
  ROLES_GET_METHOD,
  ROLES_LIKE_METHOD,
  ROLES_LIST_METHOD,
  ROLES_SAVE_METHOD,
  ROLES_SET_THREAD_METHOD,
  decodeHarnessPluginRoute,
  harnessModelRefKey,
  type AgentRole,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import { ChSessions } from "../src/ch-sessions.ts";
import * as threadRole from "../src/ch-thread-role.ts";
import { WebHarnessPreferences } from "../src/harness-preferences.ts";
import { RemoteSessions } from "../src/remote-sessions.ts";
import { WebRoles } from "../src/roles.ts";
import {
  applyPeerInspectedRole,
  applyPeerSnapshotRow,
  applyRemoteThreadRoleSnapshot,
  peerThreadRow,
  remoteSessionId,
} from "../src/remote-session-helpers.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChHost } from "./support/ch-host.ts";

const ROLE: AgentRole = {
  slug: "reviewer",
  name: "Reviewer",
  avatar: "builtin:reviewer-otter",
  accentColor: "sage",
  description: "Reviews diffs",
  harnessId: "fake",
  model: "role-model",
  thinkingOptionId: "high",
  instructions: "Review carefully.",
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const SNAPSHOT: ThreadRoleSnapshot = {
  slug: ROLE.slug,
  name: ROLE.name,
  avatar: ROLE.avatar,
  accentColor: ROLE.accentColor,
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ch-agent-roles-"));
  const host = new FakeChHost();
  const roles = new Map([
    [ROLE.slug, ROLE],
    ["legacy", { ...ROLE, slug: "legacy", model: "native", thinkingOptionId: "old-high" }],
    ["fast-reviewer", { ...ROLE, slug: "fast-reviewer", model: "role-model~fast" }],
  ]);
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (
      method === "codexhost/harness/selection/normalize" &&
      params.thinkingOptionId === "old-high"
    )
      return { model: params.model, thinkingOptionId: "high" } as T;
    if (method === ROLES_GET_METHOD) {
      host.requests.push({ method, params });
      return { role: roles.get(String(params.slug)) ?? null } as T;
    }
    const result = await request<T>(method, params);
    if (method === "thread/start" && params.roleSlug) {
      const thread = (result as { thread: { id: string } }).thread;
      // The Host copies the Role identity onto the Thread it creates.
      Object.assign(host.threads.get(thread.id) ?? {}, { roleSnapshot: SNAPSHOT });
      Object.assign(thread, { roleSnapshot: SNAPSHOT });
    }
    return result;
  };
  const events = new EventHub(root);
  const preferences = new WebHarnessPreferences(host, events);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    events,
    undefined,
    undefined,
    undefined,
    preferences,
  );
  t.after(async () => {
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  const endpoints = new Map<string, Parameters<StreamRegistry["register"]>[1]>();
  const registerStream = streams.register.bind(streams);
  streams.register = (name, handler) => {
    endpoints.set(name, handler);
    registerStream(name, handler);
  };
  sessions.register(rpc, streams);
  sessions.registerCommands(rpc);
  const call = async <T>(method: string, args: object): Promise<T> => {
    const result = await rpc.dispatch(method, { args });
    assert.ok(result.ok, result.ok ? undefined : `${result.error.code}: ${result.error.message}`);
    return result.value as T;
  };
  const projections = async (sessionId: string) =>
    (await call<{ values: Record<string, unknown> }>("session/projections", { sessionId })).values;
  return { root, host, sessions, rpc, endpoints, events, call, projections };
}

it("starts a Role draft from the Role's Harness and Model and sends roleSlug with the explicit route", async (t) => {
  const f = fixture(t);
  const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
    cwd: f.root,
    roleSlug: ROLE.slug,
  });
  const draft = await f.projections(sessionId);
  assert.equal(draft.draftRoleSlug, ROLE.slug);
  assert.deepEqual((draft.modelSelection as { next: unknown }).next, {
    provider: "fake",
    model: "role-model",
    reasoningEffort: "high",
  });
  await f.call("session/prompt", {
    sessionId,
    requestId: "send-1",
    content: [{ type: "text", text: "review this" }],
    mode: "queue",
  });
  const start = f.host.requests.find(({ method }) => method === "thread/start");
  assert.equal(start?.params.roleSlug, ROLE.slug);
  assert.deepEqual(decodeHarnessPluginRoute(start?.params.model), {
    harnessId: "fake",
    model: { id: "role-model" },
    thinkingOptionId: "high",
    permissionModeId: "ask",
  });
  const list = await f.call<{
    items: Array<{ sessionId: string; projections: { values: Record<string, unknown> } }>;
  }>("session/list", {});
  const created = list.items.find((item) => item.sessionId.startsWith("canonical-"));
  assert.deepEqual(created?.projections.values.roleSnapshot, SNAPSHOT);
});

it("normalizes a historical Role Thinking ID before filtering the draft against its Model", async (t) => {
  const f = fixture(t);
  Object.assign(f.host.inspection.catalog, {
    models: [
      { ref: { id: "native" }, label: "Native Model", supportedThinkingOptionIds: ["high"] },
    ],
    thinkingOptions: [{ id: "high", label: "High" }],
  });
  Object.assign(f.host.inspection.capabilities.configuration, { selectThinkingOption: true });
  const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
    cwd: f.root,
    roleSlug: "legacy",
  });
  const draft = await f.projections(sessionId);
  assert.deepEqual((draft.modelSelection as { next: unknown }).next, {
    provider: "fake",
    model: "native",
    reasoningEffort: "high",
  });
});

it("keeps unresolved Role Thinking on rebind and permission changes until the owner confirms it", async (t) => {
  const f = fixture(t);
  Object.assign(f.host.inspection.catalog, {
    models: [{ ref: { id: "native" }, label: "Native", supportedThinkingOptionIds: ["low"] }],
    thinkingOptions: [{ id: "low", label: "Low" }],
    defaultThinkingOptionId: "low",
  });
  Object.assign(f.host.inspection.capabilities.configuration, { selectThinkingOption: true });
  const { sessionId } = await f.call<{ sessionId: string }>("session/create", { cwd: f.root });
  await f.call("session/selectModel", {
    sessionId,
    provider: "fake",
    model: "native",
    reasoningEffort: "unresolved",
    roleSlug: "legacy",
  });
  await f.call("commands/execute", { agentId: sessionId, line: "/permission auto" });
  assert.deepEqual(((await f.projections(sessionId)).modelSelection as { next: unknown }).next, {
    provider: "fake",
    model: "native",
    reasoningEffort: "unresolved",
  });
});

it("converts ~fast Role models into selection keys and serviceTier routes", async (t) => {
  const f = fixture(t);
  const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
    cwd: f.root,
    roleSlug: "fast-reviewer",
  });
  const draft = await f.projections(sessionId);
  assert.deepEqual((draft.modelSelection as { next: unknown }).next, {
    provider: "fake",
    model: harnessModelRefKey({ id: "role-model", serviceTier: "priority" }),
    reasoningEffort: "high",
  });
  await f.call("session/prompt", {
    sessionId,
    requestId: "send-fast",
    content: [{ type: "text", text: "review fast" }],
    mode: "queue",
  });
  const start = f.host.requests.find(({ method }) => method === "thread/start");
  assert.deepEqual(decodeHarnessPluginRoute(start?.params.model), {
    harnessId: "fake",
    model: { id: "role-model", serviceTier: "priority" },
    thinkingOptionId: "high",
    permissionModeId: "ask",
  });
});

it("sets, keeps, and clears a draft Role through selectModel, and rejects unknown or invalid Roles", async (t) => {
  const f = fixture(t);
  const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
    cwd: f.root,
    roleSlug: ROLE.slug,
  });
  await f.call("session/selectModel", {
    sessionId,
    provider: "fake",
    model: "native",
    roleSlug: null,
  });
  assert.equal((await f.projections(sessionId)).draftRoleSlug, null);
  await f.call("session/selectModel", {
    sessionId,
    provider: "fake",
    model: "native",
    roleSlug: ROLE.slug,
  });
  assert.equal((await f.projections(sessionId)).draftRoleSlug, ROLE.slug);
  // Keeping the Harness keeps the Role; a reused blank candidate with another Role is not adopted.
  await f.call("session/selectModel", { sessionId, provider: "fake", model: "native" });
  assert.equal((await f.projections(sessionId)).draftRoleSlug, ROLE.slug);
  const reuse = await f.rpc.dispatch("session/create", {
    args: { cwd: f.root, sessionId, matchProjectDefault: true },
  });
  assert.equal(reuse.ok ? undefined : reuse.error.code, "session/writer-held");

  const missing = await f.rpc.dispatch("session/create", {
    args: { cwd: f.root, roleSlug: "missing" },
  });
  assert.equal(missing.ok ? undefined : missing.error.code, "session/role-not-found");
  const invalid = await f.rpc.dispatch("session/create", {
    args: { cwd: f.root, roleSlug: "Not A Slug" },
  });
  assert.equal(invalid.ok ? undefined : invalid.error.code, "session/role-invalid");
});

it("keeps /permission updates on Role drafts isolated from global Harness defaults", async (t) => {
  const f = fixture(t);
  const roleDraft = await f.call<{ sessionId: string }>("session/create", {
    cwd: f.root,
    roleSlug: ROLE.slug,
  });
  await f.call("commands/execute", {
    agentId: roleDraft.sessionId,
    line: "/permission auto",
  });
  assert.deepEqual((await f.projections(roleDraft.sessionId)).permissions, {
    currentValue: "auto",
  });
  assert.equal(
    f.host.requests.some(({ method }) => method === HARNESS_PREFERENCES_PATCH_METHOD),
    false,
  );

  // Normal drafts still persist new-session defaults through /permission.
  const plainDraft = await f.call<{ sessionId: string }>("session/create", {
    cwd: f.root,
  });
  await f.call("commands/execute", {
    agentId: plainDraft.sessionId,
    line: "/permission auto",
  });
  assert.equal(
    f.host.requests.some(({ method }) => method === HARNESS_PREFERENCES_PATCH_METHOD),
    true,
  );
});

it("projects valid Thread Role snapshots into session summaries", async (t) => {
  const f = fixture(t);
  Object.assign(f.host.add("role-thread", f.root), { roleSnapshot: SNAPSHOT });
  Object.assign(f.host.add("broken-role", f.root), { roleSnapshot: { slug: "Bad" } });
  f.host.add("plain", f.root);
  const list = await f.call<{
    items: Array<{ sessionId: string; projections: { values: Record<string, unknown> } }>;
  }>("session/list", {});
  const values = (id: string) =>
    list.items.find((item) => item.sessionId === id)?.projections.values;
  assert.deepEqual(values("role-thread")?.roleSnapshot, SNAPSHOT);
  assert.equal(values("broken-role")?.roleSnapshot, null);
  assert.equal(values("plain")?.roleSnapshot, null);
  assert.deepEqual((await f.projections("role-thread")).roleSnapshot, SNAPSHOT);
});

it("validates Role RPCs before forwarding and announces saved changes", async () => {
  const forwarded: Array<{ method: string; params: Record<string, unknown> }> = [];
  const emitted: string[] = [];
  const rpc = new RpcRegistry();
  new WebRoles(
    {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        forwarded.push({ method, params });
        return { role: { ...ROLE, ...params, updatedAt: ROLE.updatedAt } } as T;
      },
    },
    { emit: (event: string) => void emitted.push(event) },
  ).register(rpc);
  const { updatedAt: _updatedAt, ...input } = ROLE;
  const saved = await rpc.dispatch(ROLES_SAVE_METHOD, { args: input });
  assert.ok(saved.ok);
  assert.deepEqual(forwarded, [{ method: ROLES_SAVE_METHOD, params: input }]);
  assert.deepEqual(emitted, ["codexhost/roles/changed"]);
  const invalid = await rpc.dispatch(ROLES_SAVE_METHOD, { args: { ...input, slug: "Bad Slug" } });
  assert.equal(invalid.ok ? undefined : invalid.error.code, "roles/invalid");
  assert.equal(forwarded.length, 1);

  const catalogRpc = new RpcRegistry();
  const catalogForwarded: Array<{ method: string; params: Record<string, unknown> }> = [];
  new WebRoles(
    {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        catalogForwarded.push({ method, params });
        if (method === ROLES_LIKE_METHOD) {
          return { slug: "reviewer", likes: 3, myLikes: 1, maxLikes: 5 } as T;
        }
        return {
          roles: [
            {
              slug: "reviewer",
              name: { en: "Code Reviewer", "zh-CN": "代码审查员" },
              description: { en: "Static review.", "zh-CN": "静态代码审查。" },
              avatar: "builtin:reviewer-otter",
              accentColor: "sage",
              recommendedHarnessId: "codex",
              author: "codexhost",
              official: true,
              instructions: "# Review",
              updatedAt: ROLE.updatedAt,
            },
          ],
          fetchedAt: ROLE.updatedAt,
          likes: { reviewer: 2 },
          myLikes: {},
        } as T;
      },
    },
    { emit: () => undefined },
  ).register(catalogRpc);
  const catalogResult = await catalogRpc.dispatch(ROLES_CATALOG_METHOD, {
    args: { refresh: true },
  });
  assert.ok(catalogResult.ok);
  const likeResult = await catalogRpc.dispatch(ROLES_LIKE_METHOD, {
    args: { slug: "reviewer" },
  });
  assert.ok(likeResult.ok);
  assert.deepEqual(catalogForwarded, [
    { method: ROLES_CATALOG_METHOD, params: { refresh: true } },
    { method: ROLES_LIKE_METHOD, params: { slug: "reviewer" } },
  ]);
});

it("relays Host realtime roles-changed and hello events to EventHub and unsubscribes on close", async () => {
  const listeners = new Set<
    (event: {
      type: string;
      cursor?: { epoch: string; sequence: number };
      version?: 1;
      reset?: boolean;
    }) => void
  >();
  let unsubscribed = false;
  const emitted: string[] = [];
  const rpc = new RpcRegistry();
  const roles = new WebRoles(
    {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        if (method === ROLES_DELETE_METHOD) {
          // Simulate Host realtime pushing roles-changed during the delete RPC.
          for (const listener of listeners) {
            listener({
              type: "roles-changed",
              cursor: { epoch: "00000000-0000-4000-8000-000000000001", sequence: 3 },
            });
          }
          return { deleted: true } as T;
        }
        return { role: { ...ROLE, ...params, updatedAt: ROLE.updatedAt } } as T;
      },
      realtime: {
        subscribe(listener) {
          listeners.add(listener as never);
          return () => {
            unsubscribed = true;
            listeners.delete(listener as never);
          };
        },
      },
    },
    { emit: (event: string) => void emitted.push(event) },
  );
  roles.register(rpc);

  for (const listener of listeners) {
    listener({
      type: "roles-changed",
      cursor: { epoch: "00000000-0000-4000-8000-000000000001", sequence: 1 },
    });
    listener({
      type: "hello",
      version: 1,
      cursor: { epoch: "00000000-0000-4000-8000-000000000001", sequence: 2 },
      reset: true,
    });
  }
  assert.deepEqual(emitted, [ROLES_CHANGED_EVENT, ROLES_CHANGED_EVENT]);

  // Write RPC deduplicates when realtime already pushed during the request.
  const del = await rpc.dispatch(ROLES_DELETE_METHOD, { args: { slug: ROLE.slug } });
  assert.ok(del.ok);
  assert.deepEqual(emitted, [ROLES_CHANGED_EVENT, ROLES_CHANGED_EVENT, ROLES_CHANGED_EVENT]);

  roles.close();
  assert.equal(unsubscribed, true);
  assert.equal(listeners.size, 0);
});

it("projects confirmed Role modelSelection on the initial follow snapshot even while Harness inspect is slow", async (t) => {
  const f = fixture(t);
  const originalRequest = f.host.request.bind(f.host);
  f.host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const result = await originalRequest<T>(method, params);
    if (method === "codexhost/thread/inspect") {
      return {
        ...result,
        effectiveModel: { id: "role-model" },
        effectiveThinkingOptionId: "high",
      } as T;
    }
    return result;
  };

  const { sessionId } = await f.call<{ sessionId: string }>("session/create", {
    cwd: f.root,
    roleSlug: ROLE.slug,
  });
  const boundPromise = new Promise<string>((resolve) => {
    const originalEmit = f.events.emit.bind(f.events);
    f.events.emit = (event, ...args) => {
      if (event === "codexhost/session-bound" && args[0] === sessionId) {
        resolve(String(args[1]));
      }
      originalEmit(event, ...args);
    };
  });

  // Block Harness discovery for the new thread's cwd before submitting the first turn.
  const inspectGate = Promise.withResolvers<never>();
  const originalInspect = f.sessions.catalog.inspect.bind(f.sessions.catalog);
  f.sessions.catalog.inspect = (harnessId, cwd, refresh) => {
    if (harnessId === "fake" && cwd === f.root) return inspectGate.promise;
    return originalInspect(harnessId, cwd, refresh);
  };

  await f.call("session/prompt", {
    sessionId,
    requestId: "send-role-first-turn",
    content: [{ type: "text", text: "hello role" }],
    mode: "queue",
  });
  const threadId = await boundPromise;

  const frames: Array<Record<string, unknown>> = [];
  const cleanups: Array<() => void> = [];
  const sink = {
    id: "follow-role",
    closed: false,
    push: (frame: unknown) => frames.push(structuredClone(frame) as Record<string, unknown>),
    onClose: (cleanup: () => void) => cleanups.push(cleanup),
    end: () => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
    fail: (code: string, message: string) => assert.fail(`${code}: ${message}`),
  };
  t.after(() => sink.end());
  const follow = f.endpoints.get("session/follow");
  assert.ok(follow);
  await follow({ request: { address: { sessionId: threadId } } }, sink);

  const snapshot = frames[0] as { projections?: { values?: Record<string, unknown> } } | undefined;
  const expected = { provider: "fake", model: "role-model", reasoningEffort: "high" };
  assert.deepEqual(snapshot?.projections?.values?.modelSelection, {
    lastUsed: expected,
    next: expected,
  });
  assert.deepEqual(snapshot?.projections?.values?.roleSnapshot, SNAPSHOT);
});

it("marks draftSelectionExplicit only for Role drafts or explicit selectModel choices", async (t) => {
  const f = fixture(t);
  const clean = await f.call<{ sessionId: string }>("session/create", { cwd: f.root });
  assert.equal((await f.projections(clean.sessionId)).draftSelectionExplicit, false);

  await f.call("session/selectModel", {
    sessionId: clean.sessionId,
    provider: "fake",
    model: "native",
  });
  assert.equal((await f.projections(clean.sessionId)).draftSelectionExplicit, true);

  const roleDraft = await f.call<{ sessionId: string }>("session/create", {
    cwd: f.root,
    roleSlug: ROLE.slug,
  });
  assert.equal((await f.projections(roleDraft.sessionId)).draftSelectionExplicit, true);
});

it("forwards codexhost/roles/list to a remote peer by hostId and degrades gracefully when unsupported or offline", async () => {
  const HOST_ID = "remote-peer:peer-roles";
  const LEGACY_HOST_ID = "remote-peer:peer-legacy";
  const localCalls: string[] = [];
  const peerCalls: Array<{ hostId: string; method: string; params: Record<string, unknown> }> = [];
  let peerOnline = true;
  const REMOTE_ROLE: AgentRole = {
    ...ROLE,
    slug: "remote-architect",
    name: "Remote Architect",
    harnessId: "claude-code",
  };

  const rpc = new RpcRegistry();
  const roles = new WebRoles(
    {
      request: async <T>(method: string) => {
        localCalls.push(method);
        return { roles: [ROLE] } as T;
      },
    },
    { emit: () => undefined },
    {
      peer(hostId) {
        if (hostId === HOST_ID) {
          return {
            hostId,
            online: peerOnline,
            host: {
              request: async <T>(method: string, params: Record<string, unknown>) => {
                peerCalls.push({ hostId, method, params });
                return { roles: [REMOTE_ROLE] } as T;
              },
            },
          };
        }
        if (hostId === LEGACY_HOST_ID) {
          return {
            hostId,
            online: true,
            host: {
              request: async () => {
                peerCalls.push({ hostId, method: ROLES_LIST_METHOD, params: {} });
                throw Object.assign(new Error("Method not found"), { code: -32601 });
              },
            },
          };
        }
        return undefined;
      },
    },
  );
  roles.register(rpc);

  // Remote peer roles list strips hostId, preserves locale, and never hits local host.
  const remoteRes = await rpc.dispatch(ROLES_LIST_METHOD, {
    args: { hostId: HOST_ID, locale: "zh-CN" },
  });
  assert.equal(remoteRes.ok, true, remoteRes.ok ? undefined : remoteRes.error.message);
  if (remoteRes.ok) {
    assert.deepEqual(remoteRes.value, { roles: [REMOTE_ROLE] });
  }
  assert.deepEqual(peerCalls[0], {
    hostId: HOST_ID,
    method: ROLES_LIST_METHOD,
    params: { locale: "zh-CN" },
  });
  assert.deepEqual(localCalls, []);

  // Legacy peer without codexhost/roles/list degrades gracefully to empty list.
  const legacyRes = await rpc.dispatch(ROLES_LIST_METHOD, {
    args: { hostId: LEGACY_HOST_ID },
  });
  assert.equal(legacyRes.ok, true, legacyRes.ok ? undefined : legacyRes.error.message);
  if (legacyRes.ok) {
    assert.deepEqual(legacyRes.value, { roles: [] });
  }

  // Offline peer rejects with remote/offline.
  peerOnline = false;
  const offlineRes = await rpc.dispatch(ROLES_LIST_METHOD, {
    args: { hostId: HOST_ID },
  });
  assert.equal(offlineRes.ok, false);
  if (!offlineRes.ok) assert.equal(offlineRes.error.code, "remote/offline");

  // Local call without hostId still hits local host.
  const localRes = await rpc.dispatch(ROLES_LIST_METHOD, { args: {} });
  assert.equal(localRes.ok, true);
  assert.deepEqual(localCalls, [ROLES_LIST_METHOD]);

  roles.close();
});

it("relays remote peer roles-changed events with hostId without triggering local-only refreshes", () => {
  const emitted: Array<{ event: string; payload: unknown }> = [];
  let peerListener: ((event: { hostId: string }) => void) | undefined;
  let unsubscribed = false;
  const roles = new WebRoles(
    {
      request: async () => ({ roles: [] }) as never,
    },
    {
      emit: (event: string, ...args: unknown[]) => {
        emitted.push({ event, payload: args[0] });
      },
    },
    {
      peer: () => undefined,
      subscribe(listener) {
        peerListener = listener;
        return () => {
          unsubscribed = true;
          peerListener = undefined;
        };
      },
    },
  );
  peerListener?.({ hostId: "remote-peer:home" });
  assert.deepEqual(emitted, [
    { event: ROLES_CHANGED_EVENT, payload: { hostId: "remote-peer:home" } },
  ]);
  roles.close();
  assert.equal(unsubscribed, true);
});

it("switches and clears a local thread's Role in place via codexhost/roles/setThread", async (t) => {
  const f = fixture(t);
  const thread = f.host.add("thr-switch-1", f.root);
  await f.sessions.refresh();
  const added: Array<{ sessionId: string; projections: { values: Record<string, unknown> } }> = [];
  const origEmit = f.events.emit.bind(f.events);
  f.events.emit = (event: string, ...args: unknown[]) => {
    if (event === "api-session/added") {
      added.push(
        args[0] as { sessionId: string; projections: { values: Record<string, unknown> } },
      );
    }
    return origEmit(event, ...args);
  };
  const baseRequest = f.host.request.bind(f.host);
  f.host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === ROLES_SET_THREAD_METHOD) {
      f.host.requests.push({ method, params });
      const snap = params.roleSlug === ROLE.slug ? SNAPSHOT : null;
      if (snap) Object.assign(thread, { roleSnapshot: snap });
      else delete (thread as { roleSnapshot?: unknown }).roleSnapshot;
      return { roleSnapshot: snap } as T;
    }
    return baseRequest<T>(method, params);
  };
  const webRoles = new WebRoles(f.host, f.events, undefined, undefined, {
    resolveLocalSessionId: (id) => f.sessions.resolveSessionId(id),
    onThreadRoleUpdated: (sessionId, roleSnapshot) =>
      f.sessions.applyThreadRoleSnapshot(sessionId, roleSnapshot),
  });
  webRoles.register(f.rpc);
  t.after(() => webRoles.close());

  // Assign Role on active local session.
  const assigned = await f.call<{ roleSnapshot: ThreadRoleSnapshot | null }>(
    ROLES_SET_THREAD_METHOD,
    { sessionId: thread.id, roleSlug: ROLE.slug },
  );
  assert.deepEqual(assigned, { roleSnapshot: SNAPSHOT });
  assert.deepEqual((await f.projections(thread.id)).roleSnapshot, SNAPSHOT);
  assert.deepEqual(added.at(-1)?.projections.values.roleSnapshot, SNAPSHOT);

  // Clear Role on active local session.
  const cleared = await f.call<{ roleSnapshot: ThreadRoleSnapshot | null }>(
    ROLES_SET_THREAD_METHOD,
    { sessionId: thread.id, roleSlug: null },
  );
  assert.deepEqual(cleared, { roleSnapshot: null });
  assert.equal((await f.projections(thread.id)).roleSnapshot, null);
  assert.equal(added.at(-1)?.projections.values.roleSnapshot, null);

  // Unbound draft sessions reject in-place setThread.
  const { sessionId: draftId } = await f.call<{ sessionId: string }>("session/create", {
    cwd: f.root,
  });
  const draftRes = await f.rpc.dispatch(ROLES_SET_THREAD_METHOD, {
    args: { sessionId: draftId, roleSlug: ROLE.slug },
  });
  assert.equal(draftRes.ok, false);
  if (!draftRes.ok) assert.equal(draftRes.error.code, "roles/invalid");
});

it("forwards codexhost/roles/setThread to remote peers and keeps cleared remote roles cleared", async () => {
  const HOST_ID = "remote-peer:peer-role-switch";
  const LEGACY_HOST_ID = "remote-peer:legacy-role-switch";
  const sessionId = remoteSessionId(HOST_ID, "peer-thr-1");
  const legacySessionId = remoteSessionId(LEGACY_HOST_ID, "peer-thr-old");
  const forwarded: Array<{ hostId: string; method: string; params: Record<string, unknown> }> = [];
  const synced: Array<{ sessionId: string; roleSnapshot: ThreadRoleSnapshot | null }> = [];
  const rpc = new RpcRegistry();
  const webRoles = new WebRoles(
    { request: async () => ({ roleSnapshot: null }) as never },
    { emit: () => undefined },
    {
      peer(hostId) {
        if (hostId === HOST_ID) {
          return {
            hostId,
            online: true,
            host: {
              async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
                forwarded.push({ hostId, method, params });
                return {
                  roleSnapshot: params.roleSlug === ROLE.slug ? SNAPSHOT : null,
                } as T;
              },
            },
          };
        }
        if (hostId === LEGACY_HOST_ID) {
          return {
            hostId,
            online: true,
            host: {
              async request(): Promise<never> {
                throw Object.assign(new Error("Unknown Role method"), { code: -32601 });
              },
            },
          };
        }
        return undefined;
      },
    },
    undefined,
    {
      onThreadRoleUpdated: (id, snap) => {
        synced.push({ sessionId: id, roleSnapshot: snap });
      },
    },
  );
  webRoles.register(rpc);

  const okRes = await rpc.dispatch(ROLES_SET_THREAD_METHOD, {
    args: { sessionId, roleSlug: ROLE.slug },
  });
  assert.equal(okRes.ok, true, okRes.ok ? undefined : okRes.error.message);
  assert.deepEqual(forwarded[0], {
    hostId: HOST_ID,
    method: ROLES_SET_THREAD_METHOD,
    params: { threadId: "peer-thr-1", roleSlug: ROLE.slug },
  });
  assert.deepEqual(synced[0], { sessionId, roleSnapshot: SNAPSHOT });

  // Unsupported remote peer surfaces a clear roles/unsupported error.
  const legacyRes = await rpc.dispatch(ROLES_SET_THREAD_METHOD, {
    args: { sessionId: legacySessionId, roleSlug: ROLE.slug },
  });
  assert.equal(legacyRes.ok, false);
  if (!legacyRes.ok) assert.equal(legacyRes.error.code, "roles/unsupported");

  // Remote role helper clears roleSnapshot and prevents stale catalog refreshes from resurrecting it.
  let detailRev = 1;
  const entry = {
    row: { id: "peer-thr-1", status: { type: "idle" as const }, turns: [], roleSnapshot: SNAPSHOT },
    peerRoleRevision: 1,
    peerInspectRevision: 0,
  };
  const entries = new Map([[sessionId, entry]]);
  const emitted: unknown[] = [];
  applyRemoteThreadRoleSnapshot(sessionId, null, {
    entries: entries as never,
    nextDetailRevision: () => ++detailRev,
    summary: (_id, cur) => ({ roleSnapshot: cur.row.roleSnapshot ?? null }),
    syncProjections: () => undefined,
    emitAdded: (s) => emitted.push(s),
  });
  assert.equal(entry.row.roleSnapshot, undefined);
  assert.equal((entry as { roleCleared?: boolean }).roleCleared, true);
  assert.deepEqual(emitted, [{ roleSnapshot: null }]);
  const staleRow = peerThreadRow(
    { id: "peer-thr-1", status: { type: "idle" }, turns: [], roleSnapshot: SNAPSHOT } as never,
    entry as never,
    1,
  );
  assert.equal(staleRow.roleSnapshot, undefined);

  webRoles.close();
});

it("bypasses RemoteSessions generic route so codexhost/roles/setThread reaches WebRoles, isolates summary errors, and clears stale inspected/peer roles", async (t) => {
  const HOST_ID = "remote-peer:peer-routed";
  const sessionId = remoteSessionId(HOST_ID, "peer-thr-9");
  const events = new EventHub("/tmp/roles-route");
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  const remoteSessions = new RemoteSessions(events);
  t.after(() => remoteSessions.close());
  // Install RemoteSessions BEFORE WebRoles, matching production main.ts order.
  remoteSessions.install(rpc, streams);

  const forwarded: Array<{ method: string; params: Record<string, unknown> }> = [];
  const webRoles = new WebRoles(
    { request: async () => ({ roleSnapshot: null }) as never },
    events,
    {
      peer(hostId) {
        if (hostId !== HOST_ID) return undefined;
        return {
          hostId,
          online: true,
          host: {
            async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
              forwarded.push({ method, params });
              return { roleSnapshot: params.roleSlug === ROLE.slug ? SNAPSHOT : null } as T;
            },
          },
        };
      },
    },
    undefined,
    {
      onThreadRoleUpdated: (id, snap) => remoteSessions.applyThreadRoleSnapshot(id, snap),
    },
  );
  webRoles.register(rpc);
  t.after(() => webRoles.close());

  const routed = await rpc.dispatch(ROLES_SET_THREAD_METHOD, {
    args: { sessionId, roleSlug: ROLE.slug },
  });
  assert.equal(routed.ok, true, routed.ok ? undefined : routed.error.message);
  assert.deepEqual(forwarded, [
    { method: ROLES_SET_THREAD_METHOD, params: { threadId: "peer-thr-9", roleSlug: ROLE.slug } },
  ]);

  // threadRole.syncInspected preserves legacy omitted field, and clears live/catalog state on explicit null.
  const roleSnapshots = new Map<string, ThreadRoleSnapshot>([["thr-local", SNAPSHOT]]);
  const rows = new Map<string, { id: string; roleSnapshot?: ThreadRoleSnapshot }>([
    ["thr-local", { id: "thr-local", roleSnapshot: SNAPSHOT }],
  ]);
  const projected: Array<{ key: string; value: unknown }> = [];
  const liveThread: { id: string; roleSnapshot?: ThreadRoleSnapshot } = {
    id: "thr-local",
    roleSnapshot: SNAPSHOT,
  };
  const lookup = {
    view: (id: string) =>
      id === "thr-local"
        ? {
            thread: liveThread as never,
            log: { setProjection: (key: string, value: unknown) => projected.push({ key, value }) },
          }
        : undefined,
  };
  threadRole.syncInspected("thr-local", {}, roleSnapshots, rows as never, lookup);
  assert.deepEqual(roleSnapshots.get("thr-local"), SNAPSHOT);
  assert.deepEqual(liveThread.roleSnapshot, SNAPSHOT);
  assert.deepEqual(projected, []);

  threadRole.syncInspected(
    "thr-local",
    { roleSnapshot: null },
    roleSnapshots,
    rows as never,
    lookup,
  );
  assert.equal(roleSnapshots.has("thr-local"), false);
  assert.equal(rows.get("thr-local")?.roleSnapshot, undefined);
  assert.equal(liveThread.roleSnapshot, undefined);
  assert.deepEqual(projected, [{ key: "roleSnapshot", value: null }]);

  // threadRole.emitSummary isolates summary() failure and invokes fallback refresh.
  let refreshCalled = 0;
  const applied = threadRole.apply("thr-local", SNAPSHOT, roleSnapshots, rows as never, {
    view: () => undefined,
  });
  await threadRole.emitSummary(
    applied.target,
    async () => {
      throw new Error("catalog name failed");
    },
    { emit: () => undefined },
    () => {
      refreshCalled += 1;
    },
  );
  assert.equal(refreshCalled, 1);
  assert.deepEqual(roleSnapshots.get("thr-local"), SNAPSHOT);

  // applyPeerSnapshotRow distinguishes explicit roleSnapshot: null from omitted legacy field.
  const peerEntry: {
    row: { id: string; status: { type: "idle" }; turns: []; roleSnapshot?: ThreadRoleSnapshot };
    roleCleared?: boolean;
    peerRoleRevision?: number;
    peerDetailRevision?: number;
  } = {
    row: { id: "peer-thr-9", status: { type: "idle" }, turns: [], roleSnapshot: SNAPSHOT },
    peerRoleRevision: 1,
    peerDetailRevision: 1,
  };
  applyPeerSnapshotRow(
    peerEntry as never,
    { id: "peer-thr-9", status: { type: "idle" }, turns: [] } as never,
    2,
  );
  assert.deepEqual(peerEntry.row.roleSnapshot, SNAPSHOT, "omitted field keeps confirmed role");
  applyPeerSnapshotRow(
    peerEntry as never,
    { id: "peer-thr-9", status: { type: "idle" }, turns: [], roleSnapshot: null } as never,
    3,
  );
  assert.equal(peerEntry.row.roleSnapshot, undefined, "explicit null clears confirmed role");
  assert.equal(peerEntry.roleCleared, true);

  // Stale in-flight snapshot read (started before role clear at rev 5) MUST NOT resurrect Role A.
  const stalePeerEntry: {
    row: { id: string; status: { type: "idle" }; turns: []; roleSnapshot?: ThreadRoleSnapshot };
    roleCleared?: boolean;
    peerRoleRevision?: number;
    peerDetailRevision?: number;
  } = {
    row: { id: "peer-thr-9", status: { type: "idle" }, turns: [] },
    roleCleared: true,
    peerRoleRevision: 6,
    peerDetailRevision: 6,
  };
  const viewProj: Array<{ key: string; value: unknown }> = [];
  const staleView = {
    thread: { id: "peer-thr-9", status: { type: "idle" }, turns: [], roleSnapshot: SNAPSHOT },
    log: { setProjection: (key: string, value: unknown) => viewProj.push({ key, value }) },
  };
  applyPeerSnapshotRow(
    stalePeerEntry as never,
    { id: "peer-thr-9", status: { type: "idle" }, turns: [], roleSnapshot: SNAPSHOT } as never,
    7,
    5,
    staleView as never,
  );
  assert.equal(stalePeerEntry.row.roleSnapshot, undefined);
  assert.equal(stalePeerEntry.roleCleared, true);
  assert.equal(stalePeerEntry.peerRoleRevision, 6);
  assert.equal(staleView.thread.roleSnapshot, undefined);
  assert.deepEqual(viewProj, [{ key: "roleSnapshot", value: null }]);

  // threadRole.syncViewRole clears cached roleSnapshots when ownerSnapshot confirms roleSnapshot: null.
  const viewRoleSnapshots = new Map<string, ThreadRoleSnapshot>([["thr-local", SNAPSHOT]]);
  const viewRows = new Map<string, { id: string; roleSnapshot?: ThreadRoleSnapshot }>([
    ["thr-local", { id: "thr-local", roleSnapshot: SNAPSHOT }],
  ]);
  const viewProjected: Array<{ key: string; value: unknown }> = [];
  const syncedView = {
    thread: { id: "thr-local" } as { id: string; roleSnapshot?: ThreadRoleSnapshot },
    ownerSnapshot: { thread: { roleSnapshot: null } },
    log: { setProjection: (key: string, value: unknown) => viewProjected.push({ key, value }) },
  };
  threadRole.syncViewRole("thr-local", syncedView as never, viewRoleSnapshots, viewRows as never, {
    view: (id) => (id === "thr-local" ? (syncedView as never) : undefined),
  });
  assert.equal(viewRoleSnapshots.has("thr-local"), false);
  assert.equal(viewRows.get("thr-local")?.roleSnapshot, undefined);
  assert.equal(threadRole.of(syncedView.thread as never, viewRoleSnapshots), null);
  assert.equal(viewProjected.at(-1)?.value, null);

  // In-flight local readView holding a stale `roleSnapshot: null` must NOT clear a role applied mid-read.
  const revBeforeRead = threadRole.revision("thr-local", viewRoleSnapshots);
  const appliedMidRead = threadRole.apply(
    "thr-local",
    SNAPSHOT,
    viewRoleSnapshots,
    viewRows as never,
    {
      view: (id) => (id === "thr-local" ? (syncedView as never) : undefined),
    },
  );
  if (appliedMidRead.updated) viewRows.set("thr-local", appliedMidRead.updated);
  syncedView.ownerSnapshot = { thread: { roleSnapshot: null } };
  delete syncedView.thread.roleSnapshot;
  threadRole.syncViewRole(
    "thr-local",
    syncedView as never,
    viewRoleSnapshots,
    viewRows as never,
    { view: (id) => (id === "thr-local" ? (syncedView as never) : undefined) },
    revBeforeRead,
  );
  assert.equal(viewRoleSnapshots.get("thr-local")?.slug, SNAPSHOT.slug);
  assert.equal(syncedView.thread.roleSnapshot?.slug, SNAPSHOT.slug);
  assert.equal((viewProjected.at(-1)?.value as ThreadRoleSnapshot | null)?.slug, SNAPSHOT.slug);

  // Remote inspect role revision guard uses the revision captured at inspect launch (after snapshot merge),
  // so a newer `null` clear returned by inspect is accepted even after the snapshot merge bumped peerRoleRevision.
  let detailRev = 10;
  const inspectedPeerEntry: {
    row: { id: string; roleSnapshot?: ThreadRoleSnapshot };
    roleCleared?: boolean;
    peerRoleRevision?: number;
    peerInspectRevision?: number;
  } = {
    row: { id: "remote-inspect-clear" },
    peerInspectRevision: 1,
    peerRoleRevision: 0,
  };
  const inspectViewProj: Array<{ key: string; value: unknown }> = [];
  const inspectView = {
    thread: { id: "remote-inspect-clear", roleSnapshot: SNAPSHOT } as {
      id: string;
      roleSnapshot?: ThreadRoleSnapshot;
    },
    log: { setProjection: (key: string, value: unknown) => inspectViewProj.push({ key, value }) },
  };
  // Snapshot merge bumps peerRoleRevision to 11 (role A).
  applyPeerSnapshotRow(
    inspectedPeerEntry as never,
    { id: "remote-inspect-clear", roleSnapshot: SNAPSHOT } as never,
    ++detailRev,
    10,
    inspectView as never,
  );
  const inspectStartRoleRev = inspectedPeerEntry.peerRoleRevision ?? 0;
  assert.equal(inspectStartRoleRev, 11);
  // Inspect runs after snapshot merge and observes remote clear (`null`) -> must clear role A!
  applyPeerInspectedRole(inspectedPeerEntry as never, null, () => ++detailRev, {
    startInspectRevision: 1,
    startRoleRevision: inspectStartRoleRev,
    view: inspectView as never,
  });
  assert.equal(inspectedPeerEntry.row.roleSnapshot, undefined);
  assert.equal(inspectedPeerEntry.roleCleared, true);
  assert.equal(inspectView.thread.roleSnapshot, undefined);
  assert.equal(inspectViewProj.at(-1)?.value, null);

  // Local inspection confirming a DIFFERENT role (A -> B) updates active view & projection immediately,
  // while an omitted field (`undefined`) still preserves the active view's role.
  const ROLE_B: ThreadRoleSnapshot = { ...SNAPSHOT, slug: "architect", name: "Architect" };
  const switchMap = new Map<string, ThreadRoleSnapshot>([["thr-switch", SNAPSHOT]]);
  const switchRows = new Map<string, { id: string; roleSnapshot?: ThreadRoleSnapshot }>([
    ["thr-switch", { id: "thr-switch", roleSnapshot: SNAPSHOT }],
  ]);
  const switchProj: Array<{ key: string; value: unknown }> = [];
  const switchView = {
    thread: { id: "thr-switch", roleSnapshot: SNAPSHOT } as {
      id: string;
      roleSnapshot?: ThreadRoleSnapshot;
    },
    log: { setProjection: (key: string, value: unknown) => switchProj.push({ key, value }) },
  };
  const revBeforeInspect = threadRole.revision("thr-switch", switchMap);
  threadRole.syncInspected(
    "thr-switch",
    { roleSnapshot: ROLE_B },
    switchMap,
    switchRows as never,
    { view: (id) => (id === "thr-switch" ? (switchView as never) : undefined) },
    revBeforeInspect,
  );
  assert.equal(switchMap.get("thr-switch")?.slug, ROLE_B.slug);
  assert.equal(switchRows.get("thr-switch")?.roleSnapshot?.slug, ROLE_B.slug);
  assert.equal(switchView.thread.roleSnapshot?.slug, ROLE_B.slug);
  assert.equal((switchProj.at(-1)?.value as ThreadRoleSnapshot | null)?.slug, ROLE_B.slug);
  threadRole.syncInspected(
    "thr-switch",
    { roleSnapshot: undefined },
    switchMap,
    switchRows as never,
    { view: (id) => (id === "thr-switch" ? (switchView as never) : undefined) },
    revBeforeInspect,
  );
  assert.equal(switchView.thread.roleSnapshot?.slug, ROLE_B.slug);

  // Catalog refresh merge preserves confirmed role clear/switch made while the catalog read was in flight.
  const catRows = new Map<string, { id: string; roleSnapshot?: ThreadRoleSnapshot }>([
    ["thr-clear", { id: "thr-clear", roleSnapshot: SNAPSHOT }],
    ["thr-move", { id: "thr-move", roleSnapshot: SNAPSHOT }],
  ]);
  const catRoleSync = threadRole.sync(() => [catRows as never, { view: () => undefined }]);
  const startRevs = catRoleSync.snap();
  // User confirms clear on thr-clear and switch to ROLE_B on thr-move while catalog refresh is in flight.
  catRoleSync.apply("thr-clear", null);
  catRoleSync.apply("thr-move", ROLE_B);
  // Stale catalog rows arrive with SNAPSHOT on both threads -> merge must restore clear and ROLE_B.
  const freshStaleRows = new Map<string, { id: string; roleSnapshot?: ThreadRoleSnapshot }>([
    ["thr-clear", { id: "thr-clear", roleSnapshot: SNAPSHOT }],
    ["thr-move", { id: "thr-move", roleSnapshot: SNAPSHOT }],
  ]);
  catRoleSync.merge(freshStaleRows as never, startRevs);
  assert.equal(freshStaleRows.get("thr-clear")?.roleSnapshot, undefined);
  assert.equal(catRoleSync.of(freshStaleRows.get("thr-clear") as never), null);
  assert.equal(freshStaleRows.get("thr-move")?.roleSnapshot?.slug, ROLE_B.slug);
});
