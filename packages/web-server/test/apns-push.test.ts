import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ClientInteraction } from "@codexhost/shared-contracts";
import {
  ApnsLiveActivityTracker,
  ApnsPushNotifier,
  createWebNotificationStack,
  DEFAULT_APNS_GATEWAY_URL,
} from "../src/apns-push.ts";
import { ChPushNotifications } from "../src/ch-push-notifications.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";
import { FakeChChannel } from "./support/ch-channel.ts";

const ALERT_TOKEN_A = "aa".repeat(32);
const ALERT_TOKEN_B = "bb".repeat(32);
const START_TOKEN_A = "cc".repeat(160);
const ACTIVITY_TOKEN_A = "dd".repeat(32);

interface CapturedGatewayCall {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
  redirect: RequestRedirect | undefined;
}

function makeFixture(
  t: TestContext,
  options: {
    responder?: (call: CapturedGatewayCall) => { status: number; body: Record<string, unknown> };
    hostId?: string;
    hostName?: string;
    isOwnerValid?: (owner: string) => boolean;
    gatewayAuthToken?: string;
    gatewayAuthOrigin?: string;
    resolveHostname?: (
      hostname: string,
    ) => Promise<readonly { readonly address: string; readonly family: number }[]>;
    now?: () => number;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "codexhost-apns-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const calls: CapturedGatewayCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const call: CapturedGatewayCall = { url, headers, body, redirect: init?.redirect };
    calls.push(call);
    const reply = options.responder?.(call) ?? {
      status: 200,
      body: { ok: true, apnsId: "apns-id-1" },
    };
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const apns = new ApnsPushNotifier(data, {
    hostId: () => options.hostId ?? "host-mac-1",
    hostName: () => options.hostName ?? "Studio Mac",
    ...(options.isOwnerValid ? { isOwnerValid: options.isOwnerValid } : {}),
    ...(options.gatewayAuthToken ? { gatewayAuthToken: options.gatewayAuthToken } : {}),
    ...(options.gatewayAuthOrigin ? { gatewayAuthOrigin: options.gatewayAuthOrigin } : {}),
    ...(options.resolveHostname ? { resolveHostname: options.resolveHostname } : {}),
    fetchImpl,
    ...(options.now ? { now: options.now } : {}),
  });
  const rpc = new RpcRegistry();
  apns.register(rpc);
  const auth = (credential: string) => ({ credential, local: false, release() {} });
  return { data, apns, rpc, calls, auth };
}

it("persists APNs registrations with 0600 permissions, validates inputs, and enforces owner isolation", async (t) => {
  const { data, apns, rpc, auth } = makeFixture(t);

  // Invalid token rejected
  const badToken = await rpc.dispatch(
    "codexhost/apnsRegister",
    {
      args: {
        deviceId: "iphone-1",
        alertToken: "not-hex",
        environment: "production",
        preferences: {
          enabled: true,
          needsAttention: true,
          taskFinished: true,
          hideTitles: false,
          liveActivityEnabled: true,
        },
      },
    },
    auth("cred-a"),
  );
  assert.equal(badToken.ok, false);

  // Non-https gatewayUrl rejected
  const badUrl = await rpc.dispatch(
    "codexhost/apnsRegister",
    {
      args: {
        deviceId: "iphone-1",
        alertToken: ALERT_TOKEN_A,
        environment: "production",
        gatewayUrl: "http://insecure.example/v2/push/apns",
        preferences: {
          enabled: true,
          needsAttention: true,
          taskFinished: true,
          hideTitles: false,
          liveActivityEnabled: true,
        },
      },
    },
    auth("cred-a"),
  );
  assert.equal(badUrl.ok, false);

  // Valid registration defaults gatewayUrl and persists with 0600 mode
  const okReg = await rpc.dispatch(
    "codexhost/apnsRegister",
    {
      args: {
        deviceId: "iphone-1",
        alertToken: ALERT_TOKEN_A.toUpperCase(),
        pushToStartToken: START_TOKEN_A,
        activityToken: ACTIVITY_TOKEN_A,
        environment: "sandbox",
        preferences: {
          enabled: true,
          needsAttention: true,
          taskFinished: true,
          hideTitles: false,
          liveActivityEnabled: true,
        },
      },
    },
    auth("cred-a"),
  );
  assert.deepEqual(okReg, {
    ok: true,
    value: { registered: true, devices: 1, hostId: "host-mac-1" },
  });
  // Windows reports DOS attributes through stat.mode, not POSIX permission bits.
  if (process.platform !== "win32") {
    const fileMode = statSync(data.path("apns-devices.json")).mode & 0o777;
    assert.equal(fileMode, 0o600);
  }
  const stored = apns.listDevices()[0];
  assert.equal(stored?.gatewayUrl, DEFAULT_APNS_GATEWAY_URL);
  assert.equal(stored?.alertToken, ALERT_TOKEN_A);
  assert.equal(stored?.activityToken, ACTIVITY_TOKEN_A);

  // Explicit empty activityToken clears active activityToken while keeping other tokens
  await rpc.dispatch(
    "codexhost/apnsRegister",
    {
      args: {
        deviceId: "iphone-1",
        activityToken: "",
        environment: "sandbox",
        preferences: {
          enabled: true,
          needsAttention: true,
          taskFinished: true,
          hideTitles: false,
          liveActivityEnabled: true,
        },
      },
    },
    auth("cred-a"),
  );
  assert.equal(apns.listDevices()[0]?.activityToken, undefined);
  assert.equal(apns.listDevices()[0]?.alertToken, ALERT_TOKEN_A);

  // Different credential cannot overwrite or unregister iphone-1
  const hijack = await rpc.dispatch(
    "codexhost/apnsRegister",
    {
      args: {
        deviceId: "iphone-1",
        alertToken: ALERT_TOKEN_B,
        environment: "production",
        preferences: {
          enabled: true,
          needsAttention: true,
          taskFinished: true,
          hideTitles: false,
          liveActivityEnabled: false,
        },
      },
    },
    auth("cred-b"),
  );
  assert.equal(hijack.ok, false);

  const foreignUnreg = await rpc.dispatch(
    "codexhost/apnsUnregister",
    { args: { deviceId: "iphone-1" } },
    auth("cred-b"),
  );
  assert.deepEqual(foreignUnreg, { ok: true, value: { registered: false, devices: 1 } });

  // Owner can unregister
  const ownUnreg = await rpc.dispatch(
    "codexhost/apnsUnregister",
    { args: { deviceId: "iphone-1" } },
    auth("cred-a"),
  );
  assert.deepEqual(ownUnreg, { ok: true, value: { registered: false, devices: 0 } });
});

it("filters alerts by preference, respects hideTitles, clears gone alertToken, and drops revoked owners", async (t) => {
  let activeCred = "cred-a";
  let goneNext = false;
  const { apns, rpc, calls, auth } = makeFixture(t, {
    hostId: "node-xyz",
    hostName: "Work MacBook",
    isOwnerValid: (owner) => owner === activeCred,
    responder: () =>
      goneNext
        ? { status: 410, body: { ok: false, gone: true, reason: "Unregistered" } }
        : { status: 200, body: { ok: true, apnsId: "id-ok" } },
  });

  // Device 1: needsAttention only, hideTitles=true
  await rpc.dispatch(
    "codexhost/apnsRegister",
    {
      args: {
        deviceId: "iphone-private",
        alertToken: ALERT_TOKEN_A,
        environment: "production",
        preferences: {
          enabled: true,
          needsAttention: true,
          taskFinished: false,
          hideTitles: true,
          liveActivityEnabled: false,
        },
      },
    },
    auth("cred-a"),
  );
  // Device 2: taskFinished only, hideTitles=false
  await rpc.dispatch(
    "codexhost/apnsRegister",
    {
      args: {
        deviceId: "iphone-full",
        alertToken: ALERT_TOKEN_B,
        environment: "sandbox",
        preferences: {
          enabled: true,
          needsAttention: false,
          taskFinished: true,
          hideTitles: false,
          liveActivityEnabled: false,
        },
      },
    },
    auth("cred-a"),
  );

  // Approval -> only iphone-private receives it, with time-sensitive + hidden title
  assert.equal(
    await apns.notify({
      kind: "approval",
      title: "Secret Repo Refactor",
      body: "待授权",
      sessionId: "sess-1",
      tag: "sess-1",
    }),
    1,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.body.deviceToken, ALERT_TOKEN_A);
  const payload0 = calls[0]?.body.payload as {
    aps: {
      alert: { title: string; subtitle?: string; body: string };
      "interruption-level": string;
    };
    codexhost: { kind: string; hostId: string; sessionId: string; roomId: string };
  };
  assert.equal(payload0.aps.alert.title, "Work MacBook");
  assert.equal(payload0.aps.alert.subtitle, undefined);
  assert.equal(payload0.aps.alert.body, "待授权");
  assert.equal(payload0.aps["interruption-level"], "time-sensitive");
  assert.deepEqual(payload0.codexhost, {
    kind: "approval",
    hostId: "node-xyz",
    sessionId: "sess-1",
    roomId: "",
  });

  // Turn finished -> only iphone-full receives it, with active + real title
  assert.equal(
    await apns.notify({
      kind: "turn",
      title: "Build Feature",
      body: "已回复",
      sessionId: "sess-2",
      roomId: "room-9",
      tag: "sess-2",
    }),
    1,
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.body.deviceToken, ALERT_TOKEN_B);
  const payload1 = calls[1]?.body.payload as {
    aps: {
      alert: { title: string; subtitle?: string; body: string };
      "interruption-level": string;
    };
    codexhost: { kind: string; hostId: string; sessionId: string; roomId: string };
  };
  assert.equal(payload1.aps.alert.title, "Build Feature");
  assert.equal(payload1.aps.alert.subtitle, "Work MacBook");
  assert.equal(payload1.aps["interruption-level"], "active");
  assert.equal(payload1.codexhost.roomId, "room-9");

  // Test RPC respects hideTitles
  const testRes = await rpc.dispatch(
    "codexhost/apnsTest",
    { args: { deviceId: "iphone-private" } },
    auth("cred-a"),
  );
  assert.deepEqual(testRes, { ok: true, value: { sent: 1 } });
  const testPayload = calls[2]?.body.payload as { aps: { alert: { title: string } } };
  assert.equal(testPayload.aps.alert.title, "Work MacBook");

  // 410 gone clears only the stale alertToken
  goneNext = true;
  assert.equal(
    await apns.notify({
      kind: "question",
      title: "Q",
      body: "待回答",
      sessionId: "sess-3",
    }),
    0,
  );
  assert.equal(
    apns.listDevices().find((d) => d.deviceId === "iphone-private")?.alertToken,
    undefined,
  );

  // Revoking credential blocks and drops remaining device
  goneNext = false;
  activeCred = "cred-rotated";
  assert.equal(apns.hasActiveAlertDevices, false);
  apns.dropOwner("cred-a");
  assert.equal(apns.deviceCount, 0);
});

it("replaces alerts per session, including sessions on the same connected computer", async (t) => {
  const { apns, rpc, calls } = makeFixture(t);
  await rpc.dispatch("codexhost/apnsRegister", {
    args: {
      deviceId: "iphone",
      alertToken: ALERT_TOKEN_A,
      environment: "production",
      preferences: {
        enabled: true,
        needsAttention: true,
        taskFinished: true,
        hideTitles: false,
        liveActivityEnabled: false,
      },
    },
  });

  const peerHostId = "remote-peer:6fa5f2c2-9ad2-48e4-9412-9cfa6f0a20de";
  const first = remoteSessionId(peerHostId, "a8e55e90-fdd2-43d9-8e8b-f1cd7e68fa68");
  const second = remoteSessionId(peerHostId, "0b1d6f3e-52a7-4c0e-b0a4-6d2f6a1c9e57");
  for (const tag of [first, second, first, "local-session"]) {
    await apns.notify({ kind: "approval", title: "Task", body: "待授权", tag });
  }

  const [firstId, secondId, repeatedId, localId] = calls.map((call) => call.body.collapseId);
  assert.notEqual(firstId, secondId);
  assert.equal(repeatedId, firstId);
  assert.equal(localId, "local-session");
  // The gateways reject a collapseId over 64 bytes.
  assert.ok(Buffer.byteLength(String(firstId)) <= 64);
});

it("triggers ChPushNotifications when APNs device is enabled even with zero Web Push subscriptions", async (t) => {
  const { apns, rpc, calls } = makeFixture(t);
  await rpc.dispatch("codexhost/apnsRegister", {
    args: {
      deviceId: "iphone-1",
      alertToken: ALERT_TOKEN_A,
      environment: "production",
      preferences: {
        enabled: true,
        needsAttention: true,
        taskFinished: true,
        hideTitles: false,
        liveActivityEnabled: false,
      },
    },
  });

  const host = new FakeChChannel();
  const row = host.add("thread-apns-1", "/workspace", "Deploy APNs");
  const webPush = {
    subscriptionCount: 0,
    hasMutedChildSessions: false,
    async notify() {
      throw new Error("must not call webPush when subscriptionCount is 0");
    },
  };
  const notifications = new ChPushNotifications(host.realtime, webPush, { apns });
  t.after(() => notifications.close());

  host.changed(row.id, "turn/completed");
  await delay(0);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.body.pushType, "alert");
  const payload = calls[0]?.body.payload as {
    aps: { alert: { title: string; body: string } };
    codexhost: { kind: string; sessionId: string };
  };
  assert.equal(payload.aps.alert.title, "Deploy APNs");
  assert.equal(payload.aps.alert.body, "已回复");
  assert.equal(payload.codexhost.kind, "turn");
  assert.equal(payload.codexhost.sessionId, row.id);
});

