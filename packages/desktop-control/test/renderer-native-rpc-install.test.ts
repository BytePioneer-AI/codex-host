import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { installNativeRpcRemoteControlDirect } from "../src/renderer-native-rpc-install.js";
import { withNativeRpcComponents } from "../src/renderer-native-rpc-discovery.js";

vi.mock("../src/renderer-native-rpc-discovery.js", () => ({ withNativeRpcComponents: vi.fn() }));

function retryFixture() {
  let now = 0;
  let manager = { kind: "main-process-rpc" };
  const target: Record<string, unknown> = {
    __codexhostHostRoutingV1: { forHost: () => ({ manager }) },
    __codexhostLoadedModulesV1: {
      complete: true,
      owner: "controller-1",
      urls: ["app-shared-a.js", "renderer-app-server-managers-b.js"],
    },
  };
  const renderer = {
    command: vi.fn(async () => ({})),
    async evaluate<T>(expression: string): Promise<T> {
      return runInNewContext(expression, { window: target, Date: { now: () => now } }) as T;
    },
  };
  const discovery = vi.mocked(withNativeRpcComponents).mockReset().mockResolvedValue(false);
  return {
    target,
    renderer,
    discovery,
    advance: (ms: number) => {
      now += ms;
    },
    replaceOwner: () => {
      manager = { kind: "main-process-rpc" };
    },
  };
}

it("retries unavailable discovery after cooldown and deduplicates ready discovery", async () => {
  const f = retryFixture();
  f.discovery.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await installNativeRpcRemoteControlDirect(f.renderer)).toBe(false);
  expect(await installNativeRpcRemoteControlDirect(f.renderer)).toBe(false);
  expect(f.discovery).toHaveBeenCalledOnce();
  f.advance(5000);
  expect(await installNativeRpcRemoteControlDirect(f.renderer)).toBe(true);
  expect(f.discovery).toHaveBeenCalledTimes(2);
  f.advance(60000);
  expect(await installNativeRpcRemoteControlDirect(f.renderer)).toBe(false);
  expect(f.discovery).toHaveBeenCalledTimes(2);
});

it("bounds negative discovery per owner/catalog and reopens the budget after owner replacement", async () => {
  const f = retryFixture();
  for (let i = 0; i < 10; i++) {
    await installNativeRpcRemoteControlDirect(f.renderer);
    f.advance(60000);
  }
  expect(f.discovery).toHaveBeenCalledTimes(3);
  f.replaceOwner();
  await installNativeRpcRemoteControlDirect(f.renderer);
  expect(f.discovery).toHaveBeenCalledTimes(4);
  f.target.__codexhostLoadedModulesV1 = {
    complete: true,
    owner: "controller-2",
    urls: ["app-shared-a.js", "renderer-app-server-managers-b.js"],
  };
  await installNativeRpcRemoteControlDirect(f.renderer);
  expect(f.discovery).toHaveBeenCalledTimes(5);
});

it("probes hash-named official bundles and reopens the budget when that catalog grows", async () => {
  const f = retryFixture();
  const hashCatalog = (urls: string[]) => ({
    complete: true,
    owner: "controller-1",
    urls,
  });
  f.target.__codexhostLoadedModulesV1 = hashCatalog([
    "app://-/assets/883398.12d9a6e686.js",
    "app://-/assets/111111.aaaaaa.js",
  ]);
  f.discovery
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(false);
  for (let i = 0; i < 10; i++) {
    expect(await installNativeRpcRemoteControlDirect(f.renderer)).toBe(false);
    f.advance(60000);
  }
  expect(f.discovery).toHaveBeenCalledTimes(3);
  await installNativeRpcRemoteControlDirect(f.renderer);
  expect(f.discovery).toHaveBeenCalledTimes(3);
  f.target.__codexhostLoadedModulesV1 = hashCatalog([
    "app://-/assets/883398.12d9a6e686.js",
    "app://-/assets/111111.aaaaaa.js",
    "app://-/assets/7f1a0c.9ab3c2d1ee.js",
  ]);
  f.discovery.mockResolvedValueOnce(true);
  expect(await installNativeRpcRemoteControlDirect(f.renderer)).toBe(true);
  expect(f.discovery).toHaveBeenCalledTimes(4);
  f.advance(60000);
  expect(await installNativeRpcRemoteControlDirect(f.renderer)).toBe(false);
  expect(f.discovery).toHaveBeenCalledTimes(4);
});

