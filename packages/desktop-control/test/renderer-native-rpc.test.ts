import { describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import {
  namedNativeRpcBundleUrls,
  nativeManagerDependencies,
  nativeRpcBundleKind,
  nativeRpcObjectShape,
  nativeRpcRole,
  resolveNativeRpcBundleUrls,
  withNativeRpcComponents,
} from "../src/renderer-native-rpc-discovery.js";
import { createNativeRpcService } from "../src/renderer-native-rpc-service.js";
import type {
  NativeRpcComponents,
  NativeRpcManager,
  NativeRpcManagerService,
  NativeRpcResult,
  NativeRpcState,
} from "../src/renderer-native-rpc-contracts.js";
import type { createNativeRemoteManager } from "../src/renderer-native-remote-manager.js";

describe("native RPC contract discovery", () => {
  it("evaluates its injected module allowlist and releases handles on unsupported layouts", async () => {
    const command = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "Runtime.evaluate")
        return { result: { value: runInNewContext(String(params?.expression), {}) } };
      return {};
    });
    const install = vi.fn();
    await expect(withNativeRpcComponents({ command }, install)).resolves.toBe(false);
    expect(install).not.toHaveBeenCalled();
    expect(command).toHaveBeenLastCalledWith(
      "Runtime.releaseObjectGroup",
      expect.objectContaining({ objectGroup: expect.stringContaining("codexhost-native-rpc-") }),
    );
  });
  it("derives dependency bindings from the factory caller after symbols are renamed", () => {
    expect(
      nativeManagerDependencies("$build", [
        "function attach(scope,host){return add($build(scope,host,scope.get(requests,host),owns.bind(null,scope),(read,id)=>read(images,id)))}",
      ]),
    ).toEqual({
      requestDefinition: "requests",
      isHostForConversation: "owns",
      imageDefinition: "images",
    });
    expect(
      nativeManagerDependencies("make", [
        "make(s,h,s.get(r,h),o.bind(null,s),(g,i)=>g(p,i))",
        "make(s,h,s.get(other,h),o.bind(null,s),(g,i)=>g(p,i))",
      ]),
    ).toBeUndefined();
    expect(
      nativeManagerDependencies("make", ["make(s,h,s.get(r,other),o.bind(null,s),(g,i)=>g(p,i))"]),
    ).toBeUndefined();
  });
  it("does not mistake callable RPC members for scope handles or service exports", () => {
    const proxy = new Proxy({}, { get: () => () => undefined, has: () => true });
    expect(nativeRpcObjectShape(proxy)).toEqual({
      scope: false,
      controller: false,
      services: false,
    });
    expect(
      nativeRpcObjectShape({ node: {}, scope: {}, get() {}, set() {}, watch() {} }).scope,
    ).toBe(true);
    expect(
      nativeRpcObjectShape({
        appServerManagers: { subscribe() {} },
        remoteConnections: {},
        applicationMenu: {},
      }).services,
    ).toBe(true);
  });
  it("keeps the controller and RPC wrapper contracts distinct", () => {
    expect(
      nativeRpcRole("collectAppStateSnapshot getReviewPaneSnapshotMetrics registerReplayAdmission"),
    ).toBe("createController");
    expect(
      nativeRpcRole("getWorkInProgress getCachedThreadSearchSnapshot registerReplayAdmission"),
    ).toBe("RpcManager");
    expect(nativeRpcRole("registerReplayAdmission")).toBeUndefined();
  });
});

