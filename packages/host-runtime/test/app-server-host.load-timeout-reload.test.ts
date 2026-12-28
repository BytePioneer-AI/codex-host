import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import type { ExternalHarnessId } from "@codexhost/protocol-core";
import { HARNESS_ENABLEMENT_SET_METHOD, harnessIdSchema } from "@codexhost/shared-contracts";
import { HarnessEnablementStore } from "@codexhost/harness-plugin-files";
import { expect, it, vi } from "vitest";
import type { DelegationControlRegistration } from "../src/delegation-control-registry.js";
import { HarnessAvailabilityCache } from "../src/availability-cache.js";
import { HostPluginRuntime } from "../src/host-plugin-runtime.js";
import { createFixture, requestId, stopFixture, writeRequest } from "./app-server-host-fixture.js";

const INSPECT = "codexhost/harness/inspect";
const adapterModule = pathToFileURL(path.resolve("packages/harness-adapter/dist/testing.js")).href;

async function writePlugin(root: string, id: string, code: string): Promise<void> {
  const location = path.join(root, id);
  await mkdir(location);
  await writeFile(
    path.join(location, "manifest.json"),
    JSON.stringify({
      manifestVersion: 1,
      id,
      name: id,
      version: "1.0.0",
      adapterApiVersion: 1,
      entry: "index.mjs",
    }),
  );
  await writeFile(path.join(location, "index.mjs"), code);
}

function slowPluginCode(evidence: string, id: string): string {
  return `
    import { appendFileSync } from "node:fs";
    import { FakeHarnessAdapter } from ${JSON.stringify(adapterModule)};
    let calls = 0;
    export async function createHarnessAdapter() {
      calls += 1;
      const n = calls;
      appendFileSync(${JSON.stringify(evidence)}, "factory-" + n + " ");
      if (n === 1) await new Promise((resolve) => setTimeout(resolve, 250));
      const adapter = new FakeHarnessAdapter(${JSON.stringify(id)});
      adapter.close = async () => appendFileSync(${JSON.stringify(evidence)}, "close-" + n + " ");
      return adapter;
    }
  `;
}

function alwaysSlowPluginCode(evidence: string, id: string): string {
  return `
    import { appendFileSync } from "node:fs";
    import { FakeHarnessAdapter } from ${JSON.stringify(adapterModule)};
    let calls = 0;
    export async function createHarnessAdapter() {
      calls += 1;
      const n = calls;
      appendFileSync(${JSON.stringify(evidence)}, "factory-" + n + " ");
      await new Promise((resolve) => setTimeout(resolve, 250));
      const adapter = new FakeHarnessAdapter(${JSON.stringify(id)});
      adapter.close = async () => appendFileSync(${JSON.stringify(evidence)}, "close-" + n + " ");
      return adapter;
    }
  `;
}

function recoverablePluginCode(evidence: string, id: string): string {
  return `
    import { appendFileSync } from "node:fs";
    import { FakeHarnessAdapter } from ${JSON.stringify(adapterModule)};
    let calls = 0;
    export async function createHarnessAdapter() {
      calls += 1;
      const n = calls;
      appendFileSync(${JSON.stringify(evidence)}, "factory-" + n + " ");
      if (n === 1) await new Promise((resolve) => setTimeout(resolve, 250));
      if (n === 2) throw new Error("temporary failure");
      const adapter = new FakeHarnessAdapter(${JSON.stringify(id)});
      adapter.close = async () => appendFileSync(${JSON.stringify(evidence)}, "close-" + n + " ");
      return adapter;
    }
  `;
}

