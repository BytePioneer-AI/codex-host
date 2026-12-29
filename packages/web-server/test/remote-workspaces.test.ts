import assert from "node:assert/strict";
import { it } from "node:test";
import { remoteHostDisplayName, remoteWorkspaceGroups } from "../src/remote-workspaces.ts";
import {
  RemoteSessions,
  remoteSessionId,
  type RemotePeerProvider,
} from "../src/remote-sessions.ts";
import { RemoteProjectDraft } from "../src/remote-project-draft.ts";
import {
  decodeHarnessPluginRoute,
  remoteSessionOperationSchema,
  type RemoteSessionOperation,
} from "@codexhost/shared-contracts";
import { Workspaces } from "../src/workspaces.ts";
import { DataDir } from "../src/store.ts";
import {
  EventHub,
  RpcError,
  RpcRegistry,
  StreamRegistry,
  type StreamHandler,
} from "../src/transport.ts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerHostStore } from "../src/peer-host-store.ts";
import { REMOTE_PEERS_METHODS, remotePeerHostId } from "@codexhost/shared-contracts";
import { remoteWorkspaceId } from "../src/remote-workspaces.ts";

it("starts a WSL project with its native defaults without requiring Harness discovery", async () => {
  const target = { hostId: "remote-wsl:Ubuntu-24.04", cwd: "/home/dev/project", epoch: "one" };
  const draft = new RemoteProjectDraft("workspace", "project", target, "WSL: Ubuntu");
  const call = async (op: RemoteSessionOperation): Promise<never> => {
    throw new Error(`Unexpected request: ${op.kind}`);
  };
  assert.deepEqual((await draft.catalog(call)).groups, []);
  assert.deepEqual(await draft.startOperation(call), { kind: "create", ...target });
  assert.equal(remoteHostDisplayName({ hostId: "remote-wsl:Ubuntu%2024.04" }), "WSL: Ubuntu 24.04");
  assert.equal(remoteHostDisplayName({ hostId: "remote-wsl:%E0%A4%A" }), "WSL: %E0%A4%A");
});

it("preserves default and explicitly selected native service tiers on the first remote turn", async () => {
  const target = { hostId: "host", cwd: "/project", epoch: "one" };
  const draft = new RemoteProjectDraft("workspace", "project", target, "Project");
  const call = async (op: RemoteSessionOperation) => {
    if (op.kind === "projectHarnesses") return [];
    assert.equal(op.kind, "inspectHarness");
    return {
      status: "ready",
      catalog: {
        defaultModel: { id: "native", serviceTier: "priority" },
        models: [
          {
            ref: { id: "native" },
            label: "Native",
            fastModel: { id: "native", serviceTier: "priority" },
            supportedThinkingOptionIds: ["low"],
          },
          {
            ref: { id: "native", serviceTier: "ultrafast" },
            label: "Ultrafast",
            supportedThinkingOptionIds: ["high"],
          },
        ],
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
      },
      capabilities: {
        configuration: {
          selectModel: true,
          selectThinkingOption: false,
          selectPermissionMode: false,
          permissionModeScope: "live",
        },
        history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
      },
    };
  };
  const start = { kind: "startSelected", ...target, model: "native", harnessId: "codex" };
  assert.deepEqual(await draft.startOperation(call), { ...start, serviceTier: "priority" });
  const row = (await draft.catalog(call)).groups[0]?.models[0];
  assert.ok(row?.ultrafastModel);
  await draft.select(
    { provider: "codex", model: row.ultrafastModel, reasoningEffort: "high" },
    call,
  );
  assert.deepEqual(await draft.startOperation(call), {
    ...start,
    serviceTier: "ultrafast",
    reasoningEffort: "high",
  });
});