const MANAGER_SOURCE = [
  "dispatchMessageFromView",
  "threadProjectAssignments",
  "queuedMessageCoordination",
  "collectAppStateSnapshot",
  "getReviewPaneSnapshotMetrics",
  "registerReplayAdmission",
  "getWorkInProgress",
  "getCachedThreadSearchSnapshot",
  "prewarmedThreadManager",
  "onNotification",
  "dispatchAppServerResponse",
].join(" ");
const SHARED_SOURCE = ["getRemoteMain", "getStats", "drain", "getMainImport"].join(" ");
const HASH_MANAGER_URL = "app://-/assets/883398.12d9a6e686.js";
const HASH_SHARED_URL = "app://-/assets/7f1a0c.9ab3c2d1ee.js";
const HASH_OTHER_URL = "app://-/assets/111111.aaaaaa.js";
const NAMED_MANAGER_URL = "app://-/assets/renderer-app-server-managers-b.js";
const NAMED_SHARED_URL = "app://-/assets/app-shared-a.js";

describe("native RPC bundle URL resolution", () => {
  it("keeps the historical named allowlist and does not read sources", async () => {
    expect(namedNativeRpcBundleUrls([NAMED_SHARED_URL, NAMED_MANAGER_URL])).toEqual({
      managerUrl: NAMED_MANAGER_URL,
      sharedUrl: NAMED_SHARED_URL,
    });
    expect(namedNativeRpcBundleUrls([HASH_MANAGER_URL, HASH_SHARED_URL])).toBeUndefined();
    const readSource = vi.fn(async () => {
      throw new Error("named bundles must not fetch sources");
    });
    await expect(
      resolveNativeRpcBundleUrls([NAMED_SHARED_URL, NAMED_MANAGER_URL], readSource),
    ).resolves.toEqual({
      managerUrl: NAMED_MANAGER_URL,
      sharedUrl: NAMED_SHARED_URL,
    });
    expect(readSource).not.toHaveBeenCalled();
  });

  it("classifies hash-named bundles by source contracts and ignores unrelated chunks", async () => {
    expect(nativeRpcBundleKind(MANAGER_SOURCE)).toBe("manager");
    expect(nativeRpcBundleKind(SHARED_SOURCE)).toBe("shared");
    expect(nativeRpcBundleKind(`${MANAGER_SOURCE} ${SHARED_SOURCE}`)).toBe("combined");
    expect(nativeRpcBundleKind("getStats drain")).toBeUndefined();
    const sources: Record<string, string> = {
      [HASH_MANAGER_URL]: MANAGER_SOURCE,
      [HASH_SHARED_URL]: SHARED_SOURCE,
      [HASH_OTHER_URL]: "unrelated getStats drain",
    };
    const readSource = vi.fn(async (url: string) => sources[url] ?? "");
    await expect(
      resolveNativeRpcBundleUrls([HASH_OTHER_URL, HASH_MANAGER_URL, HASH_SHARED_URL], readSource),
    ).resolves.toEqual({
      managerUrl: HASH_MANAGER_URL,
      sharedUrl: HASH_SHARED_URL,
    });
    expect(readSource).toHaveBeenCalledTimes(3);
  });

  it("accepts a combined hash-named bundle and fails closed when the contract is missing or ambiguous", async () => {
    const combined = "app://-/assets/aaaaaaaa.bbbbbbbbbb.js";
    await expect(
      resolveNativeRpcBundleUrls([combined], async () => `${MANAGER_SOURCE} ${SHARED_SOURCE}`),
    ).resolves.toEqual({ managerUrl: combined, sharedUrl: combined });
    await expect(
      resolveNativeRpcBundleUrls(
        [HASH_MANAGER_URL, HASH_SHARED_URL, HASH_OTHER_URL],
        async (url) => (url === HASH_MANAGER_URL ? MANAGER_SOURCE : "unrelated"),
      ),
    ).resolves.toBeUndefined();
    await expect(
      resolveNativeRpcBundleUrls(
        [HASH_MANAGER_URL, "app://-/assets/222222.bbbbbb.js"],
        async () => MANAGER_SOURCE,
      ),
    ).resolves.toBeUndefined();
    const readSource = vi.fn(async (url: string) => {
      if (url === HASH_MANAGER_URL) throw new Error("network");
      return url === HASH_SHARED_URL ? SHARED_SOURCE : "";
    });
    await expect(
      resolveNativeRpcBundleUrls([HASH_MANAGER_URL, HASH_SHARED_URL], readSource),
    ).resolves.toBeUndefined();
  });

  it("caches only the compact probe result so retries do not refetch unchanged chunks", async () => {
    const readSource = vi.fn(async (url: string) =>
      url === HASH_MANAGER_URL ? MANAGER_SOURCE : SHARED_SOURCE,
    );
    const cache = new Map<string, "manager" | "shared" | "combined" | "none">();
    await expect(
      resolveNativeRpcBundleUrls([HASH_MANAGER_URL, HASH_SHARED_URL], readSource, cache),
    ).resolves.toEqual({ managerUrl: HASH_MANAGER_URL, sharedUrl: HASH_SHARED_URL });
    expect(readSource).toHaveBeenCalledTimes(2);
    expect([...cache.entries()]).toEqual([
      [HASH_MANAGER_URL, "manager"],
      [HASH_SHARED_URL, "shared"],
    ]);
    await expect(
      resolveNativeRpcBundleUrls([HASH_MANAGER_URL, HASH_SHARED_URL], readSource, cache),
    ).resolves.toEqual({ managerUrl: HASH_MANAGER_URL, sharedUrl: HASH_SHARED_URL });
    expect(readSource).toHaveBeenCalledTimes(2);
  });

  it("caches unclassified and failed reads without retaining any source text", async () => {
    let attempts = 0;
    const readSource = vi.fn(async (url: string) => {
      attempts += 1;
      if (url === HASH_MANAGER_URL) throw new Error("network");
      return url === HASH_SHARED_URL ? SHARED_SOURCE : "unrelated getStats drain";
    });
    const cache = new Map<string, "manager" | "shared" | "combined" | "none">();
    await expect(
      resolveNativeRpcBundleUrls(
        [HASH_OTHER_URL, HASH_MANAGER_URL, HASH_SHARED_URL],
        readSource,
        cache,
      ),
    ).resolves.toBeUndefined();
    // Failed reads are retried within the attempt budget; classified URLs are
    // never probed again, and the cache never retains bundle source text.
    expect(cache.get(HASH_SHARED_URL)).toBe("shared");
    expect(cache.get(HASH_OTHER_URL)).toBe("none");
    expect(cache.get(HASH_MANAGER_URL)).toBeUndefined();
    expect(cache.size).toBe(2);
    expect(attempts).toBe(3);
    await expect(
      resolveNativeRpcBundleUrls(
        [HASH_OTHER_URL, HASH_MANAGER_URL, HASH_SHARED_URL],
        readSource,
        cache,
      ),
    ).resolves.toBeUndefined();
    expect(attempts).toBe(4);
  });

  it("caps concurrent source reads at four", async () => {
    let inFlight = 0;
    let peak = 0;
    const readSource = vi.fn(async (url: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 0));
      inFlight -= 1;
      return url === HASH_MANAGER_URL
        ? MANAGER_SOURCE
        : url === HASH_SHARED_URL
          ? SHARED_SOURCE
          : "";
    });
    const urls = [
      "app://-/assets/1.aaaaaa.js",
      "app://-/assets/2.aaaaaa.js",
      "app://-/assets/3.aaaaaa.js",
      "app://-/assets/4.aaaaaa.js",
      "app://-/assets/5.aaaaaa.js",
      "app://-/assets/6.aaaaaa.js",
      HASH_MANAGER_URL,
      HASH_SHARED_URL,
    ];
    await expect(resolveNativeRpcBundleUrls(urls, readSource)).resolves.toEqual({
      managerUrl: HASH_MANAGER_URL,
      sharedUrl: HASH_SHARED_URL,
    });
    expect(readSource).toHaveBeenCalledTimes(urls.length);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });
});

