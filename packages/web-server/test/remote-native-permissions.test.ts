import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { HostClientUpdate } from "@codexhost/desktop-control";
import {
  harnessModelRefKey,
  officialCodexModelRef,
  type RemoteSessionOperation,
} from "@codexhost/shared-contracts";
import { PeerChHostClient, type PeerChTransport } from "../src/peer-ch-host-client.ts";
import { remoteWorkspaceId } from "../src/remote-workspaces.ts";
import { PeerThreadSource } from "../src/peer-thread-source.ts";
import {
  RemoteSessions,
  remoteSessionId,
  type RemotePeerProvider,
} from "../src/remote-sessions.ts";
import { EventHub, RpcRegistry, StreamRegistry, type StreamSink } from "../src/transport.ts";

const permissionModes = {
  modes: [
    { id: ":read-only", label: "Read-only" },
    { id: ":workspace", label: "Workspace write" },
  ],
  defaultModeId: ":workspace",
};
const settings = {
  effectiveModel: officialCodexModelRef("gpt-5.4", "priority"),
  effectiveThinkingOptionId: "high",
};
const catalog = {
  status: "ready",
  catalog: {
    models: [{ ref: { id: "gpt-5.4" }, label: "GPT-5.4" }],
    thinkingOptions: [],
  },
  capabilities: {
    configuration: {
      selectModel: false,
      selectThinkingOption: false,
      selectPermissionMode: true,
      permissionModeScope: "live",
    },
    history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
  },
  permissionModes,
};

