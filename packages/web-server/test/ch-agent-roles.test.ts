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
  decodeHarnessPluginRoute,
  harnessModelRefKey,
  type AgentRole,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import { ChSessions } from "../src/ch-sessions.ts";
import { WebHarnessPreferences } from "../src/harness-preferences.ts";
import { WebRoles } from "../src/roles.ts";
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
