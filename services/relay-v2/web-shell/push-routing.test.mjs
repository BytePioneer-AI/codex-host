import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { runInNewContext } from "node:vm";

import {
  PUSH_REBIND_STORAGE_KEY,
  buildCleanSearchAfterPush,
  buildNotificationTargetPath,
  clearHostPendingPushRebind,
  formatShortPushHostId,
  hasPendingPushRebind,
  loadPendingPushRebindHostIds,
  markHostsPendingPushRebind,
  parsePushNavigationSearch,
  rebindHostWebPushIfPending,
  resolveSavedHostByPushTarget,
  rotatePushSubscriptionIfNeeded,
  unsubscribeHostWebPush,
} from "./push-routing.js";

const swSource = readFileSync(new URL("./sw.js", import.meta.url), "utf8");

function createSwFixture({ windows = [], boundTunnels = [] } = {}) {
  const handlers = new Map();
  const shown = [];
  const openedUrls = [];
  const posted = [];
  const focused = [];

  const clientsList = windows.map((w) => ({
    id: w.id,
    url: w.url,
    async focus() {
      focused.push(w.id);
    },
    postMessage(msg) {
      posted.push({ clientId: w.id, msg });
    },
  }));

  runInNewContext(swSource, {
    URL,
    URLSearchParams,
    Headers,
    Request,
    Response,
    ReadableStream,
    Blob,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    setTimeout,
    clearTimeout,
    console,
    caches: {
      keys: async () => [],
      delete: async () => true,
      open: async () => ({
        match: async () => undefined,
        put: async () => {},
        keys: async () => [],
        delete: async () => true,
      }),
    },
    self: {
      location: { origin: "https://app.chost.dev", href: "https://app.chost.dev/sw.js" },
      addEventListener(type, fn) {
        handlers.set(type, fn);
      },
      skipWaiting() {},
      clients: {
        claim: async () => {},
        get: async (id) => clientsList.find((c) => c.id === id) || null,
        matchAll: async () => clientsList,
        openWindow: async (url) => {
          openedUrls.push(url);
        },
      },
      registration: {
        scope: "https://app.chost.dev/",
        async showNotification(title, options) {
          shown.push({ title, options });
        },
      },
    },
  });

  const onMessage = handlers.get("message");
  for (const { clientId, hostId } of boundTunnels) {
    const fakePort = {
      onmessage: null,
      postMessage() {},
      close() {},
      start() {},
    };
    onMessage({
      data: { type: "BIND_TUNNEL", hostId, appVersion: "1.0.0" },
      source: { id: clientId, postMessage() {} },
      ports: [fakePort],
    });
  }

  return {
    shown,
    openedUrls,
    posted,
    focused,
    async dispatchPush(payload) {
      let pending;
      handlers.get("push")({
        data: { json: () => payload },
        waitUntil(p) {
          pending = p;
        },
      });
      await pending;
    },
    async dispatchClick(data) {
      let pending;
      handlers.get("notificationclick")({
        notification: { data, close() {} },
        waitUntil(p) {
          pending = p;
        },
      });
      await pending;
    },
  };
}

it("sw.js push preserves hostId/hostName, appends hostId to url, and prefixes hostName in body", async () => {
  const sw = createSwFixture();
  await sw.dispatchPush({
    kind: "turn",
    title: "Refactor API",
    body: "已回复",
    tag: "sess-a",
    sessionId: "sess-a",
    hostId: "host-a-123456",
    hostName: "Office Mac",
    url: "./?session=sess-a",
  });

  assert.equal(sw.shown.length, 1);
  assert.equal(sw.shown[0].title, "Refactor API");
  assert.equal(sw.shown[0].options.body, "Office Mac · 已回复");
  assert.equal(sw.shown[0].options.data.hostId, "host-a-123456");
  assert.equal(sw.shown[0].options.data.hostName, "Office Mac");
  const parsed = new URL(sw.shown[0].options.data.url, "https://app.chost.dev/");
  assert.equal(parsed.searchParams.get("hostId"), "host-a-123456");
  assert.equal(parsed.searchParams.get("hostName"), "Office Mac");
  assert.equal(parsed.searchParams.get("session"), "sess-a");
});

