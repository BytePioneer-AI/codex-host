import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import webpush from "web-push";
import { PushNotifier } from "../src/push.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry } from "../src/transport.ts";

type Subscription = Parameters<typeof webpush.sendNotification>[0];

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

it("keeps re-registered subscriptions when older deliveries return 404 or 410", async (t) => {
  const healthy = "https://push.example.test/healthy";
  const renewed = [404, 410].map((statusCode) => ({
    endpoint: `https://push.example.test/${statusCode}`,
    keys: { p256dh: `new-key-${statusCode}`, auth: `new-auth-${statusCode}` },
    statusCode,
    delivery: Promise.withResolvers<void>(),
  }));
  const endpoints = [healthy, ...renewed.map((entry) => entry.endpoint)];
  const { data, push } = fixture(t, endpoints);
  const rpc = new RpcRegistry();
  push.register(rpc);
  const send = t.mock.method(webpush, "sendNotification", async ({ endpoint }: Subscription) => {
    await renewed.find((entry) => entry.endpoint === endpoint)?.delivery.promise;
  });
  const message = { kind: "turn", title: "Test", body: "Body" } as const;
  const delivering = push.notify(message);
  assert.deepEqual(
    send.mock.calls.map((call) => call.arguments[0]?.endpoint),
    endpoints,
  );

  for (const { endpoint, keys } of renewed) {
    assert.deepEqual(
      await rpc.dispatch("codexhost/pushSubscribe", { args: { subscription: { endpoint, keys } } }),
      { ok: true, value: { subscribed: true, subscriptions: 3 } },
    );
  }
  const file = data.path("push-subscriptions.json");
  // Make an unnecessary save observable even on filesystems with coarse timestamps.
  const savedAt = new Date("2020-01-01T00:00:00Z");
  utimesSync(file, savedAt, savedAt);
  for (const { delivery, statusCode } of renewed) delivery.reject({ statusCode });
  assert.equal(await delivering, 1);

  send.mock.mockImplementation(async () => {});
  send.mock.resetCalls();
  assert.equal(await new PushNotifier(data).notify(message), 3);
  assert.deepEqual(
    send.mock.calls.map(({ arguments: [{ endpoint, keys }] }) => ({ endpoint, keys })),
    [
      { endpoint: healthy, keys: { p256dh: "test-key", auth: "test-auth" } },
      ...renewed.map(({ endpoint, keys }) => ({ endpoint, keys })),
    ],
  );
  assert.equal(statSync(file).mtimeMs, savedAt.getTime());
});

it("drops gone subscriptions and keeps timed-out subscriptions for later notifications", async (t) => {
  const healthy = "https://push.example.test/healthy";
  const gone = [404, 410].map((status) => `https://push.example.test/${status}`);
  const { data, push } = fixture(t, [healthy, ...gone]);
  const log = t.mock.method(console, "error", () => {});
  let attempts = 0;
  t.mock.method(webpush, "sendNotification", async ({ endpoint }: Subscription) => {
    if (endpoint === gone[0]) throw { statusCode: 404 };
    if (endpoint === gone[1]) throw { statusCode: 410 };
    if (attempts++ === 0) throw new Error("Socket timeout");
  });
  const message = { kind: "turn", title: "Test", body: "Body" } as const;
  assert.equal(await push.notify(message), 0);
  assert.equal(push.subscriptionCount, 1);
  assert.equal(log.mock.calls.length, 1);
  const reopened = new PushNotifier(data);
  assert.equal(reopened.subscriptionCount, 1);
  assert.equal(await reopened.notify(message), 1);
});

it("attaches hostId, hostName, and host-scoped URL to codexhost/pushTest payloads", async (t) => {
  proxyEnvironment(t, {});
  const root = mkdtempSync(join(tmpdir(), "codexhost-push-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const endpoint = "https://push.example.test/host-a";
  data.writeJson("push-subscriptions.json", [
    { endpoint, keys: { p256dh: "p", auth: "a" }, createdAt: 1 },
  ]);
  const push = new PushNotifier(data, undefined, {
    hostId: () => "host-id-alpha",
    hostName: () => "Office Mac Studio",
  });
  const payloads: string[] = [];
  t.mock.method(webpush, "sendNotification", async (_sub: Subscription, payload: string) => {
    payloads.push(payload);
  });
  const rpc = new RpcRegistry();
  push.register(rpc);
  const res = await rpc.dispatch("codexhost/pushTest", { args: { endpoint } });
  assert.deepEqual(res, { ok: true, value: { sent: 1 } });
  assert.equal(payloads.length, 1);
  const parsed = JSON.parse(payloads[0]!) as Record<string, unknown>;
  assert.equal(parsed.hostId, "host-id-alpha");
  assert.equal(parsed.hostName, "Office Mac Studio");
  assert.equal(parsed.url, "./?hostId=host-id-alpha");
});