it("does not let lazy-loaded unrelated chunks bypass cooldown or restart the budget", async () => {
  const f = retryFixture();
  const catalog = (urls: string[]) => ({ complete: true, owner: "controller-1", urls });
  f.target.__codexhostLoadedModulesV1 = catalog(["app://-/assets/883398.12d9a6e686.js"]);
  f.discovery.mockResolvedValue(false);
  await installNativeRpcRemoteControlDirect(f.renderer);
  expect(f.discovery).toHaveBeenCalledTimes(1);
  // A chunk lazy-loads before the cooldown elapses: the changed catalog must
  // not bypass the backoff or restart the retry budget.
  f.target.__codexhostLoadedModulesV1 = catalog([
    "app://-/assets/883398.12d9a6e686.js",
    "app://-/assets/222222.bbbbbb.js",
  ]);
  expect(await installNativeRpcRemoteControlDirect(f.renderer)).toBe(false);
  expect(f.discovery).toHaveBeenCalledTimes(1);
  f.advance(500);
  expect(await installNativeRpcRemoteControlDirect(f.renderer)).toBe(false);
  expect(f.discovery).toHaveBeenCalledTimes(1);
  f.advance(5000);
  await installNativeRpcRemoteControlDirect(f.renderer);
  expect(f.discovery).toHaveBeenCalledTimes(2);
});

it("does not reopen the budget for growth the probe cache already classified", async () => {
  const f = retryFixture();
  const catalog = (urls: string[]) => ({ complete: true, owner: "controller-1", urls });
  const manager = "app://-/assets/883398.12d9a6e686.js";
  const other = "app://-/assets/111111.aaaaaa.js";
  const shared = "app://-/assets/7f1a0c.9ab3c2d1ee.js";
  f.target.__codexhostLoadedModulesV1 = catalog([manager, other]);
  f.target.__codexhostNativeRpcProbeCacheV1 = new Map([
    [manager, "manager"],
    [other, "none"],
  ]);
  f.discovery.mockResolvedValue(false);
  for (let i = 0; i < 3; i++) {
    await installNativeRpcRemoteControlDirect(f.renderer);
    f.advance(60000);
  }
  expect(f.discovery).toHaveBeenCalledTimes(3);
  f.target.__codexhostNativeRpcProbeCacheV1.set(shared, "none");
  f.target.__codexhostLoadedModulesV1 = catalog([manager, other, shared]);
  expect(await installNativeRpcRemoteControlDirect(f.renderer)).toBe(false);
  expect(f.discovery).toHaveBeenCalledTimes(3);
});

it("caps total probe attempts per owner across repeated chunk growth", async () => {
  const f = retryFixture();
  const urls = ["app://-/assets/883398.12d9a6e686.js"];
  const catalog = () => ({ complete: true, owner: "controller-1", urls: [...urls] });
  f.target.__codexhostLoadedModulesV1 = catalog();
  f.discovery.mockResolvedValue(false);
  for (let i = 0; i < 10; i++) {
    await installNativeRpcRemoteControlDirect(f.renderer);
    f.advance(60000);
    urls.push(`app://-/assets/${i + 1}11111.aaaaaa.js`);
    f.target.__codexhostLoadedModulesV1 = catalog();
  }
  expect(f.discovery).toHaveBeenCalledTimes(6);
  expect(f.target.__codexhostNativeRpcDiscoveryV1).toMatchObject({
    state: "unavailable",
    totalAttempts: 6,
  });
});

