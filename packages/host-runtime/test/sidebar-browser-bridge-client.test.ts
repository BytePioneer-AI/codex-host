import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE,
  SIDEBAR_BROWSER_BRIDGE_DIR,
  SIDEBAR_BROWSER_BRIDGE_ROUTE,
  SIDEBAR_BROWSER_BRIDGE_VERSION,
  harnessIdSchema,
  hostThreadIdSchema,
  type GroupRoom,
  type SidebarBrowserBridgeRequest,
} from "@codexhost/shared-contracts";

import { boundDelegationToken } from "../src/bearer-token.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import type { DelegationControlApi } from "../src/delegation-types.js";
import { externalClientRouter } from "../src/external-client-routes.js";
import {
  SIDEBAR_BROWSER_CONTROL_ROUTE,
  SidebarBrowserBridgeClientError,
  createHostSidebarBrowserMetadataResolver,
  forwardPeerBrowserRequest,
  readSidebarBrowserBridgeDescriptor,
  resolveBridgeHttpTimeoutMs,
  resolveSidebarBrowserAgentLabel,
  routeSidebarBrowserControlRequest,
} from "../src/sidebar-browser-bridge-client.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockBridgeServer(
  handler: (
    request: SidebarBrowserBridgeRequest,
    context: { authorization: string | undefined; signal: AbortSignal },
  ) => Promise<{ status?: number; body: unknown }>,
): Promise<{ endpoint: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const abortController = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) abortController.abort(new Error("aborted"));
    });
    void (async () => {
      if (req.url !== SIDEBAR_BROWSER_BRIDGE_ROUTE || req.method !== "POST") {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      const parsed = JSON.parse(
        Buffer.concat(chunks).toString("utf8"),
      ) as SidebarBrowserBridgeRequest;
      const result = await handler(parsed, {
        authorization: req.headers.authorization,
        signal: abortController.signal,
      });
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(result.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(result.body));
    })().catch(() => {
      if (!res.destroyed && !res.writableEnded) res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeAllConnections();
    });
  cleanups.push(close);
  return { endpoint: `http://127.0.0.1:${addr.port}`, close };
}