it("tracks Live Activity push-to-start, priority arbitration, update, end, and gone token cleanup", async (t) => {
  let nowMs = 1_798_030_000_000;
  let goneToken: string | undefined;
  const { apns, rpc, calls } = makeFixture(t, {
    hostId: "host-live-1",
    hostName: "Dev Mac",
    now: () => nowMs,
    responder: (call) =>
      call.body.deviceToken === goneToken
        ? { status: 410, body: { ok: false, gone: true, reason: "Unregistered" } }
        : { status: 200, body: { ok: true, apnsId: "la-1" } },
  });

  // Register device with pushToStartToken only (no activityToken yet)
  await rpc.dispatch("codexhost/apnsRegister", {
    args: {
      deviceId: "iphone-la",
      alertToken: ALERT_TOKEN_A,
      pushToStartToken: START_TOKEN_A,
      environment: "production",
      preferences: {
        enabled: true,
        needsAttention: true,
        taskFinished: true,
        hideTitles: false,
        liveActivityEnabled: true,
      },
    },
  });

  const host = new FakeChChannel();
  const row1 = host.add("thread-1", "/workspace", "Refactor Router");
  row1.turns = [{ id: "t1", status: "inProgress", items: [] }];
  const row2 = host.add("thread-2", "/workspace", "Fix Tests");
  row2.turns = [{ id: "t2", status: "inProgress", items: [] }];

  const tracker = new ApnsLiveActivityTracker(host.realtime, apns, {
    debounceMs: 25,
    now: () => nowMs,
  });
  t.after(() => tracker.close());

  // 1. Idle -> Active: triggers push-to-start with attributes-type & attributes
  host.changed(row1.id, "turn/started");
  await delay(60);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.body.deviceToken, START_TOKEN_A);
  assert.equal(calls[0]?.body.pushType, "liveactivity");
  const startAps = (calls[0]?.body.payload as { aps: Record<string, unknown> }).aps;
  assert.equal(startAps.event, "start");
  assert.equal(startAps["attributes-type"], "CodexHostLiveActivityAttributes");
  assert.deepEqual(startAps.attributes, { hostId: "host-live-1", hostName: "Dev Mac" });
  assert.equal(startAps["stale-date"], 1_798_030_000 + 1800);
  assert.deepEqual(startAps["content-state"], {
    phase: "running",
    title: "Refactor Router",
    subtitle: "运行中",
    runningCount: 1,
    pendingCount: 0,
    sessionId: "thread-1",
    roomId: "",
    updatedAt: 1_798_030_000,
  });

  // 2. iOS reports live activityToken -> subsequent flush sends `update`
  nowMs += 5_000;
  await rpc.dispatch("codexhost/apnsRegister", {
    args: {
      deviceId: "iphone-la",
      activityToken: ACTIVITY_TOKEN_A,
      environment: "production",
      preferences: {
        enabled: true,
        needsAttention: true,
        taskFinished: true,
        hideTitles: false,
        liveActivityEnabled: true,
      },
    },
  });

  // Thread 2 starts AND requests approval -> needs_you preempts running!
  const approval: ClientInteraction = {
    threadId: row2.id,
    requestId: 7,
    kind: "approval",
    interaction: { type: "approval", title: "Run shell?", actions: [] },
    request: { method: "item/commandExecution/requestApproval" },
  };
  host.pending = [approval];
  host.changed(row2.id, "turn/started");
  host.changed(row2.id, "item/commandExecution/requestApproval");
  await delay(60);

  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.body.deviceToken, ACTIVITY_TOKEN_A);
  const updateAps = (calls[1]?.body.payload as { aps: Record<string, unknown> }).aps;
  assert.equal(updateAps.event, "update");
  assert.deepEqual(updateAps["content-state"], {
    phase: "needs_you",
    title: "Fix Tests",
    subtitle: "等待处理",
    runningCount: 2,
    pendingCount: 1,
    sessionId: "thread-2",
    roomId: "",
    updatedAt: 1_798_030_005,
  });

  // 3. Resolve approval and finish both turns -> sends `end` with dismissal-date +90, stale-date +120
  nowMs += 10_000;
  host.pending = [];
  row1.turns = [{ id: "t1", status: "completed", items: [] }];
  row2.turns = [{ id: "t2", status: "completed", items: [] }];
  host.changed(row2.id, "serverRequest/resolved");
  host.changed(row1.id, "turn/completed");
  host.changed(row2.id, "turn/completed");
  await delay(60);

  assert.equal(calls.length, 3);
  const endAps = (calls[2]?.body.payload as { aps: Record<string, unknown> }).aps;
  assert.equal(endAps.event, "end");
  assert.equal(endAps["dismissal-date"], 1_798_030_015 + 90);
  assert.equal(endAps["stale-date"], 1_798_030_015 + 120);
  assert.equal((endAps["content-state"] as { phase: string }).phase, "completed");

  // 4. Gone activityToken cleans ONLY activityToken, preserving alertToken and pushToStartToken
  nowMs += 5_000;
  goneToken = ACTIVITY_TOKEN_A;
  row1.turns = [{ id: "t3", status: "inProgress", items: [] }];
  host.changed(row1.id, "turn/started");
  await delay(60);

  const deviceAfterGone = apns.listDevices().find((d) => d.deviceId === "iphone-la");
  assert.equal(deviceAfterGone?.activityToken, undefined);
  assert.equal(deviceAfterGone?.alertToken, ALERT_TOKEN_A);
  assert.equal(deviceAfterGone?.pushToStartToken, START_TOKEN_A);
});

