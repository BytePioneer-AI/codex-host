import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(
  new URL("../../../apps/web-ui/apps/web/public/sw.js", import.meta.url),
  "utf8",
);

interface SubscriptionChangeEventStub {
  oldSubscription?: { endpoint?: string; options: { applicationServerKey?: Uint8Array } };
  waitUntil(promise: Promise<void>): void;
}

function subscriptionChangeFixture(failure?: "http" | "rpc" | "config" | "subscribe") {
  const handlers = new Map<string, (event: SubscriptionChangeEventStub) => void>();
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const options: Array<{ userVisibleOnly: boolean; applicationServerKey: Uint8Array }> = [];
  const subscription = {
    endpoint: "https://push.example/new",
    keys: { p256dh: "p256dh", auth: "auth" },
  };
  runInNewContext(source, {
    URL,
    atob,
    crypto: webcrypto,
    navigator: { userAgent: "iPhone" },
    fetch: async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return {
        ok: failure !== "http",
        status: failure === "http" ? 401 : 200,
        json: async () => ({
          result:
            failure === "rpc" || (failure === "config" && url.endsWith("pushConfig"))
              ? { ok: false, error: { message: "Push RPC failed" } }
              : { ok: true, value: { publicKey: "-_8", subscribed: true } },
        }),
      };
    },
    self: {
      addEventListener(type: string, handler: (event: SubscriptionChangeEventStub) => void) {
        handlers.set(type, handler);
      },
      registration: {
        scope: "https://host.example/web/",
        pushManager: {
          async subscribe(value: (typeof options)[number]) {
            options.push(value);
            if (failure === "subscribe") throw new Error("Subscription failed");
            return { toJSON: () => subscription };
          },
        },
      },
    },
  });
  return {
    requests,
    options,
    subscription,
    change(oldSubscription?: SubscriptionChangeEventStub["oldSubscription"]) {
      const handler = handlers.get("pushsubscriptionchange");
      assert.ok(handler);
      let pending: Promise<void> | undefined;
      handler({
        ...(oldSubscription === undefined ? {} : { oldSubscription }),
        waitUntil: (promise) => {
          pending = promise;
        },
      });
      assert.ok(pending, "subscription recovery must extend the event lifetime");
      return pending;
    },
  };
}

for (const keySource of ["old", "missing-key", "missing-subscription"] as const) {
  it(`recovers a push subscription with ${keySource} and reports the RPC envelope`, async () => {
    const f = subscriptionChangeFixture();
    const key = new Uint8Array([1, 2, 3]);
    await f.change(
      keySource === "missing-subscription"
        ? undefined
        : {
            endpoint: "https://push.example/old",
            options: keySource === "old" ? { applicationServerKey: key } : {},
          },
    );
    assert.equal(f.options.length, 1);
    assert.equal(f.options[0]?.userVisibleOnly, true);
    if (keySource === "old") assert.equal(f.options[0]?.applicationServerKey, key);
    else assert.deepEqual(Array.from(f.options[0]?.applicationServerKey ?? []), [251, 255]);
    const methods =
      keySource === "old"
        ? ["codexhost/pushSubscribe"]
        : ["codexhost/pushConfig", "codexhost/pushSubscribe"];
    assert.equal(f.requests.length, methods.length);
    for (const [index, request] of f.requests.entries()) {
      const method = methods[index];
      assert.equal(request.url, `https://host.example/web/api/${method}`);
      assert.equal(request.init.method, "POST");
      assert.equal(request.init.credentials, "same-origin");
      assert.equal(
        (request.init.headers as Record<string, string>)["content-type"],
        "application/json",
      );
      const body = JSON.parse(String(request.init.body)) as Record<string, unknown>;
      assert.equal(typeof body.rpcId, "string");
      assert.deepEqual(body, {
        type: "client-request",
        rpcId: body.rpcId,
        method,
        payload: {
          args:
            method === "codexhost/pushSubscribe"
              ? {
                  subscription: f.subscription,
                  userAgent: "iPhone",
                  ...(keySource === "missing-subscription"
                    ? {}
                    : { previousEndpoint: "https://push.example/old" }),
                }
              : {},
        },
      });
    }
  });
}

for (const failure of ["http", "rpc", "config", "subscribe"] as const) {
  it(`rejects the recovery lifetime promise on ${failure} failure`, async () => {
    const f = subscriptionChangeFixture(failure);
    await assert.rejects(
      f.change(
        failure === "config"
          ? undefined
          : { options: { applicationServerKey: new Uint8Array([1]) } },
      ),
      /HTTP 401|Push RPC failed|Subscription failed/u,
    );
    if (failure === "config") assert.equal(f.options.length, 0);
    if (failure === "subscribe") assert.equal(f.requests.length, 0);
  });
}

interface PushEventStub {
  data: { json(): unknown };
  waitUntil(promise: Promise<void>): void;
}

for (const [state, windows] of [
  ["foreground", [{ visibilityState: "visible", focused: true }]],
  ["background", [{ visibilityState: "hidden", focused: false }]],
  ["closed", []],
] as const) {
  for (const kind of ["turn", "approval", "question", "error", "test"] as const) {
    it(`shows ${kind} push notifications when the app is ${state}`, async () => {
      const handlers = new Map<string, (event: PushEventStub) => void>();
      const notifications: Array<{ title: string; options: Record<string, unknown> }> = [];
      runInNewContext(source, {
        self: {
          addEventListener(type: string, handler: (event: PushEventStub) => void) {
            handlers.set(type, handler);
          },
          clients: { matchAll: async () => windows },
          registration: {
            async showNotification(title: string, options: Record<string, unknown>) {
              notifications.push({ title, options });
            },
          },
        },
      });

      const push = handlers.get("push");
      assert.ok(push);
      let pending: Promise<void> | undefined;
      push({
        data: {
          json: () => ({ kind, title: "My task", body: "Ready", tag: "thread-1" }),
        },
        waitUntil(promise) {
          pending = promise;
        },
      });
      assert.ok(pending, "notification delivery must extend the push event lifetime");
      await pending;
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0]?.title, "My task");
      assert.equal(notifications[0]?.options.body, "Ready");
      assert.equal(notifications[0]?.options.tag, "thread-1");
      assert.equal(
        notifications[0]?.options.requireInteraction,
        kind === "approval" || kind === "question",
      );
    });
  }
}

it("lets API navigation requests bypass the offline fetch wrapper", async () => {
  const handlers = new Map<
    string,
    (event: { request: { mode: string; url: string }; respondWith(p: unknown): void }) => void
  >();
  runInNewContext(source, {
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: async () => ({ status: 200 }),
    self: {
      addEventListener(
        type: string,
        handler: (event: {
          request: { mode: string; url: string };
          respondWith(p: unknown): void;
        }) => void,
      ) {
        handlers.set(type, handler);
      },
      registration: { scope: "https://host.example/web/" },
    },
  });
  const onFetch = handlers.get("fetch");
  assert.ok(onFetch);

  let downloadIntercepted = false;
  onFetch({
    request: {
      mode: "navigate",
      url: "https://host.example/web/api/workspace-file/download?sessionId=s&path=a.mp3",
    },
    respondWith() {
      downloadIntercepted = true;
    },
  });
  assert.equal(downloadIntercepted, false);

  let pageResponse: PromiseLike<{ status: number }> | undefined;
  onFetch({
    request: { mode: "navigate", url: "https://host.example/web/?session=s" },
    respondWith(promise) {
      pageResponse = promise as PromiseLike<{ status: number }>;
    },
  });
  assert.equal(typeof pageResponse?.then, "function");
  assert.deepEqual(await pageResponse, { status: 200 });
});