function fixture(options: { inspection?: unknown; desktop?: boolean } = {}) {
  const hostId = options.desktop ? "remote-ssh:test" : "remote-peer:permissions";
  const epoch = randomUUID();
  const row = {
    id: "official-thread",
    cwd: "/remote/project",
    modelProvider: "openai",
    createdAt: 100,
    updatedAt: 200,
    status: { type: "idle" },
    turns: [],
  };
  const sessionId = remoteSessionId(hostId, row.id);
  const listeners = new Set<(event: HostClientUpdate) => void>();
  const writes: RemoteSessionOperation[] = [];
  let seq = 1;
  let permissionModeId: string | undefined = ":read-only";
  let partialSnapshot = false;
  let savedPermissionModeId = ":read-only";
  const preferenceSnapshot = () => ({
    scope: "external",
    revision: 1,
    values: {
      favorites: {},
      newThread: { byHarness: { codex: { permissionModeId: savedPermissionModeId } } },
    },
  });
  const ownership = { owner: "codex", locked: true };
  const native = { model: "gpt-5.4", reasoningEffort: "high" };
  const transport: PeerChTransport = {
    async post<T>(route: "rpc" | "snapshot" | "respond", body: object): Promise<T> {
      if (route === "snapshot") {
        return {
          cursor: { epoch, sequence: seq },
          thread: row,
          turnsPage: { data: [], nextCursor: null },
          configuration: partialSnapshot
            ? { native }
            : {
                ...settings,
                ...(permissionModeId ? { effectivePermissionModeId: permissionModeId } : {}),
              },
          interactions: [],
        } as T;
      }
      const { method, params } = body as { method: string; params: Record<string, unknown> };
      switch (method) {
        case "codexhost/thread/catalog/read":
          return {
            threads: [row],
            ownership: [{ threadId: row.id, owner: "codex" }],
            officialCursor: { live: null },
            archivedThreadIds: [],
          } as T;
        case "codexhost/thread/tree/read":
          return { parents: {} } as T;
        case "codexhost/thread/inspect":
          // As on the native Host, inspect identifies the Thread; snapshot confirms its settings.
          return ownership as T;
        case "codexhost/harness/plugins/list":
          return { plugins: [] } as T;
        case "codexhost/harness/preferences/get":
          return preferenceSnapshot() as T;
        case "codexhost/harness/preferences/patch": {
          const [change] = params.operations as Array<{
            configuration: { permissionModeId: string };
          }>;
          savedPermissionModeId = change!.configuration.permissionModeId;
          return preferenceSnapshot() as T;
        }
        case "codexhost/harness/inspect":
          assert.equal(params.harnessId, "codex");
          assert.ok(params.cwd === undefined || params.cwd === row.cwd);
          return (options.inspection ?? catalog) as T;
        default:
          throw new Error(`Unexpected Peer RPC ${method}`);
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      listener({ type: "connection", online: true });
      return () => listeners.delete(listener);
    },
    manifest: () => ({
      version: "1.0.0",
      platform: "darwin",
      hostname: "peer",
      epoch,
      projects: [],
    }),
  };
  const peers: RemotePeerProvider = { source: () => source };
  const invalidated: string[] = [];
  const source = new PeerThreadSource({
    hostId,
    host: new PeerChHostClient(transport),
    onCatalogChanged: () => {},
    onConnection: () => {},
    onThreadChanged: (id) => peers.onThreadChanged?.(hostId, id),
    onThreadConfigurationChanged: (id) => {
      invalidated.push(id);
      peers.onThreadConfigurationChanged?.(hostId, id);
    },
  });
  const events = new EventHub("remote-native-permissions");
  const remote = new RemoteSessions(
    events,
    async (op) => {
      switch (op.kind) {
        case "hosts":
          return [
            {
              hostId,
              online: true,
              epoch,
              displayName: "Remote",
              projects: [{ id: "fixture", name: "Project", path: row.cwd, threadIds: [] }],
            },
          ];
        case "startSelected":
          writes.push(op);
          return { thread: row };
        case "prompt":
          writes.push(op);
          return {};
        case "list":
          assert.equal(options.desktop, true);
          return { data: [row], nextCursor: null };
        case "read":
          assert.equal(options.desktop, true);
          return {
            epoch,
            result: { thread: row },
            configuration: ownership,
            inspection: catalog,
            nativeSettings: native,
            requests: [],
          };
        case "usage":
          return { threadId: row.id, usage: {} };
        case "configure":
          writes.push(op);
          assert.ok(op.permissionModeId);
          permissionModeId = op.permissionModeId;
          return { effectivePermissionModeId: permissionModeId };
        default:
          throw new Error(`Unexpected operation ${op.kind}`);
      }
    },
    undefined,
    options.desktop ? undefined : peers,
  );
  const rpc = new RpcRegistry();
  for (const name of [
    "commands/list",
    "commands/execute",
    "session/create",
    "session/projections",
    "session/prompt",
  ])
    rpc.register(name, () => assert.fail("Must not use the local command handler"));
  remote.install(rpc, new StreamRegistry());
  return {
    hostId,
    epoch,
    sessionId,
    threadId: row.id,
    remote,
    source,
    writes,
    invalidated,
    events,
    updateMode(mode: string | undefined, notify = false) {
      permissionModeId = mode;
      seq++;
      if (notify)
        for (const listener of listeners)
          listener({
            type: "changed",
            threadId: row.id,
            method: "thread/settings/updated",
            cursor: { epoch, sequence: seq },
          });
    },
    usePartialSnapshot() {
      partialSnapshot = true;
    },
    call: (name: string, request: Record<string, unknown> = {}) =>
      rpc.dispatch(name, { args: { request: { sessionId, ...request } } }),
    close() {
      remote.close();
      source.close();
    },
  };
}

it("restores a Peer's saved permission in a blank draft and uses changes on its first turn", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const call = async (method: string, request: Record<string, unknown>) => {
    const result = await f.call(method, request);
    assert.ok(result.ok, JSON.stringify(result));
    return result.value;
  };
  const create = async () =>
    (
      (await call("session/create", {
        sessionId: undefined,
        workspaceId: remoteWorkspaceId(f.hostId, "fixture"),
      })) as { sessionId: string }
    ).sessionId;
  const projections = async (sessionId: string) =>
    (
      (await call("session/projections", { sessionId })) as {
        values: { permissions: unknown; nativePermissions: unknown };
      }
    ).values;
  const sessionId = await create();
  const blank = await projections(sessionId);
  assert.deepEqual(blank.nativePermissions, {
    harnessId: "codex",
    catalog: permissionModes,
    selectable: true,
    scope: "live",
    locked: false,
  });
  assert.deepEqual(blank.permissions, { currentValue: ":read-only" });
  const invalid = await f.call("commands/execute", { sessionId, line: "/permission :unknown" });
  assert.ok(!invalid.ok);
  assert.equal(invalid.error.code, "session/permission-unavailable");

  await call("commands/execute", { sessionId, line: "/permission :workspace" });
  assert.deepEqual((await projections(sessionId)).permissions, { currentValue: ":workspace" });
  assert.deepEqual((await projections(await create())).permissions, { currentValue: ":workspace" });
  assert.deepEqual(f.writes, []);

  await call("session/prompt", { sessionId, content: [{ type: "text", text: "hello" }] });
  const [start, prompt] = f.writes;
  assert.equal(start?.kind, "startSelected");
  assert.equal(start.permissionModeId, ":workspace");
  assert.equal(prompt?.kind, "prompt");
});