it("tracks, clears, validates, and forwards roleSlug on remote project drafts", async () => {
  const target = { hostId: "remote-peer:peer-role", cwd: "/project", epoch: "one" };
  const draft = new RemoteProjectDraft("workspace", "project", target, "Peer");
  const catalogLoader = async () => ({
    default: { provider: "codex", model: "gpt-5.4", reasoningEffort: "medium" },
    groups: [
      {
        id: "codex",
        name: "Codex",
        models: [
          {
            id: "gpt-5.4",
            name: "GPT-5.4",
            reasoning: {
              efforts: [
                { id: "medium", name: "Medium" },
                { id: "high", name: "High" },
              ],
              defaultEffort: "medium",
            },
          },
        ],
      },
      {
        id: "pi",
        name: "Pi",
        models: [
          {
            id: "claude-sonnet",
            name: "Claude Sonnet",
            reasoning: {
              efforts: [{ id: "high", name: "High" }],
              defaultEffort: "high",
            },
          },
        ],
      },
    ],
    routableProviders: ["codex", "pi"],
    failures: [],
  });

  assert.equal(draft.summary().projections.values.draftRoleSlug, null);

  await draft.select(
    { provider: "pi", model: "custom-role-model", roleSlug: "reviewer" },
    catalogLoader,
  );
  assert.equal(draft.summary().projections.values.draftRoleSlug, "reviewer");
  const customStart = await draft.startOperation(catalogLoader);
  assert.equal(customStart.kind, "startSelected");
  assert.equal(customStart.harnessId, "pi");
  assert.equal(customStart.roleSlug, "reviewer");
  assert.equal(customStart.thinkingOptionId, null);
  assert.deepEqual(decodeHarnessPluginRoute(customStart.model), {
    harnessId: "pi",
    model: { id: "custom-role-model" },
  });

  // Changing model on the same Harness keeps the bound Role.
  await draft.select(
    { provider: "pi", model: "claude-sonnet", reasoningEffort: "high" },
    catalogLoader,
  );
  assert.equal(draft.summary().projections.values.draftRoleSlug, "reviewer");
  const updatedStart = await draft.startOperation(catalogLoader);
  assert.equal(updatedStart.kind, "startSelected");
  assert.equal(updatedStart.roleSlug, "reviewer");
  assert.equal("thinkingOptionId" in updatedStart, false);
  assert.deepEqual(decodeHarnessPluginRoute(updatedStart.model), {
    harnessId: "pi",
    model: { id: "claude-sonnet" },
    thinkingOptionId: "high",
  });

  await draft.select(
    {
      provider: "pi",
      model: "claude-sonnet",
      reasoningEffort: "legacy-high",
      roleSlug: "reviewer",
    },
    catalogLoader,
  );
  const legacyStart = await draft.startOperation(catalogLoader);
  assert.equal(legacyStart.kind, "startSelected");
  assert.equal(decodeHarnessPluginRoute(legacyStart.model)?.thinkingOptionId, "legacy-high");

  // Switching to a plain Harness without roleSlug clears the Role.
  await draft.select(
    { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
    catalogLoader,
  );
  assert.equal(draft.summary().projections.values.draftRoleSlug, null);
  assert.deepEqual(await draft.startOperation(catalogLoader), {
    kind: "startSelected",
    ...target,
    harnessId: "codex",
    model: "gpt-5.4",
    reasoningEffort: "high",
  });

  // Binding a Codex Role and explicitly clearing it with roleSlug: null.
  await draft.select({ provider: "codex", model: "gpt-5.4", roleSlug: "lead" }, catalogLoader);
  assert.equal(draft.summary().projections.values.draftRoleSlug, "lead");
  assert.deepEqual(await draft.startOperation(catalogLoader), {
    kind: "startSelected",
    ...target,
    harnessId: "codex",
    model: "gpt-5.4",
    roleSlug: "lead",
    thinkingOptionId: null,
  });
  await draft.select({ provider: "codex", model: "gpt-5.4", roleSlug: null }, catalogLoader);
  assert.equal(draft.summary().projections.values.draftRoleSlug, null);

  // Invalid slugs are rejected without mutating the draft.
  await assert.rejects(
    draft.select({ provider: "codex", model: "gpt-5.4", roleSlug: "Bad Slug" }, catalogLoader),
    (error: { code?: string }) => error.code === "session/role-invalid",
  );
});

it("qualifies identical peer projects and falls back to the peer ID for unnamed hosts", () => {
  const groups = remoteWorkspaceGroups(
    [
      {
        hostId: "remote-peer:one",
        online: true,
        color: "cyan" as const,
        projects: [{ id: "same", name: "same", path: "/same", threadIds: [] }],
      },
      {
        hostId: "remote-peer:two",
        online: true,
        projects: [{ id: "same", name: "same", path: "/same", threadIds: [] }],
      },
    ],
    [],
  );
  assert.deepEqual(
    groups.map((g) => g.remote?.displayName),
    ["one", "two"],
  );
  assert.deepEqual(
    groups.map((g) => g.remote?.color),
    ["cyan", undefined],
  );
  assert.notEqual(groups[0]?.workspaceId, groups[1]?.workspaceId);
});
it("separates identical remote project names and paths and keeps unmatched sessions visible", () => {
  const hosts = ["mac", "gateway"].map((name) => ({
    hostId: `remote-ssh-discovered:${name}`,
    displayName: name,
    online: name === "mac",
    projects: [{ id: "project", name: "playcodex", path: "/home/work", threadIds: [] }],
  }));
  const groups = remoteWorkspaceGroups(hosts, [
    {
      sessionId: "a",
      hostId: "remote-ssh-discovered:mac",
      threadId: "same",
      cwd: "/home/work/tree",
    },
    {
      sessionId: "b",
      hostId: "remote-ssh-discovered:gateway",
      threadId: "same",
      cwd: "/home/work",
    },
    { sessionId: "c", hostId: "remote-ssh-discovered:mac", threadId: "else", cwd: "/unregistered" },
  ]);
  assert.equal(new Set(groups.map((g) => g.workspaceId)).size, 3);
  assert.deepEqual(groups.flatMap((g) => g.sessionIds).sort(), ["a", "b", "c"]);
  assert.equal(groups.find((g) => g.sessionIds.includes("a"))?.remote?.displayName, "mac");
  assert.equal(groups.find((g) => g.sessionIds.includes("b"))?.remote?.state, "disconnected");
});
it("collects all remote pages into registered project groups, preserves offline rows and rejects local tools", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "remote-workspaces-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaces = new Workspaces(new DataDir(dir), dir);
  workspaces.create(dir);
  let online = true;
  const pages: number[] = [];
  const remote = new RemoteSessions(
    new EventHub("projects"),
    async (op) => {
      if (op.kind === "hosts")
        return [
          {
            hostId: "remote-ssh-discovered:mac",
            displayName: "mac",
            online,
            state: online ? "connected" : "disconnected",
            projects: [{ id: "p", name: "playcodex", path: "/remote/project", threadIds: [] }],
          },
        ];
      if (op.kind !== "list") throw new Error("read-only catalog test");
      const offset = Number(op.cursor ?? 0);
      pages.push(offset);
      return {
        data: Array.from({ length: 100 }, (_, i) => ({
          id: String(offset + i),
          cwd: "/remote/project",
          modelProvider: "openai",
          createdAt: 1,
          updatedAt: 2,
          status: { type: "idle" },
        })),
        nextCursor: offset === 200 ? null : String(offset + 100),
      };
    },
    workspaces,
  );
  t.after(() => remote.close());
  await remote.refresh();
  assert.deepEqual(pages, [0, 100, 200]);
  const group = workspaces.list().find((g) => g.remote);
  assert.ok(group);
  assert.equal(group.sessionIds.length, 300);
  assert.equal(workspaces.list()[0]?.workspaceId, group.workspaceId);
  assert.throws(() => workspaces.get(group.workspaceId), /local workspace/);
  online = false;
  await remote.refresh();
  assert.equal(workspaces.list().find((g) => g.remote)?.sessionIds.length, 300);
  assert.equal(workspaces.list().find((g) => g.remote)?.remote?.state, "disconnected");
});

