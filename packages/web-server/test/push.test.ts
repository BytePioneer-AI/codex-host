import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import webpush from "web-push";
import type { HostClientUpdate } from "@codexhost/desktop-control";
import { ChPushNotifications, isSubagentSnapshotThread } from "../src/ch-push-notifications.ts";
import { PushNotifier, type PushMessage } from "../src/push.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry } from "../src/transport.ts";

function proxyEnvironment(t: TestContext, values: NodeJS.ProcessEnv) {
  const names = [
    "NODE_USE_ENV_PROXY",
    "https_proxy",
    "HTTPS_PROXY",
    "http_proxy",
    "HTTP_PROXY",
    "all_proxy",
    "ALL_PROXY",
    "no_proxy",
    "NO_PROXY",
  ];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const apply = (environment: NodeJS.ProcessEnv) => {
    // Windows environment names are case-insensitive: clear first, then
    // apply the supplied values so deletion of an alias cannot erase a value.
    for (const name of names) Reflect.deleteProperty(process.env, name);
    for (const [name, value] of Object.entries(environment)) {
      if (value !== undefined) process.env[name] = value;
    }
  };
  apply(values);
  t.after(() => apply(previous));
}

function fixture(t: TestContext, endpoints = ["https://push.example.test/device"]) {
  const root = mkdtempSync(join(tmpdir(), "codexhost-push-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  data.writeJson(
    "push-subscriptions.json",
    endpoints.map((endpoint) => ({
      endpoint,
      keys: { p256dh: "test-key", auth: "test-auth" },
      createdAt: 1,
    })),
  );
  return { data, push: new PushNotifier(data) };
}

it("sets a request timeout independently of the notification TTL", async (t) => {
  proxyEnvironment(t, {});
  const { push } = fixture(t);
  const send = t.mock.method(webpush, "sendNotification", async () => {});
  assert.equal(await push.notify({ kind: "test", title: "Test", body: "Body" }), 1);
  assert.equal(send.mock.calls.length, 1);
  assert.deepEqual(send.mock.calls[0]?.arguments[2], {
    TTL: 3600,
    urgency: "high",
    timeout: 10_000,
  });
});

it("sends a push test only to its requesting subscription", async (t) => {
  proxyEnvironment(t, {});
  const target = "https://push.example.test/device";
  const other = "https://push.example.test/other-device";
  const { push } = fixture(t, [target, other]);
  const send = t.mock.method(webpush, "sendNotification", async () => {});
  const rpc = new RpcRegistry();
  push.register(rpc);
  const auth = (credential: string) => ({ credential, local: false, release() {} });
  for (const [endpoint, credential] of [
    [target, "device-a"],
    [other, "device-b"],
  ] as const) {
    assert.equal(
      (
        await rpc.dispatch(
          "codexhost/pushSubscribe",
          { args: { subscription: { endpoint, keys: { p256dh: "p", auth: "a" } } } },
          auth(credential),
        )
      ).ok,
      true,
    );
  }

  const sent = await rpc.dispatch(
    "codexhost/pushTest",
    { args: { endpoint: target } },
    auth("device-a"),
  );
  assert.deepEqual(sent, { ok: true, value: { sent: 1 } });
  assert.deepEqual(
    send.mock.calls.map((call) => call.arguments[0]?.endpoint),
    [target],
  );

  for (const endpoint of [other, "missing"]) {
    assert.deepEqual(
      await rpc.dispatch("codexhost/pushTest", { args: { endpoint } }, auth("device-a")),
      { ok: true, value: { sent: 0 } },
    );
  }
  const invalid = {
    ok: false,
    error: {
      code: "push/invalid-subscription",
      message: "A PushSubscription endpoint is required",
      details: {},
    },
  };
  for (const args of [{}, { endpoint: undefined }, { endpoint: "" }]) {
    assert.deepEqual(await rpc.dispatch("codexhost/pushTest", { args }, auth("device-a")), invalid);
  }
  assert.equal(send.mock.calls.length, 1);
});

for (const [name, environment, expected] of [
  [
    "enabled",
    { NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://proxy.example.test:8080" },
    "http://proxy.example.test:8080",
  ],
  ["not enabled", { HTTPS_PROXY: "http://proxy.example.test:8080" }, undefined],
  [
    "disabled",
    { NODE_USE_ENV_PROXY: "0", HTTPS_PROXY: "http://proxy.example.test:8080" },
    undefined,
  ],
  [
    "bypassed",
    {
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: "http://proxy.example.test:8080",
      NO_PROXY: ".example.test",
    },
    undefined,
  ],
] as const) {
  it(`passes the resolved push proxy to web-push on every Node version: ${name}`, async (t) => {
    proxyEnvironment(t, environment);
    const { push } = fixture(t);
    const send = t.mock.method(webpush, "sendNotification", async () => {});
    assert.equal(await push.notify({ kind: "test", title: "Test", body: "Body" }), 1);
    const options = send.mock.calls[0]?.arguments[2];
    assert.equal(options?.proxy, expected);
    assert.equal(options?.timeout, 10_000);
  });
}

it(
  "routes real push delivery through CONNECT without resolving the endpoint locally",
  { timeout: 5_000 },
  async (t) => {
    const requests: string[] = [];
    const server = createServer();
    server.on("connect", (request, socket) => {
      requests.push(request.url ?? "");
      socket.end("HTTP/1.1 502 Test proxy\r\nContent-Length: 0\r\n\r\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    proxyEnvironment(t, {
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: `http://127.0.0.1:${address.port}`,
    });
    const { data } = fixture(t);
    const key = createECDH("prime256v1");
    key.generateKeys();
    data.writeJson("push-subscriptions.json", [
      {
        endpoint: "https://push.example.test/device",
        keys: {
          p256dh: key.getPublicKey().toString("base64url"),
          auth: randomBytes(16).toString("base64url"),
        },
        createdAt: 1,
      },
    ]);
    const push = new PushNotifier(data);
    t.mock.method(console, "error", () => {});
    assert.equal(await push.notify({ kind: "test", title: "Test", body: "Body" }), 0);
    assert.deepEqual(requests, ["push.example.test:443"]);
    assert.equal(push.subscriptionCount, 1);
  },
);

it("keeps subscriptions after a timeout so later notifications can succeed", async (t) => {
  const { push } = fixture(t);
  const log = t.mock.method(console, "error", () => {});
  let attempts = 0;
  t.mock.method(webpush, "sendNotification", async () => {
    if (attempts++ === 0) throw new Error("Socket timeout");
  });
  const message = { kind: "turn", title: "Test", body: "Body" } as const;
  assert.equal(await push.notify(message), 0);
  assert.equal(push.subscriptionCount, 1);
  assert.equal(log.mock.calls.length, 1);
  assert.equal(await push.notify(message), 1);
});

it("persists suppressSubagentNotifications via codexhost/pushPreferences and exposes it in pushConfig", async (t) => {
  const { data, push } = fixture(t);
  const rpc = new RpcRegistry();
  push.register(rpc);

  assert.equal(push.suppressSubagentNotifications, false);
  assert.deepEqual(await rpc.dispatch("codexhost/pushPreferences", { args: {} }), {
    ok: true,
    value: { suppressSubagentNotifications: false },
  });

  const configBefore = await rpc.dispatch("codexhost/pushConfig", { args: {} });
  assert.equal(configBefore.ok, true);
  if (configBefore.ok) {
    assert.equal(
      (configBefore.value as { suppressSubagentNotifications?: boolean })
        .suppressSubagentNotifications,
      false,
    );
  }

  assert.deepEqual(
    await rpc.dispatch("codexhost/pushPreferences", {
      args: { suppressSubagentNotifications: true },
    }),
    { ok: true, value: { suppressSubagentNotifications: true } },
  );
  assert.equal(push.suppressSubagentNotifications, true);

  const reloaded = new PushNotifier(data);
  assert.equal(reloaded.suppressSubagentNotifications, true);
});

it("suppresses all notifications (turn, error, approval, question) for subagent threads when enabled", async () => {
  assert.equal(isSubagentSnapshotThread({ parentThreadId: "parent-1" }), true);
  assert.equal(isSubagentSnapshotThread({ source: { subAgent: { id: "sub-1" } } }), true);
  assert.equal(isSubagentSnapshotThread({ source: "cli" }), false);

  let listener: ((event: HostClientUpdate) => void) | undefined;
  const snapshots = new Map<string, Record<string, unknown>>();
  const host = {
    subscribe: (fn: (event: HostClientUpdate) => void) => {
      listener = fn;
      return () => {};
    },
    snapshot: async (threadId: string) => snapshots.get(threadId) as never,
  };
  const onlineSent: PushMessage[] = [];
  const pushSent: PushMessage[] = [];
  let suppress = true;
  const delegatedChildren = new Set(["child-tree"]);
  const notifications = new ChPushNotifications(
    host as never,
    {
      subscriptionCount: 1,
      notify: async (message) => {
        pushSent.push(message);
        return 1;
      },
    },
    {
      onNotification: (message) => onlineSent.push(message),
      hasListeners: () => true,
      suppressSubagentNotifications: () => suppress,
      isSubagentThread: async (threadId) => delegatedChildren.has(threadId),
    },
  );

  const epoch = "00000000-0000-0000-0000-000000000001";
  const makeSnapshot = (
    id: string,
    extraThread: Record<string, unknown>,
    status: "completed" | "failed",
    interaction?: { requestId: string; kind: "approval" | "question" },
  ) => ({
    cursor: { epoch, sequence: 1 },
    thread: {
      id,
      cwd: "/tmp",
      modelProvider: "openai",
      createdAt: 1,
      updatedAt: 2,
      status: { type: "idle" },
      name: id,
      turns: [],
      ...extraThread,
    },
    turnsPage: {
      data: [{ id: `${id}-turn-1`, status, items: [] }],
      nextCursor: null,
    },
    configuration: {},
    interactions: interaction ? [interaction] : [],
  });

  snapshots.set("root-thread", makeSnapshot("root-thread", {}, "completed"));
  snapshots.set(
    "child-parent-field",
    makeSnapshot("child-parent-field", { parentThreadId: "root-thread" }, "failed", {
      requestId: "req-1",
      kind: "approval",
    }),
  );
  snapshots.set(
    "child-source",
    makeSnapshot("child-source", { source: { subAgent: "explore" } }, "completed", {
      requestId: "req-2",
      kind: "question",
    }),
  );
  snapshots.set("child-tree", makeSnapshot("child-tree", {}, "completed"));

  listener?.({ type: "connection", online: true });
  listener?.({ type: "hello", cursor: { epoch, sequence: 0 }, reset: false });

  let seq = 1;
  for (const [threadId, method] of [
    ["child-parent-field", "turn/completed"],
    ["child-parent-field", "item/commandExecution/requestApproval"],
    ["child-source", "turn/completed"],
    ["child-source", "codexhost/thread/questions/updated"],
    ["child-tree", "turn/completed"],
    ["root-thread", "turn/completed"],
  ] as const) {
    listener?.({
      type: "changed",
      threadId,
      method,
      cursor: { epoch, sequence: seq++ },
    });
  }
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.deepEqual(
    onlineSent.map((m) => m.sessionId),
    ["root-thread"],
  );
  assert.deepEqual(
    pushSent.map((m) => m.sessionId),
    ["root-thread"],
  );

  // Turning suppression off delivers subsequent subagent notifications again.
  suppress = false;
  listener?.({
    type: "changed",
    threadId: "child-tree",
    method: "turn/completed",
    cursor: { epoch, sequence: seq++ },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(
    onlineSent.map((m) => m.sessionId),
    ["root-thread", "child-tree"],
  );
  assert.deepEqual(
    pushSent.map((m) => m.sessionId),
    ["root-thread", "child-tree"],
  );
  notifications.close();
});