async function writeBridgeDescriptor(
  dataDir: string,
  descriptor: { endpoint: string; token: string; pid?: number },
): Promise<string> {
  const filePath = path.join(dataDir, SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE);
  await writeFile(
    filePath,
    JSON.stringify({
      version: SIDEBAR_BROWSER_BRIDGE_VERSION,
      instanceId: "web-test-1",
      pid: descriptor.pid ?? process.pid,
      endpoint: descriptor.endpoint,
      token: descriptor.token,
      startedAt: Date.now(),
    }),
    { mode: 0o600 },
  );
  if (process.platform !== "win32") {
    await chmod(filePath, 0o600);
  }
  return filePath;
}

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((fn) => fn()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("sidebar-browser-bridge-client", () => {
  it("resolves agentLabel by priority: Role name -> Group displayName -> Harness display name", async () => {
    expect(
      resolveSidebarBrowserAgentLabel({
        roleName: "UI Designer",
        groupMemberDisplayName: "Group Member",
        harnessDisplayName: "Claude Code",
      }),
    ).toBe("UI Designer");
    expect(
      resolveSidebarBrowserAgentLabel({
        groupMemberDisplayName: "QA Reviewer",
        harnessDisplayName: "Claude Code",
      }),
    ).toBe("QA Reviewer");
    expect(resolveSidebarBrowserAgentLabel({ harnessDisplayName: "Antigravity" })).toBe(
      "Antigravity",
    );

    const extThreadId = hostThreadIdSchema.parse("ext-1");
    const groupOnlyThreadId = hostThreadIdSchema.parse("ext-2");
    const rooms: GroupRoom[] = [
      {
        roomId: "r1",
        title: "QA",
        defaultCwd: "/tmp",
        members: [
          {
            memberId: "m1",
            handle: "qa",
            displayName: "Frontend QA",
            harnessId: harnessIdSchema.parse("claude-code"),
            threadId: groupOnlyThreadId,
            status: "active",
            joinedAtSeq: 0,
            lastDeliveredSeq: 0,
            lastRosterVersion: 1,
            lastMemoryVersion: 0,
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
        rosterVersion: 1,
        memoryVersion: 0,
        latestSeq: 0,
        unmentionedPolicy: "none",
        allowAgentMentions: true,
        maxAgentHops: 8,
        humanEpoch: 1,
        relayPaused: false,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ];
    const resolver = createHostSidebarBrowserMetadataResolver(
      {
        find: async (id) => {
          if (id === extThreadId) {
            return {
              harnessId: harnessIdSchema.parse("claude-code"),
              roleSnapshot: {
                slug: "designer",
                name: "UI Designer",
                harnessId: "claude-code",
              } as never,
            };
          }
          if (id === groupOnlyThreadId) {
            return { harnessId: harnessIdSchema.parse("claude-code") };
          }
          return null;
        },
        getOfficialRoleSnapshot: async () => null,
        listGroupRooms: async () => rooms,
      },
      (id) => (id === "claude-code" ? "Claude Code" : String(id)),
      (id) => (id === extThreadId ? "remote-peer:peer-a" : undefined),
    );

    const roleMeta = await resolver(extThreadId);
    expect(resolveSidebarBrowserAgentLabel(roleMeta)).toBe("UI Designer");
    expect(roleMeta.originHostId).toBe("remote-peer:peer-a");

    const groupMeta = await resolver(groupOnlyThreadId);
    expect(resolveSidebarBrowserAgentLabel(groupMeta)).toBe("Frontend QA");

    const nativeMeta = await resolver("native-codex-1");
    expect(resolveSidebarBrowserAgentLabel(nativeMeta)).toBe("Codex");
  });

  it("authenticates external HMAC and native CODEX_THREAD_ID callers, forwarding to Web Server Bridge", async () => {
    const dataDir = await makeTempDir("ch-sb-bridge-");
    const bridgeToken = randomBytes(32).toString("hex");
    const received: Array<{ req: SidebarBrowserBridgeRequest; auth: string | undefined }> = [];
    const bridge = await startMockBridgeServer(async (req, ctx) => {
      received.push({ req, auth: ctx.authorization });
      return { body: { ok: true, value: { tabKey: "collab:1", status: "ok" } } };
    });
    await writeBridgeDescriptor(dataDir, { endpoint: bridge.endpoint, token: bridgeToken });

    const runtimeToken = randomBytes(32).toString("hex");
    const extHmac = boundDelegationToken(runtimeToken, "ext-hmac-thread");
    const activeNatives = new Set(["native-1"]);

    const controlApi = {
      sidebarBrowser: {
        activeNativeThreadIds: () => [...activeNatives],
        resolveThreadMetadata: async (threadId: string) =>
          threadId === "ext-hmac-thread"
            ? { roleName: "Frontend Engineer", harnessDisplayName: "Claude Code" }
            : { harnessDisplayName: "Codex" },
      },
    } as unknown as DelegationControlApi;

    const control = await startDelegationControlServer({
      token: runtimeToken,
      api: controlApi,
      environment: { CODEXHOST_DATA_DIR: dataDir },
    });
    cleanups.push(() => control.close());

    // 1) External Harness HMAC token overrides any spoofed callerThreadId in body
    const extRes = await fetch(new URL(SIDEBAR_BROWSER_CONTROL_ROUTE, control.endpoint), {
      method: "POST",
      headers: {
        authorization: `Bearer ${extHmac}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        command: "status",
        callerThreadId: "spoofed-thread",
        params: { tabKey: "collab:1" },
      }),
    });
    expect(extRes.status).toBe(200);
    expect(await extRes.json()).toEqual({ ok: true, value: { tabKey: "collab:1", status: "ok" } });
    expect(received[0]?.auth).toBe(`Bearer ${bridgeToken}`);
    expect(received[0]?.req.callerThreadId).toBe("ext-hmac-thread");
    expect(received[0]?.req.agentLabel).toBe("Frontend Engineer");
    expect(received[0]?.req.originHostId).toBe("local");

    // 2) Single active native Codex Thread auto-falls back when CODEX_THREAD_ID is omitted
    const nativeFallbackRes = await fetch(
      new URL(SIDEBAR_BROWSER_CONTROL_ROUTE, control.endpoint),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${runtimeToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command: "tabs", params: {} }),
      },
    );
    expect(nativeFallbackRes.status).toBe(200);
    expect(received[1]?.req.callerThreadId).toBe("native-1");
    expect(received[1]?.req.agentLabel).toBe("Codex");

    // 3) Multiple active native Codex Threads without CODEX_THREAD_ID -> CALLER_THREAD_AMBIGUOUS
    activeNatives.add("native-2");
    const ambiguousRes = await fetch(new URL(SIDEBAR_BROWSER_CONTROL_ROUTE, control.endpoint), {
      method: "POST",
      headers: {
        authorization: `Bearer ${runtimeToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ command: "tabs", params: {} }),
    });
    expect(ambiguousRes.status).toBe(400);
    const ambiguousBody = (await ambiguousRes.json()) as { error: { code: string } };
    expect(ambiguousBody.error.code).toBe("CALLER_THREAD_AMBIGUOUS");

    // 4) Multiple active native Codex Threads WITH matching CODEX_THREAD_ID -> succeeds
    const nativeExplicitRes = await fetch(
      new URL(SIDEBAR_BROWSER_CONTROL_ROUTE, control.endpoint),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${runtimeToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command: "tabs", callerThreadId: "native-2", params: {} }),
      },
    );
    expect(nativeExplicitRes.status).toBe(200);
    expect(received[2]?.req.callerThreadId).toBe("native-2");
  });

  it("returns SIDEBAR_BROWSER_UNAVAILABLE when no active web-server descriptor exists or PID is dead", async () => {
    const dataDir = await makeTempDir("ch-sb-missing-");

    await expect(
      routeSidebarBrowserControlRequest({
        body: { command: "tabs", params: {} },
        callerAuth: { kind: "agent", boundThreadId: "t1" },
        dataDirectory: dataDir,
      }),
    ).rejects.toMatchObject({ code: "SIDEBAR_BROWSER_UNAVAILABLE" });

    // Dead PID descriptor is ignored
    const token = randomBytes(32).toString("hex");
    await writeBridgeDescriptor(dataDir, {
      endpoint: "http://127.0.0.1:43210",
      token,
      pid: 999999,
    });
    const discovered = await readSidebarBrowserBridgeDescriptor({
      dataDirectory: dataDir,
      isProcessAlive: () => false,
    });
    expect(discovered).toBeUndefined();
  });

  it("does not fall back to peer-delegation-bridges when sidebar-browser-bridge.json is missing", async () => {
    const dataDir = await makeTempDir("ch-sb-no-peer-fallback-");
    const peerDir = path.join(dataDir, "peer-delegation-bridges");
    await import("node:fs/promises").then((fs) => fs.mkdir(peerDir, { recursive: true }));
    let peerHitCount = 0;
    const fakePeer = await startMockBridgeServer(async () => {
      peerHitCount += 1;
      return { body: { ok: true, value: { tabs: [] } } };
    });
    await writeFile(
      path.join(peerDir, "peer-1.json"),
      JSON.stringify({
        version: 1,
        instanceId: "peer-inst-1",
        pid: process.pid,
        endpoint: fakePeer.endpoint,
        token: randomBytes(32).toString("hex"),
        startedAt: Date.now(),
      }),
      { mode: 0o600 },
    );

    const prevDataDir = process.env.CODEXHOST_DATA_DIR;
    process.env.CODEXHOST_DATA_DIR = dataDir;
    try {
      await expect(
        routeSidebarBrowserControlRequest({
          body: { command: "tabs", params: {} },
          callerAuth: { kind: "agent", boundThreadId: "t1" },
          environment: { ...process.env, CODEXHOST_DATA_DIR: dataDir },
        }),
      ).rejects.toMatchObject({ code: "SIDEBAR_BROWSER_UNAVAILABLE" });
      expect(peerHitCount).toBe(0);
    } finally {
      if (prevDataDir === undefined) delete process.env.CODEXHOST_DATA_DIR;
      else process.env.CODEXHOST_DATA_DIR = prevDataDir;
    }
  });

  it("propagates AbortSignal when CLI/client disconnects mid-command", async () => {
    const dataDir = await makeTempDir("ch-sb-abort-");
    const bridgeToken = randomBytes(32).toString("hex");
    let bridgeSawAbort = false;
    let bridgeStarted!: () => void;
    const bridgeStartedPromise = new Promise<void>((resolve) => {
      bridgeStarted = resolve;
    });

    const bridge = await startMockBridgeServer(async (_req, ctx) => {
      bridgeStarted();
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) {
          bridgeSawAbort = true;
          resolve();
          return;
        }
        ctx.signal.addEventListener(
          "abort",
          () => {
            bridgeSawAbort = true;
            resolve();
          },
          { once: true },
        );
      });
      return { body: { ok: false, error: { code: "ACTION_FAILED", message: "aborted" } } };
    });
    await writeBridgeDescriptor(dataDir, { endpoint: bridge.endpoint, token: bridgeToken });

    const runtimeToken = randomBytes(32).toString("hex");
    const extHmac = boundDelegationToken(runtimeToken, "ext-abort-thread");
    const control = await startDelegationControlServer({
      token: runtimeToken,
      api: {} as DelegationControlApi,
      environment: { CODEXHOST_DATA_DIR: dataDir },
    });
    cleanups.push(() => control.close());

    const callerAbort = new AbortController();
    const pending = fetch(new URL(SIDEBAR_BROWSER_CONTROL_ROUTE, control.endpoint), {
      method: "POST",
      headers: {
        authorization: `Bearer ${extHmac}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ command: "open", params: { url: "http://localhost:3000" } }),
      signal: callerAbort.signal,
    }).catch(() => undefined);

    await bridgeStartedPromise;
    callerAbort.abort();
    await pending;

    // Wait briefly for server close propagation
    for (let i = 0; i < 20 && !bridgeSawAbort; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(bridgeSawAbort).toBe(true);
  });

  it("preserves originHostId and falls back to remote Peer forwarder when no local bridge exists", async () => {
    const dataDir = await makeTempDir("ch-sb-remote-");
    let forwarded: SidebarBrowserBridgeRequest | undefined;

    const result = await routeSidebarBrowserControlRequest({
      api: {
        resolveThreadMetadata: async () => ({
          harnessDisplayName: "Claude Code",
          originHostId: "remote-peer:peer-xyz",
        }),
        forwardRemote: async (req) => {
          forwarded = req;
          return { ok: true, value: { tabKey: "collab:remote", forwardScope: "remote" } };
        },
      },
      body: { command: "open", params: { url: "http://localhost:5173" } },
      callerAuth: { kind: "agent", boundThreadId: "remote-thread-1" },
      dataDirectory: dataDir,
    });

    expect(result.ok).toBe(true);
    expect(forwarded?.originHostId).toBe("remote-peer:peer-xyz");
    expect(forwarded?.agentLabel).toBe("Claude Code");
    expect(forwarded?.callerThreadId).toBe("remote-thread-1");
  });

  it("propagates bridge error codes verbatim", async () => {
    const dataDir = await makeTempDir("ch-sb-err-");
    const bridgeToken = randomBytes(32).toString("hex");
    const bridge = await startMockBridgeServer(async () => ({
      body: {
        ok: false,
        error: {
          code: "USER_TOOK_OVER",
          message: "User clicked on the canvas",
          details: { completedSteps: 1 },
        },
      },
    }));
    await writeBridgeDescriptor(dataDir, { endpoint: bridge.endpoint, token: bridgeToken });

    try {
      await routeSidebarBrowserControlRequest({
        body: { command: "run", params: { steps: [{ action: "click", ref: "e1" }] } },
        callerAuth: { kind: "agent", boundThreadId: "ext-1" },
        dataDirectory: dataDir,
      });
      expect.unreachable("Expected bridge error to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(SidebarBrowserBridgeClientError);
      expect((error as SidebarBrowserBridgeClientError).code).toBe("USER_TOOK_OVER");
      expect((error as SidebarBrowserBridgeClientError).details).toEqual({ completedSteps: 1 });
    }
  });

  it("blocks run-code for external client:* callers and prevents untrusted body.originHostId overrides", async () => {
    const dataDir = await makeTempDir("ch-sb-sec-");
    const bridgeToken = randomBytes(32).toString("hex");
    const received: SidebarBrowserBridgeRequest[] = [];
    const bridge = await startMockBridgeServer(async (req) => {
      received.push(req);
      return { body: { ok: true, value: { tabs: [] } } };
    });
    await writeBridgeDescriptor(dataDir, { endpoint: bridge.endpoint, token: bridgeToken });

    // 1) externalClientRouter rejects run-code even for dispatch-scoped external clients
    const router = externalClientRouter({
      api: {} as DelegationControlApi,
      environment: { CODEXHOST_DATA_DIR: dataDir },
    });
    const fakeCall = {
      client: "local-cli",
      scope: "dispatch" as const,
      response: {
        writableEnded: false,
        once: () => undefined,
        off: () => undefined,
      },
    } as never;
    await expect(
      router(fakeCall, SIDEBAR_BROWSER_CONTROL_ROUTE, {
        command: "run-code",
        params: { code: "return await page.title();" },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2) routeSidebarBrowserControlRequest also rejects run-code for external-client auth directly
    await expect(
      routeSidebarBrowserControlRequest({
        body: { command: "run-code", params: { code: "return 1;" } },
        callerAuth: { kind: "external-client", client: "automation-bot" },
        dataDirectory: dataDir,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(received).toHaveLength(0);

    // 3) Untrusted body.originHostId cannot override trusted runtime metadata or local origin
    await routeSidebarBrowserControlRequest({
      api: {
        resolveThreadMetadata: async () => ({
          harnessDisplayName: "Claude Code",
          originHostId: "remote-peer:trusted-peer",
        }),
      },
      body: {
        command: "tabs",
        originHostId: "remote-peer:spoofed-peer",
        params: {},
      },
      callerAuth: { kind: "agent", boundThreadId: "ext-trusted-1" },
      dataDirectory: dataDir,
    });
    expect(received[0]?.originHostId).toBe("remote-peer:trusted-peer");

    await routeSidebarBrowserControlRequest({
      body: {
        command: "tabs",
        originHostId: "remote-peer:spoofed-peer",
        params: {},
      },
      callerAuth: { kind: "external-client", client: "local-cli" },
      dataDirectory: dataDir,
    });
    expect(received[1]?.originHostId).toBe("local");
  });

  it("allocates bridge HTTP timeout headroom above command timeoutMs up to 120000ms", () => {
    expect(resolveBridgeHttpTimeoutMs({ params: {} })).toBe(65_000);
    expect(resolveBridgeHttpTimeoutMs({ timeoutMs: 90_000, params: { timeoutMs: 90_000 } })).toBe(
      105_000,
    );
    expect(resolveBridgeHttpTimeoutMs({ params: { timeoutMs: 90_000 } })).toBe(105_000);
    expect(resolveBridgeHttpTimeoutMs({ timeoutMs: 120_000, params: { timeoutMs: 120_000 } })).toBe(
      135_000,
    );
    expect(resolveBridgeHttpTimeoutMs({ timeoutMs: 15_000 }, 2_000)).toBe(2_000);
  });

  it("falls back to older peer bridge only on notDispatched SIDEBAR_BROWSER_UNAVAILABLE", async () => {
    const dataDir = await makeTempDir("ch-sb-peer-bridges-");
    const peerDir = path.join(dataDir, "peer-delegation-bridges");
    await import("node:fs/promises").then((fs) => fs.mkdir(peerDir, { recursive: true }));
    const writePeerBridge = async (name: string, endpoint: string, startedAt: number) => {
      await writeFile(
        path.join(peerDir, name),
        JSON.stringify({
          version: 1,
          instanceId: name,
          pid: process.pid,
          endpoint,
          token: randomBytes(32).toString("hex"),
          startedAt,
        }),
        { mode: 0o600 },
      );
    };

    const hits: string[] = [];
    const older = await startMockBridgeServer(async () => {
      hits.push("older");
      return { body: { ok: true, value: { tabs: [], via: "older" } } };
    });
    let newerBody: unknown = {
      ok: false,
      error: {
        code: "SIDEBAR_BROWSER_UNAVAILABLE",
        message: "A single connected browser Hub is required.",
        details: { notDispatched: true },
      },
    };
    const newer = await startMockBridgeServer(async () => {
      hits.push("newer");
      return { body: newerBody };
    });

    const now = Date.now();
    await writePeerBridge("bridge-older.json", older.endpoint, now - 10_000);
    await writePeerBridge("bridge-newer.json", newer.endpoint, now);

    const env = { CODEXHOST_DATA_DIR: dataDir };
    const req: SidebarBrowserBridgeRequest = {
      callerThreadId: "thread-1",
      command: "tabs",
    };

    // Newer bridge returned explicit notDispatched -> falls back to older bridge and succeeds.
    const fallbackResult = await forwardPeerBrowserRequest(env, req);
    expect(fallbackResult).toEqual({ ok: true, value: { tabs: [], via: "older" } });
    expect(hits).toEqual(["newer", "older"]);

    // Newer bridge returned dispatched/timeout-like SIDEBAR_BROWSER_UNAVAILABLE -> never retries older.
    hits.length = 0;
    newerBody = {
      ok: false,
      error: {
        code: "SIDEBAR_BROWSER_UNAVAILABLE",
        message: "Hub disconnected after dispatch.",
      },
    };
    await expect(forwardPeerBrowserRequest(env, req)).rejects.toMatchObject({
      code: "SIDEBAR_BROWSER_UNAVAILABLE",
      message: "Hub disconnected after dispatch.",
    });
    expect(hits).toEqual(["newer"]);
  });

  it("discovers surviving per-instance bridge when a newer instance crashed leaving a dead legacy descriptor", async () => {
    const dataDir = await makeTempDir("ch-sb-multi-crash-");
    const bridgeDir = path.join(dataDir, SIDEBAR_BROWSER_BRIDGE_DIR);
    await import("node:fs/promises").then((fs) => fs.mkdir(bridgeDir, { recursive: true }));

    const residentToken = randomBytes(32).toString("hex");
    const residentBridge = await startMockBridgeServer(async () => ({
      body: { ok: true, value: { tabs: [], via: "resident" } },
    }));

    const now = Date.now();
    const residentDescriptor = {
      version: SIDEBAR_BROWSER_BRIDGE_VERSION,
      instanceId: "resident-1",
      pid: process.pid,
      endpoint: residentBridge.endpoint,
      token: residentToken,
      startedAt: now - 10_000,
    };
    const deadDescriptor = {
      version: SIDEBAR_BROWSER_BRIDGE_VERSION,
      instanceId: "crashed-2",
      pid: 999999,
      endpoint: "http://127.0.0.1:43210",
      token: randomBytes(32).toString("hex"),
      startedAt: now,
    };

    const residentFile = path.join(bridgeDir, `bridge-${process.pid}-resident-1.json`);
    const crashedFile = path.join(bridgeDir, "bridge-999999-crashed-2.json");
    await writeFile(residentFile, JSON.stringify(residentDescriptor), { mode: 0o600 });
    await writeFile(crashedFile, JSON.stringify(deadDescriptor), { mode: 0o600 });
    if (process.platform !== "win32") {
      await chmod(residentFile, 0o600);
      await chmod(crashedFile, 0o600);
    }
    // Simulate crashed second instance overwriting the legacy single-file descriptor with its dead PID.
    await writeBridgeDescriptor(dataDir, {
      endpoint: deadDescriptor.endpoint,
      token: deadDescriptor.token,
      pid: deadDescriptor.pid,
    });

    const aliveOnlySelf = (pid: number) => pid === process.pid;
    const discovered = await readSidebarBrowserBridgeDescriptor({
      dataDirectory: dataDir,
      isProcessAlive: aliveOnlySelf,
    });
    expect(discovered).toEqual(residentDescriptor);

    const result = await routeSidebarBrowserControlRequest({
      body: { command: "tabs", params: {} },
      callerAuth: { kind: "agent", boundThreadId: "t1" },
      dataDirectory: dataDir,
      isProcessAlive: aliveOnlySelf,
    });
    expect(result).toEqual({ ok: true, value: { tabs: [], via: "resident" } });
  });

  it("falls back to surviving per-instance bridge on 404/ECONNREFUSED but never retries dispatched domain errors", async () => {
    const dataDir = await makeTempDir("ch-sb-multi-fallback-");
    const bridgeDir = path.join(dataDir, SIDEBAR_BROWSER_BRIDGE_DIR);
    await import("node:fs/promises").then((fs) => fs.mkdir(bridgeDir, { recursive: true }));

    const hits: string[] = [];
    const resident = await startMockBridgeServer(async () => {
      hits.push("resident");
      return { body: { ok: true, value: { tabs: [], via: "resident" } } };
    });
    let newerResponse: { status?: number; body: unknown } = {
      status: 404,
      body: {
        ok: false,
        error: { code: "SIDEBAR_BROWSER_UNAVAILABLE", message: "Local browser unavailable" },
      },
    };
    const newer = await startMockBridgeServer(async () => {
      hits.push("newer");
      return newerResponse;
    });

    const now = Date.now();
    const writePerInstance = async (
      name: string,
      instanceId: string,
      endpoint: string,
      startedAt: number,
    ) => {
      const filePath = path.join(bridgeDir, name);
      await writeFile(
        filePath,
        JSON.stringify({
          version: SIDEBAR_BROWSER_BRIDGE_VERSION,
          instanceId,
          pid: process.pid,
          endpoint,
          token: randomBytes(32).toString("hex"),
          startedAt,
        }),
        { mode: 0o600 },
      );
      if (process.platform !== "win32") await chmod(filePath, 0o600);
    };

    await writePerInstance("bridge-1-resident.json", "resident", resident.endpoint, now - 10_000);
    await writePerInstance("bridge-2-newer.json", "newer", newer.endpoint, now);
    // Also mirror newer in legacy file to verify deduplication (newer is only tried once).
    await writeFile(
      path.join(dataDir, SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE),
      JSON.stringify({
        version: SIDEBAR_BROWSER_BRIDGE_VERSION,
        instanceId: "newer",
        pid: process.pid,
        endpoint: newer.endpoint,
        token: randomBytes(32).toString("hex"),
        startedAt: now,
      }),
      { mode: 0o600 },
    );

    // 1) Newer returns 404 (not dispatched) -> falls back to resident once.
    const fallback404 = await routeSidebarBrowserControlRequest({
      body: { command: "tabs", params: {} },
      callerAuth: { kind: "agent", boundThreadId: "t1" },
      dataDirectory: dataDir,
    });
    expect(fallback404).toEqual({ ok: true, value: { tabs: [], via: "resident" } });
    expect(hits).toEqual(["newer", "resident"]);

    // 2) Newer returns dispatched domain error -> stops immediately, never retries resident.
    hits.length = 0;
    newerResponse = {
      status: 200,
      body: {
        ok: false,
        error: { code: "USER_TOOK_OVER", message: "User took over" },
      },
    };
    await expect(
      routeSidebarBrowserControlRequest({
        body: { command: "tabs", params: {} },
        callerAuth: { kind: "agent", boundThreadId: "t1" },
        dataDirectory: dataDir,
      }),
    ).rejects.toMatchObject({ code: "USER_TOOK_OVER" });
    expect(hits).toEqual(["newer"]);

    // 3) Newer closed (ECONNREFUSED) -> falls back cleanly to resident.
    hits.length = 0;
    await newer.close();
    const fallbackRefused = await routeSidebarBrowserControlRequest({
      body: { command: "tabs", params: {} },
      callerAuth: { kind: "agent", boundThreadId: "t1" },
      dataDirectory: dataDir,
    });
    expect(fallbackRefused).toEqual({ ok: true, value: { tabs: [], via: "resident" } });
    expect(hits).toEqual(["resident"]);
  });
});