it("serves cached App Shell immediately on mobile wakeup, revalidates in background, and purges cache on 401 or sign-out", async () => {
  interface MockResponse {
    status: number;
    redirected?: boolean;
    bodyText: string;
    headers: { get(name: string): string | null };
    clone(): MockResponse;
  }

  function makeHtmlResponse(status: number, bodyText: string): MockResponse {
    return {
      status,
      redirected: false,
      bodyText,
      headers: {
        get(name: string) {
          return name.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null;
        },
      },
      clone() {
        return makeHtmlResponse(status, bodyText);
      },
    };
  }

  const buckets = new Map<string, Map<string, MockResponse>>();
  const cachesStub = {
    async open(name: string) {
      let bucket = buckets.get(name);
      if (!bucket) {
        bucket = new Map();
        buckets.set(name, bucket);
      }
      return {
        async match(key: string | { url: string }) {
          const hit = bucket.get(typeof key === "string" ? key : key.url);
          return hit?.clone();
        },
        async put(key: string | { url: string }, value: MockResponse) {
          bucket.set(typeof key === "string" ? key : key.url, value.clone());
        },
        async keys() {
          return [...bucket.keys()];
        },
        async delete(key: string) {
          return bucket.delete(key);
        },
      };
    },
    async delete(name: string) {
      return buckets.delete(name);
    },
    async keys() {
      return [...buckets.keys()];
    },
  };

  let nextFetch: () => Promise<MockResponse> = async () => makeHtmlResponse(200, "<html>v1</html>");
  const fetchCalls: Array<{ url: string; cache?: string }> = [];
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();

  runInNewContext(source, {
    URL,
    Headers,
    Response,
    AbortController,
    setTimeout,
    clearTimeout,
    caches: cachesStub,
    navigator: { language: "zh-CN", onLine: true },
    fetch: async (input: string | { url: string }, init?: { cache?: string }) => {
      fetchCalls.push({
        url: typeof input === "string" ? input : input.url,
        ...(init?.cache === undefined ? {} : { cache: init.cache }),
      });
      return nextFetch();
    },
    self: {
      caches: cachesStub,
      location: { href: "https://host.example/web/sw.js" },
      addEventListener(type: string, handler: (event: Record<string, unknown>) => void) {
        handlers.set(type, handler);
      },
      registration: { scope: "https://host.example/web/" },
    },
  });

  const onFetch = handlers.get("fetch");
  const onMessage = handlers.get("message");
  assert.ok(onFetch);
  assert.ok(onMessage);

  async function runNavigate(url: string, cacheMode = "default") {
    let reply: Promise<MockResponse> | undefined;
    const background: Array<Promise<unknown>> = [];
    onFetch?.({
      request: { mode: "navigate", method: "GET", url, cache: cacheMode },
      respondWith(promise: Promise<MockResponse>) {
        reply = promise;
      },
      waitUntil(promise: Promise<unknown>) {
        background.push(promise);
      },
    });
    assert.ok(reply);
    const response = await reply;
    await Promise.all(background);
    return response;
  }

  // 1. Initial authenticated navigation populates the App Shell cache.
  const first = await runNavigate("https://host.example/web/");
  assert.equal(first.status, 200);
  assert.equal(first.bodyText, "<html>v1</html>");
  assert.equal(fetchCalls.length, 1);

  // 2. Wakeup navigation while cellular/VPN is temporarily failing still returns v1 shell immediately (not 503 offline page).
  nextFetch = async () => {
    throw new Error("Load failed while interface wakes up");
  };
  const wakeupOffline = await runNavigate("https://host.example/web/?session=abc");
  assert.equal(wakeupOffline.status, 200);
  assert.equal(wakeupOffline.bodyText, "<html>v1</html>");

  // 3. Background revalidation updates the cached shell to v2 for subsequent opens.
  nextFetch = async () => makeHtmlResponse(200, "<html>v2</html>");
  const staleHit = await runNavigate("https://host.example/web/");
  assert.equal(staleHit.bodyText, "<html>v1</html>");
  const updatedHit = await runNavigate("https://host.example/web/");
  assert.equal(updatedHit.bodyText, "<html>v2</html>");

  // 4. Local ?token= exchange never reads or writes the cached App Shell.
  nextFetch = async () => makeHtmlResponse(401, "<html>token rejected</html>");
  const tokenExchange = await runNavigate("https://host.example/web/?token=bad");
  assert.equal(tokenExchange.status, 401);
  assert.equal(buckets.has("codexhost-shell-v1"), false);

  // 5. Re-seed shell, then verify explicit clear-shell-cache message purges it before sign-out reload.
  nextFetch = async () => makeHtmlResponse(200, "<html>v2</html>");
  await runNavigate("https://host.example/web/");
  assert.equal(buckets.has("codexhost-shell-v1"), true);
  let clearTask: Promise<unknown> | undefined;
  onMessage?.({
    data: { type: "codexhost/clear-shell-cache" },
    waitUntil(promise: Promise<unknown>) {
      clearTask = promise;
    },
  });
  await clearTask;
  assert.equal(buckets.has("codexhost-shell-v1"), false);
});

it("bypasses App Shell cache for ?extensions=off recovery navigations without reading or polluting scope cache", async () => {
  interface MockResponse {
    status: number;
    redirected?: boolean;
    bodyText: string;
    headers: { get(name: string): string | null };
    clone(): MockResponse;
  }

  function makeHtmlResponse(status: number, bodyText: string): MockResponse {
    return {
      status,
      redirected: false,
      bodyText,
      headers: {
        get(name: string) {
          return name.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null;
        },
      },
      clone() {
        return makeHtmlResponse(status, bodyText);
      },
    };
  }

  const buckets = new Map<string, Map<string, MockResponse>>();
  const cachesStub = {
    async open(name: string) {
      let bucket = buckets.get(name);
      if (!bucket) {
        bucket = new Map();
        buckets.set(name, bucket);
      }
      return {
        async match(key: string | { url: string }) {
          const hit = bucket.get(typeof key === "string" ? key : key.url);
          return hit?.clone();
        },
        async put(key: string | { url: string }, value: MockResponse) {
          bucket.set(typeof key === "string" ? key : key.url, value.clone());
        },
        async keys() {
          return [...bucket.keys()];
        },
        async delete(key: string) {
          return bucket.delete(key);
        },
      };
    },
    async delete(name: string) {
      return buckets.delete(name);
    },
    async keys() {
      return [...buckets.keys()];
    },
  };

  let nextFetch: () => Promise<MockResponse> = async () =>
    makeHtmlResponse(200, "<html>with-extensions</html>");
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();

  runInNewContext(source, {
    URL,
    Headers,
    Response,
    AbortController,
    setTimeout,
    clearTimeout,
    caches: cachesStub,
    navigator: { language: "en-US", onLine: true },
    fetch: async () => nextFetch(),
    self: {
      caches: cachesStub,
      location: { href: "https://host.example/web/sw.js" },
      addEventListener(type: string, handler: (event: Record<string, unknown>) => void) {
        handlers.set(type, handler);
      },
      registration: { scope: "https://host.example/web/" },
    },
  });

  const onFetch = handlers.get("fetch");
  assert.ok(onFetch);

  async function runNavigate(url: string) {
    let reply: Promise<MockResponse | Response> | undefined;
    const background: Array<Promise<unknown>> = [];
    onFetch?.({
      request: { mode: "navigate", method: "GET", url, cache: "default" },
      respondWith(promise: Promise<MockResponse | Response>) {
        reply = promise;
      },
      waitUntil(promise: Promise<unknown>) {
        background.push(promise);
      },
    });
    assert.ok(reply);
    const response = await reply;
    await Promise.all(background);
    return response;
  }

  // Seed normal extension-enabled App Shell.
  const seeded = (await runNavigate("https://host.example/web/")) as MockResponse;
  assert.equal(seeded.bodyText, "<html>with-extensions</html>");

  // Recovery entry ?extensions=off must not serve the cached normal shell and must not overwrite it.
  nextFetch = async () => makeHtmlResponse(200, "<html>recovery-builtin-only</html>");
  const recovery = (await runNavigate("https://host.example/web/?extensions=off")) as MockResponse;
  assert.equal(recovery.status, 200);
  assert.equal(recovery.bodyText, "<html>recovery-builtin-only</html>");

  // Recovery entry offline must not fall back to the cached extension-enabled shell.
  nextFetch = async () => {
    throw new Error("offline");
  };
  const recoveryOffline = await runNavigate("https://host.example/web/?extensions=off");
  assert.equal(recoveryOffline.status, 503);

  // Normal offline navigation still gets the unpolluted extension-enabled cached shell.
  const normalOffline = (await runNavigate("https://host.example/web/")) as MockResponse;
  assert.equal(normalOffline.status, 200);
  assert.equal(normalOffline.bodyText, "<html>with-extensions</html>");
});