it("creates on the registered owner, publishes the real ID, and retains the unlisted Thread only while loaded", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "remote-create-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaces = new Workspaces(new DataDir(dir), dir);
  const hostId = "remote-ssh-discovered:mac";
  // The project fits the Controller frame; the longer encoded Harness model does not.
  const project = {
    id: "center",
    name: "Center",
    path: "/remote/" + "界".repeat(5150),
    threadIds: [],
  };
  const longModel = "x".repeat(500);
  const host = {
    hostId,
    online: true,
    epoch: "one",
    projects: [{ ...project, id: "alias", name: "Alias" }, project],
  };
  const thread = {
    id: "real-id",
    cwd: project.path,
    createdAt: 1,
    updatedAt: 1,
    modelProvider: "openai",
    status: { type: "idle" },
  };
  const writes: unknown[] = [];
  const prompted = Promise.withResolvers<undefined>();
  const acknowledge = Promise.withResolvers<undefined>();
  let visibleInCatalog = false;
  const remote: RemoteSessions = new RemoteSessions(
    new EventHub("create"),
    async (op) => {
      if (op.kind === "hosts") return [host, { ...host, hostId: "remote-control:other" }];
      if (op.kind === "list")
        return {
          data: visibleInCatalog && op.hostId === hostId ? [{ ...thread, updatedAt: 2 }] : [],
          nextCursor: null,
          ...(op.includeLoaded ? { loaded: [thread.id], epoch: host.epoch } : {}),
        };
      if (op.kind === "projectHarnesses") return [{ id: "claude", name: "Claude Code" }];
      if (op.kind === "inspectHarness")
        return {
          status: "ready",
          catalog: {
            models: [
              { ref: { id: "standard" }, label: "Standard" },
              { ref: { id: longModel }, label: "Long" },
            ],
            thinkingOptions: [],
          },
          capabilities: {
            configuration: {
              selectModel: true,
              selectThinkingOption: false,
              selectPermissionMode: false,
              permissionModeScope: "live",
            },
            history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
          },
        };
      if (op.kind !== "startSelected" && op.kind !== "prompt")
        throw new Error("unexpected operation");
      writes.push(op);
      if (op.kind === "startSelected") {
        visibleInCatalog = true;
        await remote.refresh();
        visibleInCatalog = false;
      }
      if (op.kind === "prompt") {
        prompted.resolve(undefined);
        await acknowledge.promise;
      }
      return { thread };
    },
    workspaces,
  );
  t.after(() => remote.close());
  const rpc = new RpcRegistry();
  rpc.register("session/create", () => {
    throw new Error("unexpected local create");
  });
  remote.install(rpc, new StreamRegistry());
  await remote.refresh();
  const workspace = workspaces
    .list()
    .find((w) => w.remote?.hostId === hostId && w.title === project.name);
  assert.ok(workspace);
  const { workspaceId } = workspace;
  const create = (extra: Record<string, unknown> = {}) =>
    rpc.dispatch("session/create", { args: { request: { workspaceId, ...extra } } });
  const sessionId = remoteSessionId(hostId, thread.id);
  const opened = await create();
  assert.ok(opened.ok);
  const draftId = (opened.value as { sessionId: string }).sessionId;
  assert.notEqual(draftId, sessionId);
  const call = (method: string, request: Record<string, unknown>) =>
    rpc.dispatch(method, { args: { request: { sessionId: draftId, ...request } } });
  for (const method of [
    "session/list",
    "session/modelCatalog",
    "session/prompt",
    "session/selectModel",
    "session/projections",
  ])
    rpc.register(method, () => {
      throw new Error("local fallback");
    });
  assert.equal((await call("session/modelCatalog", {})).ok, true);
  assert.ok((await call("session/selectModel", { provider: "claude", model: longModel })).ok);
  const oversized = await call("session/prompt", { content: [{ type: "text", text: "ping" }] });
  assert.ok(!oversized.ok);
  assert.equal(oversized.error.code, "remote/too-large");
  assert.deepEqual(writes, []);
  assert.equal(
    (await call("session/selectModel", { provider: "claude", model: "standard" })).ok,
    true,
  );
  assert.equal(
    (await call("session/prompt", { content: [{ type: "text", text: " " }] })).ok,
    false,
  );
  assert.deepEqual(writes, []);
  assert.ok((await call("session/list", {})).ok);
  const withCursor = await call("session/list", { cursor: "next" });
  assert.ok(!withCursor.ok);
  assert.equal(withCursor.error.code, "session/list-invalid");
  assert.equal(
    (await call("session/prompt", { content: [{ type: "text", text: "界".repeat(5100) }] })).ok,
    false,
  );
  assert.deepEqual(writes, []);
  const prompt = { content: [{ type: "text", text: "ping" }], requestId: "first" };
  const sending = Promise.all([call("session/prompt", prompt), call("session/prompt", prompt)]);
  await prompted.promise;
  const duplicate = call("session/prompt", { ...prompt, sessionId });
  try {
    const second = await call("session/prompt", { ...prompt, sessionId, requestId: "second" });
    assert.ok(!second.ok);
    assert.equal(second.error.code, "session/busy");
  } finally {
    acknowledge.resolve(undefined);
  }
  assert.ok((await duplicate).ok);
  const sent = await sending;
  for (const reply of sent) assert.ok(reply.ok, JSON.stringify(reply));
  const direct = await call("session/list", {});
  assert.ok(direct.ok);
  assert.equal((direct.value as { items: { updatedAt: number }[] }).items[0]?.updatedAt, 2000);
  assert.deepEqual(
    (direct.value as { items: { sessionId: string }[] }).items.map((row) => row.sessionId),
    [sessionId],
  );
  assert.equal((await call("session/list", { cursor: "next" })).ok, false);
  const members = () =>
    workspaces
      .list()
      .filter((w) => w.sessionIds.includes(sessionId))
      .map((w) => w.workspaceId);
  assert.deepEqual(members(), [workspaceId]);
  await remote.refresh();
  assert.deepEqual(members(), [workspaceId]);
  assert.equal((await create({ cwd: "/unregistered" })).ok, false);
  assert.equal((await create({ workspaceId: "remote-workspace:unknown" })).ok, false);
  host.online = false;
  assert.equal((await create()).ok, false);
  assert.equal(writes.length, 2);
  assert.match(JSON.stringify(writes[0]), /codexhost\/plugin-v1@/);
  assert.deepEqual(writes[1], {
    kind: "prompt",
    hostId,
    threadId: thread.id,
    epoch: "one",
    text: "ping",
    requestId: "first",
  });
  host.online = true;
  host.epoch = "two";
  await remote.refresh();
  assert.deepEqual(members(), []);
  const reopened = new Workspaces(new DataDir(dir), dir);
  const rediscovered = new RemoteSessions(
    new EventHub("restart"),
    async (op) => {
      if (op.kind === "hosts") return [host];
      if (op.kind === "list") return { data: [thread], nextCursor: null };
      throw new Error("unexpected operation");
    },
    reopened,
  );
  t.after(() => rediscovered.close());
  await rediscovered.refresh();
  assert.deepEqual(
    reopened
      .list()
      .filter((w) => w.sessionIds.includes(sessionId))
      .map((w) => w.workspaceId),
    [workspaceId],
  );
});