function discoveryPage(
  urls: string[],
  sources: Record<string, string>,
  failedUrls: readonly string[] = [],
) {
  const href = "app://-/";
  const page = {
    document: { nodeType: 9 },
    location: { href },
    __codexhostLoadedModulesV1: {
      complete: true,
      documentUrl: href,
      owner: "controller-1",
      urls,
    },
  };
  const holders = new Map<string, Record<string, unknown>>();
  const imported: string[] = [];
  const command = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "Runtime.releaseObjectGroup") return {};
    if (method === "Runtime.evaluate") {
      const expression = String(params?.expression ?? "");
      const importMatch = /^import\((.*)\)$/.exec(expression);
      if (importMatch) {
        imported.push(JSON.parse(importMatch[1] ?? "null") as string);
        return { result: {} };
      }
      const value = await runInNewContext(expression, {
        globalThis: page,
        location: page.location,
        document: page.document,
        fetch: async (url: string) => ({
          ok: !failedUrls.includes(url),
          status: failedUrls.includes(url) ? 404 : 200,
          text: async () => {
            if (url in sources) return sources[url];
            throw new Error(`missing source for ${url}`);
          },
        }),
      });
      if (value == null) return { result: { value } };
      const objectId = `holder-${holders.size + 1}`;
      holders.set(objectId, value as Record<string, unknown>);
      return { result: { objectId } };
    }
    if (method === "Runtime.callFunctionOn") {
      const holder = holders.get(String(params?.objectId));
      if (!holder) return { result: {} };
      const value = runInNewContext(`(${String(params?.functionDeclaration ?? "")}).call(holder)`, {
        holder,
        document: page.document,
      });
      return { result: { value } };
    }
    return {};
  });
  return { command, imported, page };
}