it("drops stale in-flight revalidateShell responses after clear-shell-cache instead of writing them back", async () => {
  interface MockResponse {
    status: number;
    redirected?: boolean;
    bodyText: string;
    headers: { get(name: string): string | null };
    clone(): MockResponse;
  }

  function makeHtmlResponse(status: number, bodyText: string): MockResponse {
    return {
      status,
      redirected: false,
      bodyText,
      headers: {
        get(name: string) {
          return name.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null;
        },
      },
      clone() {
        return makeHtmlResponse(status, bodyText);
      },
    };
  }

  const buckets = new Map<string, Map<string, MockResponse>>();
  let trackOpens = false;
  let shellOpensAfterClear = 0;
  const cachesStub = {
    async open(name: string) {
      if (trackOpens && name === "codexhost-shell-v1") shellOpensAfterClear += 1;
      let bucket = buckets.get(name);
      if (!bucket) {
        bucket = new Map();
        buckets.set(name, bucket);
      }
      return {
        async match(key: string | { url: string }) {
          const hit = bucket.get(typeof key === "string" ? key : key.url);
          return hit?.clone();
        },
        async put(key: string | { url: string }, value: MockResponse) {
          bucket.set(typeof key === "string" ? key : key.url, value.clone());
        },
        async keys() {
          return [...bucket.keys()];
        },
        async delete(key: string) {
          return bucket.delete(key);
        },
      };
    },
    async delete(name: string) {
      return buckets.delete(name);
    },
    async keys() {
      return [...buckets.keys()];
    },
  };

  let nextFetch: (init?: { signal?: AbortSignal }) => Promise<MockResponse> = async () =>
    makeHtmlResponse(200, "<html>v1</html>");
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();

  runInNewContext(source, {
    URL,
    Headers,
    Response,
    AbortController,
    setTimeout,
    clearTimeout,
    caches: cachesStub,
    navigator: { language: "en-US", onLine: true },
    fetch: async (_input: unknown, init?: { signal?: AbortSignal }) => nextFetch(init),
    self: {
      caches: cachesStub,
      location: { href: "https://host.example/web/sw.js" },
      addEventListener(type: string, handler: (event: Record<string, unknown>) => void) {
        handlers.set(type, handler);
      },
      registration: { scope: "https://host.example/web/" },
    },
  });

  const onFetch = handlers.get("fetch");
  const onMessage = handlers.get("message");
  assert.ok(onFetch);
  assert.ok(onMessage);

  // Seed initial cached shell.
  {
    let reply: Promise<MockResponse> | undefined;
    const background: Array<Promise<unknown>> = [];
    onFetch({
      request: {
        mode: "navigate",
        method: "GET",
        url: "https://host.example/web/",
        cache: "default",
      },
      respondWith(promise: Promise<MockResponse>) {
        reply = promise;
      },
      waitUntil(promise: Promise<unknown>) {
        background.push(promise);
      },
    });
    assert.equal((await reply)?.bodyText, "<html>v1</html>");
    await Promise.all(background);
  }

  // Trigger a cached navigation whose background revalidateShell remains in flight.
  let resolveRevalidate!: (value: MockResponse) => void;
  let revalidateSignal: AbortSignal | undefined;
  nextFetch = (init) => {
    revalidateSignal = init?.signal;
    return new Promise<MockResponse>((resolve) => {
      resolveRevalidate = resolve;
    });
  };

  let cachedReply: Promise<MockResponse> | undefined;
  const revalidateTasks: Array<Promise<unknown>> = [];
  onFetch({
    request: {
      mode: "navigate",
      method: "GET",
      url: "https://host.example/web/",
      cache: "default",
    },
    respondWith(promise: Promise<MockResponse>) {
      cachedReply = promise;
    },
    waitUntil(promise: Promise<unknown>) {
      revalidateTasks.push(promise);
    },
  });
  assert.equal((await cachedReply)?.bodyText, "<html>v1</html>");
  assert.equal(revalidateTasks.length, 1);

  // Sign-out / 401 clears the shell cache while revalidateShell is still in flight.
  let clearTask: Promise<unknown> | undefined;
  onMessage({
    data: { type: "codexhost/clear-shell-cache" },
    waitUntil(promise: Promise<unknown>) {
      clearTask = promise;
    },
  });
  await clearTask;
  assert.equal(buckets.has("codexhost-shell-v1"), false);
  assert.equal(revalidateSignal?.aborted, true);

  // Even if the in-flight response still resolves with 200 HTML, it must be discarded without reopening SHELL_CACHE.
  trackOpens = true;
  resolveRevalidate(makeHtmlResponse(200, "<html>stale-authenticated-v2</html>"));
  await Promise.all(revalidateTasks);
  assert.equal(buckets.has("codexhost-shell-v1"), false);
  assert.equal(shellOpensAfterClear, 0);
});