it("sw.js notificationclick focuses matching host window and cold-opens with hostId when no window exists", async () => {
  const swWarm = createSwFixture({
    windows: [
      { id: "win-b", url: "https://app.chost.dev/" },
      { id: "win-a", url: "https://app.chost.dev/" },
    ],
    boundTunnels: [
      { clientId: "win-b", hostId: "host-b" },
      { clientId: "win-a", hostId: "host-a" },
    ],
  });
  await swWarm.dispatchClick({
    hostId: "host-a",
    hostName: "Mac A",
    sessionId: "sess-a",
    url: "/?hostId=host-a&session=sess-a",
  });
  assert.deepEqual(swWarm.focused, ["win-a"]);
  assert.equal(swWarm.posted.length, 1);
  assert.equal(swWarm.posted[0].clientId, "win-a");
  assert.equal(swWarm.posted[0].msg.hostId, "host-a");
  assert.equal(swWarm.posted[0].msg.hostName, "Mac A");
  assert.equal(swWarm.posted[0].msg.sessionId, "sess-a");

  // Prefer unbound host-list window over a tab connected to a different host.
  const swUnbound = createSwFixture({
    windows: [
      { id: "win-b", url: "https://app.chost.dev/" },
      { id: "win-list", url: "https://app.chost.dev/" },
    ],
    boundTunnels: [{ clientId: "win-b", hostId: "host-b" }],
  });
  await swUnbound.dispatchClick({
    hostId: "host-a",
    hostName: "Mac A",
    sessionId: "sess-a",
    url: "/?hostId=host-a&session=sess-a",
  });
  assert.deepEqual(swUnbound.focused, ["win-list"]);
  assert.equal(swUnbound.posted[0].clientId, "win-list");
  assert.equal(swUnbound.posted[0].msg.hostId, "host-a");

  // Cold start opens window with hostId & session preserved.
  const swCold = createSwFixture({ windows: [] });
  await swCold.dispatchClick({
    hostId: "host-a",
    hostName: "Mac A",
    sessionId: "sess-a",
    url: "/?session=sess-a",
  });
  assert.equal(swCold.openedUrls.length, 1);
  const opened = new URL(swCold.openedUrls[0]);
  assert.equal(opened.searchParams.get("hostId"), "host-a");
  assert.equal(opened.searchParams.get("hostName"), "Mac A");
  assert.equal(opened.searchParams.get("session"), "sess-a");
});

it("sw.js notificationclick flags legacy hostless notifications as hostBindingMissing", async () => {
  const swWarm = createSwFixture({
    windows: [{ id: "win-b", url: "https://app.chost.dev/" }],
    boundTunnels: [{ clientId: "win-b", hostId: "host-b" }],
  });
  await swWarm.dispatchClick({
    sessionId: "legacy-sess",
    url: "/?session=legacy-sess",
  });
  assert.equal(swWarm.posted.length, 1);
  assert.equal(swWarm.posted[0].msg.hostId, "");
  assert.equal(swWarm.posted[0].msg.hostBindingMissing, true);

  const swCold = createSwFixture({ windows: [] });
  await swCold.dispatchClick({
    sessionId: "legacy-sess",
    url: "/?session=legacy-sess",
  });
  const opened = new URL(swCold.openedUrls[0]);
  assert.equal(opened.searchParams.get("pushMissingHost"), "1");
});