describe("native RPC contract discovery of official bundles", () => {
  it("imports hash-named manager and shared bundles after a source-contract match", async () => {
    const f = discoveryPage([HASH_OTHER_URL, HASH_MANAGER_URL, HASH_SHARED_URL], {
      [HASH_MANAGER_URL]: MANAGER_SOURCE,
      [HASH_SHARED_URL]: SHARED_SOURCE,
      [HASH_OTHER_URL]: "unrelated",
    });
    const install = vi.fn();
    await expect(withNativeRpcComponents({ command: f.command }, install)).resolves.toBe(false);
    expect(install).not.toHaveBeenCalled();
    expect(f.imported).toEqual([HASH_MANAGER_URL]);
    expect(f.command).toHaveBeenLastCalledWith(
      "Runtime.releaseObjectGroup",
      expect.objectContaining({ objectGroup: expect.stringContaining("codexhost-native-rpc-") }),
    );
  });

  it("does not install when hash-named bundles miss the native RPC contracts", async () => {
    const f = discoveryPage([HASH_MANAGER_URL, HASH_SHARED_URL], {
      [HASH_MANAGER_URL]: "unrelated",
      [HASH_SHARED_URL]: "unrelated",
    });
    const install = vi.fn();
    await expect(withNativeRpcComponents({ command: f.command }, install)).resolves.toBe(false);
    expect(install).not.toHaveBeenCalled();
    expect(f.imported).toEqual([]);
    expect(f.command).toHaveBeenLastCalledWith(
      "Runtime.releaseObjectGroup",
      expect.objectContaining({ objectGroup: expect.stringContaining("codexhost-native-rpc-") }),
    );
  });

  it("still imports historically named bundles without reading their sources", async () => {
    const f = discoveryPage([NAMED_SHARED_URL, NAMED_MANAGER_URL], {});
    const install = vi.fn();
    await expect(withNativeRpcComponents({ command: f.command }, install)).resolves.toBe(false);
    expect(install).not.toHaveBeenCalled();
    expect(f.imported).toEqual([NAMED_MANAGER_URL]);
  });

  it("skips bundle sources whose fetch fails the response status check", async () => {
    const f = discoveryPage(
      [HASH_MANAGER_URL, HASH_SHARED_URL],
      { [HASH_MANAGER_URL]: MANAGER_SOURCE, [HASH_SHARED_URL]: SHARED_SOURCE },
      [HASH_SHARED_URL],
    );
    const install = vi.fn();
    await expect(withNativeRpcComponents({ command: f.command }, install)).resolves.toBe(false);
    expect(install).not.toHaveBeenCalled();
    expect(f.imported).toEqual([]);
  });
});