it("forwards roomId from push payload and routes notification clicks back to the group room", async () => {
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();
  const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
  const postedMessages: unknown[] = [];
  const openedUrls: string[] = [];
  let windowClients: Array<{
    url: string;
    focus(): Promise<void>;
    postMessage(msg: unknown): void;
  }> = [
    {
      url: "https://host.example/web/",
      async focus() {},
      postMessage(msg: unknown) {
        postedMessages.push(msg);
      },
    },
  ];
  runInNewContext(source, {
    URL,
    self: {
      addEventListener(type: string, handler: (event: Record<string, unknown>) => void) {
        handlers.set(type, handler);
      },
      clients: {
        matchAll: async () => windowClients,
        openWindow: async (url: string) => {
          openedUrls.push(url);
        },
      },
      registration: {
        scope: "https://host.example/web/",
        async showNotification(title: string, options: Record<string, unknown>) {
          shown.push({ title, options });
        },
      },
    },
  });

  const onPush = handlers.get("push");
  const onClick = handlers.get("notificationclick");
  assert.ok(onPush && onClick);

  let pushDone: Promise<void> | undefined;
  onPush({
    data: {
      json: () => ({
        kind: "turn",
        title: "Group Member",
        body: "已回复",
        tag: "session-1",
        sessionId: "session-1",
        roomId: "room-42",
        url: "./?room=room-42",
      }),
    },
    waitUntil(promise: Promise<void>) {
      pushDone = promise;
    },
  });
  await pushDone;
  assert.equal(shown.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(shown[0]?.options.data)), {
    url: "./?room=room-42",
    sessionId: "session-1",
    roomId: "room-42",
  });

  let clickDone: Promise<void> | undefined;
  onClick({
    notification: {
      data: shown[0]?.options.data,
      close() {},
    },
    waitUntil(promise: Promise<void>) {
      clickDone = promise;
    },
  });
  await clickDone;
  assert.deepEqual(JSON.parse(JSON.stringify(postedMessages)), [
    { type: "codexhost/open-session", sessionId: "session-1", roomId: "room-42" },
  ]);
  assert.equal(openedUrls.length, 0);

  // 1:1 notification click posts codexhost/open-session without roomId.
  postedMessages.length = 0;
  let directClickDone: Promise<void> | undefined;
  onClick({
    notification: {
      data: { url: "./?session=session-2", sessionId: "session-2" },
      close() {},
    },
    waitUntil(promise: Promise<void>) {
      directClickDone = promise;
    },
  });
  await directClickDone;
  assert.deepEqual(JSON.parse(JSON.stringify(postedMessages)), [
    { type: "codexhost/open-session", sessionId: "session-2" },
  ]);
  assert.equal(openedUrls.length, 0);

  // Cold start without an open window opens the `?room=` URL directly.
  windowClients = [];
  let coldClickDone: Promise<void> | undefined;
  onClick({
    notification: {
      data: shown[0]?.options.data,
      close() {},
    },
    waitUntil(promise: Promise<void>) {
      coldClickDone = promise;
    },
  });
  await coldClickDone;
  assert.deepEqual(openedUrls, ["https://host.example/web/?room=room-42"]);
});

function shellAssetFixture(
  fetchImpl: (
    url: string,
    init?: { cache?: string; credentials?: string; signal?: AbortSignal },
  ) => Promise<Response>,
  options?: {
    setTimeoutImpl?: typeof setTimeout;
    clearTimeoutImpl?: typeof clearTimeout;
  },
) {
  function makeResponse(
    status: number,
    bodyText: string,
    contentType = "text/html; charset=utf-8",
  ): Response {
    return new Response(bodyText, {
      status,
      headers: { "content-type": contentType },
    });
  }

  // Real-stream-compatible CacheStorage fake: putting consumes the Response body stream
  // (catching body-stall and clone-after-read bugs), and matching returns a fresh Response.
  const buckets = new Map<
    string,
    Map<string, { status: number; headers: Array<[string, string]>; bytes: Uint8Array }>
  >();
  const cachesStub = {
    async open(name: string) {
      let bucket = buckets.get(name);
      if (!bucket) {
        bucket = new Map();
        buckets.set(name, bucket);
      }
      return {
        async match(key: string | { url: string }) {
          const hit = bucket.get(typeof key === "string" ? key : key.url);
          if (!hit) return undefined;
          return new Response(hit.bytes.slice(), {
            status: hit.status,
            headers: hit.headers,
          });
        },
        async put(key: string | { url: string }, value: Response) {
          const bytes = new Uint8Array(await value.arrayBuffer());
          const headers: Array<[string, string]> = [];
          value.headers.forEach((v, k) => headers.push([k, v]));
          bucket.set(typeof key === "string" ? key : key.url, {
            status: value.status,
            headers,
            bytes,
          });
        },
        async keys() {
          return [...bucket.keys()];
        },
        async delete(key: string | { url: string }) {
          return bucket.delete(typeof key === "string" ? key : key.url);
        },
      };
    },
    async delete(name: string) {
      return buckets.delete(name);
    },
    async keys() {
      return [...buckets.keys()];
    },
  };

  function storedText(cacheName: string, key: string): string | undefined {
    const hit = buckets.get(cacheName)?.get(key);
    return hit ? new TextDecoder().decode(hit.bytes) : undefined;
  }

  function seedEntry(cacheName: string, key: string, bodyText: string, contentType: string): void {
    let bucket = buckets.get(cacheName);
    if (!bucket) {
      bucket = new Map();
      buckets.set(cacheName, bucket);
    }
    bucket.set(key, {
      status: 200,
      headers: [["content-type", contentType]],
      bytes: new TextEncoder().encode(bodyText),
    });
  }

  const fetchCalls: Array<{ url: string; credentials?: string; cache?: string }> = [];
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();

  runInNewContext(source, {
    URL,
    Headers,
    Response,
    AbortController,
    setTimeout: options?.setTimeoutImpl ?? setTimeout,
    clearTimeout: options?.clearTimeoutImpl ?? clearTimeout,
    caches: cachesStub,
    navigator: { language: "zh-CN", onLine: true },
    fetch: async (
      input: string | { url: string },
      init?: { cache?: string; credentials?: string; signal?: AbortSignal },
    ) => {
      const url = typeof input === "string" ? input : input.url;
      fetchCalls.push({
        url,
        ...(init?.credentials === undefined ? {} : { credentials: init.credentials }),
        ...(init?.cache === undefined ? {} : { cache: init.cache }),
      });
      return fetchImpl(url, init);
    },
    self: {
      caches: cachesStub,
      location: { href: "https://host.example/web/sw.js" },
      addEventListener(type: string, handler: (event: Record<string, unknown>) => void) {
        handlers.set(type, handler);
      },
      registration: { scope: "https://host.example/web/" },
    },
  });

  const onFetch = handlers.get("fetch");
  const onMessage = handlers.get("message");
  assert.ok(onFetch);
  assert.ok(onMessage);

  async function runFetch(
    request: { mode: string; method: string; url: string; cache?: string },
    awaitBackground = true,
  ) {
    let reply: Promise<Response> | undefined;
    const background: Array<Promise<unknown>> = [];
    onFetch?.({
      request,
      respondWith(promise: Promise<Response>) {
        reply = promise;
      },
      waitUntil(promise: Promise<unknown>) {
        background.push(promise);
      },
    });
    assert.ok(reply);
    const response = await reply;
    if (awaitBackground) await Promise.all(background);
    return { response, background };
  }

  async function clearShell() {
    let pending: Promise<unknown> | undefined;
    onMessage?.({
      data: { type: "codexhost/clear-shell-cache" },
      waitUntil(promise: Promise<unknown>) {
        pending = promise;
      },
    });
    await pending;
  }

  return { buckets, fetchCalls, makeResponse, storedText, seedEntry, runFetch, clearShell };
}

function shellHtmlForVersion(version: string): string {
  return `<!doctype html><html><head>
    <link rel="preload" as="script" href="plugins/??@deepseek-ai/app/client.js&amp;rev=batch-${version}">
    <script src="plugins/??@deepseek-ai/dsh-client-modules/client.js&amp;rev=mod-${version}"></script>
    <script type="module" crossorigin src="./assets/index-${version}.js"></script>
    <link rel="modulepreload" crossorigin href="./assets/vendor-${version}.js">
    <link rel="stylesheet" crossorigin href="./assets/index-${version}.css">
  </head><body><div id="root"></div></body></html>`;
}