it("push-routing parses query params, resolves fail-closed, and cleans URLs cleanly", () => {
  assert.equal(parsePushNavigationSearch("?session=only"), null);
  assert.deepEqual(parsePushNavigationSearch("?hostId=host-a&hostName=Mac+A&session=s1"), {
    hostId: "host-a",
    hostName: "Mac A",
    sessionId: "s1",
    roomId: "",
    hostBindingMissing: false,
  });
  assert.deepEqual(parsePushNavigationSearch("?pushMissingHost=1&room=r1"), {
    hostId: "",
    hostName: "",
    sessionId: "",
    roomId: "r1",
    hostBindingMissing: true,
  });

  const hosts = [
    { hostId: "host-a", relayUrl: "https://ws.chost.dev", key: "k-a", label: "Mac A" },
    { hostId: "host-b", relayUrl: "https://ws.chost.dev", key: "k-b", label: "Mac B" },
  ];
  assert.equal(resolveSavedHostByPushTarget(hosts, { hostId: "host-a" }).status, "matched");
  assert.equal(resolveSavedHostByPushTarget(hosts, { hostId: "host-deleted" }).status, "unmatched");
  assert.equal(
    resolveSavedHostByPushTarget([hosts[1]], { hostId: "" }).status,
    "missing-host-binding",
  );
  assert.equal(
    resolveSavedHostByPushTarget(hosts, { hostId: "host-a", hostBindingMissing: true }).status,
    "missing-host-binding",
  );

  assert.equal(
    buildCleanSearchAfterPush("?hostId=host-a&hostName=Mac+A&session=s1&foo=bar", {
      keepTarget: true,
    }),
    "?session=s1&foo=bar",
  );
  assert.equal(
    buildCleanSearchAfterPush("?hostId=host-a&hostName=Mac+A&session=s1", {
      keepTarget: false,
    }),
    "",
  );
  assert.equal(
    buildNotificationTargetPath({ hostId: "host-a", roomId: "room-1" }),
    "/?hostId=host-a&room=room-1",
  );
  assert.equal(formatShortPushHostId("abcdefghijklmnopqrstuvwxyz"), "abcdefgh…");
});