function rpcResult<T>(promise: Promise<T>): NativeRpcResult<T> {
  return Object.assign(promise, { onRpcBroken: vi.fn(), [Symbol.dispose]: vi.fn() });
}
function fixture() {
  let listener: (state: NativeRpcState) => void = () => {};
  let watcher: (() => void) | undefined;
  const state = { value: "connected" },
    revision = { value: 1 };
  const hostId = "remote-control:device";
  const lease = { onRpcBroken: vi.fn(), [Symbol.dispose]: vi.fn() };
  const service: NativeRpcManagerService = {
    dup() {
      return service;
    },
    onRpcBroken: vi.fn(),
    openAccount: vi.fn(),
    [Symbol.dispose]: vi.fn(),
    subscribe: vi.fn((_host, next) => {
      listener = next;
      return rpcResult(Promise.resolve(lease));
    }),
  };
  const manager: NativeRpcManager = {
    dup() {
      return manager;
    },
    onRpcBroken: vi.fn(),
    [Symbol.dispose]: vi.fn(),
    getCodexHome: vi.fn(() => rpcResult(Promise.resolve("C:\\Users\\tester\\.codex"))),
    sendRequest: vi.fn(() => rpcResult(Promise.resolve({}))),
    getConversation: vi.fn(() => rpcResult(Promise.resolve(null))),
    getWorkInProgress: vi.fn(() => rpcResult(Promise.resolve([]))),
    subscribe: vi.fn(() => rpcResult(Promise.resolve(lease))),
  };
  const scope = {
    node: {
      familyBindings: new Map([
        [
          {},
          new Map([
            [hostId, { value: { state$: state, revision$: revision, appServerVersion$: {} } }],
          ]),
        ],
      ]),
    },
    get: (signal: unknown) => (signal as { value: unknown }).value,
    watch(next: (scope: { get(signal: unknown): unknown }) => void) {
      watcher = () => next(scope);
      watcher();
      return () => {
        watcher = undefined;
      };
    },
  };
  const components = { scope, services: { appServerManagers: service } } as NativeRpcComponents;
  const contexts: ReturnType<typeof createNativeRemoteManager>[] = [];
  const create = vi.fn(() => {
    const context = {
      rpc: { ...manager },
      route: { hostId, manager: {}, policy: {} },
      dispose: vi.fn(),
    } as unknown as ReturnType<typeof createNativeRemoteManager>;
    contexts.push(context);
    return context;
  });
  const adapted = createNativeRpcService(components, create);
  const updates: NativeRpcState[] = [];
  return {
    hostId,
    manager,
    service,
    create,
    contexts,
    adapted,
    updates,
    subscribe: () => adapted.service.subscribe(hostId, (state) => updates.push(state)),
    ready: () => listener({ status: "ready", manager }),
    connection(value: string, nextRevision = revision.value) {
      state.value = value;
      revision.value = nextRevision;
      watcher?.();
    },
  };
}
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("native RPC remote service", () => {
  it("leaves SSH and POSIX Remote Control on the native service", async () => {
    const f = fixture();
    const callback = vi.fn();
    f.adapted.service.subscribe("remote-ssh:gateway", callback);
    expect(f.service.subscribe).toHaveBeenCalledWith("remote-ssh:gateway", callback);
    vi.mocked(f.manager.getCodexHome).mockImplementation(() =>
      rpcResult(Promise.resolve("/home/ubuntu/.codex")),
    );
    const pending = f.subscribe();
    f.ready();
    await settle();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.updates.at(-1)).toEqual({ status: "ready", manager: f.manager });
    expect(f.adapted.route(f.hostId)).toBeUndefined();
    (await pending)[Symbol.dispose]();
    f.adapted.service[Symbol.dispose]();
  });
  it("replaces the bridge when a physical connection reuses the native manager", async () => {
    const f = fixture();
    const pending = f.subscribe();
    f.ready();
    await settle();
    const first = f.adapted.route(f.hostId);
    expect(first).toBe(f.contexts[0]?.route);
    f.connection("disconnected");
    expect(f.contexts[0]?.dispose).toHaveBeenCalledOnce();
    expect(f.adapted.route(f.hostId)).toBeNull();
    f.connection("connected", 2);
    await settle();
    expect(f.adapted.route(f.hostId)).toBe(f.contexts[1]?.route);
    expect(f.create).toHaveBeenCalledTimes(2);
    expect(f.manager.sendRequest).not.toHaveBeenCalled(); // no replay of submitted turns
    (await pending)[Symbol.dispose]();
    expect(f.contexts[1]?.dispose).toHaveBeenCalledOnce();
    f.adapted.service[Symbol.dispose]();
  });
  it("cannot publish a stale platform probe after disconnect or lease disposal", async () => {
    const f = fixture();
    let resolve!: (home: string) => void;
    vi.mocked(f.manager.getCodexHome).mockImplementation(() =>
      rpcResult(
        new Promise((done) => {
          resolve = done;
        }),
      ),
    );
    const pending = f.subscribe();
    f.ready();
    f.connection("disconnected");
    resolve("C:\\Users\\tester\\.codex");
    await settle();
    expect(f.create).not.toHaveBeenCalled();
    f.connection("connected", 2);
    pending[Symbol.dispose]();
    resolve("C:\\Users\\tester\\.codex");
    await settle();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.adapted.route(f.hostId)).toBeUndefined();
    f.adapted.service[Symbol.dispose]();
  });
  it("keeps native Codex available after an unsupported contract without retrying", async () => {
    const f = fixture();
    f.create.mockImplementation(() => {
      throw new Error("unsupported Desktop contract");
    });
    const pending = f.subscribe();
    f.ready();
    await settle();
    expect(f.updates.at(-1)).toEqual({ status: "ready", manager: f.manager });
    f.connection("connected");
    await settle();
    expect(f.create).toHaveBeenCalledOnce();
    (await pending)[Symbol.dispose]();
    f.adapted.service[Symbol.dispose]();
  });

  it("does not publish a manager whose interaction subscriptions finish after disconnect", async () => {
    const f = fixture();
    let resolve: () => void = () => {};
    const create = f.create.getMockImplementation();
    if (!create) throw new Error("Missing fixture factory");
    f.create.mockImplementation(() => ({
      ...create(),
      ready: new Promise<void>((done) => {
        resolve = done;
      }),
    }));
    const pending = f.subscribe();
    f.ready();
    await settle();
    expect(f.adapted.route(f.hostId)).toBeNull();
    f.connection("disconnected");
    resolve();
    await settle();
    expect(f.adapted.route(f.hostId)).toBeNull();
    expect(f.contexts[0]?.dispose).toHaveBeenCalledOnce();
    (await pending)[Symbol.dispose]();
    f.adapted.service[Symbol.dispose]();
  });

  it("restores the native service when interaction subscriptions cannot be established", async () => {
    const f = fixture();
    const create = f.create.getMockImplementation();
    if (!create) throw new Error("Missing fixture factory");
    f.create.mockImplementation(() => ({
      ...create(),
      ready: Promise.reject(new Error("Unsupported subscription")),
    }));
    const pending = f.subscribe();
    f.ready();
    await settle();
    expect(f.updates.at(-1)).toEqual({ status: "ready", manager: f.manager });
    expect(f.contexts[0]?.dispose).toHaveBeenCalledOnce();
    (await pending)[Symbol.dispose]();
    f.adapted.service[Symbol.dispose]();
  });
});