it("precaches new shell assets atomically on revalidation and keeps the working shell when an asset fetch fails", async () => {
  let activeVersion = "v1";
  let failV2Entry = true;
  let unauthorizedV2Plugin = false;

  const f = shellAssetFixture(async (url) => {
    if (url === "https://host.example/web/") {
      return f.makeResponse(200, shellHtmlForVersion(activeVersion));
    }
    if (url.includes("index-v2.js") && failV2Entry) {
      return f.makeResponse(503, "unavailable", "text/plain");
    }
    if (url.includes("dsh-client-modules") && url.includes("rev=mod-v2") && unauthorizedV2Plugin) {
      return f.makeResponse(401, "authentication required", "text/plain");
    }
    return f.makeResponse(200, `body:${url}`, "text/javascript");
  });

  // Seed v1 shell and its 5 referenced immutable assets.
  const first = await f.runFetch({
    mode: "navigate",
    method: "GET",
    url: "https://host.example/web/",
    cache: "default",
  });
  assert.equal(first.response.status, 200);
  const assetsBucket = f.buckets.get("codexhost-assets-v1");
  assert.ok(assetsBucket);
  assert.equal(assetsBucket.has("https://host.example/web/assets/index-v1.js"), true);
  assert.equal(assetsBucket.has("https://host.example/web/assets/vendor-v1.js"), true);
  assert.equal(assetsBucket.has("https://host.example/web/assets/index-v1.css"), true);
  assert.equal(
    assetsBucket.has(
      "https://host.example/web/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=mod-v1",
    ),
    true,
  );
  assert.equal(
    assetsBucket.has("https://host.example/web/plugins/??@deepseek-ai/app/client.js&rev=batch-v1"),
    true,
  );
  assert.ok(
    f.fetchCalls.some(
      (call) =>
        call.url.includes("dsh-client-modules/client.js&rev=mod-v1") &&
        call.credentials === "same-origin",
    ),
  );

  // Server upgrades to v2, but v2's entry JS fails during background revalidation: SHELL_CACHE must keep v1.
  activeVersion = "v2";
  const duringOutage = await f.runFetch({
    mode: "navigate",
    method: "GET",
    url: "https://host.example/web/",
    cache: "default",
  });
  assert.match(await duringOutage.response.text(), /index-v1\.js/u);
  assert.match(
    f.storedText("codexhost-shell-v1", "https://host.example/web/") ?? "",
    /index-v1\.js/u,
  );

  // Once v2 assets succeed, background revalidation commits v2 HTML together with all v2 assets.
  failV2Entry = false;
  await f.runFetch({
    mode: "navigate",
    method: "GET",
    url: "https://host.example/web/",
    cache: "default",
  });
  assert.match(
    f.storedText("codexhost-shell-v1", "https://host.example/web/") ?? "",
    /index-v2\.js/u,
  );
  assert.equal(assetsBucket.has("https://host.example/web/assets/index-v2.js"), true);

  // If a precached authenticated plugin bundle returns 401 on revalidation, SHELL_CACHE is purged.
  assetsBucket.delete(
    "https://host.example/web/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=mod-v2",
  );
  f.seedEntry(
    "codexhost-shell-v1",
    "https://host.example/web/",
    shellHtmlForVersion("v1"),
    "text/html; charset=utf-8",
  );
  unauthorizedV2Plugin = true;
  await f.runFetch({
    mode: "navigate",
    method: "GET",
    url: "https://host.example/web/",
    cache: "default",
  });
  assert.equal(f.buckets.has("codexhost-shell-v1"), false);
});

it("refuses to serve a cached shell whose entry asset is missing from ASSET_CACHE", async () => {
  let online = false;
  const serverVersion = "v2";

  const f = shellAssetFixture(async (url) => {
    if (!online) throw new Error("network unreachable");
    if (url === "https://host.example/web/") {
      return f.makeResponse(200, shellHtmlForVersion(serverVersion));
    }
    return f.makeResponse(200, `body:${url}`, "text/javascript");
  });

  // Pre-seed a broken state: SHELL_CACHE has v1 HTML, but index-v1.js was evicted from ASSET_CACHE.
  f.seedEntry(
    "codexhost-shell-v1",
    "https://host.example/web/",
    shellHtmlForVersion("v1"),
    "text/html; charset=utf-8",
  );
  f.seedEntry(
    "codexhost-assets-v1",
    "https://host.example/web/assets/vendor-v1.js",
    "vendor",
    "text/javascript",
  );

  // Offline: must return the 503 offline recovery page instead of the broken v1 HTML.
  const offlineRes = await f.runFetch({
    mode: "navigate",
    method: "GET",
    url: "https://host.example/web/",
    cache: "default",
  });
  assert.equal(offlineRes.response.status, 503);

  // Online: bypasses the broken v1 cache and fetches fresh v2 HTML + assets.
  online = true;
  const onlineRes = await f.runFetch({
    mode: "navigate",
    method: "GET",
    url: "https://host.example/web/",
    cache: "default",
  });
  assert.equal(onlineRes.response.status, 200);
  assert.match(await onlineRes.response.text(), /index-v2\.js/u);
  assert.equal(
    f.buckets.get("codexhost-assets-v1")?.has("https://host.example/web/assets/index-v2.js"),
    true,
  );
});

it("protects active shell assets during MAX_ASSET_ENTRIES pruning and evicts SHELL_CACHE on 404 for required or lazy JS/CSS assets", async () => {
  let failNetwork = false;
  const missingUrls = new Set<string>();

  const f = shellAssetFixture(async (url) => {
    if (failNetwork) throw new Error("Load failed");
    if (missingUrls.has(url)) return f.makeResponse(404, "not found", "text/plain");
    if (url === "https://host.example/web/") {
      return f.makeResponse(200, shellHtmlForVersion("v1"));
    }
    return f.makeResponse(200, `body:${url}`, "text/javascript");
  });

  // Seed v1 shell + its 5 boot assets at the front of ASSET_CACHE.
  await f.runFetch({
    mode: "navigate",
    method: "GET",
    url: "https://host.example/web/",
    cache: "default",
  });

  // Fetch 110 additional chunks/fonts to push ASSET_CACHE well past MAX_ASSET_ENTRIES (96).
  for (let index = 0; index < 110; index += 1) {
    const res = await f.runFetch({
      mode: "cors",
      method: "GET",
      url: `https://host.example/web/assets/chunk-${String(index)}.js`,
    });
    assert.equal(res.response.status, 200);
  }

  const assetsBucket = f.buckets.get("codexhost-assets-v1");
  assert.ok(assetsBucket);
  assert.equal(assetsBucket.size, 96);
  // Active shell entry bundles must survive FIFO pruning while earliest non-shell chunks are evicted.
  assert.equal(assetsBucket.has("https://host.example/web/assets/index-v1.js"), true);
  assert.equal(assetsBucket.has("https://host.example/web/assets/vendor-v1.js"), true);
  assert.equal(assetsBucket.has("https://host.example/web/assets/index-v1.css"), true);
  assert.equal(
    assetsBucket.has(
      "https://host.example/web/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=mod-v1",
    ),
    true,
  );
  assert.equal(assetsBucket.has("https://host.example/web/assets/chunk-0.js"), false);

  // Network error on an uncached asset returns a clean 503 Response instead of throwing unhandled.
  failNetwork = true;
  const offlineAsset = await f.runFetch({
    mode: "cors",
    method: "GET",
    url: "https://host.example/web/assets/lazy-offline.js",
  });
  assert.equal(offlineAsset.response.status, 503);

  // 404 on a non-JS/CSS asset NOT referenced by the current cached shell must preserve SHELL_CACHE.
  failNetwork = false;
  missingUrls.add("https://host.example/web/assets/missing-logo.png");
  assert.equal(f.buckets.has("codexhost-shell-v1"), true);
  const missingImage = await f.runFetch({
    mode: "cors",
    method: "GET",
    url: "https://host.example/web/assets/missing-logo.png",
  });
  assert.equal(missingImage.response.status, 404);
  assert.equal(f.buckets.has("codexhost-shell-v1"), true);

  // 404 on a retired lazy JS or CSS chunk under /assets/ must evict SHELL_CACHE so next open recovers.
  for (const retiredUrl of [
    "https://host.example/web/assets/retired-lazy-chunk.js",
    "https://host.example/web/assets/retired-lazy-style.css",
  ]) {
    f.seedEntry(
      "codexhost-shell-v1",
      "https://host.example/web/",
      shellHtmlForVersion("v1"),
      "text/html; charset=utf-8",
    );
    missingUrls.add(retiredUrl);
    const retiredNotFound = await f.runFetch({
      mode: "cors",
      method: "GET",
      url: retiredUrl,
    });
    assert.equal(retiredNotFound.response.status, 404);
    assert.equal(f.buckets.has("codexhost-shell-v1"), false, `Expected eviction for ${retiredUrl}`);
  }

  // 404 on an asset required by the currently cached shell clears SHELL_CACHE so next open recovers.
  f.seedEntry(
    "codexhost-shell-v1",
    "https://host.example/web/",
    shellHtmlForVersion("v1"),
    "text/html; charset=utf-8",
  );
  assetsBucket.delete("https://host.example/web/assets/index-v1.js");
  missingUrls.add("https://host.example/web/assets/index-v1.js");
  const requiredNotFound = await f.runFetch({
    mode: "cors",
    method: "GET",
    url: "https://host.example/web/assets/index-v1.js",
  });
  assert.equal(requiredNotFound.response.status, 404);
  assert.equal(f.buckets.has("codexhost-shell-v1"), false);
});