it("rejects SSRF/wrong-path gatewayUrl and runs Live Activity independently when alert notifications are off", async (t) => {
  const { apns, rpc, calls, auth } = makeFixture(t);
  const basePrefs = {
    enabled: false,
    needsAttention: true,
    taskFinished: true,
    hideTitles: false,
    liveActivityEnabled: true,
  };

  for (const badUrl of [
    "https://127.0.0.1:8443/v2/push/apns",
    "https://169.254.169.254/v2/push/apns",
    "https://10.0.0.5/v2/push/apns",
    "https://localhost/v2/push/apns",
    "https://app.chost.dev/v2/other",
    "https://app.chost.dev/v2/push/apns?x=1",
  ]) {
    const res = await rpc.dispatch(
      "codexhost/apnsRegister",
      {
        args: {
          deviceId: "iphone-ssrf",
          pushToStartToken: START_TOKEN_A,
          environment: "production",
          gatewayUrl: badUrl,
          preferences: basePrefs,
        },
      },
      auth("cred-a"),
    );
    assert.equal(res.ok, false, `expected gatewayUrl ${badUrl} to be rejected`);
  }

  // Register with alerts disabled (enabled=false) but Dynamic Island enabled (liveActivityEnabled=true)
  const okRes = await rpc.dispatch(
    "codexhost/apnsRegister",
    {
      args: {
        deviceId: "iphone-la-only",
        pushToStartToken: START_TOKEN_A,
        environment: "production",
        gatewayUrl: DEFAULT_APNS_GATEWAY_URL,
        preferences: basePrefs,
      },
    },
    auth("cred-a"),
  );
  assert.equal(okRes.ok, true);
  assert.equal(apns.hasActiveAlertDevices, false);
  assert.equal(apns.hasLiveActivityDevices, true);

  const host = new FakeChChannel();
  const row = host.add("thread-la-1", "/workspace", "Background Build");
  row.turns = [{ id: "t1", status: "inProgress", items: [] }];
  const tracker = new ApnsLiveActivityTracker(host.realtime, apns, { debounceMs: 15 });
  t.after(() => tracker.close());

  host.changed(row.id, "turn/started");
  await delay(60);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.body.pushType, "liveactivity");
  assert.equal(calls[0]?.body.deviceToken, START_TOKEN_A);
});