it("persists mixed local and multi-remote displayOrder across reloads, offline reconnects, new items, and explicit removals", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mixed-workspace-order-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const localDir1 = join(root, "local-1");
  const localDir2 = join(root, "local-2");
  const localDir3 = join(root, "local-3");
  mkdirSync(localDir1);
  mkdirSync(localDir2);
  mkdirSync(localDir3);

  const data = new DataDir(root);
  const workspaces = new Workspaces(data, root);
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  const attachFollower = (registry: StreamRegistry, target: unknown[]) => {
    let handler: StreamHandler | undefined;
    const orig = registry.register.bind(registry);
    registry.register = (endpoint, fn) => {
      if (endpoint === "workspace/follow") handler = fn;
      orig(endpoint, fn);
    };
    return () => {
      assert.ok(handler, "workspace/follow handler should be registered");
      void handler(
        {},
        {
          id: "test-stream",
          closed: false,
          push: (frame) => target.push(frame),
          end: () => {},
          fail: () => {},
          onClose: () => {},
        },
      );
    };
  };

  const frames: unknown[] = [];
  const openFollower = attachFollower(streams, frames);
  workspaces.register(rpc, streams);
  openFollower();

  const local1 = workspaces.create(localDir1).workspace;
  const local2 = workspaces.create(localDir2).workspace;

  const hostA = "remote-peer:peer-a";
  const hostB = "remote-peer:peer-b";
  const hostC = "remote-peer:peer-c";
  const makeRemote = (hostId: string, projectId: string, title: string) => ({
    workspaceId: remoteWorkspaceId(hostId, projectId),
    path: `/${title}`,
    title,
    sessionIds: [],
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    remote: { hostId, displayName: hostId.slice("remote-peer:".length), state: "connected" },
  });

  const remA1 = makeRemote(hostA, "a1", "rem-a1");
  const remA2 = makeRemote(hostA, "a2", "rem-a2");
  const remA3 = makeRemote(hostA, "a3", "rem-a3");
  const remB1 = makeRemote(hostB, "b1", "rem-b1");
  const remC1 = makeRemote(hostC, "c1", "rem-c1");

  // Backward compatible default order before any manual reorder: remotes first, then locals.
  workspaces.setRemoteGroups([remA1, remB1]);
  assert.deepEqual(
    workspaces.list().map((w) => w.workspaceId),
    [remA1.workspaceId, remB1.workspaceId, local1.workspaceId, local2.workspaceId],
  );

  // Unknown workspaceId is rejected with workspace/not-found.
  const unknownReply = await rpc.dispatch("workspace/insertBefore", {
    args: {
      request: { workspaceId: "remote-workspace:missing", beforeWorkspaceId: local1.workspaceId },
    },
  });
  assert.equal(unknownReply.ok, false);
  assert.equal(unknownReply.error.code, "workspace/not-found");

  // Interleave local1 before remA1, then remB1 between local2 and remA1 -> [local1, remA1, local2, remB1] -> wait:
  // Start: [remA1, remB1, local1, local2]
  // Move local1 before remA1 => [local1, remA1, remB1, local2]
  const move1 = await rpc.dispatch("workspace/insertBefore", {
    args: { request: { workspaceId: local1.workspaceId, beforeWorkspaceId: remA1.workspaceId } },
  });
  assert.ok(move1.ok);
  assert.deepEqual((move1.value as { workspaceIds: string[] }).workspaceIds, [
    local1.workspaceId,
    remA1.workspaceId,
    remB1.workspaceId,
    local2.workspaceId,
  ]);

  // Move local2 before remB1 => [local1, remA1, local2, remB1]
  const move2 = await rpc.dispatch("workspace/insertBefore", {
    args: { request: { workspaceId: local2.workspaceId, beforeWorkspaceId: remB1.workspaceId } },
  });
  assert.ok(move2.ok);
  assert.deepEqual(
    workspaces.list().map((w) => w.workspaceId),
    [local1.workspaceId, remA1.workspaceId, local2.workspaceId, remB1.workspaceId],
  );

  // Move local2 before local1 => also updates local state.items relative order to [local2, local1].
  const move3 = await rpc.dispatch("workspace/insertBefore", {
    args: { request: { workspaceId: local2.workspaceId, beforeWorkspaceId: local1.workspaceId } },
  });
  assert.ok(move3.ok);
  assert.deepEqual(
    workspaces.list().map((w) => w.workspaceId),
    [local2.workspaceId, local1.workspaceId, remA1.workspaceId, remB1.workspaceId],
  );

  // Reopen from disk and verify pure local order and mixed order both persist.
  const reopened = new Workspaces(data, root);
  assert.deepEqual(
    reopened.list().map((w) => w.workspaceId),
    [local2.workspaceId, local1.workspaceId],
    "pure local order stays consistent with displayOrder",
  );
  reopened.setRemoteGroups([remA1, remB1]);
  assert.deepEqual(
    reopened.list().map((w) => w.workspaceId),
    [local2.workspaceId, local1.workspaceId, remA1.workspaceId, remB1.workspaceId],
  );

  // Move remB1 between local2 and local1 => [local2, remB1, local1, remA1]
  const rpc2 = new RpcRegistry();
  const streams2 = new StreamRegistry();
  const frames2: unknown[] = [];
  const openFollower2 = attachFollower(streams2, frames2);
  reopened.register(rpc2, streams2);
  openFollower2();

  const move4 = await rpc2.dispatch("workspace/insertBefore", {
    args: { request: { workspaceId: remB1.workspaceId, beforeWorkspaceId: local1.workspaceId } },
  });
  assert.ok(move4.ok);
  assert.deepEqual(
    reopened.list().map((w) => w.workspaceId),
    [local2.workspaceId, remB1.workspaceId, local1.workspaceId, remA1.workspaceId],
  );

  // Peer B goes temporarily offline: remB1 disappears from visible list, NOT from displayOrder.
  reopened.setRemoteGroups([remA1]);
  assert.deepEqual(
    reopened.list().map((w) => w.workspaceId),
    [local2.workspaceId, local1.workspaceId, remA1.workspaceId],
  );

  // Reorder while Peer B is offline: move remA1 before local1 -> remB1 keeps its slot before local1.
  const moveWhileOffline = await rpc2.dispatch("workspace/insertBefore", {
    args: { request: { workspaceId: remA1.workspaceId, beforeWorkspaceId: local1.workspaceId } },
  });
  assert.ok(moveWhileOffline.ok);
  assert.deepEqual(
    reopened.list().map((w) => w.workspaceId),
    [local2.workspaceId, remA1.workspaceId, local1.workspaceId],
  );

  // Peer B reconnects -> remB1 returns to its saved slot right after local2, and an order frame broadcasts.
  frames2.length = 0;
  reopened.setRemoteGroups([remA1, remB1]);
  assert.deepEqual(
    reopened.list().map((w) => w.workspaceId),
    [local2.workspaceId, remB1.workspaceId, remA1.workspaceId, local1.workspaceId],
  );
  const lastOrderFrame = [...frames2]
    .reverse()
    .find(
      (frame): frame is { type: "order"; workspaceIds: string[] } =>
        (frame as { type?: string }).type === "order",
    );
  assert.deepEqual(lastOrderFrame?.workspaceIds, [
    local2.workspaceId,
    remB1.workspaceId,
    remA1.workspaceId,
    local1.workspaceId,
  ]);

  // New remote workspaces on existing host A slot right after remA1 in relative order;
  // brand-new host C appends to the tail without displacing pinned local2.
  reopened.setRemoteGroups([remA1, remA2, remA3, remB1, remC1]);
  assert.deepEqual(
    reopened.list().map((w) => w.workspaceId),
    [
      local2.workspaceId,
      remB1.workspaceId,
      remA1.workspaceId,
      remA2.workspaceId,
      remA3.workspaceId,
      local1.workspaceId,
      remC1.workspaceId,
    ],
  );

  // Creating a new local workspace records it at the end of displayOrder, broadcasts the full
  // mixed order, and matches the order after reloading from disk.
  frames2.length = 0;
  const local3 = reopened.create(localDir3).workspace;
  const expectedAfterCreate = [
    local2.workspaceId,
    remB1.workspaceId,
    remA1.workspaceId,
    remA2.workspaceId,
    remA3.workspaceId,
    local1.workspaceId,
    local3.workspaceId,
    remC1.workspaceId,
  ];
  assert.deepEqual(
    reopened.list().map((w) => w.workspaceId),
    expectedAfterCreate,
  );
  const createOrderFrame = [...frames2]
    .reverse()
    .find(
      (frame): frame is { type: "order"; workspaceIds: string[] } =>
        (frame as { type?: string }).type === "order",
    );
  assert.deepEqual(createOrderFrame?.workspaceIds, expectedAfterCreate);
  const reopenedAfterCreate = new Workspaces(data, root);
  reopenedAfterCreate.setRemoteGroups([remA1, remA2, remA3, remB1, remC1]);
  assert.deepEqual(
    reopenedAfterCreate.list().map((w) => w.workspaceId),
    expectedAfterCreate,
  );

  // Deleting a local workspace removes it from persisted displayOrder.
  const delReply = await rpc2.dispatch("workspace/delete", {
    args: { request: { workspaceId: local1.workspaceId } },
  });
  assert.ok(delReply.ok);
  const savedAfterDelete = data.readJson<{ displayOrder?: string[] }>("workspaces.json", {});
  assert.equal(savedAfterDelete.displayOrder?.includes(local1.workspaceId), false);

  // Permanent peer removal cleans displayOrder for that host only.
  reopened.removeRemoteHostOrder(hostB);
  const savedAfterPeerRemove = data.readJson<{ displayOrder?: string[] }>("workspaces.json", {});
  assert.equal(savedAfterPeerRemove.displayOrder?.includes(remB1.workspaceId), false);
  assert.equal(savedAfterPeerRemove.displayOrder?.includes(remA1.workspaceId), true);
  assert.equal(savedAfterPeerRemove.displayOrder?.includes(local2.workspaceId), true);
});

