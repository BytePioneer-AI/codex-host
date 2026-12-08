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
  oldSubscription?: { options: { applicationServerKey?: Uint8Array } };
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
        : { options: keySource === "old" ? { applicationServerKey: key } : {} },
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
              ? { subscription: f.subscription, userAgent: "iPhone" }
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