it("unsubscribeHostWebPush uses active session or short-lived session and never throws on failure", async () => {
  const okResp = new TextEncoder().encode(
    JSON.stringify({ result: { ok: true, value: { subscribed: false, subscriptions: 0 } } }),
  );
  const calls = [];
  const activeSession = {
    state: "ready",
    async fetchOverMux(req) {
      calls.push(req);
      return { status: 200, headers: {}, body: okResp };
    },
  };
  const okActive = await unsubscribeHostWebPush(
    { hostId: "host-a", relayUrl: "https://ws.chost.dev", key: "secret" },
    { endpoint: "https://push.example/ep1", activeSession },
  );
  assert.equal(okActive, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/api/codexhost/pushUnsubscribe");
  assert.equal(JSON.parse(calls[0].body).payload.args.endpoint, "https://push.example/ep1");

  const rpcFalse = await unsubscribeHostWebPush(
    { hostId: "host-a", relayUrl: "https://ws.chost.dev", key: "secret" },
    {
      endpoint: "https://push.example/ep-false",
      activeSession: {
        state: "ready",
        async fetchOverMux() {
          return {
            status: 200,
            headers: {},
            body: new TextEncoder().encode(
              JSON.stringify({ result: { ok: false, error: { message: "denied" } } }),
            ),
          };
        },
      },
    },
  );
  assert.equal(rpcFalse, false);

  const emptyBodyFalse = await unsubscribeHostWebPush(
    { hostId: "host-a", relayUrl: "https://ws.chost.dev", key: "secret" },
    {
      endpoint: "https://push.example/ep-empty",
      activeSession: {
        state: "ready",
        async fetchOverMux() {
          return { status: 200, headers: {}, body: new Uint8Array() };
        },
      },
    },
  );
  assert.equal(emptyBodyFalse, false);

  const badJsonFalse = await unsubscribeHostWebPush(
    { hostId: "host-a", relayUrl: "https://ws.chost.dev", key: "secret" },
    {
      endpoint: "https://push.example/ep-bad-json",
      activeSession: {
        state: "ready",
        async fetchOverMux() {
          return { status: 200, headers: {}, body: "{not-json" };
        },
      },
    },
  );
  assert.equal(badJsonFalse, false);

  let started = false;
  let closed = false;
  const okTemp = await unsubscribeHostWebPush(
    { hostId: "host-a", relayUrl: "https://ws.chost.dev", key: "secret" },
    {
      endpoint: "https://push.example/ep2",
      createSession() {
        return {
          start() {
            started = true;
          },
          close() {
            closed = true;
          },
          async fetchOverMux() {
            return { status: 200, headers: {}, body: okResp };
          },
        };
      },
    },
  );
  assert.equal(okTemp, true);
  assert.equal(started, true);
  assert.equal(closed, true);

  let timedOutClosed = false;
  const failedTimeout = await unsubscribeHostWebPush(
    { hostId: "host-a", relayUrl: "https://ws.chost.dev", key: "secret" },
    {
      endpoint: "https://push.example/ep3",
      timeoutMs: 100,
      createSession() {
        return {
          start() {},
          close() {
            timedOutClosed = true;
          },
          fetchOverMux() {
            return new Promise(() => {});
          },
        };
      },
    },
  );
  assert.equal(failedTimeout, false);
  assert.equal(timedOutClosed, true);
});

it("ShellApp init() routes ?hostId= to Computer A over ACTIVE_HOST_KEY Computer B, and fails closed on unknown hostId", async () => {
  const storageMap = new Map();
  const sessionMap = new Map();
  const replacedUrls = [];
  const locationState = {
    origin: "https://app.chost.dev",
    pathname: "/",
    search: "?hostId=host-a&hostName=Mac+A&session=sess-a",
    hash: "",
    replace(url) {
      replacedUrls.push(url);
    },
  };
  const swListeners = new Map();

  const makeStorage = (map) => ({
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  });

  const savedHosts = [
    {
      hostId: "host-a",
      relayUrl: "https://ws.chost.dev",
      key: "k-a",
      label: "Mac A",
      trustDomain: "official",
    },
    {
      hostId: "host-b",
      relayUrl: "https://ws.chost.dev",
      key: "k-b",
      label: "Mac B",
      trustDomain: "official",
    },
  ];
  storageMap.set("codexhost.relayV2.hosts.v1", JSON.stringify(savedHosts));
  storageMap.set(
    "codexhost.relayV2.activeHost.v1",
    JSON.stringify({ hostId: "host-b", relayUrl: "https://ws.chost.dev", trustDomain: "official" }),
  );

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHistory = globalThis.history;
  const prevLocalStorage = globalThis.localStorage;
  const prevSessionStorage = globalThis.sessionStorage;
  const prevNavigator = globalThis.navigator;

  const historyMock = {
    replaceState(_state, _title, url) {
      const parsed = new URL(url, "https://app.chost.dev/");
      locationState.pathname = parsed.pathname;
      locationState.search = parsed.search;
      locationState.hash = parsed.hash;
    },
  };
  const fakeRoot = {
    innerHTML: "",
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
  };

  Object.defineProperty(globalThis, "localStorage", {
    value: makeStorage(storageMap),
    configurable: true,
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    value: makeStorage(sessionMap),
    configurable: true,
  });
  Object.defineProperty(globalThis, "history", { value: historyMock, configurable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      visibilityState: "visible",
      documentElement: { lang: "en" },
      title: "",
      addEventListener() {},
      getElementById: () => null,
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: {
      language: "zh-CN",
      serviceWorker: {
        addEventListener(type, fn) {
          swListeners.set(type, fn);
        },
      },
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, "window", {
    value: {
      location: locationState,
      addEventListener() {},
    },
    configurable: true,
  });

  try {
    const { ShellApp } = await import("./boot.js");

    // 1. Cold start with ?hostId=host-a overrides ACTIVE_HOST_KEY (host-b) and preserves ?session=sess-a.
    const connected = [];
    const appA = new ShellApp({ root: fakeRoot });
    appA.connect = (profile) => connected.push(profile.hostId);
    appA.init();
    assert.deepEqual(connected, ["host-a"]);
    assert.equal(locationState.search, "?session=sess-a");

    // 2. Cold start with deleted hostId skips ACTIVE_HOST_KEY (host-a) and renders host list + notice.
    locationState.search = "?hostId=host-deleted&hostName=Old+Mac&session=sess-x";
    connected.length = 0;
    const appUnmatched = new ShellApp({ root: fakeRoot });
    appUnmatched.connect = (profile) => connected.push(profile.hostId);
    appUnmatched.init();
    assert.deepEqual(connected, []);
    assert.equal(appUnmatched.view.kind, "hosts");
    assert.equal(locationState.search, "");
    assert.match(fakeRoot.innerHTML, /Old Mac/);
    assert.match(fakeRoot.innerHTML, /data-push-notice/);

    // 3. Warm SW message for host-a while mounted on host-b redirects cleanly to host-a with sessionId.
    replacedUrls.length = 0;
    const appWarm = new ShellApp({ root: fakeRoot });
    appWarm.appMounted = true;
    appWarm.activeProfile = savedHosts[1];
    appWarm._handleServiceWorkerOpenSession({
      type: "codexhost/open-session",
      hostId: "host-a",
      hostName: "Mac A",
      sessionId: "sess-target",
    });
    assert.equal(replacedUrls.length, 1);
    const redirected = new URL(replacedUrls[0], "https://app.chost.dev");
    assert.equal(redirected.searchParams.get("hostId"), "host-a");
    assert.equal(redirected.searchParams.get("session"), "sess-target");

    // 4. Warm SW message for unknown host while mounted on host-b clears active host and flashes notice.
    replacedUrls.length = 0;
    const appWarmUnmatched = new ShellApp({ root: fakeRoot });
    appWarmUnmatched.appMounted = true;
    appWarmUnmatched.activeProfile = savedHosts[1];
    appWarmUnmatched._handleServiceWorkerOpenSession({
      type: "codexhost/open-session",
      hostId: "host-ghost",
      hostName: "Ghost Mac",
      sessionId: "sess-ghost",
    });
    assert.deepEqual(replacedUrls, ["/"]);
    assert.equal(storageMap.has("codexhost.relayV2.activeHost.v1"), false);
    assert.ok(sessionMap.has("codexhost.relayV2.pushNotice.v1"));

    // 5. signOut triggers best-effort unsubscribe with active ready session before tearing down.
    const unsubCalls = [];
    let browserUnsubCount = 0;
    const appSignOut = new ShellApp({
      root: fakeRoot,
      getCurrentBrowserPushSubscription: async () => ({
        endpoint: "https://push.example/ep-signout",
        async unsubscribe() {
          browserUnsubCount += 1;
          return true;
        },
      }),
      getNotificationPermission: () => "granted",
      unsubscribeHostWebPush: async (profile, opts) => {
        unsubCalls.push({ hostId: profile.hostId, endpoint: opts.endpoint });
        return true;
      },
    });
    let closedSignOutSession = false;
    appSignOut.activeProfile = savedHosts[0];
    appSignOut.session = {
      state: "ready",
      hostId: "host-a",
      close() {
        closedSignOutSession = true;
      },
    };
    await appSignOut.signOut();
    assert.equal(closedSignOutSession, true);
    assert.deepEqual(unsubCalls, [
      { hostId: "host-a", endpoint: "https://push.example/ep-signout" },
    ]);
    // Online signOut succeeded AND host-b remains -> must NOT rotate browser subscription.
    assert.equal(browserUnsubCount, 0);
    assert.equal(storageMap.has(PUSH_REBIND_STORAGE_KEY), false);

    // 6. Offline deletion triggers subscription.unsubscribe(), marks host-b pending rebind,
    //    and connecting host-b to "ready" triggers silent rebind automatically.
    storageMap.set("codexhost.relayV2.hosts.v1", JSON.stringify([savedHosts[1]]));
    const rebindCalls = [];
    const appOfflineDel = new ShellApp({
      root: fakeRoot,
      getCurrentBrowserPushSubscription: async () => ({
        endpoint: "https://push.example/ep-stale",
        async unsubscribe() {
          browserUnsubCount += 1;
          return true;
        },
      }),
      getNotificationPermission: () => "granted",
      unsubscribeHostWebPush: async () => false,
      rebindHostWebPushIfPending: async (profile, session) => {
        rebindCalls.push({ hostId: profile.hostId, state: session.state });
        clearHostPendingPushRebind(profile.hostId);
        return { attempted: true, rebound: true };
      },
    });
    await appOfflineDel._unsubscribeHostsWebPush([savedHosts[0]], {
      remainingHosts: [savedHosts[1]],
    });
    assert.equal(browserUnsubCount, 1);
    assert.equal(hasPendingPushRebind("host-b"), true);
    assert.equal(hasPendingPushRebind("host-a"), false);

    const readySessionB = {
      state: "ready",
      hostId: "host-b",
      relayUrl: "https://ws.chost.dev",
      pin: "",
      meta: {},
    };
    appOfflineDel.activeProfile = savedHosts[1];
    appOfflineDel.session = readySessionB;
    await appOfflineDel._maybeRebindPendingWebPush();
    assert.deepEqual(rebindCalls, [{ hostId: "host-b", state: "ready" }]);
    assert.equal(hasPendingPushRebind("host-b"), false);
  } finally {
    Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true });
    Object.defineProperty(globalThis, "document", { value: prevDocument, configurable: true });
    Object.defineProperty(globalThis, "history", { value: prevHistory, configurable: true });
    Object.defineProperty(globalThis, "localStorage", {
      value: prevLocalStorage,
      configurable: true,
    });
    Object.defineProperty(globalThis, "sessionStorage", {
      value: prevSessionStorage,
      configurable: true,
    });
    Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true });
  }
});