it("protects in-flight candidate shell dependencies during concurrent pruning and refuses to commit if a dependency vanishes", async () => {
  let serverVersion = "v1";
  let releaseV2Vendor!: () => void;
  const v2VendorGate = new Promise<void>((resolve) => {
    releaseV2Vendor = resolve;
  });

  const f = shellAssetFixture(async (url) => {
    if (url === "https://host.example/web/") {
      return f.makeResponse(200, shellHtmlForVersion(serverVersion));
    }
    if (url.endsWith("/assets/vendor-v2.js")) {
      await v2VendorGate;
    }
    return f.makeResponse(200, `body:${url}`, "text/javascript");
  });

  // 1. Seed v1 shell + pre-populate v2's index-v2.js at the oldest slot of ASSET_CACHE.
  await f.runFetch({
    mode: "navigate",
    method: "GET",
    url: "https://host.example/web/",
    cache: "default",
  });
  await f.runFetch({
    mode: "cors",
    method: "GET",
    url: "https://host.example/web/assets/index-v2.js",
  });

  // 2. Start revalidation to v2 while vendor-v2.js is still downloading.
  serverVersion = "v2";
  const reval = await f.runFetch(
    {
      mode: "navigate",
      method: "GET",
      url: "https://host.example/web/",
      cache: "default",
    },
    false,
  );
  assert.match(await reval.response.text(), /index-v1\.js/u);

  // Wait for revalidation to pin v2 assets and pause on vendor-v2.js.
  for (let i = 0; i < 6; i += 1) await Promise.resolve();

  // 3. Flood ASSET_CACHE with 100 unrelated chunks while v2 is still precaching.
  for (let index = 0; index < 100; index += 1) {
    await f.runFetch({
      mode: "cors",
      method: "GET",
      url: `https://host.example/web/assets/flood-${String(index)}.js`,
    });
  }
  // Candidate dependency index-v2.js must remain protected from FIFO eviction.
  assert.equal(
    f.buckets.get("codexhost-assets-v1")?.has("https://host.example/web/assets/index-v2.js"),
    true,
  );

  // 4. Even if an external eviction removes index-v2.js right before commit, SHELL_CACHE must keep v1.
  f.buckets.get("codexhost-assets-v1")?.delete("https://host.example/web/assets/index-v2.js");
  releaseV2Vendor();
  await Promise.all(reval.background);
  assert.match(
    f.storedText("codexhost-shell-v1", "https://host.example/web/") ?? "",
    /index-v1\.js/u,
  );
});

it("aborts genuinely stalled response bodies while allowing slow-but-steady downloads to finish caching", async () => {
  let attempt = 0;
  // Scale SW timeouts: 10s/15s idle -> 40ms, 120s max body -> 500ms.
  const fastSetTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const scaled =
      ms !== undefined && ms >= 100_000 ? 500 : ms !== undefined && ms >= 10_000 ? 40 : ms;
    return setTimeout(fn, scaled, ...args);
  }) as typeof setTimeout;

  const f = shellAssetFixture(
    async (url, init) => {
      if (url === "https://host.example/web/") {
        return f.makeResponse(200, shellHtmlForVersion("v1"));
      }
      if (url.endsWith("/assets/index-v1.js")) {
        attempt += 1;
        if (attempt === 1) {
          // Real ReadableStream that delivers headers + 1 chunk and then stalls until aborted.
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("partial("));
              init?.signal?.addEventListener("abort", () => {
                controller.error(new Error("aborted"));
              });
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/javascript" },
          });
        }
        if (attempt === 2) {
          // Slow-but-steady download: 4 chunks spaced 20ms apart (total ~80ms > 40ms idle timeout).
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              const parts = ["export ", "const ", "boot = ", "true;"];
              for (const part of parts) {
                await new Promise((resolve) => setTimeout(resolve, 20));
                if (init?.signal?.aborted) {
                  controller.error(new Error("aborted"));
                  return;
                }
                controller.enqueue(new TextEncoder().encode(part));
              }
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              "content-type": "text/javascript",
              "content-encoding": "br",
              "content-length": "12",
            },
          });
        }
      }
      return f.makeResponse(200, `recovered:${url}`, "text/javascript");
    },
    { setTimeoutImpl: fastSetTimeout },
  );

  // Attempt 1: stalled body aborts after idle timeout without committing an incomplete shell.
  const nav1 = await f.runFetch(
    {
      mode: "navigate",
      method: "GET",
      url: "https://host.example/web/",
      cache: "default",
    },
    false,
  );
  assert.equal(nav1.response.status, 200);
  await Promise.all(nav1.background);
  assert.equal(f.storedText("codexhost-shell-v1", "https://host.example/web/"), undefined);

  // Attempt 2: slow-but-steady download exceeds single-chunk idle timeout in total duration,
  // yet completes cleanly and commits both the asset and shell to cache.
  const nav2 = await f.runFetch({
    mode: "navigate",
    method: "GET",
    url: "https://host.example/web/",
    cache: "default",
  });
  assert.equal(nav2.response.status, 200);
  assert.match(
    f.storedText("codexhost-shell-v1", "https://host.example/web/") ?? "",
    /index-v1\.js/u,
  );
  assert.equal(
    f.storedText("codexhost-assets-v1", "https://host.example/web/assets/index-v1.js"),
    "export const boot = true;",
  );
  const storedEntryHeaders = new Headers(
    f.buckets.get("codexhost-assets-v1")?.get("https://host.example/web/assets/index-v1.js")
      ?.headers ?? [],
  );
  assert.equal(storedEntryHeaders.get("content-type"), "text/javascript");
  assert.equal(storedEntryHeaders.get("content-encoding"), null);
  assert.equal(storedEntryHeaders.get("content-length"), null);
  assert.equal(attempt, 2);

  // A stalled in-flight browser write never blocks a reload fetching the same asset immediately.
  let stalledWriteAttempts = 0;
  const f2 = shellAssetFixture(
    async (url) => {
      if (url.endsWith("/assets/stalled-write.js")) {
        stalledWriteAttempts += 1;
        if (stalledWriteAttempts === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("half("));
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/javascript" },
          });
        }
        return new Response("fresh-body", {
          status: 200,
          headers: { "content-type": "text/javascript" },
        });
      }
      return f2.makeResponse(200, "ok", "text/javascript");
    },
    { setTimeoutImpl: fastSetTimeout },
  );

  const firstAsset = await f2.runFetch(
    {
      mode: "cors",
      method: "GET",
      url: "https://host.example/web/assets/stalled-write.js",
    },
    false,
  );
  assert.equal(firstAsset.response.status, 200);
  const secondAsset = await f2.runFetch({
    mode: "cors",
    method: "GET",
    url: "https://host.example/web/assets/stalled-write.js",
  });
  assert.equal(secondAsset.response.status, 200);
  assert.equal(await secondAsset.response.text(), "fresh-body");
  assert.equal(stalledWriteAttempts, 2);
});

