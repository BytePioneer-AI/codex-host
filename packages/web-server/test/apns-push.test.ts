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
  DEFAULT_APNS_GATEWAY_URL,
} from "../src/apns-push.ts";
import { ChPushNotifications } from "../src/ch-push-notifications.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry } from "../src/transport.ts";
import { FakeChChannel } from "./support/ch-channel.ts";

const ALERT_TOKEN_A = "aa".repeat(32);
const ALERT_TOKEN_B = "bb".repeat(32);
const START_TOKEN_A = "cc".repeat(32);
const ACTIVITY_TOKEN_A = "dd".repeat(32);

interface CapturedGatewayCall {
  url: string;
  body: Record<string, unknown>;
}

function makeFixture(
  t: TestContext,
  options: {
    responder?: (call: CapturedGatewayCall) => { status: number; body: Record<string, unknown> };
    hostId?: string;
    hostName?: string;
    isOwnerValid?: (owner: string) => boolean;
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
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const call: CapturedGatewayCall = { url, body };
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
  assert.deepEqual(okReg, { ok: true, value: { registered: true, devices: 1 } });
  const fileMode = statSync(data.path("apns-devices.json")).mode & 0o777;
  assert.equal(fileMode, 0o600);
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
    aps: { alert: { title: string; body: string }; "interruption-level": string };
    codexhost: { kind: string; hostId: string; sessionId: string; roomId: string };
  };
  assert.equal(payload0.aps.alert.title, "Work MacBook");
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
    aps: { alert: { title: string; body: string }; "interruption-level": string };
    codexhost: { kind: string; hostId: string; sessionId: string; roomId: string };
  };
  assert.equal(payload1.aps.alert.title, "Build Feature");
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