it("rotatePushSubscriptionIfNeeded covers offline failure, online success, last-host removal, and silent rebind", async () => {
  const storageMap = new Map();
  const prevLocalStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    configurable: true,
  });

  try {
    const hostA = { hostId: "host-a" };
    const hostB = { hostId: "host-b" };
    let unsubCount = 0;
    const makeSub = () => ({
      endpoint: "https://push.example/old",
      async unsubscribe() {
        unsubCount += 1;
        return true;
      },
    });

    // 1. Online deletion succeeds & hostB remains -> does NOT rotate or mark rebind.
    const rOnline = await rotatePushSubscriptionIfNeeded({
      removedProfiles: [hostA],
      remainingProfiles: [hostB],
      unsubscribeResults: [true],
      subscription: makeSub(),
      permission: "granted",
    });
    assert.equal(rOnline.rotated, false);
    assert.equal(unsubCount, 0);
    assert.deepEqual(loadPendingPushRebindHostIds(), []);

    // 2. Offline deletion fails & hostB remains -> calls subscription.unsubscribe() and marks hostB.
    const rOffline = await rotatePushSubscriptionIfNeeded({
      removedProfiles: [hostA],
      remainingProfiles: [hostB],
      unsubscribeResults: [false],
      subscription: makeSub(),
      permission: "granted",
    });
    assert.equal(rOffline.rotated, true);
    assert.equal(rOffline.unsubscribedBrowser, true);
    assert.equal(unsubCount, 1);
    assert.deepEqual(loadPendingPushRebindHostIds(), ["host-b"]);

    // 3. rebindHostWebPushIfPending subscribes with hostB's VAPID key, registers via RPC, and clears marker.
    const rpcCalls = [];
    const sessionB = {
      state: "ready",
      async fetchOverMux(req) {
        const parsed = JSON.parse(req.body);
        rpcCalls.push(parsed.method);
        const value =
          parsed.method === "codexhost/pushConfig" ? { publicKey: "AQID" } : { subscribed: true };
        return {
          status: 200,
          headers: {},
          body: new TextEncoder().encode(JSON.stringify({ result: { ok: true, value } })),
        };
      },
    };
    let subscribedKey = null;
    const fakeReg = {
      pushManager: {
        async getSubscription() {
          return null;
        },
        async subscribe({ applicationServerKey }) {
          subscribedKey = Array.from(applicationServerKey);
          return {
            endpoint: "https://push.example/new-b",
            toJSON: () => ({
              endpoint: "https://push.example/new-b",
              keys: { p256dh: "p", auth: "a" },
            }),
          };
        },
      },
    };
    const rebindRes = await rebindHostWebPushIfPending(hostB, sessionB, {
      getRegistration: async () => fakeReg,
      permission: "granted",
      userAgent: "TestUA",
    });
    assert.equal(rebindRes.rebound, true);
    assert.equal(rebindRes.endpoint, "https://push.example/new-b");
    assert.deepEqual(subscribedKey, [1, 2, 3]);
    assert.deepEqual(rpcCalls, ["codexhost/pushConfig", "codexhost/pushSubscribe"]);
    assert.deepEqual(loadPendingPushRebindHostIds(), []);

    // 3b. Cross-VAPID rebind passes previousEndpoint and re-marks other saved hosts pending.
    markHostsPendingPushRebind(["host-b"]);
    const crossVapidCalls = [];
    let unsubOldVapid = 0;
    const crossReg = {
      pushManager: {
        async getSubscription() {
          return {
            endpoint: "https://push.example/old-vapid-ep",
            options: { applicationServerKey: new Uint8Array([9, 9, 9]).buffer },
            async unsubscribe() {
              unsubOldVapid += 1;
              return true;
            },
          };
        },
        async subscribe() {
          return {
            endpoint: "https://push.example/new-vapid-ep",
            toJSON: () => ({
              endpoint: "https://push.example/new-vapid-ep",
              keys: { p256dh: "p2", auth: "a2" },
            }),
          };
        },
      },
    };
    const crossSession = {
      state: "ready",
      async fetchOverMux(req) {
        const parsed = JSON.parse(req.body);
        crossVapidCalls.push(parsed);
        const value =
          parsed.method === "codexhost/pushConfig" ? { publicKey: "AQID" } : { subscribed: true };
        return {
          status: 200,
          headers: {},
          body: new TextEncoder().encode(JSON.stringify({ result: { ok: true, value } })),
        };
      },
    };
    const crossRes = await rebindHostWebPushIfPending(hostB, crossSession, {
      getRegistration: async () => crossReg,
      permission: "granted",
      otherHostIds: ["host-b", "host-c"],
    });
    assert.equal(crossRes.rebound, true);
    assert.equal(unsubOldVapid, 1);
    assert.equal(
      crossVapidCalls[1].payload.args.previousEndpoint,
      "https://push.example/old-vapid-ep",
    );
    assert.deepEqual(loadPendingPushRebindHostIds(), ["host-c"]);

    // 4. Deleting the last remaining host rotates even when online unsubscribe succeeded, with no pending rebind.
    markHostsPendingPushRebind(["host-b"]);
    const rLast = await rotatePushSubscriptionIfNeeded({
      removedProfiles: [hostB],
      remainingProfiles: [],
      unsubscribeResults: [true],
      subscription: makeSub(),
      permission: "granted",
    });
    assert.equal(rLast.rotated, true);
    assert.equal(unsubCount, 2);
    assert.deepEqual(loadPendingPushRebindHostIds(), []);
  } finally {
    Object.defineProperty(globalThis, "localStorage", {
      value: prevLocalStorage,
      configurable: true,
    });
  }
});