it("deduplicates concurrent asset fetches between navigation precache and browser subresource requests", async () => {
  let releaseAsset!: () => void;
  const assetGate = new Promise<void>((resolve) => {
    releaseAsset = resolve;
  });

  const f = shellAssetFixture(async (url) => {
    if (url === "https://host.example/web/") {
      return f.makeResponse(200, shellHtmlForVersion("v1"));
    }
    if (url.endsWith("/assets/index-v1.js")) {
      await assetGate;
    }
    return f.makeResponse(200, `body:${url}`, "text/javascript");
  });

  // Start navigation without awaiting waitUntil background precache yet.
  const nav = await f.runFetch(
    {
      mode: "navigate",
      method: "GET",
      url: "https://host.example/web/",
      cache: "default",
    },
    false,
  );
  assert.equal(nav.response.status, 200);

  // Start browser subresource request while background precaching is in progress (either may register first).
  const assetPromise = f.runFetch({
    mode: "cors",
    method: "GET",
    url: "https://host.example/web/assets/index-v1.js",
  });

  releaseAsset();
  const [assetResult] = await Promise.all([assetPromise, ...nav.background]);
  assert.equal(assetResult.response.status, 200);
  const entryFetches = f.fetchCalls.filter((call) => call.url.endsWith("/assets/index-v1.js"));
  assert.equal(entryFetches.length, 1);
});

it("purges both SHELL_CACHE and ASSET_CACHE on codexhost/clear-shell-cache for remote origins", async () => {
  const f = shellAssetFixture(async (url) => {
    if (url === "https://host.example/web/") {
      return f.makeResponse(200, shellHtmlForVersion("v1"));
    }
    return f.makeResponse(200, `body:${url}`, "text/javascript");
  });

  await f.runFetch({
    mode: "navigate",
    method: "GET",
    url: "https://host.example/web/",
    cache: "default",
  });
  assert.equal(f.buckets.has("codexhost-shell-v1"), true);
  assert.equal(f.buckets.has("codexhost-assets-v1"), true);

  await f.clearShell();
  assert.equal(f.buckets.has("codexhost-shell-v1"), false);
  assert.equal(f.buckets.has("codexhost-assets-v1"), false);
});

for (const origin of [
  "http://127.0.0.1:4400",
  "http://localhost:4400",
  "http://[::1]:4400",
  "http://127.0.1.1:4400",
]) {
  it(`bypasses fetch caching on loopback origin ${origin}, purges stale caches on activate, and keeps Web Push`, async () => {
    const scope = `${origin}/`;
    const buckets = new Map<string, Map<string, string>>([
      ["codexhost-shell-v1", new Map([[scope, "<html>stale</html>"]])],
      ["codexhost-assets-v1", new Map([[`${origin}/assets/index-stale.js`, "stale"]])],
      ["codexhost-legacy-v0", new Map([[scope, "legacy"]])],
      ["unrelated-cache", new Map([["k", "v"]])],
    ]);
    const cachesStub = {
      async open(name: string) {
        let bucket = buckets.get(name);
        if (!bucket) {
          bucket = new Map();
          buckets.set(name, bucket);
        }
        return {
          async match(key: string | { url: string }) {
            return bucket.get(typeof key === "string" ? key : key.url);
          },
          async put(key: string | { url: string }, value: string) {
            bucket.set(typeof key === "string" ? key : key.url, value);
          },
          async keys() {
            return [...bucket.keys()];
          },
          async delete(key: string) {
            return bucket.delete(key);
          },
        };
      },
      async delete(name: string) {
        return buckets.delete(name);
      },
      async keys() {
        return [...buckets.keys()];
      },
    };

    const handlers = new Map<string, (event: Record<string, unknown>) => void>();
    const notifications: Array<{ title: string; options: Record<string, unknown> }> = [];
    let fetchCount = 0;
    let claimed = false;

    runInNewContext(source, {
      URL,
      Headers,
      Response,
      AbortController,
      setTimeout,
      clearTimeout,
      caches: cachesStub,
      navigator: { language: "zh-CN", onLine: true },
      fetch: async () => {
        fetchCount += 1;
        return new Response("unexpected", { status: 200 });
      },
      self: {
        caches: cachesStub,
        location: { href: `${origin}/sw.js` },
        addEventListener(type: string, handler: (event: Record<string, unknown>) => void) {
          handlers.set(type, handler);
        },
        clients: {
          async claim() {
            claimed = true;
          },
        },
        registration: {
          scope,
          async showNotification(title: string, options: Record<string, unknown>) {
            notifications.push({ title, options });
          },
        },
      },
    });

    const onActivate = handlers.get("activate");
    const onFetch = handlers.get("fetch");
    const onPush = handlers.get("push");
    assert.ok(onActivate && onFetch && onPush);

    // Activate on loopback removes all codexhost-* caches (including shell & assets) and claims clients.
    let activateDone: Promise<unknown> | undefined;
    onActivate({
      waitUntil(promise: Promise<unknown>) {
        activateDone = promise;
      },
    });
    assert.ok(activateDone);
    await activateDone;
    assert.equal(claimed, true);
    assert.equal(buckets.has("codexhost-shell-v1"), false);
    assert.equal(buckets.has("codexhost-assets-v1"), false);
    assert.equal(buckets.has("codexhost-legacy-v0"), false);
    assert.equal(buckets.has("unrelated-cache"), true);

    // Neither navigation nor /assets/* or /plugins/*?rev= is intercepted on loopback.
    for (const request of [
      { mode: "navigate", method: "GET", url: scope },
      { mode: "cors", method: "GET", url: `${origin}/assets/index-abc.js` },
      { mode: "cors", method: "GET", url: `${origin}/plugins/??foo.js&rev=1` },
    ]) {
      let intercepted = false;
      onFetch({
        request,
        respondWith() {
          intercepted = true;
        },
      });
      assert.equal(intercepted, false, `Expected loopback bypass for ${request.url}`);
    }
    assert.equal(fetchCount, 0);

    // Web Push remains functional on loopback.
    let pushDone: Promise<unknown> | undefined;
    onPush({
      data: { json: () => ({ kind: "turn", title: "Local", body: "Done", tag: "t1" }) },
      waitUntil(promise: Promise<unknown>) {
        pushDone = promise;
      },
    });
    assert.ok(pushDone);
    await pushDone;
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.title, "Local");
  });
}

