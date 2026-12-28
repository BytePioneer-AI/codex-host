import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  bindCodexHomeToRemoteCall,
  connectWebChHost,
  createChHostClient,
  createHostScopeChangeController,
  resolveDescriptorCodexHomeScope,
} from "../src/ch-host-client.ts";
import { DataDir } from "../src/store.ts";
import {
  EventHub,
  RpcError,
  RpcRegistry,
  StreamRegistry,
  type StreamSink,
} from "../src/transport.ts";
import { Workspaces, workspaceStateFile } from "../src/workspaces.ts";
import { FakeChChannel, startFakeChChannel } from "./support/ch-channel.ts";
import { FakeChHost, startFakeChDebugger } from "./support/ch-host.ts";
import { CODEX_ISOLATION_GET_METHOD } from "@codexhost/shared-contracts";

const ISO_SCOPE = "abcdef0123456789abcdef0123456789";

function desktopIdentity(sharedHome: string, isolatedHome: string, isolated: boolean) {
  const home = isolated ? isolatedHome : sharedHome;
  return {
    enabled: isolated,
    source: isolated ? "isolated" : "shared",
    effectiveHome: home,
    targetHome: home,
    isolatedHome,
    defaultHome: sharedHome,
    scopeKey: isolated ? ISO_SCOPE : "shared",
    restartRequired: false,
    overridden: false,
    effectiveIsolated: isolated,
  };
}