it("handles mid-task registration, same-epoch reset, gone fallback to start, and deferred/retried end", async (t) => {
  let nowMs = 1_798_040_000_000;
  let goneToken: string | undefined;
  let failEndOnce = false;
  const { apns, rpc, calls } = makeFixture(t, {
    hostId: "host-edge",
    hostName: "Edge Mac",
    now: () => nowMs,
    responder: (call) => {
      if (call.body.deviceToken === goneToken) {
        return { status: 410, body: { ok: false, gone: true, reason: "Unregistered" } };
      }
      const aps = (call.body.payload as { aps?: { event?: string } }).aps;
      if (aps?.event === "end" && failEndOnce) {
        failEndOnce = false;
        return { status: 502, body: { ok: false, reason: "upstream_error" } };
      }
      return { status: 200, body: { ok: true, apnsId: "la-edge" } };
    },
  });

  const host = new FakeChChannel();
  const row1 = host.add("thread-1", "/workspace", "Task One");
  row1.turns = [{ id: "t1", status: "inProgress", items: [] }];
  const tracker = new ApnsLiveActivityTracker(host.realtime, apns, {
    debounceMs: 15,
    now: () => nowMs,
  });
  t.after(() => tracker.close());

  // 1. Task starts BEFORE any Live Activity device is registered.
  host.changed(row1.id, "turn/started");
  await delay(30);
  assert.equal(calls.length, 0);

  // Registering first device mid-task immediately triggers push-to-start.
  await rpc.dispatch("codexhost/apnsRegister", {
    args: {
      deviceId: "iphone-late",
      pushToStartToken: START_TOKEN_A,
      environment: "production",
      preferences: {
        enabled: false,
        needsAttention: true,
        taskFinished: true,
        hideTitles: false,
        liveActivityEnabled: true,
      },
    },
  });
  await delay(50);
  assert.equal(calls.length, 1);
  assert.equal((calls[0]?.body.payload as { aps: Record<string, unknown> }).aps.event, "start");

  // 2. Task ends BEFORE activityToken arrives; later activityToken registration delivers `end`.
  nowMs += 5_000;
  row1.turns = [{ id: "t1", status: "completed", items: [] }];
  host.changed(row1.id, "turn/completed");
  await delay(50);
  assert.equal(calls.length, 1);

  failEndOnce = true;
  await rpc.dispatch("codexhost/apnsRegister", {
    args: {
      deviceId: "iphone-late",
      activityToken: ACTIVITY_TOKEN_A,
      environment: "production",
      preferences: {
        enabled: false,
        needsAttention: true,
        taskFinished: true,
        hideTitles: false,
        liveActivityEnabled: true,
      },
    },
  });
  await delay(50);
  assert.equal(calls.length, 2);
  assert.equal((calls[1]?.body.payload as { aps: Record<string, unknown> }).aps.event, "end");

  // First `end` failed with 502; subsequent flush retries and clears pending end.
  await tracker.flush();
  assert.equal(calls.length, 3);
  assert.equal((calls[2]?.body.payload as { aps: Record<string, unknown> }).aps.event, "end");
  await tracker.flush();
  assert.equal(calls.length, 3);

  // 3. Stale activityToken returning 410 falls back immediately to push-to-start.
  nowMs += 5_000;
  goneToken = ACTIVITY_TOKEN_A;
  row1.turns = [{ id: "t2", status: "inProgress", items: [] }];
  host.changed(row1.id, "turn/started");
  await delay(50);
  assert.equal(calls.length, 5);
  assert.equal(calls[3]?.body.deviceToken, ACTIVITY_TOKEN_A);
  assert.equal(calls[4]?.body.deviceToken, START_TOKEN_A);
  assert.equal((calls[4]?.body.payload as { aps: Record<string, unknown> }).aps.event, "start");

  // 4. Same-epoch hello(reset=true) re-reads tracked thread snapshot and sends `end`.
  goneToken = undefined;
  await rpc.dispatch("codexhost/apnsRegister", {
    args: {
      deviceId: "iphone-late",
      activityToken: ACTIVITY_TOKEN_A,
      environment: "production",
      preferences: {
        enabled: false,
        needsAttention: true,
        taskFinished: true,
        hideTitles: false,
        liveActivityEnabled: true,
      },
    },
  });
  await delay(40);
  const countBeforeReset = calls.length;
  row1.turns = [{ id: "t2", status: "completed", items: [] }];
  for (const listener of host.listeners) {
    listener({
      type: "hello",
      version: 1,
      cursor: { epoch: host.epoch, sequence: host.sequence },
      reset: true,
    });
  }
  await delay(60);
  const postResetEnds = calls
    .slice(countBeforeReset)
    .filter((c) => (c.body.payload as { aps: { event?: string } }).aps.event === "end");
  assert.equal(postResetEnds.length, 1);
});