it("PeerHostManager invokes onPeerRemoved only on permanent remove, not disable", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-remove-order-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const peerId = "peer-alpha";
  const hostId = remotePeerHostId(peerId);
  const store = new PeerHostStore(data);
  store.save([
    {
      peerId,
      name: "alpha",
      origin: "http://127.0.0.1:49999",
      token: "secret-token",
      enabled: true,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    },
  ]);

  const localDir = join(root, "local-dir");
  mkdirSync(localDir);
  const workspaces = new Workspaces(data, root);
  const rpc = new RpcRegistry();
  workspaces.register(rpc, new StreamRegistry());
  const local = workspaces.create(localDir).workspace;
  const rem = {
    workspaceId: remoteWorkspaceId(hostId, "p1"),
    path: "/p1",
    title: "p1",
    sessionIds: [],
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    remote: { hostId, displayName: "alpha", state: "connected" },
  };
  workspaces.setRemoteGroups([rem]);
  assert.ok(
    (
      await rpc.dispatch("workspace/insertBefore", {
        args: { request: { workspaceId: local.workspaceId, beforeWorkspaceId: rem.workspaceId } },
      })
    ).ok,
  );

  const manager = new PeerHostManager(store, async () => [], new EventHub("peers"), {
    allowLoopback: true,
  });
  t.after(() => manager.close());
  const removedHosts: string[] = [];
  manager.onPeerRemoved = (removedHostId) => {
    removedHosts.push(removedHostId);
    workspaces.removeRemoteHostOrder(removedHostId);
  };
  manager.register(rpc);

  const auth = { credential: "local", local: true, release() {} };
  // Disabling a peer preserves displayOrder entries.
  const disabled = await rpc.dispatch(
    REMOTE_PEERS_METHODS.update,
    { args: { request: { peerId, enabled: false } } },
    auth,
  );
  assert.ok(disabled.ok);
  assert.deepEqual(removedHosts, []);
  assert.equal(
    data
      .readJson<{ displayOrder?: string[] }>("workspaces.json", {})
      .displayOrder?.includes(rem.workspaceId),
    true,
  );

  // Removing a peer triggers onPeerRemoved and strips its entries from displayOrder.
  const removed = await rpc.dispatch(
    REMOTE_PEERS_METHODS.remove,
    { args: { request: { peerId } } },
    auth,
  );
  assert.ok(removed.ok);
  assert.deepEqual(removedHosts, [hostId]);
  assert.equal(
    data
      .readJson<{ displayOrder?: string[] }>("workspaces.json", {})
      .displayOrder?.includes(rem.workspaceId),
    false,
  );
});