describe("codex isolation scoped Web workspaces", () => {
  it("keeps shared and isolated workspaces.json completely separated across A -> B -> A -> B", (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-ws-isolation-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const sharedDir = join(root, "repo-shared");
    const isoDir = join(root, "repo-isolated");
    const unknownDir = join(root, "repo-unknown");
    mkdirSync(sharedDir, { recursive: true });
    mkdirSync(isoDir, { recursive: true });
    mkdirSync(unknownDir, { recursive: true });
    const data = new DataDir(join(root, "web-data"));

    assert.equal(workspaceStateFile("shared"), "workspaces.json");
    assert.equal(workspaceStateFile(undefined), "workspaces.json");
    assert.equal(workspaceStateFile(ISO_SCOPE), `workspace-profiles/${ISO_SCOPE}/workspaces.json`);
    // An unconfirmed scope must never touch workspaces.json.
    assert.equal(workspaceStateFile("unknown"), null);
    assert.equal(workspaceStateFile("../escape"), null);

    // 1. Shared mode creates a shared workspace in workspaces.json.
    const wsShared = new Workspaces(data, root, true, "shared");
    wsShared.create(sharedDir, false, { title: "Shared Repo" });
    assert.equal(existsSync(data.path("workspaces.json")), true);
    assert.equal(existsSync(data.path(`workspace-profiles/${ISO_SCOPE}/workspaces.json`)), false);
    const sharedSnapshot = readFileSync(data.path("workspaces.json"), "utf8");

    // An unconfirmed profile may mirror Host data, but cannot acknowledge local changes.
    const wsUnknown = new Workspaces(data, root, true, "unknown");
    assert.equal(wsUnknown.byPath(sharedDir), undefined);
    assert.throws(() => wsUnknown.create(unknownDir, false, { title: "Unknown Scope Repo" }), {
      code: "workspace/profile-unavailable",
    });
    assert.equal(wsUnknown.byPath(unknownDir), undefined);
    assert.equal(wsUnknown.attachReferencedSession("thread", unknownDir)?.path, unknownDir);
    assert.equal(readFileSync(data.path("workspaces.json"), "utf8"), sharedSnapshot);

    // 2. Isolated mode starts clean without seeing shared workspace, writes to profile file.
    const wsIsolated = new Workspaces(data, root, true, ISO_SCOPE);
    assert.equal(wsIsolated.byPath(sharedDir), undefined);
    wsIsolated.create(isoDir, false, { title: "Isolated Repo" });
    assert.equal(existsSync(data.path(`workspace-profiles/${ISO_SCOPE}/workspaces.json`)), true);

    // 3. Re-opening shared mode restores shared workspace with no isolated leak.
    const wsSharedAgain = new Workspaces(data, root, true, "shared");
    assert.equal(wsSharedAgain.byPath(sharedDir)?.title, "Shared Repo");
    assert.equal(wsSharedAgain.byPath(isoDir), undefined);

    // 4. Re-opening isolated mode restores isolated workspace with no shared leak.
    const wsIsolatedAgain = new Workspaces(data, root, true, ISO_SCOPE);
    assert.equal(wsIsolatedAgain.byPath(isoDir)?.title, "Isolated Repo");
    assert.equal(wsIsolatedAgain.byPath(sharedDir), undefined);
  });

  it("rejects Web-only edits before notifying workspace followers on an unconfirmed profile", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-unknown-profile-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const folder = join(root, "new");
    const workspaces = new Workspaces(new DataDir(root), folder, false, "unknown");
    const rpc = new RpcRegistry();
    const streams = new StreamRegistry();
    t.after(() => streams.close());
    workspaces.register(rpc, streams);
    await rpc.dispatch("workspace/initializeDefault", {});
    assert.equal(existsSync(folder), false);
    const reference = workspaces.attachReferencedSession("thread", root)!;
    const { workspaceId, title } = reference;
    const updates: unknown[] = [];
    workspaces.onMembershipChange(() => updates.push(workspaces.list()));
    for (const [method, request] of [
      ["create", { path: folder }],
      ["rename", { workspaceId, title: "Changed" }],
      ["setWorkspacePinned", { workspaceId, pinned: true }],
      ["insertSessionBefore", { workspaceId, sessionId: "other" }],
      ["pinSession", { sessionId: "thread" }],
      ["delete", { workspaceId }],
    ] as const) {
      const reply = await rpc.dispatch(`workspace/${method}`, { args: { request } });
      assert.equal(reply.ok, false, method);
      assert.equal(reply.error.code, "workspace/profile-unavailable");
    }
    assert.deepEqual(updates, []);
    assert.equal(workspaces.get(workspaceId)?.title, title);
    assert.deepEqual(workspaces.pinnedSessionIds(), []);
    assert.equal(existsSync(join(root, "workspaces.json")), false);
  });

  it("triggers SETTINGS_CHANGED_EXIT_CODE shutdown in background mode only", async () => {
    const backgroundExits: Array<number | undefined> = [];
    const bg = createHostScopeChangeController({ background: true, restartExitCode: 42 });
    bg.onScopeChanged(ISO_SCOPE);
    bg.bindShutdown(async (code) => {
      backgroundExits.push(code);
    });
    assert.deepEqual(backgroundExits, [42]);

    const foregroundExits: Array<number | undefined> = [];
    const fg = createHostScopeChangeController({ background: false, restartExitCode: 42 });
    fg.bindShutdown(async (code) => {
      foregroundExits.push(code);
    });
    fg.onScopeChanged(ISO_SCOPE);
    assert.deepEqual(foregroundExits, []);
  });

  it("derives descriptor scope compatibly for modern, legacy nativeCodexHome, and missing fields", async () => {
    assert.equal(
      await resolveDescriptorCodexHomeScope({ nativeCodexHomeScope: ISO_SCOPE }),
      ISO_SCOPE,
    );
    assert.equal(await resolveDescriptorCodexHomeScope({}), undefined);
    const derived = await resolveDescriptorCodexHomeScope({
      nativeCodexHome: join(tmpdir(), "codex-custom-legacy-dir"),
    });
    assert.match(derived ?? "", /^[0-9a-f]{32}$/u);
  });

  it("rejects createChHostClient when explicit codexHome mismatches an online Shared Host", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-ch-mismatch-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const controlDir = join(root, "client-hosts");
    const activeHome = join(root, "codex-active");
    const conflictingHome = join(root, "codex-conflict");
    mkdirSync(activeHome, { recursive: true });
    mkdirSync(conflictingHome, { recursive: true });

    const fakeHost = new FakeChChannel();
    const channelServer = await startFakeChChannel(fakeHost, controlDir, "service", {
      nativeCodexHome: activeHome,
      nativeCodexHomeSource: "isolated",
      nativeCodexHomeScope: ISO_SCOPE,
    });
    t.after(() => channelServer.close());

    const launch = {
      launcher: join(root, "codexhost"),
      runtime: join(root, "host-runtime.mjs"),
      dataDirectory: root,
    };
    // Without explicit codexHome override, Web follows the online Host cleanly.
    const followed = await createChHostClient({
      directory: controlDir,
      launch: { ...launch, environment: { CODEX_HOME: "" } },
    });
    t.after(() => followed.close());
    assert.equal(followed.nativeCodexHome, activeHome);
    assert.equal(followed.nativeCodexHomeScope, ISO_SCOPE);

    // Reopening Web with a managed value inherited from an older Host must follow the live one.
    const reopened = await createChHostClient({
      directory: controlDir,
      launch: {
        ...launch,
        environment: {
          CODEX_HOME: join(homedir(), ".codex"),
          CODEXHOST_MANAGED_CODEX_HOME_SOURCE: "shared",
        },
      },
    });
    t.after(() => reopened.close());
    assert.equal(reopened.nativeCodexHome, activeHome);

    // CLI flags and a shell override with a stale marker both require the requested path.
    for (const override of [
      { codexHome: conflictingHome, codexHomeSource: "cli" as const },
      {
        environment: { CODEX_HOME: conflictingHome, CODEXHOST_MANAGED_CODEX_HOME_SOURCE: "shared" },
      },
    ]) {
      await assert.rejects(
        createChHostClient({ directory: controlDir, launch: { ...launch, ...override } }),
        (error: unknown) =>
          error instanceof RpcError &&
          error.code === "host/codex-home-mismatch" &&
          /does not match requested/u.test(error.message),
      );
    }
  });

  it("notifies Web when the service preflight rejects a replacement Host before hello", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-scope-reconnect-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const directory = join(root, "client-hosts");
    const codexHome = join(root, "first");
    const host = new FakeChChannel();
    const first = await startFakeChChannel(host, directory, "service", {
      nativeCodexHome: codexHome,
      nativeCodexHomeScope: "shared",
    });
    t.after(() => first.close());
    const changed: string[] = [];
    const client = await createChHostClient({
      directory,
      launch: {
        launcher: join(root, "codexhost"),
        runtime: join(root, "host-runtime.mjs"),
        dataDirectory: root,
        codexHome,
      },
      onScopeChanged: (scope) => changed.push(scope),
    });
    t.after(() => client.close());
    const replacement = await startFakeChChannel(new FakeChChannel(), directory, "service", {
      nativeCodexHome: join(root, "second"),
      nativeCodexHomeScope: ISO_SCOPE,
    });
    t.after(() => replacement.close());
    host.connection(false);
    await t.waitFor(() => assert.deepEqual(changed, ["unknown"]), { timeout: 5000 });
    await assert.rejects(client.request("codexhost/thread/pins/list", {}), {
      code: "host/disconnected",
    });
  });

  it("sends codexHomeScope in $events ready only to clients opting in with codexScopeV1=1", () => {
    const hub = new EventHub("/home/demo");
    hub.setCodexHomeScope(ISO_SCOPE);

    const legacyFrames: unknown[] = [];
    const legacySink: StreamSink = {
      push: (value) => legacyFrames.push(value),
      end: () => {},
      error: () => {},
      onClose: () => {},
    };
    hub.handler({}, legacySink);
    assert.equal(legacyFrames.length, 1);
    const legacyReady = legacyFrames[0] as Record<string, unknown>;
    assert.equal(legacyReady.type, "ready");
    assert.equal(Object.hasOwn(legacyReady, "codexHomeScope"), false);

    const modernFrames: unknown[] = [];
    const modernSink: StreamSink = {
      push: (value) => modernFrames.push(value),
      end: () => {},
      error: () => {},
      onClose: () => {},
    };
    hub.handler({ codexScopeV1: 1 }, modernSink);
    assert.equal(modernFrames.length, 1);
    const modernReady = modernFrames[0] as Record<string, unknown>;
    assert.equal(modernReady.type, "ready");
    assert.equal(modernReady.codexHomeScope, ISO_SCOPE);
    hub.setCodexHomeScope(undefined);
    hub.handler({ codexScopeV1: 1 }, modernSink);
    assert.equal((modernFrames[1] as Record<string, unknown>).codexHomeScope, "unknown");
  });

  it("rejects legacy CDP attachment when isolation RPC is unavailable and explicit non-default or isolated mode is requested", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-cdp-p1-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const customHome = join(root, "custom-codex");
    mkdirSync(customHome, { recursive: true });
    const fakeDesktop = new FakeChHost();
    const origRequest = fakeDesktop.request.bind(fakeDesktop);
    t.mock.method(fakeDesktop, "request", (method: string, params: Record<string, unknown>) => {
      if (method === CODEX_ISOLATION_GET_METHOD) {
        return Promise.reject(new Error("Method not found"));
      }
      return origRequest(method, params);
    });
    const dbg = await startFakeChDebugger(fakeDesktop);
    t.after(() => dbg.close());

    await assert.rejects(
      createChHostClient({
        cdp: dbg.endpoint,
        launch: {
          launcher: join(root, "codexhost"),
          runtime: join(root, "host-runtime.mjs"),
          dataDirectory: root,
          codexHome: customHome,
          codexHomeSource: "cli",
        },
      }),
      (error: unknown) => error instanceof RpcError && error.code === "host/codex-home-mismatch",
    );

    await assert.rejects(
      createChHostClient({
        cdp: dbg.endpoint,
        launch: {
          launcher: join(root, "codexhost"),
          runtime: join(root, "host-runtime.mjs"),
          dataDirectory: root,
          codexHomeSource: "isolated",
          environment: { CODEX_HOME: "" },
        },
      }),
      (error: unknown) => error instanceof RpcError && error.code === "host/codex-home-mismatch",
    );
  });

  it("recovers the legacy CDP profile without replaying edits rejected while Desktop is unavailable", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-cdp-recovery-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const desktop = new FakeChHost();
    const methods: string[] = [];
    let ready = false;
    t.mock.method(desktop, "request", async (method: string) => {
      methods.push(method);
      if (!ready) throw new Error("Desktop warming up");
      return desktopIdentity(root, join(root, "isolated"), true);
    });
    const dbg = await startFakeChDebugger(desktop);
    t.after(() => dbg.close());
    const connect = () =>
      connectWebChHost({
        launcher: "unused",
        defaultRuntime: "unused",
        bundledPlugins: "unused",
        dataDirectory: root,
        values: { "ch-cdp": dbg.endpoint },
        environment: { CODEX_HOME: "" },
        background: true,
        restartExitCode: 42,
        setEventCodexHomeScope() {},
      });
    const web = await connect();
    t.after(() => web.chHost.close());
    const exits: Array<number | undefined> = [];
    web.bindShutdown(async (code) => {
      exits.push(code);
    });
    const data = new DataDir(root);
    const folder = join(root, "workspace");
    mkdirSync(folder);
    const workspaces = new Workspaces(data, root, true, web.codexScope);
    const rejectedEdit = () =>
      assert.throws(() => workspaces.create(folder), {
        code: "workspace/profile-unavailable",
      });
    assert.equal(web.codexScope, "unknown");
    rejectedEdit();
    const startupReads = methods.length;
    await t.waitFor(() => assert.ok(methods.length > startupReads), { timeout: 5000 });
    rejectedEdit();
    assert.deepEqual(exits, []);

    ready = true;
    await t.waitFor(() => assert.deepEqual(exits, [42]), { timeout: 6000 });
    assert.deepEqual([...new Set(methods)], [CODEX_ISOLATION_GET_METHOD]);
    await assert.rejects(web.chHost.pins(), { code: "host/offline" });
    const restarted = await connect();
    t.after(() => restarted.chHost.close());
    assert.equal(restarted.codexScope, ISO_SCOPE);
    const confirmed = new Workspaces(data, root, true, restarted.codexScope);
    assert.equal(confirmed.byPath(folder), undefined);
    assert.equal(confirmed.create(folder).created, true);
  });

  it("retries unconfirmed legacy CDP reconnects without replaying writes and rejects a confirmed profile change", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-cdp-reconnect-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const sharedHome = join(root, "shared-codex");
    const isoHome = join(root, "isolated-codex");
    mkdirSync(sharedHome, { recursive: true });
    mkdirSync(isoHome, { recursive: true });

    let activeProfile: "shared" | "isolated" = "shared";
    let warmingUp = true;
    let pinsCallsOnIsolated = 0;
    const fakeDesktop = new FakeChHost();
    const origRequest = fakeDesktop.request.bind(fakeDesktop);
    t.mock.method(fakeDesktop, "request", (method: string, params: Record<string, unknown>) => {
      if (method === CODEX_ISOLATION_GET_METHOD) {
        if (warmingUp) {
          warmingUp = false;
          return Promise.reject(new Error("Desktop warming up"));
        }
        return Promise.resolve(desktopIdentity(sharedHome, isoHome, activeProfile === "isolated"));
      }
      if (method === "codexhost/thread/pins/list" && activeProfile === "isolated") {
        pinsCallsOnIsolated += 1;
      }
      return origRequest(method, params);
    });
    const dbg = await startFakeChDebugger(fakeDesktop);
    t.after(() => dbg.close());

    const changedScopes: string[] = [];
    const client = await createChHostClient({
      cdp: dbg.endpoint,
      launch: {
        launcher: join(root, "codexhost"),
        runtime: join(root, "host-runtime.mjs"),
        dataDirectory: root,
        environment: { CODEX_HOME: "" },
      },
      onScopeChanged: (nextScope) => changedScopes.push(nextScope),
    });
    t.after(() => client.close());
    assert.equal(client.nativeCodexHomeScope, "shared");
    assert.equal(client.nativeCodexHome, sharedHome);

    // Losing A's socket and then its identity RPC must not close Web or forward a write.
    let now = performance.now();
    t.mock.method(performance, "now", () => now);
    warmingUp = true;
    dbg.dropConnections();
    await assert.rejects(client.pins()); // The first read may still encounter the old socket.
    const unavailable = { code: "host/unavailable" };
    await assert.rejects(client.pins({ threadId: "not-replayed", pinned: true }), unavailable);
    await assert.rejects(client.projects([]), unavailable);
    assert.deepEqual(changedScopes, []);

    now += 30_000;
    assert.deepEqual(await client.projects([]), fakeDesktop.projectSnapshot);
    assert.deepEqual(fakeDesktop.pinWrites, []);

    // Desktop A drops and Desktop B starts under the isolated profile on the same CDP endpoint.
    activeProfile = "isolated";
    dbg.dropConnections();
    // Wait a tick for the CDP client socket close to propagate, then trigger a request.
    await new Promise((resolve) => setTimeout(resolve, 30));
    await assert.rejects(client.request("codexhost/thread/pins/list", {}), (error: unknown) => {
      return (
        error instanceof RpcError &&
        (error.code === "host/disconnected" || error.code === "host/codex-home-mismatch")
      );
    });

    // Any subsequent request triggers rediscovery (or hits closed state) and must NEVER reach Desktop B.
    await assert.rejects(
      client.request("codexhost/thread/pins/list", {}),
      (error: unknown) =>
        error instanceof RpcError &&
        (error.code === "host/codex-home-mismatch" || error.code === "host/offline"),
    );
    assert.deepEqual(changedScopes, [ISO_SCOPE]);
    assert.equal(pinsCallsOnIsolated, 0);
  });

  it("passes codexHome: null to remote session calls when active Host Codex home is unknown", () => {
    const seen: Array<{ codexHome?: string | null } | undefined> = [];
    const wrappedUnknown = bindCodexHomeToRemoteCall(
      (_op: string, _path?: undefined, opts?: { codexHome?: string | null }) => {
        seen.push(opts);
        return "ok";
      },
      undefined,
    );
    wrappedUnknown("hosts");
    assert.deepEqual(seen, [{ codexHome: null }]);

    const wrappedKnown = bindCodexHomeToRemoteCall(
      (_op: string, _path?: undefined, opts?: { codexHome?: string | null }) => {
        seen.push(opts);
        return "ok";
      },
      "/custom/codex",
    );
    wrappedKnown("hosts");
    assert.deepEqual(seen, [{ codexHome: null }, { codexHome: "/custom/codex" }]);
  });
});