it("preserves SHELL_CACHE and ASSET_CACHE on activate for remote HTTPS origins while pruning legacy caches", async () => {
  const buckets = new Map<string, Map<string, string>>([
    ["codexhost-shell-v1", new Map([["https://host.example/web/", "<html>v1</html>"]])],
    ["codexhost-assets-v1", new Map([["https://host.example/web/assets/a.js", "ok"]])],
    ["codexhost-legacy-v0", new Map([["https://host.example/web/", "old"]])],
  ]);
  const cachesStub = {
    async delete(name: string) {
      return buckets.delete(name);
    },
    async keys() {
      return [...buckets.keys()];
    },
  };
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();
  runInNewContext(source, {
    URL,
    caches: cachesStub,
    self: {
      caches: cachesStub,
      location: { href: "https://host.example/web/sw.js" },
      addEventListener(type: string, handler: (event: Record<string, unknown>) => void) {
        handlers.set(type, handler);
      },
      clients: { async claim() {} },
      registration: { scope: "https://host.example/web/" },
    },
  });

  let activateDone: Promise<unknown> | undefined;
  handlers.get("activate")?.({
    waitUntil(promise: Promise<unknown>) {
      activateDone = promise;
    },
  });
  await activateDone;
  assert.equal(buckets.has("codexhost-shell-v1"), true);
  assert.equal(buckets.has("codexhost-assets-v1"), true);
  assert.equal(buckets.has("codexhost-legacy-v0"), false);
});

it("refuses to cache 200 text/html SPA fallbacks as immutable assets and invalidates SHELL_CACHE when a required or lazy JS/CSS asset returns HTML", async () => {
  let htmlFallbackUrls = new Set<string>();
  let activeVersion = "v1";

  const f = shellAssetFixture(async (url) => {
    if (htmlFallbackUrls.has(url)) {
      return f.makeResponse(200, "<!doctype html><html><body>fallback</body></html>", "text/html");
    }
    if (url === "https://host.example/web/") {
      return f.makeResponse(200, shellHtmlForVersion(activeVersion));
    }
    return f.makeResponse(200, `body:${url}`, "text/javascript");
  });

  // Seed a healthy v1 shell + assets.
  await f.runFetch({
    mode: "navigate",
    method: "GET",
    url: "https://host.example/web/",
    cache: "default",
  });
  const assetsBucket = f.buckets.get("codexhost-assets-v1");
  assert.ok(assetsBucket);
  assert.equal(f.buckets.has("codexhost-shell-v1"), true);

  // If a reverse proxy returns 200 text/html for an unreferenced non-JS/CSS asset, never poison ASSET_CACHE
  // and keep SHELL_CACHE intact.
  const imageUrl = "https://host.example/web/assets/missing-icon.svg";
  htmlFallbackUrls.add(imageUrl);
  const imageRes = await f.runFetch({ mode: "cors", method: "GET", url: imageUrl });
  assert.equal(imageRes.response.status, 200);
  assert.equal(assetsBucket.has(imageUrl), false);
  assert.equal(f.buckets.has("codexhost-shell-v1"), true);

  // If a reverse proxy returns 200 text/html for an uncached lazy JS or CSS chunk, never poison ASSET_CACHE
  // and evict SHELL_CACHE so the next launch fetches a matching shell.
  for (const lazyUrl of [
    "https://host.example/web/assets/retired-lazy-chunk.js",
    "https://host.example/web/assets/retired-lazy-style.css",
  ]) {
    f.seedEntry(
      "codexhost-shell-v1",
      "https://host.example/web/",
      shellHtmlForVersion("v1"),
      "text/html; charset=utf-8",
    );
    htmlFallbackUrls.add(lazyUrl);
    const lazyRes = await f.runFetch({ mode: "cors", method: "GET", url: lazyUrl });
    assert.equal(lazyRes.response.status, 200);
    assert.equal(assetsBucket.has(lazyUrl), false);
    assert.equal(f.buckets.has("codexhost-shell-v1"), false, `Expected eviction for ${lazyUrl}`);
  }
  f.seedEntry(
    "codexhost-shell-v1",
    "https://host.example/web/",
    shellHtmlForVersion("v1"),
    "text/html; charset=utf-8",
  );

  // If a candidate shell's entry bundle returns 200 text/html during revalidation, keep v1 intact.
  activeVersion = "v2";
  htmlFallbackUrls.add("https://host.example/web/assets/index-v2.js");
  await f.runFetch({
    mode: "navigate",
    method: "GET",
    url: "https://host.example/web/",
    cache: "default",
  });
  assert.match(
    f.storedText("codexhost-shell-v1", "https://host.example/web/") ?? "",
    /index-v1\.js/u,
  );
  assert.equal(assetsBucket.has("https://host.example/web/assets/index-v2.js"), false);

  // If a required asset of the cached shell is evicted and returns 200 text/html, purge SHELL_CACHE.
  assetsBucket.delete("https://host.example/web/assets/index-v1.js");
  htmlFallbackUrls = new Set(["https://host.example/web/assets/index-v1.js"]);
  await f.runFetch({
    mode: "cors",
    method: "GET",
    url: "https://host.example/web/assets/index-v1.js",
  });
  assert.equal(assetsBucket.has("https://host.example/web/assets/index-v1.js"), false);
  assert.equal(f.buckets.has("codexhost-shell-v1"), false);

  // If a pre-existing poisoned text/html entry sits in ASSET_CACHE from before upgrade,
  // areAssetsCached rejects the shell and serveImmutableAsset evicts the poisoned entry and refetches JS.
  htmlFallbackUrls = new Set();
  f.seedEntry(
    "codexhost-shell-v1",
    "https://host.example/web/",
    shellHtmlForVersion("v1"),
    "text/html",
  );
  f.seedEntry(
    "codexhost-assets-v1",
    "https://host.example/web/assets/index-v1.js",
    "<html>poisoned</html>",
    "text/html",
  );
  // First verify serveImmutableAsset actually sees the seeded poisoned entry and replaces it with JS.
  const fetchCountBefore = f.fetchCalls.length;
  const healed = await f.runFetch({
    mode: "cors",
    method: "GET",
    url: "https://host.example/web/assets/index-v1.js",
  });
  assert.equal(f.fetchCalls.length, fetchCountBefore + 1);
  assert.equal(healed.response.headers.get("content-type"), "text/javascript");
  assert.equal(
    f.storedText("codexhost-assets-v1", "https://host.example/web/assets/index-v1.js"),
    "body:https://host.example/web/assets/index-v1.js",
  );

  // Also verify areAssetsCached rejects a poisoned HTML asset so getUsableCachedShell does not serve it.
  f.seedEntry(
    "codexhost-assets-v1",
    "https://host.example/web/assets/index-v1.js",
    "<html>poisoned-again</html>",
    "text/html",
  );
  const navWithPoisonedAsset = await f.runFetch({
    mode: "navigate",
    method: "GET",
    url: "https://host.example/web/",
    cache: "default",
  });
  // Navigation must not return cached v1 shell while index-v1.js is poisoned; it fetches live v2 shell.
  assert.match(await navWithPoisonedAsset.response.text(), /index-v2\.js/u);
});