it("starts a peer Thread without a project and lets the peer allocate its directory", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "remote-projectless-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaces = new Workspaces(new DataDir(dir), dir);
  const hostId = "remote-peer:studio";
  const host = {
    hostId,
    online: true,
    epoch: "one",
    // The allocated directory sits under this project; it must still stay ungrouped.
    projects: [{ id: "docs", name: "Docs", path: "/Users/me/Documents", threadIds: [] }],
  };
  const thread = {
    id: "scratch-thread",
    cwd: "/Users/me/Documents/Codex/2026-12-08/tidy-the-notes",
    createdAt: 1,
    updatedAt: 1,
    modelProvider: "openai",
    status: { type: "idle" },
  };
  let capabilities: { projectlessWorkspaces?: 1 } = {};
  const starts: RemoteSessionOperation[] = [];
  let allocationFails = true;
  const remote: RemoteSessions = new RemoteSessions(
    new EventHub("projectless"),
    async (op) => {
      if (op.kind === "hosts") return [host];
      if (op.kind === "list") return { data: [], nextCursor: null };
      if (op.kind === "projectHarnesses") return [];
      if (op.kind === "inspectHarness")
        return {
          status: "ready",
          catalog: { models: [{ ref: { id: "native" }, label: "Native" }], thinkingOptions: [] },
          capabilities: {
            configuration: {
              selectModel: true,
              selectThinkingOption: false,
              selectPermissionMode: false,
              permissionModeScope: "live",
            },
            history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
          },
        };
      if (op.kind === "startSelected") {
        starts.push(op);
        if (allocationFails) {
          allocationFails = false;
          throw new RpcError(
            "remote/request-failed",
            "Projectless workspace could not be allocated",
            {
              hostCode: -32081,
              threadNotCreated: true,
            },
          );
        }
        return { thread };
      }
      if (op.kind === "prompt") return {};
      throw new Error(`unexpected operation ${op.kind}`);
    },
    workspaces,
    {
      source: () => undefined,
      client: (id) =>
        id === hostId
          ? ({
              state: "connected",
              manifest: { capabilities },
            } as unknown as NonNullable<ReturnType<NonNullable<RemotePeerProvider["client"]>>>)
          : undefined,
    },
  );
  t.after(() => remote.close());
  const rpc = new RpcRegistry();
  for (const method of ["session/create", "session/prompt"])
    rpc.register(method, () => {
      throw new Error("local fallback");
    });
  remote.install(rpc, new StreamRegistry());
  await remote.refresh();
  const workspaceId = remoteWorkspaceId(hostId, null);
  const create = () => rpc.dispatch("session/create", { args: { request: { workspaceId } } });

  // A peer that predates projectless starts is refused instead of guessing a directory.
  const refused = await create();
  assert.ok(!refused.ok);
  assert.equal(refused.error.code, "remote/unsupported");

  capabilities = { projectlessWorkspaces: 1 };
  const opened = await create();
  assert.ok(opened.ok, JSON.stringify(opened));
  const draftId = (opened.value as { sessionId: string }).sessionId;
  const send = () =>
    rpc.dispatch("session/prompt", {
      args: {
        request: {
          sessionId: draftId,
          requestId: "first",
          content: [{ type: "text", text: "tidy the notes" }],
        },
      },
    });
  // A confirmed allocation failure created no Thread, so the same submission can retry.
  const failed = await send();
  assert.ok(!failed.ok);
  const sent = await send();
  assert.ok(sent.ok, JSON.stringify(sent));

  // The first send carries only the naming hint; no project path and no project assignment.
  assert.equal(starts.length, 2);
  const start = starts[1];
  assert.ok(start?.kind === "startSelected");
  assert.equal(start.cwd, undefined);
  assert.deepEqual(start.projectlessWorkspace, { prompt: "tidy the notes" });
  const sessionId = remoteSessionId(hostId, thread.id);
  assert.equal(workspaces.remoteProjectId(sessionId), null);
  const ungrouped = workspaces.list().find((w) => w.workspaceId === workspaceId);
  assert.ok(ungrouped?.sessionIds.includes(sessionId));

  // The contract rejects a start that names both a project and no project.
  assert.ok(
    !remoteSessionOperationSchema.safeParse({ ...start, cwd: "/Users/me/Documents" }).success,
  );
});