function request(
  fixture: ReturnType<typeof createFixture>,
  method: string,
  params: Record<string, unknown>,
  id: number,
) {
  writeRequest(fixture.desktopInput, { id, method, params });
  return fixture.collector.waitFor((message) => requestId(message, id));
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

it("reloads a loadTimeout placeholder once across concurrent refresh requests", async () => {
  const data = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-"));
  const root = path.join(data, "plugins");
  const evidence = path.join(data, "events");
  await mkdir(root);
  await writeFile(
    path.join(root, "enabled.json"),
    JSON.stringify({ version: 1, enabled: ["slow-agent", "normal-agent"] }),
  );
  await writePlugin(root, "slow-agent", slowPluginCode(evidence, "slow-agent"));
  await writePlugin(
    root,
    "normal-agent",
    `
      import { appendFileSync } from "node:fs";
      import { FakeHarnessAdapter } from ${JSON.stringify(adapterModule)};
      export function createHarnessAdapter() {
        appendFileSync(${JSON.stringify(evidence)}, "normal-factory ");
        return new FakeHarnessAdapter("normal-agent");
      }
    `,
  );
  const fixture = createFixture({
    mappingStoreDirectory: data,
    pluginDirectory: root,
    pluginLoadTimeoutMs: 50,
    externalOnly: true,
  });
  try {
    const first = await request(fixture, INSPECT, { harnessId: "slow-agent" }, 1);
    expect(first.result).toMatchObject({
      status: "unavailable",
      error: { retryable: true },
    });
    const normal = await request(fixture, INSPECT, { harnessId: "normal-agent" }, 2);
    expect(normal.result).toMatchObject({ status: "ready" });
    const normalRefresh = await request(
      fixture,
      INSPECT,
      { harnessId: "normal-agent", refresh: true },
      3,
    );
    expect(normalRefresh.result).toMatchObject({ status: "ready" });

    const [firstRefresh, secondRefresh] = await Promise.all([
      request(fixture, INSPECT, { harnessId: "slow-agent", refresh: true }, 4),
      request(fixture, INSPECT, { harnessId: "slow-agent", refresh: true }, 5),
    ]);
    expect(firstRefresh.result).toMatchObject({ status: "ready" });
    expect(secondRefresh.result).toMatchObject({ status: "ready" });
    await vi.waitFor(async () => {
      const text = await readFile(evidence, "utf8");
      expect(text).toContain("close-1 ");
      expect(countOccurrences(text, "factory-1 ")).toBe(1);
      expect(countOccurrences(text, "factory-2 ")).toBe(1);
      expect(countOccurrences(text, "close-1 ")).toBe(1);
      expect(countOccurrences(text, "normal-factory ")).toBe(1);
    });
    const again = await request(fixture, INSPECT, { harnessId: "slow-agent" }, 6);
    expect(again.result).toMatchObject({ status: "ready" });
  } finally {
    await stopFixture(fixture);
    await rm(data, { recursive: true, force: true });
  }
});

it("reloads a loadTimeout placeholder after disable then enable", async () => {
  const data = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-"));
  const root = path.join(data, "plugins");
  const evidence = path.join(data, "events");
  await mkdir(root);
  await writeFile(
    path.join(root, "enabled.json"),
    JSON.stringify({ version: 1, enabled: ["enable-agent"] }),
  );
  await writePlugin(root, "enable-agent", slowPluginCode(evidence, "enable-agent"));
  const fixture = createFixture({
    mappingStoreDirectory: data,
    pluginDirectory: root,
    pluginLoadTimeoutMs: 50,
    externalOnly: true,
  });
  try {
    const first = await request(fixture, INSPECT, { harnessId: "enable-agent" }, 1);
    expect(first.result).toMatchObject({ status: "unavailable", error: { retryable: true } });
    const disabled = await request(
      fixture,
      HARNESS_ENABLEMENT_SET_METHOD,
      { harnessId: "enable-agent", enabled: false },
      2,
    );
    expect(disabled.result).toEqual({ enabled: false });
    const enabled = await request(
      fixture,
      HARNESS_ENABLEMENT_SET_METHOD,
      { harnessId: "enable-agent", enabled: true },
      3,
    );
    expect(enabled.result).toEqual({ enabled: true });
    const reloaded = await request(fixture, INSPECT, { harnessId: "enable-agent" }, 4);
    expect(reloaded.result).toMatchObject({ status: "ready" });
    await vi.waitFor(async () => {
      const text = await readFile(evidence, "utf8");
      expect(countOccurrences(text, "factory-2 ")).toBe(1);
      expect(text).toContain("close-1 ");
    });
  } finally {
    await stopFixture(fixture);
    await rm(data, { recursive: true, force: true });
  }
});

it("does not restore a disabled plugin into the catalog after a failed reload", async () => {
  const data = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-catalog-"));
  const root = path.join(data, "plugins");
  const evidence = path.join(data, "events");
  await mkdir(root);
  await writeFile(
    path.join(root, "enabled.json"),
    JSON.stringify({ version: 1, enabled: ["a-agent", "b-agent"] }),
  );
  await writePlugin(
    root,
    "a-agent",
    `
    import { FakeHarnessAdapter } from ${JSON.stringify(adapterModule)};
    export function createHarnessAdapter() { return new FakeHarnessAdapter("a-agent"); }
  `,
  );
  await writePlugin(root, "b-agent", alwaysSlowPluginCode(evidence, "b-agent"));
  const fixture = createFixture({
    mappingStoreDirectory: data,
    pluginDirectory: root,
    pluginLoadTimeoutMs: 50,
    externalOnly: true,
  });
  try {
    const first = await request(fixture, INSPECT, { harnessId: "b-agent" }, 1);
    expect(first.result).toMatchObject({ status: "unavailable", error: { retryable: true } });
    const disabled = await request(
      fixture,
      HARNESS_ENABLEMENT_SET_METHOD,
      { harnessId: "a-agent", enabled: false },
      2,
    );
    expect(disabled.result).toEqual({ enabled: false });
    const afterDisable = await request(fixture, "codexhost/harness/plugins/list", {}, 3);
    expect(JSON.stringify(afterDisable.result)).not.toContain("a-agent");
    const refreshed = await request(fixture, INSPECT, { harnessId: "b-agent", refresh: true }, 4);
    expect(refreshed.result).toMatchObject({ status: "unavailable", error: { retryable: true } });
    const afterReload = await request(fixture, "codexhost/harness/plugins/list", {}, 5);
    expect(JSON.stringify(afterReload.result)).not.toContain("a-agent");
    expect(JSON.stringify(afterReload.result)).toContain("b-agent");
  } finally {
    await stopFixture(fixture);
    await rm(data, { recursive: true, force: true });
  }
});

it("rejects a reload that commits after disable and closes the candidate once", async () => {
  const data = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-race-"));
  const root = path.join(data, "plugins");
  const evidence = path.join(data, "events");
  await mkdir(root);
  await writeFile(
    path.join(root, "enabled.json"),
    JSON.stringify({ version: 1, enabled: ["race-agent"] }),
  );
  await writePlugin(root, "race-agent", slowPluginCode(evidence, "race-agent"));
  const fixture = createFixture({
    mappingStoreDirectory: data,
    pluginDirectory: root,
    pluginLoadTimeoutMs: 50,
    externalOnly: true,
  });
  const originalMount = HostPluginRuntime.prototype.mount;
  let raceMounts = 0;
  const mountEntered = Promise.withResolvers<void>();
  const releaseMount = Promise.withResolvers<void>();
  const mountSpy = vi
    .spyOn(HostPluginRuntime.prototype, "mount")
    .mockImplementation(async function (
      this: HostPluginRuntime,
      plugin: Parameters<HostPluginRuntime["mount"]>[0],
    ) {
      const handle = await originalMount.call(this, plugin);
      if ((plugin as { name?: string }).name === "race-agent") {
        raceMounts += 1;
        if (raceMounts === 2) {
          // The async prechecks passed; hold the mounted fiber before Registry commits it.
          mountEntered.resolve();
          await releaseMount.promise;
        }
      }
      return handle;
    });
  try {
    const first = await request(fixture, INSPECT, { harnessId: "race-agent" }, 1);
    expect(first.result).toMatchObject({ status: "unavailable", error: { retryable: true } });
    const refresh = request(fixture, INSPECT, { harnessId: "race-agent", refresh: true }, 2);
    await mountEntered.promise;
    const disabled = await request(
      fixture,
      HARNESS_ENABLEMENT_SET_METHOD,
      { harnessId: "race-agent", enabled: false },
      3,
    );
    expect(disabled.result).toEqual({ enabled: false });
    releaseMount.resolve();
    const refreshed = await refresh;
    expect(refreshed.error).toMatchObject({ code: -32077 });
    const after = await request(fixture, INSPECT, { harnessId: "race-agent" }, 4);
    expect(after.error).toMatchObject({ code: -32077 });
    await vi.waitFor(async () => {
      const text = await readFile(evidence, "utf8");
      expect(countOccurrences(text, "factory-2 ")).toBe(1);
      expect(countOccurrences(text, "close-2 ")).toBe(1);
    });
  } finally {
    releaseMount.resolve();
    mountSpy.mockRestore();
    await stopFixture(fixture);
    await rm(data, { recursive: true, force: true });
  }
});

it("reloads for the current generation after a fast disable and re-enable", async () => {
  const data = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-reenable-"));
  const root = path.join(data, "plugins");
  const evidence = path.join(data, "events");
  await mkdir(root);
  await writeFile(
    path.join(root, "enabled.json"),
    JSON.stringify({ version: 1, enabled: ["race-agent"] }),
  );
  await writePlugin(root, "race-agent", slowPluginCode(evidence, "race-agent"));
  const fixture = createFixture({
    mappingStoreDirectory: data,
    pluginDirectory: root,
    pluginLoadTimeoutMs: 50,
    externalOnly: true,
  });
  const originalMount = HostPluginRuntime.prototype.mount;
  let raceMounts = 0;
  const mountEntered = Promise.withResolvers<void>();
  const releaseMount = Promise.withResolvers<void>();
  const mountSpy = vi
    .spyOn(HostPluginRuntime.prototype, "mount")
    .mockImplementation(async function (
      this: HostPluginRuntime,
      plugin: Parameters<HostPluginRuntime["mount"]>[0],
    ) {
      const handle = await originalMount.call(this, plugin);
      if ((plugin as { name?: string }).name === "race-agent") {
        raceMounts += 1;
        if (raceMounts === 2) {
          // Hold the stale generation's mounted fiber before commit; the new generation must wait.
          mountEntered.resolve();
          await releaseMount.promise;
        }
      }
      return handle;
    });
  const enableStoreWritten = Promise.withResolvers<void>();
  const originalSet = HarnessEnablementStore.prototype.set;
  const setSpy = vi
    .spyOn(HarnessEnablementStore.prototype, "set")
    .mockImplementation(async function (id: string, enabled: boolean) {
      await originalSet.call(this, id, enabled);
      if (id === "race-agent" && enabled) enableStoreWritten.resolve();
    });
  try {
    const first = await request(fixture, INSPECT, { harnessId: "race-agent" }, 1);
    expect(first.result).toMatchObject({ status: "unavailable", error: { retryable: true } });
    const refresh = request(fixture, INSPECT, { harnessId: "race-agent", refresh: true }, 2);
    await mountEntered.promise;
    const disabled = await request(
      fixture,
      HARNESS_ENABLEMENT_SET_METHOD,
      { harnessId: "race-agent", enabled: false },
      3,
    );
    expect(disabled.result).toEqual({ enabled: false });
    const enabling = request(
      fixture,
      HARNESS_ENABLEMENT_SET_METHOD,
      { harnessId: "race-agent", enabled: true },
      4,
    );
    await enableStoreWritten.promise;
    // Let the re-enable apply enter and subscribe to the still-running stale reload.
    await new Promise((resolve) => setImmediate(resolve));
    expect(raceMounts).toBe(2);
    releaseMount.resolve();
    const enabled = await enabling;
    expect(enabled.result).toEqual({ enabled: true });
    await refresh;
    const ready = await request(fixture, INSPECT, { harnessId: "race-agent" }, 5);
    expect(ready.result).toMatchObject({ status: "ready" });
    await vi.waitFor(async () => {
      const text = await readFile(evidence, "utf8");
      expect(countOccurrences(text, "factory-2 ")).toBe(1);
      expect(countOccurrences(text, "factory-3 ")).toBe(1);
      expect(countOccurrences(text, "close-2 ")).toBe(1);
    });
  } finally {
    releaseMount.resolve();
    mountSpy.mockRestore();
    setSpy.mockRestore();
    await stopFixture(fixture);
    await rm(data, { recursive: true, force: true });
  }
});

it("keeps the old placeholder and shared availability cache when a reload times out again", async () => {
  const dataA = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-retry-a-"));
  const dataB = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-retry-b-"));
  const root = path.join(dataA, "plugins");
  const evidence = path.join(dataA, "events");
  await mkdir(root);
  await writeFile(
    path.join(root, "enabled.json"),
    JSON.stringify({ version: 1, enabled: ["retry-agent"] }),
  );
  await writePlugin(root, "retry-agent", alwaysSlowPluginCode(evidence, "retry-agent"));
  const cache = new HarnessAvailabilityCache(path.join(dataA, "availability.json"));
  const retryId = harnessIdSchema.parse("retry-agent");
  const fixtureA = createFixture({
    mappingStoreDirectory: dataA,
    pluginDirectory: root,
    pluginLoadTimeoutMs: 50,
    availabilityCache: cache,
    externalOnly: true,
  });
  const fixtureB = createFixture({
    mappingStoreDirectory: dataB,
    externalAdapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([
      [retryId as ExternalHarnessId, new FakeHarnessAdapter(retryId)],
    ]),
    availabilityCache: cache,
    externalOnly: true,
  });
  try {
    const initial = await request(fixtureA, INSPECT, { harnessId: "retry-agent" }, 1);
    expect(initial.result).toMatchObject({ status: "unavailable", error: { retryable: true } });
    const healthy = await request(
      fixtureB,
      INSPECT,
      { harnessId: "retry-agent", purpose: "availability" },
      1,
    );
    expect(healthy.result).toMatchObject({ status: "ready" });
    const invalidateSpy = vi.spyOn(cache, "invalidate");
    const refreshed = await request(
      fixtureA,
      INSPECT,
      { harnessId: "retry-agent", refresh: true, purpose: "availability" },
      2,
    );
    expect(refreshed.result).toMatchObject({ status: "unavailable", error: { retryable: true } });
    expect(invalidateSpy.mock.calls.some(([id]) => String(id) === "retry-agent")).toBe(false);
    const healthyAgain = await request(
      fixtureB,
      INSPECT,
      { harnessId: "retry-agent", purpose: "availability" },
      2,
    );
    expect(healthyAgain.result).toMatchObject({ status: "ready" });
    const stillPlaceholder = await request(fixtureA, INSPECT, { harnessId: "retry-agent" }, 3);
    expect(stillPlaceholder.result).toMatchObject({
      status: "unavailable",
      error: { retryable: true },
    });
    await vi.waitFor(async () => {
      const text = await readFile(evidence, "utf8");
      expect(countOccurrences(text, "factory-2 ")).toBe(1);
      expect(text).toContain("close-2 ");
    });
  } finally {
    await stopFixture(fixtureA);
    await stopFixture(fixtureB);
    await rm(dataA, { recursive: true, force: true });
    await rm(dataB, { recursive: true, force: true });
  }
});

it("retains the loadTimeout placeholder when a reload fails and recovers on a later refresh", async () => {
  const dataA = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-recover-a-"));
  const dataB = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-recover-b-"));
  const root = path.join(dataA, "plugins");
  const evidence = path.join(dataA, "events");
  await mkdir(root);
  await writeFile(
    path.join(root, "enabled.json"),
    JSON.stringify({ version: 1, enabled: ["recover-agent"] }),
  );
  await writePlugin(root, "recover-agent", recoverablePluginCode(evidence, "recover-agent"));
  const cache = new HarnessAvailabilityCache(path.join(dataA, "availability.json"));
  const recoverId = harnessIdSchema.parse("recover-agent");
  const fixtureA = createFixture({
    mappingStoreDirectory: dataA,
    pluginDirectory: root,
    pluginLoadTimeoutMs: 50,
    availabilityCache: cache,
    externalOnly: true,
  });
  const fixtureB = createFixture({
    mappingStoreDirectory: dataB,
    externalAdapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([
      [recoverId as ExternalHarnessId, new FakeHarnessAdapter(recoverId)],
    ]),
    availabilityCache: cache,
    externalOnly: true,
  });
  try {
    const initial = await request(fixtureA, INSPECT, { harnessId: "recover-agent" }, 1);
    expect(initial.result).toMatchObject({ status: "unavailable", error: { retryable: true } });
    const healthy = await request(
      fixtureB,
      INSPECT,
      { harnessId: "recover-agent", purpose: "availability" },
      1,
    );
    expect(healthy.result).toMatchObject({ status: "ready" });
    const invalidateSpy = vi.spyOn(cache, "invalidate");
    const failed = await request(
      fixtureA,
      INSPECT,
      { harnessId: "recover-agent", refresh: true, purpose: "availability" },
      2,
    );
    expect(failed.result).toMatchObject({ status: "unavailable", error: { retryable: true } });
    expect(invalidateSpy.mock.calls.some(([id]) => String(id) === "recover-agent")).toBe(false);
    const healthyAgain = await request(
      fixtureB,
      INSPECT,
      { harnessId: "recover-agent", purpose: "availability" },
      2,
    );
    expect(healthyAgain.result).toMatchObject({ status: "ready" });
    await vi.waitFor(async () => {
      expect(await readFile(evidence, "utf8")).toContain("factory-2 ");
    });
    const recovered = await request(
      fixtureA,
      INSPECT,
      { harnessId: "recover-agent", refresh: true, purpose: "availability" },
      3,
    );
    expect(recovered.result).toMatchObject({ status: "ready" });
    expect(invalidateSpy.mock.calls.some(([id]) => String(id) === "recover-agent")).toBe(true);
    const ready = await request(fixtureA, INSPECT, { harnessId: "recover-agent" }, 4);
    expect(ready.result).toMatchObject({ status: "ready" });
    await vi.waitFor(async () => expect(await readFile(evidence, "utf8")).toContain("close-1 "), {
      timeout: 3_000,
    });
  } finally {
    await stopFixture(fixtureA);
    await stopFixture(fixtureB);
    await rm(dataA, { recursive: true, force: true });
    await rm(dataB, { recursive: true, force: true });
  }
});

it("reloads a loadTimeout placeholder through the delegation CLI inspect path on refresh", async () => {
  const data = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-cli-"));
  const root = path.join(data, "plugins");
  const evidence = path.join(data, "events");
  await mkdir(root);
  await writeFile(
    path.join(root, "enabled.json"),
    JSON.stringify({ version: 1, enabled: ["cli-agent"] }),
  );
  await writePlugin(root, "cli-agent", slowPluginCode(evidence, "cli-agent"));
  let delegation: DelegationControlRegistration | undefined;
  const fixture = createFixture({
    mappingStoreDirectory: data,
    pluginDirectory: root,
    pluginLoadTimeoutMs: 50,
    externalOnly: true,
    onDelegationApi: (api) => {
      delegation = api;
      return undefined;
    },
  });
  try {
    await vi.waitFor(() => expect(delegation).toBeDefined());
    const api = delegation;
    if (!api) throw new Error("Missing delegation API");
    const initial = await api.inspect({ harnessId: "cli-agent" });
    expect(initial.inspection).toMatchObject({
      status: "unavailable",
      error: { retryable: true },
    });
    expect(await readFile(evidence, "utf8")).not.toContain("factory-2 ");
    const refreshed = await api.inspect({ harnessId: "cli-agent", refresh: true });
    expect(refreshed.inspection).toMatchObject({ status: "ready" });
    await vi.waitFor(
      async () => {
        const text = await readFile(evidence, "utf8");
        expect(countOccurrences(text, "factory-2 ")).toBe(1);
        expect(text).toContain("close-1 ");
      },
      { timeout: 3_000 },
    );
  } finally {
    await stopFixture(fixture);
    await rm(data, { recursive: true, force: true });
  }
});

it("keeps a connection-local loadTimeout placeholder out of the shared availability cache", async () => {
  const dataA = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-a-"));
  const dataB = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-b-"));
  const root = path.join(dataA, "plugins");
  await mkdir(root);
  await writeFile(
    path.join(root, "enabled.json"),
    JSON.stringify({ version: 1, enabled: ["slow-agent"] }),
  );
  await writePlugin(root, "slow-agent", slowPluginCode(path.join(dataA, "events"), "slow-agent"));
  const cache = new HarnessAvailabilityCache(path.join(dataA, "availability.json"));
  const inspectSpy = vi.spyOn(cache, "inspect");
  const slowId = harnessIdSchema.parse("slow-agent");
  const fixtureA = createFixture({
    mappingStoreDirectory: dataA,
    pluginDirectory: root,
    pluginLoadTimeoutMs: 50,
    availabilityCache: cache,
    externalOnly: true,
  });
  const fixtureB = createFixture({
    mappingStoreDirectory: dataB,
    externalAdapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([
      [slowId as ExternalHarnessId, new FakeHarnessAdapter(slowId)],
    ]),
    availabilityCache: cache,
    externalOnly: true,
  });
  try {
    const placeholder = await request(
      fixtureA,
      INSPECT,
      { harnessId: "slow-agent", purpose: "availability" },
      1,
    );
    expect(placeholder.result).toMatchObject({
      status: "unavailable",
      error: { retryable: true },
    });
    expect(inspectSpy).not.toHaveBeenCalled();

    const healthy = await request(
      fixtureB,
      INSPECT,
      { harnessId: "slow-agent", purpose: "availability" },
      1,
    );
    expect(healthy.result).toMatchObject({ status: "ready" });
    expect(inspectSpy).toHaveBeenCalledTimes(1);

    const stillPlaceholder = await request(
      fixtureA,
      INSPECT,
      { harnessId: "slow-agent", purpose: "availability" },
      2,
    );
    expect(stillPlaceholder.result).toMatchObject({
      status: "unavailable",
      error: { retryable: true },
    });
    expect(inspectSpy).toHaveBeenCalledTimes(1);
    const stillHealthy = await request(
      fixtureB,
      INSPECT,
      { harnessId: "slow-agent", purpose: "availability" },
      2,
    );
    expect(stillHealthy.result).toMatchObject({ status: "ready" });
    await vi.waitFor(async () => {
      expect(await readFile(path.join(dataA, "events"), "utf8")).toContain("close-1 ");
    });
  } finally {
    await stopFixture(fixtureA);
    await stopFixture(fixtureB);
    await rm(dataA, { recursive: true, force: true });
    await rm(dataB, { recursive: true, force: true });
  }
});