it("projects and switches a Peer Codex permission without changing Model, Thinking or Fast", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const { log } = await f.remote.read(f.sessionId);
  assert.deepEqual(log.projections.nativePermissions, {
    harnessId: "codex",
    catalog: permissionModes,
    selectable: true,
    scope: "live",
    locked: false,
  });
  assert.deepEqual(log.projections.permissions, { currentValue: ":read-only" });
  const selection = {
    provider: "codex",
    model: harnessModelRefKey(settings.effectiveModel),
    reasoningEffort: "high",
  };
  const expectedModel = { lastUsed: selection, next: selection };
  assert.deepEqual(log.projections.modelSelection, expectedModel);
  const commands = await f.call("commands/list");
  assert.ok(commands.ok);
  assert.deepEqual(
    (commands.value as { name: string }[]).map(({ name }) => name),
    ["permission"],
  );
  const invalid = await f.call("commands/execute", { line: "/permission :not-in-peer-policy" });
  assert.ok(!invalid.ok);
  assert.equal(invalid.error.code, "session/permission-unavailable");

  f.usePartialSnapshot();
  const result = await f.call("commands/execute", { line: "/permission :workspace" });
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(f.writes, [
    {
      kind: "configure",
      hostId: f.hostId,
      threadId: f.threadId,
      epoch: f.epoch,
      permissionModeId: ":workspace",
    },
  ]);
  assert.deepEqual(log.projections.permissions, { currentValue: ":workspace" });
  assert.deepEqual(log.projections.modelSelection, expectedModel);
});

it("waits for a confirmed native mode before exposing the Peer permission command", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.updateMode(undefined);
  const { log } = await f.remote.read(f.sessionId);
  assert.equal(log.projections.nativePermissions, null);
  assert.deepEqual(await f.call("commands/list"), { ok: true, value: [] });
  const rejected = await f.call("commands/execute", { line: "/permission :workspace" });
  assert.ok(!rejected.ok);
  assert.equal(rejected.error.code, "session/permission-unavailable");
  assert.deepEqual(f.writes, []);

  const eventFrames: unknown[] = [];
  const sink: StreamSink = {
    id: "permission-command-observer",
    closed: false,
    push: (frame) => eventFrames.push(frame),
    end() {},
    fail() {},
    onClose() {},
  };
  f.events.handler({}, sink);
  f.updateMode(":custom-profile");
  await f.remote.read(f.sessionId, true);
  assert.ok(
    eventFrames.some((frame) => {
      const event = frame as { type?: string; event?: string; args?: unknown[] };
      return (
        event.type === "emit" &&
        event.event === "commands/change" &&
        event.args?.[0] === f.sessionId
      );
    }),
  );
  assert.deepEqual(log.projections.permissions, { currentValue: ":custom-profile" });
  assert.equal((log.projections.nativePermissions as { selectable: boolean }).selectable, true);
  const commands = await f.call("commands/list");
  assert.ok(commands.ok);
  assert.deepEqual(
    (commands.value as { name: string }[]).map(({ name }) => name),
    ["permission"],
  );
});

it("refreshes Peer Codex permissions from snapshots and from another client's native settings event", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const { log } = await f.remote.read(f.sessionId);
  f.updateMode(":workspace");
  await f.remote.read(f.sessionId, true);
  assert.deepEqual(log.projections.permissions, { currentValue: ":workspace" });

  const unfollow = f.source.follow(f.threadId);
  t.after(unfollow);
  f.updateMode(":read-only", true);
  assert.deepEqual(f.invalidated, [f.threadId]);
  const deadline = Date.now() + 2_000;
  while (
    (log.projections.permissions as { currentValue: string }).currentValue !== ":read-only" &&
    Date.now() < deadline
  )
    await sleep(20);
  assert.deepEqual(log.projections.permissions, { currentValue: ":read-only" });
});

for (const [label, options] of [
  ["a legacy Peer without a catalog", { inspection: { ...catalog, permissionModes: undefined } }],
  ["a Peer inspection that is not ready", { inspection: { status: "unavailable" } }],
  [
    "a Peer policy with no selectable profiles",
    {
      inspection: {
        ...catalog,
        permissionModes: undefined,
        capabilities: {
          ...catalog.capabilities,
          configuration: { ...catalog.capabilities.configuration, selectPermissionMode: false },
        },
      },
    },
  ],
  ["a Desktop SSH Thread without confirmed native permission support", { desktop: true }],
] as const) {
  it(`hides and rejects native permission selection for ${label}`, async (t) => {
    const f = fixture(options);
    t.after(() => f.close());
    const { log } = await f.remote.read(f.sessionId);
    assert.equal(log.projections.nativePermissions, null);
    assert.deepEqual(await f.call("commands/list"), { ok: true, value: [] });
    const result = await f.call("commands/execute", { line: "/permission :workspace" });
    assert.ok(!result.ok);
    assert.equal(result.error.code, "session/permission-unavailable");
    assert.deepEqual(f.writes, []);
  });
}