it("groups discovered peer Threads by registered project before cwd and preserves projectless choices", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "remote-discovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaces = new Workspaces(new DataDir(dir), dir);
  const hostId = "remote-peer:studio";
  const base = {
    cwd: "/docs/Codex/scratch",
    modelProvider: "external",
    createdAt: 1,
    updatedAt: 1,
    status: { type: "idle" },
  };
  const threads = [
    { ...base, id: "scratch-thread", workspaceKind: "projectless" },
    { ...base, id: "legacy", projectId: null },
    { ...base, id: "direct", cwd: "/worktrees/docs", projectId: "docs" },
    { ...base, id: "worktree", cwd: "/worktrees/topic", projectId: "src" },
    { ...base, id: "assigned", projectId: "src" },
    { ...base, id: "saved", projectId: "src" },
    { ...base, id: "repo-owner", cwd: "/home/user/worktrees/repo", projectId: "repo" },
    { ...base, id: "repo-inherit", cwd: "/home/user/worktrees/repo/" },
    {
      ...base,
      id: "repo-projectless",
      cwd: "/home/user/worktrees/repo",
      workspaceKind: "projectless",
    },
    { ...base, id: "repo-null-row", cwd: "/home/user/worktrees/repo", projectId: null },
    { ...base, id: "repo-saved-null", cwd: "/home/user/worktrees/repo" },
    { ...base, id: "repo-other-cwd", cwd: "/home/user/worktrees/other" },
    { ...base, id: "win-owner", cwd: "C:\\Work\\Repo", projectId: "win" },
    { ...base, id: "win-inherit", cwd: "c:/work/repo/" },
  ];
  workspaces.rememberRemoteProject(remoteSessionId(hostId, "saved"), null);
  workspaces.rememberRemoteProject(remoteSessionId(hostId, "repo-saved-null"), null);
  const host = {
    hostId,
    online: true,
    epoch: "one",
    projects: [
      { id: "docs", name: "Docs", path: "/docs", threadIds: [] },
      { id: "codex-project:src", name: "Source", path: "/src", threadIds: [] },
      { id: "repo", name: "Repo", path: "/home/user/projects/repo", threadIds: [] },
      { id: "win", name: "Win", path: "C:\\Projects\\Repo", threadIds: [] },
    ],
  };
  const remote = new RemoteSessions(
    new EventHub("discovery"),
    async (op) => {
      if (op.kind === "hosts") return [host];
      if (op.kind === "list") return { data: threads, nextCursor: null };
      throw new Error(`unexpected operation ${op.kind}`);
    },
    workspaces,
  );
  t.after(() => remote.close());
  await remote.refresh();
  const groupOf = (id: string) =>
    workspaces.list().find((w) => w.sessionIds.includes(remoteSessionId(hostId, id)))?.workspaceId;
  assert.equal(groupOf("scratch-thread"), remoteWorkspaceId(hostId, null));
  assert.equal(groupOf("saved"), remoteWorkspaceId(hostId, null));
  assert.equal(groupOf("legacy"), remoteWorkspaceId(hostId, "docs"));
  assert.equal(groupOf("direct"), remoteWorkspaceId(hostId, "docs"));
  assert.equal(groupOf("worktree"), remoteWorkspaceId(hostId, "codex-project:src"));
  assert.equal(groupOf("assigned"), remoteWorkspaceId(hostId, "codex-project:src"));
  assert.equal(groupOf("repo-owner"), remoteWorkspaceId(hostId, "repo"));
  assert.equal(groupOf("repo-inherit"), remoteWorkspaceId(hostId, "repo"));
  assert.equal(groupOf("repo-projectless"), remoteWorkspaceId(hostId, null));
  assert.equal(groupOf("repo-null-row"), remoteWorkspaceId(hostId, "repo"));
  assert.equal(groupOf("repo-saved-null"), remoteWorkspaceId(hostId, null));
  assert.equal(groupOf("repo-other-cwd"), remoteWorkspaceId(hostId, null));
  assert.equal(groupOf("win-owner"), remoteWorkspaceId(hostId, "win"));
  assert.equal(groupOf("win-inherit"), remoteWorkspaceId(hostId, "win"));
});