it("blocks hostnames resolving to private IPs, protects cross-owner capacity, and binds gateway auth to its origin", async (t) => {
  // DNS SSRF guard blocks before fetchImpl is invoked.
  const ssrf = makeFixture(t, {
    resolveHostname: async () => [{ address: "10.20.30.40", family: 4 }],
  });
  await ssrf.rpc.dispatch(
    "codexhost/apnsRegister",
    {
      args: {
        deviceId: "iphone-dns",
        alertToken: ALERT_TOKEN_A,
        environment: "production",
        gatewayUrl: "https://evil.example.com/v2/push/apns",
        preferences: {
          enabled: true,
          needsAttention: true,
          taskFinished: true,
          hideTitles: false,
          liveActivityEnabled: false,
        },
      },
    },
    ssrf.auth("cred-a"),
  );
  assert.equal(await ssrf.apns.notify({ kind: "turn", title: "T", body: "B", sessionId: "s1" }), 0);
  assert.equal(ssrf.calls.length, 0);

  // Capacity eviction never removes another owner's devices.
  const cap = makeFixture(t);
  const basePrefs = {
    enabled: true,
    needsAttention: true,
    taskFinished: true,
    hideTitles: false,
    liveActivityEnabled: false,
  };
  for (let i = 0; i < 32; i += 1) {
    const res = await cap.rpc.dispatch(
      "codexhost/apnsRegister",
      {
        args: {
          deviceId: `owner-a-${String(i)}`,
          alertToken: ALERT_TOKEN_A,
          environment: "production",
          preferences: basePrefs,
        },
      },
      cap.auth("cred-a"),
    );
    assert.equal(res.ok, true);
  }
  const evictedAttempt = await cap.rpc.dispatch(
    "codexhost/apnsRegister",
    {
      args: {
        deviceId: "owner-b-0",
        alertToken: ALERT_TOKEN_B,
        environment: "production",
        preferences: basePrefs,
      },
    },
    cap.auth("cred-b"),
  );
  assert.equal(evictedAttempt.ok, false);
  assert.equal(cap.apns.deviceCount, 32);
  assert.ok(cap.apns.listDevices().every((d) => d.owner === "cred-a"));

  // Protected apns-gateway.json binds bearer token strictly to its configured gateway origin.
  const root = mkdtempSync(join(tmpdir(), "codexhost-apns-stack-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  data.writeJson(
    "apns-gateway.json",
    { gatewayUrl: "https://relay.example.org/v2/push/apns", authToken: "relay-secret-123" },
    { mode: 0o600 },
  );
  const stackCalls: CapturedGatewayCall[] = [];
  const stack = createWebNotificationStack({
    data,
    events: new EventHub(),
    localCredential: "local",
    hostId: () => "h1",
    hostName: () => "Mac",
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      stackCalls.push({
        url:
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true, apnsId: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
  t.after(() => stack.close());
  const stackRpc = new RpcRegistry();
  stack.register(stackRpc);
  await stackRpc.dispatch("codexhost/apnsRegister", {
    args: {
      deviceId: "trusted-dev",
      alertToken: ALERT_TOKEN_A,
      environment: "production",
      gatewayUrl: "https://relay.example.org/v2/push/apns",
      preferences: basePrefs,
    },
  });
  await stackRpc.dispatch("codexhost/apnsRegister", {
    args: {
      deviceId: "other-dev",
      alertToken: ALERT_TOKEN_B,
      environment: "production",
      gatewayUrl: "https://public.other.org/v2/push/apns",
      preferences: basePrefs,
    },
  });
  assert.equal(await stack.apns.notify({ kind: "turn", title: "Hi", body: "Done" }), 2);
  const trustedCall = stackCalls.find((c) => c.url.startsWith("https://relay.example.org"));
  const otherCall = stackCalls.find((c) => c.url.startsWith("https://public.other.org"));
  assert.equal(trustedCall?.headers.get("authorization"), "Bearer relay-secret-123");
  assert.equal(otherCall?.headers.get("authorization"), null);
});

it("forwards stable eventId onto codexhost/notification EventHub emissions alongside shellStream", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-eventid-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const host = new FakeChChannel();
  const row = host.add("thread-eventid-1", "/workspace", "EventId Forwarding");

  const emitted: Array<{ event: string; args: unknown[] }> = [];
  const events = new EventHub();
  Object.defineProperty(events, "clientCount", { get: () => 1 });
  const originalEmit = events.emit.bind(events);
  events.emit = ((event: string, ...args: unknown[]) => {
    emitted.push({ event, args });
    return originalEmit(event, ...args);
  }) as EventHub["emit"];

  const stack = createWebNotificationStack({
    data,
    events,
    realtime: host.realtime,
    localCredential: "local",
    hostId: () => "h1",
    hostName: () => "Mac",
  });
  t.after(() => stack.close());

  const publishedEventIds: string[] = [];
  const originalPublish = stack.shellStream.publish.bind(stack.shellStream);
  stack.shellStream.publish = ((eventId, message) => {
    publishedEventIds.push(eventId);
    return originalPublish(eventId, message);
  }) as typeof stack.shellStream.publish;

  host.changed(row.id, "turn/completed");
  await delay(10);

  const notificationEmit = emitted.find((entry) => entry.event === "codexhost/notification");
  assert.ok(notificationEmit !== undefined, "expected codexhost/notification emission");
  const payload = notificationEmit.args[0] as {
    eventId?: string;
    title: string;
    sessionId?: string;
    kind: string;
  };
  assert.equal(typeof payload.eventId, "string");
  assert.match(payload.eventId!, /^[0-9a-f]{32}$/u);
  assert.equal(payload.eventId, publishedEventIds[0]);
  assert.equal(payload.title, "EventId Forwarding");
  assert.equal(payload.sessionId, row.id);
  assert.equal(payload.kind, "turn");
});

it("allows TUN Fake-IP addresses only for the exact default official APNs gateway URL", async (t) => {
  const basePrefs = {
    enabled: true,
    needsAttention: true,
    taskFinished: true,
    hideTitles: false,
    liveActivityEnabled: false,
  };
  const registerAndTest = async (
    gatewayUrl: string,
    addresses: readonly { readonly address: string; readonly family: number }[],
  ) => {
    const fx = makeFixture(t, {
      resolveHostname: async () => addresses,
    });
    const reg = await fx.rpc.dispatch(
      "codexhost/apnsRegister",
      {
        args: {
          deviceId: "iphone-fakeip",
          alertToken: ALERT_TOKEN_A,
          environment: "production",
          gatewayUrl,
          preferences: basePrefs,
        },
      },
      fx.auth("cred-a"),
    );
    assert.equal(reg.ok, true, `expected registration to succeed for ${gatewayUrl}`);
    const testRes = await fx.rpc.dispatch(
      "codexhost/apnsTest",
      { args: { deviceId: "iphone-fakeip" } },
      fx.auth("cred-a"),
    );
    return { testRes, calls: fx.calls };
  };

  // Official default gateway allows TUN Fake-IP ranges (198.18.0.0/15, fd00::/8) with redirect=error.
  for (const fakeIp of [
    { address: "198.18.0.1", family: 4 },
    { address: "198.19.255.254", family: 4 },
    { address: "fd00::1", family: 6 },
  ]) {
    const { testRes, calls } = await registerAndTest(DEFAULT_APNS_GATEWAY_URL, [fakeIp]);
    assert.deepEqual(testRes, { ok: true, value: { sent: 1 } }, `expected ${fakeIp.address}`);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, DEFAULT_APNS_GATEWAY_URL);
    assert.equal(calls[0]?.redirect, "error");
  }

  // Official default gateway still blocks loopback, RFC1918, and non-fd00 ULA addresses.
  for (const blockedIp of [
    { address: "127.0.0.1", family: 4 },
    { address: "10.0.0.1", family: 4 },
    { address: "fc00::1", family: 6 },
    { address: "fe80::1", family: 6 },
  ]) {
    const { testRes, calls } = await registerAndTest(DEFAULT_APNS_GATEWAY_URL, [blockedIp]);
    assert.deepEqual(
      testRes,
      { ok: true, value: { sent: 0, reason: "gateway_address_blocked" } },
      `expected ${blockedIp.address} to be blocked even for default gateway`,
    );
    assert.equal(calls.length, 0);
  }

  // Non-default custom gateway URLs remain strictly blocked for Fake-IP and loopback addresses.
  for (const customUrl of [
    "https://evil.example.com/v2/push/apns",
    "https://push.chost.dev:8443/v2/push/apns",
    "https://push.chost.dev.evil.com/v2/push/apns",
  ]) {
    for (const addr of [
      { address: "198.18.0.1", family: 4 },
      { address: "fd00::1", family: 6 },
      { address: "127.0.0.1", family: 4 },
    ]) {
      const { testRes, calls } = await registerAndTest(customUrl, [addr]);
      assert.deepEqual(
        testRes,
        { ok: true, value: { sent: 0, reason: "gateway_address_blocked" } },
        `expected ${customUrl} -> ${addr.address} to be blocked`,
      );
      assert.equal(calls.length, 0);
    }
  }
});

it("defaults ApnsPushNotifier hostId to persistent relayIdentity and wires hostId/hostName through createWebNotificationStack", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-apns-stack-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const defaultApns = new ApnsPushNotifier(data);
  assert.ok(defaultApns.hostId.length > 0, "default hostId must fall back to relayIdentity");

  const host = new FakeChChannel();
  const row = host.add("thread-stack", "/workspace", "Deploy Job");
  const events = new EventHub();
  Object.defineProperty(events, "clientCount", { get: () => 1 });
  const notified: Array<Record<string, unknown>> = [];
  const originalEmit = events.emit.bind(events);
  events.emit = ((event: string, ...args: unknown[]) => {
    if (event === "codexhost/notification" && args[0] && typeof args[0] === "object") {
      notified.push(args[0] as Record<string, unknown>);
    }
    return originalEmit(event, ...args);
  }) as EventHub["emit"];
  const stack = createWebNotificationStack({
    data,
    events,
    realtime: host.realtime,
    localCredential: "local",
    hostId: () => "host-stack-abc",
    hostName: () => "Home Mac Mini",
  });
  t.after(() => stack.close());

  host.changed(row.id, "turn/completed");
  await delay(0);

  assert.equal(notified.length, 1);
  assert.equal(notified[0]?.hostId, "host-stack-abc");
  assert.equal(notified[0]?.hostName, "Home Mac Mini");
  assert.equal(notified[0]?.url, "./?hostId=host-stack-abc&session=thread-stack");
});

it("prefers explicit collapseId over tag and falls back to tag when omitted", async (t) => {
  const { apns, rpc, calls } = makeFixture(t);
  await rpc.dispatch("codexhost/apnsRegister", {
    args: {
      deviceId: "iphone",
      alertToken: ALERT_TOKEN_A,
      environment: "production",
      preferences: {
        enabled: true,
        needsAttention: true,
        taskFinished: true,
        hideTitles: false,
        liveActivityEnabled: false,
      },
    },
  });

  const explicit = "a1".repeat(32);
  await apns.notify({
    kind: "turn",
    title: "Task",
    body: "已回复",
    tag: "web-remote:very-different-tag",
    collapseId: explicit,
  });
  await apns.notify({
    kind: "turn",
    title: "Task",
    body: "已回复",
    tag: "fallback-tag",
  });

  assert.equal(calls[0]?.body.collapseId, explicit);
  assert.equal(calls[1]?.body.collapseId, "fallback-tag");
});

it("emits identical APNs collapseId from source and watchPeer hosts for the same event", async (t) => {
  const rootB = mkdtempSync(join(tmpdir(), "codexhost-apns-dedupe-b-"));
  const rootA = mkdtempSync(join(tmpdir(), "codexhost-apns-dedupe-a-"));
  const rootC = mkdtempSync(join(tmpdir(), "codexhost-apns-dedupe-c-"));
  t.after(() => {
    rmSync(rootB, { recursive: true, force: true });
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootC, { recursive: true, force: true });
  });

  const sharedHostB = new FakeChChannel();
  const rowB = sharedHostB.add("thread-shared-1", "/workspace", "Build iOS");
  rowB.turns = [{ id: "turn-1", status: "completed", items: [] }];

  const capturedB: Array<Record<string, unknown>> = [];
  const capturedA: Array<Record<string, unknown>> = [];
  const capturedC: Array<Record<string, unknown>> = [];
  const makeFetch =
    (sink: Array<Record<string, unknown>>): typeof fetch =>
    async (_url, init) => {
      sink.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true, apnsId: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

  const stackB = createWebNotificationStack({
    data: new DataDir(rootB),
    events: new EventHub(),
    realtime: sharedHostB.realtime,
    localCredential: "local",
    hostId: () => "relay-host-b",
    hostName: () => "Office Windows",
    fetchImpl: makeFetch(capturedB),
  });
  const stackA = createWebNotificationStack({
    data: new DataDir(rootA),
    events: new EventHub(),
    localCredential: "local",
    hostId: () => "relay-host-a",
    hostName: () => "Home Mac",
    fetchImpl: makeFetch(capturedA),
  });
  const stackC = createWebNotificationStack({
    data: new DataDir(rootC),
    events: new EventHub(),
    localCredential: "local",
    hostId: () => "relay-host-c",
    hostName: () => "Laptop",
    fetchImpl: makeFetch(capturedC),
  });
  const peerIdFromA = "remote-peer:peer-b-from-a";
  const peerIdFromC = "remote-peer:different-name-for-b";
  const watcherA = stackA.watchPeer(peerIdFromA, sharedHostB.realtime);
  const watcherC = stackC.watchPeer(peerIdFromC, sharedHostB.realtime);
  t.after(() => {
    watcherA.close();
    watcherC.close();
    stackA.close();
    stackB.close();
    stackC.close();
  });

  const registerPayload = {
    args: {
      deviceId: "iphone-dual",
      alertToken: ALERT_TOKEN_A,
      environment: "production",
      gatewayUrl: DEFAULT_APNS_GATEWAY_URL,
      preferences: {
        enabled: true,
        needsAttention: true,
        taskFinished: true,
        hideTitles: false,
        liveActivityEnabled: false,
      },
    },
  };
  const rpcB = new RpcRegistry();
  const rpcA = new RpcRegistry();
  const rpcC = new RpcRegistry();
  stackB.register(rpcB);
  stackA.register(rpcA);
  stackC.register(rpcC);
  await rpcB.dispatch("codexhost/apnsRegister", registerPayload);
  await rpcA.dispatch("codexhost/apnsRegister", registerPayload);
  await rpcC.dispatch("codexhost/apnsRegister", registerPayload);

  // Trigger turn/completed on B; B local + A watchPeer + C watchPeer all observe the same event.
  sharedHostB.changed(rowB.id, "turn/completed");
  await delay(10);

  // Verify A (single-bind scenario) still points to A + mapped remoteSessionId, while B points to B + raw threadId.
  const payloadB = capturedB[0]?.payload as { codexhost: { hostId: string; sessionId: string } };
  const payloadA = capturedA[0]?.payload as { codexhost: { hostId: string; sessionId: string } };
  assert.equal(payloadB?.codexhost.hostId, "relay-host-b");
  assert.equal(payloadB?.codexhost.sessionId, rowB.id);
  assert.equal(payloadA?.codexhost.hostId, "relay-host-a");
  assert.equal(payloadA?.codexhost.sessionId, remoteSessionId(peerIdFromA, rowB.id));

  // Dual-bind scenario: B, A, and C must emit identical APNs collapseIds <= 64 bytes.
  const idB = String(capturedB[0]?.collapseId ?? "");
  const idA = String(capturedA[0]?.collapseId ?? "");
  const idC = String(capturedC[0]?.collapseId ?? "");
  assert.ok(idB.length > 0 && Buffer.byteLength(idB) <= 64);
  assert.equal(idA, idB);
  assert.equal(idC, idB);
});