it("reopens the exhausted budget when the cheap named pair becomes available", async () => {
  const f = retryFixture();
  const catalog = (urls: string[]) => ({ complete: true, owner: "controller-1", urls });
  f.target.__codexhostLoadedModulesV1 = catalog([
    "app://-/assets/883398.12d9a6e686.js",
    "app://-/assets/7f1a0c.9ab3c2d1ee.js",
  ]);
  f.discovery.mockResolvedValue(false);
  for (let i = 0; i < 3; i++) {
    await installNativeRpcRemoteControlDirect(f.renderer);
    f.advance(60000);
  }
  expect(f.discovery).toHaveBeenCalledTimes(3);
  f.target.__codexhostLoadedModulesV1 = catalog([
    "app://-/assets/883398.12d9a6e686.js",
    "app://-/assets/7f1a0c.9ab3c2d1ee.js",
    "app://-/assets/app-shared-a.js",
    "app://-/assets/renderer-app-server-managers-b.js",
  ]);
  expect(await installNativeRpcRemoteControlDirect(f.renderer)).toBe(false);
  expect(f.discovery).toHaveBeenCalledTimes(4);
});

it("deduplicates an in-flight probe and ignores its late result after owner replacement", async () => {
  const f = retryFixture();
  let resolve: (value: boolean) => void = () => {};
  let started: () => void = () => {};
  const began = new Promise<void>((done) => {
    started = done;
  });
  f.discovery
    .mockImplementationOnce(() => {
      started();
      return new Promise((done) => {
        resolve = done;
      });
    })
    .mockResolvedValueOnce(true);
  const old = installNativeRpcRemoteControlDirect(f.renderer);
  await began;
  expect(await installNativeRpcRemoteControlDirect(f.renderer)).toBe(false);
  expect(f.discovery).toHaveBeenCalledOnce();
  f.replaceOwner();
  expect(await installNativeRpcRemoteControlDirect(f.renderer)).toBe(true);
  resolve(false);
  await old;
  expect(f.target.__codexhostNativeRpcDiscoveryV1).toMatchObject({ state: "ready" });
  expect(f.discovery).toHaveBeenCalledTimes(2);
});

it("keeps the existing routing intact when the optional probe's Host discovery throws", async () => {
  const routing = {
    forHost: vi.fn(() => {
      throw new Error("Native manager discovery failed");
    }),
  };
  const target = { __codexhostHostRoutingV1: routing };
  const command = vi.fn(async () => ({}));
  const evaluate = vi.fn((expression: string) => runInNewContext(expression, { window: target }));
  const renderer = {
    command,
    async evaluate<T>(expression: string): Promise<T> {
      return evaluate(expression) as T;
    },
  };
  await expect(installNativeRpcRemoteControlDirect(renderer)).resolves.toBe(false);
  expect(target.__codexhostHostRoutingV1).toBe(routing);
  expect(target).not.toHaveProperty("__codexhostNativeRpcDiscoveryV1");
  expect(evaluate).toHaveBeenCalledOnce();
  expect(command).not.toHaveBeenCalled();
});

it("does not propagate an initial CDP evaluation failure or prevent a later probe", async () => {
  const command = vi.fn(async () => ({}));
  const evaluate = vi
    .fn<() => Promise<unknown>>()
    .mockRejectedValueOnce(new Error("Execution context was destroyed"))
    .mockResolvedValueOnce(null);
  const renderer = {
    command,
    async evaluate<T>(): Promise<T> {
      return (await evaluate()) as T;
    },
  };
  await expect(installNativeRpcRemoteControlDirect(renderer)).resolves.toBe(false);
  await expect(installNativeRpcRemoteControlDirect(renderer)).resolves.toBe(false);
  expect(evaluate).toHaveBeenCalledTimes(2);
  expect(command).not.toHaveBeenCalled();
});