it("inherits assigned cwd only within the same host and skips ambiguous, stale, or empty cwd", () => {
  const host = (
    hostId: string,
    projects: Array<{ id: string; path: string; threadIds?: string[] }>,
  ) => ({
    hostId,
    online: true,
    projects: projects.map((p) => ({ name: p.id, threadIds: [], ...p })),
  });
  const workspaceOf = (groups: ReturnType<typeof remoteWorkspaceGroups>, sessionId: string) =>
    groups.find((g) => g.sessionIds.includes(sessionId))?.workspaceId;

  const inherited = remoteWorkspaceGroups(
    [host("remote-peer:one", [{ id: "p1", path: "/projects/one" }])],
    [
      {
        sessionId: "a",
        hostId: "remote-peer:one",
        threadId: "t1",
        cwd: "/worktrees/shared",
        projectId: "p1",
      },
      { sessionId: "b", hostId: "remote-peer:one", threadId: "t2", cwd: "/worktrees/shared/" },
    ],
  );
  assert.equal(workspaceOf(inherited, "b"), remoteWorkspaceId("remote-peer:one", "p1"));

  const member = remoteWorkspaceGroups(
    [host("remote-peer:one", [{ id: "p1", path: "/projects/one", threadIds: ["t1"] }])],
    [
      { sessionId: "a", hostId: "remote-peer:one", threadId: "t1", cwd: "/worktrees/member" },
      { sessionId: "b", hostId: "remote-peer:one", threadId: "t2", cwd: "/worktrees/member" },
    ],
  );
  assert.equal(workspaceOf(member, "b"), remoteWorkspaceId("remote-peer:one", "p1"));

  const ambiguous = remoteWorkspaceGroups(
    [
      host("remote-peer:one", [
        { id: "p1", path: "/projects/one" },
        { id: "p2", path: "/projects/two" },
      ]),
    ],
    [
      {
        sessionId: "a",
        hostId: "remote-peer:one",
        threadId: "t1",
        cwd: "/worktrees/shared",
        projectId: "p1",
      },
      {
        sessionId: "b",
        hostId: "remote-peer:one",
        threadId: "t2",
        cwd: "/worktrees/shared/",
        projectId: "p2",
      },
      { sessionId: "c", hostId: "remote-peer:one", threadId: "t3", cwd: "/worktrees/shared" },
    ],
  );
  assert.equal(workspaceOf(ambiguous, "c"), remoteWorkspaceId("remote-peer:one", null));

  const crossHost = remoteWorkspaceGroups(
    [
      host("remote-peer:one", [{ id: "p1", path: "/projects/one" }]),
      host("remote-peer:two", [{ id: "p1", path: "/projects/one" }]),
    ],
    [
      {
        sessionId: "a",
        hostId: "remote-peer:one",
        threadId: "t1",
        cwd: "/worktrees/shared",
        projectId: "p1",
      },
      { sessionId: "b", hostId: "remote-peer:two", threadId: "t2", cwd: "/worktrees/shared" },
    ],
  );
  assert.equal(workspaceOf(crossHost, "b"), remoteWorkspaceId("remote-peer:two", null));

  const explicitNull = remoteWorkspaceGroups(
    [host("remote-peer:one", [{ id: "p1", path: "/projects/one" }])],
    [
      {
        sessionId: "a",
        hostId: "remote-peer:one",
        threadId: "t1",
        cwd: "/worktrees/shared",
        projectId: "p1",
      },
      {
        sessionId: "b",
        hostId: "remote-peer:one",
        threadId: "t2",
        cwd: "/worktrees/shared",
        projectId: null,
      },
    ],
  );
  assert.equal(workspaceOf(explicitNull, "b"), remoteWorkspaceId("remote-peer:one", null));

  const stale = remoteWorkspaceGroups(
    [host("remote-peer:one", [{ id: "p1", path: "/projects/one" }])],
    [
      {
        sessionId: "a",
        hostId: "remote-peer:one",
        threadId: "t1",
        cwd: "/worktrees/shared",
        projectId: "p1",
      },
      {
        sessionId: "b",
        hostId: "remote-peer:one",
        threadId: "t2",
        cwd: "/worktrees/shared",
        projectId: "gone",
      },
    ],
  );
  assert.equal(workspaceOf(stale, "b"), remoteWorkspaceId("remote-peer:one", null));

  const empty = remoteWorkspaceGroups(
    [host("remote-peer:one", [{ id: "p1", path: "/projects/one" }])],
    [
      { sessionId: "a", hostId: "remote-peer:one", threadId: "t1", cwd: "", projectId: "p1" },
      { sessionId: "b", hostId: "remote-peer:one", threadId: "t2", cwd: "" },
    ],
  );
  assert.equal(workspaceOf(empty, "b"), remoteWorkspaceId("remote-peer:one", null));
});
