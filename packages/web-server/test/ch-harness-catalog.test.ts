import assert from "node:assert/strict";
import { it } from "node:test";
import {
  GENERIC_ACP_FACTORY_ID,
  harnessInspectionSchema,
  type HarnessInspection,
} from "@codexhost/shared-contracts";
import { ChHarnessCatalog } from "../src/ch-harness-catalog.ts";
import { groupOf, type Inspection } from "../src/harnesses.ts";
import { remoteModelCatalog, type RemoteControlsEntry } from "../src/remote-session-controls.ts";
import { EventHub, RpcError } from "../src/transport.ts";
import { FakeChChannel } from "./support/ch-channel.ts";
import { nativeCodex } from "./support/native-codex.ts";

const failed: HarnessInspection = {
  status: "unavailable",
  error: { code: "authenticationRequired", message: "Please log in", retryable: true },
};
const startupFailure: HarnessInspection = {
  status: "unavailable",
  error: { code: "unavailable", message: "Harness could not start", retryable: true },
};
function fixture(modelInspectTimeoutMs?: number) {
  const host = new FakeChChannel();
  const events = new EventHub("/unused");
  const emitted: string[] = [];
  events.emit = (event) => {
    emitted.push(event);
  };
  const catalog = new ChHarnessCatalog(
    host,
    events,
    async () => [],
    undefined,
    undefined,
    undefined,
    modelInspectTimeoutMs,
  );
  emitted.length = 0; // Initial hello.
  const invalidate = (harnessId = "fake", directoryChanged?: boolean) => {
    for (const listener of host.listeners)
      listener({
        type: "harness-inspection-changed",
        harnessId,
        ...(directoryChanged === undefined ? {} : { directoryChanged }),
        cursor: { epoch: host.epoch, sequence: ++host.sequence },
      });
  };
  const requests = () => host.requests.filter((r) => r.method === "codexhost/harness/inspect");
  return { host, catalog, emitted, invalidate, requests };
}

it("caches failures until Host invalidation, then rereads all cwd entries only for that Harness", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { host, catalog, emitted, invalidate, requests } = fixture();
  t.after(() => catalog.close());
  const request = host.request.bind(host);
  let result: HarnessInspection = failed;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const value = await request<T>(method, params);
    return method === "codexhost/harness/inspect" ? (result as T) : value;
  };
  for (const cwd of [undefined, "/a", "/b"]) {
    assert.equal((await catalog.inspect("fake", cwd)).status, "unavailable");
    await catalog.inspect("fake", cwd);
  }
  await catalog.inspect("other");
  t.mock.timers.tick(30_000);
  assert.equal(requests().length, 4);
  result = harnessInspectionSchema.parse(host.inspection);
  invalidate();
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);
  for (const cwd of [undefined, "/a", "/b"])
    assert.equal((await catalog.inspect("fake", cwd)).status, "ready");
  assert.equal((await catalog.inspect("other")).status, "unavailable");
  assert.equal(requests().length, 7);
});

it("retries a transient plugin failure and republishes the model catalog without a client refresh", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { host, catalog, emitted, requests } = fixture();
  nativeCodex(host);
  t.after(() => catalog.close());
  const request = host.request.bind(host);
  const retry = Promise.withResolvers<HarnessInspection>();
  let fakeCalls = 0;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const value = await request<T>(method, params);
    if (method !== "codexhost/harness/inspect" || params.harnessId !== "fake") return value;
    return (++fakeCalls === 1 ? startupFailure : await retry.promise) as T;
  };

  const initial = await catalog.models();
  assert.deepEqual(initial.routableProviders, ["codex"]);
  assert.equal(initial.failures[0]?.id, "fake");
  t.mock.timers.tick(1_000);
  assert.deepEqual((await catalog.models()).routableProviders, ["codex"]);
  assert.deepEqual(emitted, []);

  retry.resolve(harnessInspectionSchema.parse(host.inspection));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);
  const recovered = await catalog.models();
  assert.deepEqual(recovered.routableProviders, ["codex", "fake"]);
  assert.deepEqual(recovered.failures, []);
  assert.deepEqual(
    requests()
      .filter(({ params }) => params.harnessId === "fake")
      .map(({ params }) => params),
    [{ harnessId: "fake" }, { harnessId: "fake" }],
  );
});

it("bounds background retries during a sustained outage and re-probes on a later lookup", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { host, catalog, emitted, requests } = fixture();
  nativeCodex(host);
  t.after(() => catalog.close());
  const request = host.request.bind(host);
  let available = false;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const value = await request<T>(method, params);
    return !available && method === "codexhost/harness/inspect" && params.harnessId === "fake"
      ? (startupFailure as T)
      : value;
  };

  await catalog.models();
  for (const delay of [1_000, 5_000, 15_000]) {
    t.mock.timers.tick(delay);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(requests().filter(({ params }) => params.harnessId === "fake").length, 4);
  assert.deepEqual(emitted, []);

  available = true;
  t.mock.timers.tick(59_999);
  assert.deepEqual((await catalog.models()).routableProviders, ["codex"]);
  t.mock.timers.tick(1);
  assert.equal(requests().filter(({ params }) => params.harnessId === "fake").length, 4);
  assert.deepEqual((await catalog.models()).routableProviders, ["codex", "fake"]);
});

it("re-probes a login failure after the cooldown without probing in the background", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { host, catalog, emitted, requests } = fixture();
  nativeCodex(host);
  t.after(() => catalog.close());
  const request = host.request.bind(host);
  const loginFailure: HarnessInspection = {
    status: "unavailable",
    error: { code: "authenticationRequired", message: "Please sign in", retryable: false },
  };
  let signedIn = false;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const value = await request<T>(method, params);
    return !signedIn && method === "codexhost/harness/inspect" && params.harnessId === "fake"
      ? (loginFailure as T)
      : value;
  };

  const initial = await catalog.models();
  assert.deepEqual(initial.routableProviders, ["codex"]);
  assert.equal(initial.failures[0]?.id, "fake");
  t.mock.timers.tick(30_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(requests().filter(({ params }) => params.harnessId === "fake").length, 1);
  assert.deepEqual(emitted, []);

  // The CLI signs in again on its own (for example after the network changes):
  // the next lookup after the cooldown discovers it without a manual refresh.
  signedIn = true;
  t.mock.timers.tick(30_000);
  const recovered = await catalog.models();
  assert.deepEqual(recovered.routableProviders, ["codex", "fake"]);
  assert.deepEqual(recovered.failures, []);
  assert.equal(requests().filter(({ params }) => params.harnessId === "fake").length, 2);
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);
});

it("clears settled non-ready cwd inspections after cooldown recovery while preserving ready and pending entries", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { host, catalog, emitted, requests } = fixture();
  nativeCodex(host);
  t.after(() => catalog.close());
  const request = host.request.bind(host);
  const ready = harnessInspectionSchema.parse(host.inspection);
  const loginFailure: HarnessInspection = {
    status: "unavailable",
    error: { code: "authenticationRequired", message: "Please sign in", retryable: false },
  };
  const pendingCwd = Promise.withResolvers<HarnessInspection>();
  let signedIn = false;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const value = await request<T>(method, params);
    if (method !== "codexhost/harness/inspect") return value;
    if (params.harnessId === "other") return loginFailure as T;
    if (params.harnessId !== "fake") return value;
    if (params.cwd === "/ready-cwd") return ready as T;
    if (params.cwd === "/pending-cwd") return pendingCwd.promise as Promise<T>;
    return (signedIn ? ready : loginFailure) as T;
  };
  const countFor = (harnessId: string, cwd?: string) =>
    requests().filter(({ params }) => params.harnessId === harnessId && params.cwd === cwd).length;

  await catalog.models();
  assert.equal((await catalog.inspect("fake", "/failed-cwd")).status, "unavailable");
  assert.equal((await catalog.inspect("fake", "/ready-cwd")).status, "ready");
  assert.equal((await catalog.inspect("other", "/failed-cwd")).status, "unavailable");
  const pendingBefore = catalog.inspect("fake", "/pending-cwd");

  signedIn = true;
  t.mock.timers.tick(60_000);
  const recovered = await catalog.models();
  assert.deepEqual(recovered.routableProviders, ["codex", "fake"]);
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);

  assert.equal((await catalog.inspect("fake", "/failed-cwd")).status, "ready");
  assert.equal(countFor("fake", "/failed-cwd"), 2);
  assert.equal((await catalog.inspect("fake", "/ready-cwd")).status, "ready");
  assert.equal(countFor("fake", "/ready-cwd"), 1);
  assert.equal((await catalog.inspect("other", "/failed-cwd")).status, "unavailable");
  assert.equal(countFor("other", "/failed-cwd"), 1);

  const pendingAfter = catalog.inspect("fake", "/pending-cwd");
  assert.equal(countFor("fake", "/pending-cwd"), 1);
  pendingCwd.resolve(ready);
  assert.equal((await pendingBefore).status, "ready");
  assert.equal((await pendingAfter).status, "ready");
});

it("ignores a late recovery probe after the Host invalidates the Harness", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { host, catalog, emitted, invalidate } = fixture();
  nativeCodex(host);
  t.after(() => catalog.close());
  const request = host.request.bind(host);
  const retry = Promise.withResolvers<HarnessInspection>();
  let fakeCalls = 0;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const value = await request<T>(method, params);
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake") {
      if (++fakeCalls === 1) return startupFailure as T;
      if (fakeCalls === 2) return retry.promise as Promise<T>;
    }
    return value;
  };

  await catalog.models();
  t.mock.timers.tick(1_000);
  invalidate("fake", true);
  const refreshed = await catalog.models();
  assert.deepEqual(refreshed.routableProviders, ["codex", "fake"]);

  retry.resolve(failed);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual((await catalog.models()).routableProviders, refreshed.routableProviders);
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);
});

it("shares in-flight inspections and retains ready results until invalidated", async (t) => {
  const { host, catalog, invalidate, requests } = fixture();
  t.after(() => catalog.close());
  const pending = catalog.inspect("fake");
  const concurrent = catalog.inspect("fake");
  const first = await pending;
  assert.deepEqual(await concurrent, first);
  assert.equal(requests().length, 1);
  host.inspection.catalog.models.push({ ref: { id: "new" }, label: "New model" });
  assert.deepEqual(await catalog.inspect("fake"), first);
  invalidate();
  const next = await catalog.inspect("fake");
  assert.equal(next.status === "ready" && next.catalog.models.length, 2);
  assert.equal(requests().length, 2);
});

it("shares explicit refresh probes without serving invalidated batch results to ordinary readers", async (t) => {
  const { host, catalog, invalidate, requests } = fixture();
  t.after(() => catalog.close());
  const fakeCompleted = Promise.withResolvers<undefined>();
  const codexStarted = Promise.withResolvers<undefined>();
  const codexResult = Promise.withResolvers<undefined>();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>) => {
    const result = await request<T>(method, params);
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake" && params.refresh) {
      fakeCompleted.resolve(undefined);
    }
    if (method === "codexhost/harness/inspect" && params.harnessId === "codex" && params.refresh) {
      codexStarted.resolve(undefined);
      await codexResult.promise;
    }
    return result;
  };
  const refresh = catalog.models(true);
  const concurrentRefresh = catalog.models(true);
  await Promise.all([fakeCompleted.promise, codexStarted.promise]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  host.inspection.catalog.models.push({ ref: { id: "new" }, label: "New model" });
  invalidate();
  const latest = catalog.models();
  codexResult.resolve(undefined);
  assert.deepEqual(await refresh, await concurrentRefresh);
  assert.equal((await latest).groups[0]?.models.at(-1)?.id, "new");
  assert.deepEqual(
    requests()
      .filter(({ params }) => params.refresh)
      .map(({ params }) => params),
    [
      { harnessId: "fake", refresh: true },
      { harnessId: "codex", refresh: true },
    ],
  );
});

it("reuses refreshed catalogs after Host echoes, but rereads after an external change", async (t) => {
  const { host, catalog, emitted, invalidate, requests } = fixture();
  t.after(() => catalog.close());
  nativeCodex(host);
  const request = host.request.bind(host);
  let followup: ReturnType<ChHarnessCatalog["models"]> | undefined;
  host.request = async <T>(method: string, params: Record<string, unknown>) => {
    const result = await request<T>(method, params);
    if (method === "codexhost/harness/inspect" && params.refresh === true) {
      invalidate(String(params.harnessId));
      followup ??= catalog.models(false);
    }
    return result;
  };
  const refreshed = await catalog.models(true);
  assert.deepEqual(await followup, refreshed);
  assert.deepEqual(emitted, [
    "codexhost/harness-inspection-changed",
    "codexhost/harness-inspection-changed",
  ]);
  assert.deepEqual(
    requests().map(({ params }) => params),
    [
      { harnessId: "fake", refresh: true },
      { harnessId: "codex", refresh: true },
    ],
  );

  host.inspection.catalog.models.push({ ref: { id: "new" }, label: "New model" });
  invalidate();
  const latest = await catalog.models(false);
  assert.equal(latest.groups.find(({ id }) => id === "fake")?.models.at(-1)?.id, "new");
  assert.deepEqual(
    requests()
      .slice(2)
      .map(({ params }) => params),
    [{ harnessId: "fake" }],
  );
});

it("refreshes only the requested Harness and retains the other cached catalogs", async (t) => {
  const { host, catalog, invalidate, requests } = fixture();
  t.after(() => catalog.close());
  nativeCodex(host);
  await catalog.models();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>) => {
    const result = await request<T>(method, params);
    if (method === "codexhost/harness/inspect" && params.refresh === true)
      invalidate(String(params.harnessId));
    return result;
  };

  host.inspection.catalog.models.push({ ref: { id: "new" }, label: "New model" });
  const refreshed = await catalog.models(true, "fake");
  assert.equal(refreshed.groups.find(({ id }) => id === "fake")?.models.at(-1)?.id, "new");
  assert.equal(refreshed.groups.find(({ id }) => id === "codex")?.models[0]?.id, "gpt-5.4");
  assert.deepEqual(await catalog.models(), refreshed);
  assert.deepEqual(
    requests()
      .slice(2)
      .map(({ params }) => params),
    [{ harnessId: "fake", refresh: true, credentialAccess: "retry" }],
  );
});

it("honors concurrent refreshes for different Harnesses and deduplicates the same target", async (t) => {
  const { host, catalog, requests } = fixture();
  t.after(() => catalog.close());
  nativeCodex(host);
  await catalog.models();
  const request = host.request.bind(host);
  const started = Promise.withResolvers<undefined>();
  const complete = Promise.withResolvers<undefined>();
  host.request = async <T>(method: string, params: Record<string, unknown>) => {
    const result = await request<T>(method, params);
    if (
      method === "codexhost/harness/inspect" &&
      params.harnessId === "fake" &&
      params.refresh === true
    ) {
      started.resolve(undefined);
      await complete.promise;
    }
    return result;
  };
  const first = catalog.models(true, "fake");
  await started.promise;
  const same = catalog.models(true, "fake");
  const other = catalog.models(true, "codex");
  complete.resolve(undefined);
  await Promise.all([first, same, other]);
  assert.deepEqual(
    requests()
      .slice(2)
      .map(({ params }) => params),
    [
      { harnessId: "fake", refresh: true, credentialAccess: "retry" },
      { harnessId: "codex", refresh: true },
    ],
  );
});

it("returns setup guidance instead of host/no-harness when all Harnesses need login or configuration", async (t) => {
  for (const code of ["authenticationRequired", "configurationRequired"] as const) {
    const { host, catalog } = fixture();
    t.after(() => catalog.close());
    const request = host.request.bind(host);
    host.request = async <T>(method: string, params: Record<string, unknown>) => {
      const value = await request<T>(method, params);
      if (method !== "codexhost/harness/inspect") return value;
      return {
        status: "unavailable",
        error: {
          code,
          message: `${code} guidance`,
          retryable: false,
        },
      } as T;
    };
    const cold = await catalog.models();
    assert.equal(cold.default, undefined);
    assert.deepEqual(cold.routableProviders, []);
    assert.equal(cold.failures.find(({ id }) => id === "fake")?.setupReason, code);
  }
});

it("offers targeted authorization even when no Harness has a model yet", async (t) => {
  const { host, catalog, requests } = fixture();
  t.after(() => catalog.close());
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>) => {
    const value = await request<T>(method, params);
    if (method !== "codexhost/harness/inspect") return value;
    if (params.harnessId === "fake" && params.credentialAccess === "retry") return value;
    return {
      status: "unavailable",
      error: {
        code: "credentialAccessRequired",
        message: "Authorize in Connections",
        retryable: false,
      },
    } as T;
  };
  const cold = await catalog.models();
  assert.equal(cold.default, undefined);
  assert.deepEqual(cold.routableProviders, []);
  assert.equal(cold.failures.find(({ id }) => id === "fake")?.credentialAccessRequired, true);
  assert.equal(
    cold.failures.find(({ id }) => id === "fake")?.setupReason,
    "credentialAccessRequired",
  );
  assert.ok(requests().every(({ params }) => !params.credentialAccess));
  assert.ok((await catalog.models(true, "fake")).routableProviders.includes("fake"));
});

it("does not let a bulk refresh consume a targeted re-detect", async (t) => {
  const { host, catalog, requests } = fixture();
  t.after(() => catalog.close());
  nativeCodex(host);
  const started = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>) => {
    const result = await request<T>(method, params);
    if (
      method === "codexhost/harness/inspect" &&
      params.harnessId === "fake" &&
      !params.credentialAccess
    ) {
      started.resolve(undefined);
      await release.promise;
    }
    return result;
  };
  const bulk = catalog.models(true);
  await started.promise;
  const targeted = catalog.models(true, "fake");
  release.resolve(undefined);
  await Promise.all([bulk, targeted]);
  assert.deepEqual(
    requests()
      .filter(({ params }) => params.harnessId === "fake")
      .map(({ params }) => params),
    [
      { harnessId: "fake", refresh: true },
      { harnessId: "fake", refresh: true, credentialAccess: "retry" },
    ],
  );
});

it("falls back to a regular refresh only when an older Host rejects the re-detect flag", async (t) => {
  const { host, catalog, requests } = fixture();
  t.after(() => catalog.close());
  nativeCodex(host);
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const value = await request<T>(method, params);
    if (method === "codexhost/harness/inspect" && params.credentialAccess)
      throw new RpcError("host/rejected", "Invalid Harness inspection params", {
        hostCode: -32602,
      });
    return value;
  };
  assert.equal(
    (await catalog.models(true, "fake")).groups.some(({ id }) => id === "fake"),
    true,
  );
  assert.deepEqual(
    requests()
      .filter(({ params }) => params.harnessId === "fake")
      .map(({ params }) => params),
    [
      { harnessId: "fake", refresh: true, credentialAccess: "retry" },
      { harnessId: "fake", refresh: true },
    ],
  );
});

for (const completion of ["ready", "codex-failure", "throw"] as const)
  it(`does not let a late ${completion} request overwrite or delete a newer request`, async (t) => {
    const { host, catalog, invalidate } = fixture();
    t.after(() => catalog.close());
    const id = completion === "codex-failure" ? "codex" : "fake";
    const old = Promise.withResolvers<HarnessInspection>();
    const request = host.request.bind(host);
    let calls = 0;
    host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === "codexhost/harness/inspect") {
        if (++calls === 1) return old.promise as Promise<T>;
        return host.inspection as T;
      }
      return request<T>(method, params);
    };
    const first = catalog.inspect(id);
    const caught = first.catch(() => undefined);
    invalidate(id);
    const next = await catalog.inspect(id);
    if (completion === "throw") old.reject(new Error("old request failed"));
    else
      old.resolve(
        completion === "codex-failure"
          ? failed
          : harnessInspectionSchema.parse({
              ...host.inspection,
              catalog: { models: [], thinkingOptions: [] },
            }),
      );
    await caught;
    assert.deepEqual(await catalog.inspect(id), next);
    assert.equal(calls, 2);
  });

it("clears inspections and plugin discovery on hello and unsubscribes on close", async () => {
  const { host, catalog, emitted, requests } = fixture();
  await catalog.list();
  await catalog.inspect("fake");
  host.connection(true);
  await catalog.list();
  await catalog.inspect("fake");
  assert.equal(requests().length, 2);
  assert.equal(
    host.requests.filter((r) => r.method === "codexhost/harness/plugins/list").length,
    2,
  );
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);
  assert.equal(host.listeners.size, 1);
  catalog.close();
  assert.equal(host.listeners.size, 0);
});

it("does not let a pre-hello plugin-list failure delete the new plugin-list cache", async (t) => {
  const { host, catalog } = fixture();
  t.after(() => catalog.close());
  const old = Promise.withResolvers<unknown>();
  const request = host.request.bind(host);
  let calls = 0;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/plugins/list" && ++calls === 1)
      return old.promise as Promise<T>;
    return request<T>(method, params);
  };
  const first = catalog.list().catch(() => undefined);
  host.connection(true);
  const next = await catalog.list();
  old.reject(new Error("old Host disconnected"));
  await first;
  assert.deepEqual(await catalog.list(), next);
  assert.equal(calls, 2);
});

it("keeps Codex non-ready results uncached", async (t) => {
  const { host, catalog } = fixture();
  t.after(() => catalog.close());
  let calls = 0;
  host.request = async <T>(): Promise<T> => {
    calls++;
    return failed as T;
  };
  await catalog.inspect("codex");
  await catalog.inspect("codex");
  assert.equal(calls, 2);
});

it("isolates a hanging Harness within the wait budget, fast-fails repeat reads, and recovers on late completion", async (t) => {
  const host = new FakeChChannel();
  nativeCodex(host);
  const events = new EventHub("/unused");
  const emitted: string[] = [];
  events.emit = (event) => {
    emitted.push(event);
  };
  const catalog = new ChHarnessCatalog(
    host,
    events,
    async () => [],
    undefined,
    undefined,
    undefined,
    40,
  );
  t.after(() => catalog.close());
  emitted.length = 0;

  const slowFake = Promise.withResolvers<HarnessInspection>();
  const request = host.request.bind(host);
  let fakeCalls = 0;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake") {
      fakeCalls++;
      return slowFake.promise as Promise<T>;
    }
    return request<T>(method, params);
  };

  const first = await catalog.models();
  assert.deepEqual(first.routableProviders, ["codex"]);
  assert.equal(first.failures.length, 1);
  assert.equal(first.failures[0]?.id, "fake");
  assert.match(first.failures[0]?.message ?? "", /timed out/u);
  assert.equal(fakeCalls, 1);

  const repeatStarted = Date.now();
  const second = await catalog.models();
  assert.ok(
    Date.now() - repeatStarted < 35,
    "repeat reads while still timed out must not wait another budget",
  );
  assert.deepEqual(second.routableProviders, ["codex"]);
  assert.equal(fakeCalls, 1, "in-flight probe must stay deduplicated");
  assert.deepEqual(emitted, []);

  slowFake.resolve(harnessInspectionSchema.parse(host.inspection));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);

  const recovered = await catalog.models();
  assert.deepEqual(recovered.routableProviders, ["codex", "fake"]);
  assert.deepEqual(recovered.failures, []);
  assert.equal(fakeCalls, 1);
});

it("emits harness-inspection-changed when a timed-out Codex inspection later settles non-ready", async (t) => {
  const host = new FakeChChannel();
  const events = new EventHub("/unused");
  const emitted: string[] = [];
  events.emit = (event) => {
    emitted.push(event);
  };
  const catalog = new ChHarnessCatalog(
    host,
    events,
    async () => [],
    undefined,
    undefined,
    undefined,
    30,
  );
  t.after(() => catalog.close());
  emitted.length = 0;

  const slowCodex = Promise.withResolvers<HarnessInspection>();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "codex") {
      return slowCodex.promise as Promise<T>;
    }
    return request<T>(method, params);
  };

  const first = await catalog.models();
  assert.deepEqual(first.routableProviders, ["fake"]);
  assert.deepEqual(emitted, []);

  slowCodex.resolve(failed);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);
});

it("does not fail healthy Harnesses when one plugin inspection throws", async (t) => {
  const { host, catalog } = fixture();
  t.after(() => catalog.close());
  nativeCodex(host);
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake") {
      throw new RpcError("host/rejected", "Simulated inspect failure");
    }
    return request<T>(method, params);
  };
  const models = await catalog.models();
  assert.deepEqual(models.routableProviders, ["codex"]);
  assert.deepEqual(models.failures, [
    { id: "fake", name: "CH Harness", message: "Simulated inspect failure" },
  ]);
});

it("propagates concrete defaultModel metadata in groupOf while excluding black-box defaults", () => {
  const ready = (
    models: Array<{ id: string; label: string }>,
    defaultModelId?: string,
  ): Extract<Inspection, { status: "ready" }> =>
    harnessInspectionSchema.parse({
      status: "ready",
      catalog: {
        models: models.map(({ id, label }) => ({ ref: { id }, label })),
        ...(defaultModelId ? { defaultModel: { id: defaultModelId } } : {}),
        thinkingOptions: [],
      },
      capabilities: {
        configuration: {
          selectModel: true,
          selectThinkingOption: false,
          selectPermissionMode: false,
          permissionModeScope: "live",
        },
        history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
      },
    }) as Extract<Inspection, { status: "ready" }>;

  const codex = groupOf(
    "codex",
    "Codex",
    ready(
      [
        { id: "gpt-5.4", label: "GPT-5.4" },
        { id: "o3", label: "o3" },
      ],
      "o3",
    ),
  );
  assert.equal(codex.defaultModelId, "o3");
  assert.equal(codex.defaultModelLabel, "o3");

  const pi = groupOf(
    "pi",
    "Pi",
    ready(
      [{ id: "anthropic/claude-sonnet-4-5", label: "Claude Sonnet 4.5" }],
      "anthropic/claude-sonnet-4-5",
    ),
  );
  assert.equal(pi.defaultModelId, "anthropic/claude-sonnet-4-5");
  assert.equal(pi.defaultModelLabel, "Claude Sonnet 4.5");

  const deepseek = groupOf(
    "deepseek-harness",
    "DeepSeek Harness",
    ready([{ id: "deepseek-chat", label: "DeepSeek Chat" }], "deepseek-chat"),
  );
  assert.equal(deepseek.defaultModelId, "deepseek-chat");
  assert.equal(deepseek.defaultModelLabel, "DeepSeek Chat");

  const claude = groupOf(
    "claude-code",
    "Claude Code",
    ready(
      [
        { id: "default", label: "Default (recommended)" },
        { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
      ],
      "default",
    ),
  );
  assert.equal(claude.defaultModelId, undefined);
  assert.equal(claude.defaultModelLabel, undefined);

  const antigravity = groupOf(
    "antigravity",
    "Antigravity CLI",
    ready([{ id: "gemini-3.1-pro", label: "Gemini 3.1 Pro" }], "gemini-3.1-pro"),
  );
  assert.equal(antigravity.defaultModelId, undefined);
  assert.equal(antigravity.defaultModelLabel, undefined);
});

for (const phase of ["directory listing", "Codex inspection"] as const) {
  it(`keeps a targeted credential retry across an invalidation during ${phase}`, async (t) => {
    const { host, catalog, invalidate } = fixture();
    t.after(() => catalog.close());
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let directoryChanged = false;
    let recovered = false;
    const request = host.request.bind(host);
    host.request = async <T>(method: string, params: Record<string, unknown>) => {
      if (method === "codexhost/harness/plugins/list") {
        if (phase === "directory listing" && !directoryChanged) {
          started.resolve();
          await release.promise;
          throw new Error("Directory changed before inspection");
        }
        return { plugins: [{ id: "pi", name: "Pi", version: "1" }] } as T;
      }
      if (method === "codexhost/harness/inspect") {
        if (params.harnessId === "codex") {
          if (phase === "Codex inspection" && !directoryChanged) {
            started.resolve();
            await release.promise;
          }
          return failed as T;
        }
        if (params.harnessId === "pi") {
          if (params.credentialAccess === "retry") {
            assert.equal(recovered, false, "one credential retry per request");
            recovered = true;
          }
          return (recovered ? host.inspection : failed) as T;
        }
      }
      return request<T>(method, params);
    };

    const reading = catalog.models(true, "pi");
    await started.promise;
    directoryChanged = true;
    invalidate("grok", true);
    release.resolve();
    assert.equal((await reading).default?.provider, "pi");
  });
}

it("bounds model directory retries while the Host keeps invalidating the directory", async (t) => {
  const { host, catalog, invalidate } = fixture();
  t.after(() => catalog.close());
  const request = host.request.bind(host);
  let changesRemaining = 5;
  host.request = async <T>(method: string, params: Record<string, unknown>) => {
    if (method === "codexhost/harness/plugins/list" && changesRemaining > 0) {
      changesRemaining -= 1;
      await Promise.resolve();
      invalidate("grok", true);
    }
    return request<T>(method, params);
  };
  await assert.rejects(catalog.models(true, "fake"), /Harness directory kept changing/);
  changesRemaining = 0;
  assert.equal((await catalog.models(true, "fake")).default?.provider, "fake");
});

it("retries model assembly when the directory changes while Codex inspection is pending", async (t) => {
  const { host, catalog, invalidate } = fixture();
  t.after(() => catalog.close());
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let enabled = false;
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>) => {
    if (method === "codexhost/harness/plugins/list")
      return { plugins: enabled ? [{ id: "fake", name: "Fake", version: "1.0.0" }] : [] } as T;
    if (method === "codexhost/harness/inspect" && params.harnessId === "codex") {
      started.resolve();
      await release.promise;
      return startupFailure as T;
    }
    return request<T>(method, params);
  };

  const reading = catalog.models();
  await started.promise;
  enabled = true;
  invalidate("fake", true);
  release.resolve();
  assert.equal((await reading).default?.provider, "fake");

  enabled = false;
  invalidate("fake", true);
  assert.equal(catalog.cachedList(), undefined);
  await assert.rejects(catalog.models(), { code: "host/no-harness" });
  assert.deepEqual(await catalog.list(), []);
});

it("overlays sessionModels without mutating global failures and works when no global Harness is ready", async (t) => {
  const { host, catalog } = fixture();
  t.after(() => catalog.close());
  nativeCodex(host);
  const request = host.request.bind(host);
  let codexReady = true;
  host.request = async <T>(method: string, params: Record<string, unknown>) => {
    if (method === "codexhost/harness/inspect") {
      if (params.harnessId === "fake") return startupFailure as T;
      if (params.harnessId === "codex" && !codexReady) return startupFailure as T;
    }
    return request<T>(method, params);
  };

  const sessionCatalog = {
    models: [
      { ref: { id: "session-a" }, label: "Session A" },
      { ref: { id: "session-b" }, label: "Session B" },
    ],
    defaultModel: { id: "session-a" },
    thinkingOptions: [],
  };
  const merged = await catalog.sessionModels("fake", sessionCatalog, { id: "session-b" });
  assert.deepEqual(
    merged.groups.map((group) => group.id),
    ["codex", "fake"],
  );
  assert.deepEqual(
    merged.groups.find((group) => group.id === "fake")?.models.map((model) => model.id),
    ["session-a", "session-b"],
  );
  assert.equal(
    merged.failures.some((failure) => failure.id === "fake"),
    false,
  );

  // Global models() cache stays untouched and still reports fake as failed.
  const globalCatalog = await catalog.models();
  assert.deepEqual(
    globalCatalog.groups.map((group) => group.id),
    ["codex"],
  );
  assert.deepEqual(
    globalCatalog.failures.map((failure) => failure.id),
    ["fake"],
  );

  // Even when NO global Harness is ready (host/no-harness), sessionModels still builds a valid catalog.
  codexReady = false;
  await assert.rejects(catalog.models(true), { code: "host/no-harness" });
  const standalone = await catalog.sessionModels("fake", sessionCatalog, { id: "session-b" });
  assert.deepEqual(standalone.default, { provider: "fake", model: "session-b" });
  assert.deepEqual(
    standalone.groups.map((group) => group.id),
    ["fake"],
  );
  assert.deepEqual(standalone.failures, []);
});

it("falls back to remote Thread configuration.catalog when remote inspection is unavailable, and rejects when empty", () => {
  const baseEntry = (catalog?: {
    models: Array<{ ref: { id: string }; label: string }>;
    defaultModel?: { id: string };
    thinkingOptions: Array<{ id: string; label: string }>;
  }): RemoteControlsEntry => ({
    identity: { hostId: "remote-peer:p1" },
    online: true,
    row: { modelProvider: "codexhost", parentThreadId: null, canAcceptDirectInput: true },
    controls: {
      inspection: failed,
      harness: { id: "antigravity", name: "Antigravity CLI" },
      configuration: {
        owner: "external",
        locked: true,
        harnessId: "antigravity",
        effectiveModel: { id: "gemini-3.1-pro" },
        ...(catalog ? { catalog } : {}),
      },
    },
  });

  const fallback = remoteModelCatalog(
    baseEntry({
      models: [
        { ref: { id: "gemini-3.1-pro" }, label: "Gemini 3.1 Pro" },
        { ref: { id: "claude-opus-4-6" }, label: "Claude Opus 4.6" },
      ],
      defaultModel: { id: "gemini-3.1-pro" },
      thinkingOptions: [],
    }),
  );
  assert.deepEqual(fallback.default, { provider: "antigravity", model: "gemini-3.1-pro" });
  assert.deepEqual(
    fallback.groups[0]?.models.map((model) => model.id),
    ["gemini-3.1-pro", "claude-opus-4-6"],
  );

  assert.throws(() => remoteModelCatalog(baseEntry({ models: [], thinkingOptions: [] })), {
    code: "remote/unsupported",
  });
  assert.throws(() => remoteModelCatalog(baseEntry(undefined)), { code: "remote/unsupported" });
});

it("prefers refreshed global inspection models over stale sessionCatalog in sessionModels while retaining session fallback on failure", async (t) => {
  const { host, catalog } = fixture();
  t.after(() => catalog.close());
  nativeCodex(host);

  let fakeModels = [
    { ref: { id: "model-a" }, label: "Model A" },
    { ref: { id: "model-b" }, label: "Model B" },
  ];
  const request = host.request.bind(host);
  const refreshCalls: boolean[] = [];
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake") {
      refreshCalls.push(params.refresh === true);
      return {
        status: "ready",
        catalog: {
          models: fakeModels,
          defaultModel: { id: "model-a" },
          thinkingOptions: [],
        },
        permissionModes: host.inspection.permissionModes,
        capabilities: host.inspection.capabilities,
      } as T;
    }
    return request<T>(method, params);
  };

  await catalog.models();
  fakeModels = [
    { ref: { id: "model-a" }, label: "Model A" },
    { ref: { id: "model-b" }, label: "Model B" },
    { ref: { id: "model-new" }, label: "Model New" },
  ];
  const staleSessionCatalog = {
    models: [
      { ref: { id: "model-a" }, label: "Model A" },
      { ref: { id: "model-b" }, label: "Model B" },
    ],
    defaultModel: { id: "model-a" },
    thinkingOptions: [],
  };

  const merged = await catalog.sessionModels(
    "fake",
    staleSessionCatalog,
    { id: "model-a" },
    true,
    "fake",
  );
  assert.equal(refreshCalls.at(-1), true);
  assert.deepEqual(
    merged.groups.find((group) => group.id === "fake")?.models.map((model) => model.id),
    ["model-a", "model-b", "model-new"],
  );
});

it("gives explicit refresh a longer inspection timeout than normal reads", async (t) => {
  const host = nativeCodex(new FakeChChannel());
  const events = new EventHub("/unused");
  const catalog = new ChHarnessCatalog(
    host,
    events,
    async () => [],
    undefined,
    undefined,
    undefined,
    30,
  );
  t.after(() => catalog.close());

  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake") {
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return request<T>(method, params);
  };

  const normal = await catalog.models();
  assert.equal(
    normal.groups.some((group) => group.id === "fake"),
    false,
  );
  assert.match(normal.failures[0]?.message ?? "", /timed out/u);

  const refreshed = await catalog.models(true, "fake");
  assert.equal(
    refreshed.groups.some((group) => group.id === "fake"),
    true,
  );
  assert.deepEqual(refreshed.failures, []);
});

it("keeps full sessionCatalog on normal reads and preserves session-confirmed thinking capabilities on refresh", async (t) => {
  const { host, catalog } = fixture();
  t.after(() => catalog.close());
  nativeCodex(host);

  const request = host.request.bind(host);
  let includeC = false;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake") {
      return {
        status: "ready",
        catalog: {
          models: [
            {
              ref: { id: "model-a" },
              label: "Model A",
              supportedThinkingOptionIds: ["low"],
            },
            ...(includeC
              ? [
                  { ref: { id: "model-b" }, label: "Model B" },
                  { ref: { id: "model-c" }, label: "Model C" },
                ]
              : []),
          ],
          defaultModel: { id: "model-a" },
          thinkingOptions: [{ id: "low", label: "Low" }],
          defaultThinkingOptionId: "low",
          thinkingOptionsScope: "activeModel",
        },
        permissionModes: host.inspection.permissionModes,
        capabilities: host.inspection.capabilities,
      } as T;
    }
    return request<T>(method, params);
  };

  await catalog.models();
  const sessionCatalog = {
    models: [
      { ref: { id: "model-a" }, label: "Model A" },
      {
        ref: { id: "model-b" },
        label: "Model B",
        supportedThinkingOptionIds: ["high"],
      },
    ],
    defaultModel: { id: "model-b" },
    thinkingOptions: [{ id: "high", label: "High" }],
    defaultThinkingOptionId: "high",
    thinkingOptionsScope: "activeModel" as const,
  };

  // Normal read must keep the full session list even when the cached global list only has model-a.
  const normalRead = await catalog.sessionModels("fake", sessionCatalog, { id: "model-a" });
  const normalFakeGroup = normalRead.groups.find((group) => group.id === "fake");
  assert.deepEqual(
    normalFakeGroup?.models.map((model) => model.id),
    ["model-a", "model-b"],
  );

  // Explicit refresh adds model-c while keeping session-confirmed thinking on model-b and global-confirmed on model-a.
  includeC = true;
  const refreshed = await catalog.sessionModels(
    "fake",
    sessionCatalog,
    { id: "model-b" },
    true,
    "fake",
  );
  const refreshedFakeGroup = refreshed.groups.find((group) => group.id === "fake");
  assert.deepEqual(
    refreshedFakeGroup?.models.map((model) => model.id),
    ["model-a", "model-b", "model-c"],
  );
  assert.deepEqual(refreshedFakeGroup?.models.find((m) => m.id === "model-a")?.reasoning, {
    efforts: [{ id: "low", name: "Low" }],
    defaultEffort: "low",
  });
  assert.deepEqual(refreshedFakeGroup?.models.find((m) => m.id === "model-b")?.reasoning, {
    efforts: [{ id: "high", name: "High" }],
    defaultEffort: "high",
  });
});

it("reuses the warmed cwd-less ready inspection immediately and calibrates cwd in the background", async (t) => {
  const { host, catalog, requests } = fixture();
  t.after(() => catalog.close());
  const cwdGate = Promise.withResolvers<HarnessInspection>();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.cwd === "/workspace/a") {
      host.requests.push({ method, params });
      return cwdGate.promise as Promise<T>;
    }
    return request<T>(method, params);
  };

  // Warm the cwd-less entry as startup models() does.
  const warmed = await catalog.inspect("fake", undefined);
  assert.equal(warmed.status, "ready");
  assert.equal(requests().length, 1);

  // Draft lookup for /workspace/a returns immediately without waiting for cwdGate.
  const lookup = catalog.inspectPreferWarmed("fake", "/workspace/a");
  assert.deepEqual(await lookup.inspection, warmed);
  assert.ok(lookup.recalibrate, "background cwd calibration should be started");
  assert.equal(requests().length, 2);

  // Resolving background cwd calibration populates the exact [id, cwd] entry for subsequent reads.
  const cwdInspection = harnessInspectionSchema.parse({
    ...host.inspection,
    catalog: {
      ...host.inspection.catalog,
      models: [{ ref: { id: "project-model" }, label: "Project Model" }],
      defaultModel: { id: "project-model" },
    },
  });
  cwdGate.resolve(cwdInspection);
  assert.deepEqual(await lookup.recalibrate, cwdInspection);

  const followUp = catalog.inspectPreferWarmed("fake", "/workspace/a");
  assert.equal(followUp.recalibrate, undefined);
  assert.deepEqual(await followUp.inspection, cwdInspection);
  assert.equal(requests().length, 2);
});

it("preserves cached inspections on same-epoch initial and non-reset resume hello, while clearing on reset or new epoch", async (t) => {
  const host = new FakeChChannel();
  host.online = false; // Subscribe before initial hello so manifest-epoch pre-warming is exercised.
  const events = new EventHub("/unused");
  const emitted: string[] = [];
  events.emit = (event) => {
    emitted.push(event);
  };
  const catalog = new ChHarnessCatalog(
    host,
    events,
    async () => [],
    undefined,
    undefined,
    () => host.epoch,
  );
  t.after(() => catalog.close());

  const inspectRequests = () =>
    host.requests.filter((r) => r.method === "codexhost/harness/inspect");
  const pluginListRequests = () =>
    host.requests.filter((r) => r.method === "codexhost/harness/plugins/list");

  // Warm list + inspection before initial hello with matching manifest epoch.
  await catalog.list();
  const initialInspection = await catalog.inspect("fake");
  assert.equal(initialInspection.status, "ready");
  assert.equal(pluginListRequests().length, 1);
  assert.equal(inspectRequests().length, 1);

  // Initial hello with the same epoch must preserve warmed cache and avoid redundant invalidation.
  host.online = true;
  for (const listener of host.listeners) {
    listener({
      type: "hello",
      version: 1,
      cursor: { epoch: host.epoch, sequence: host.sequence },
      reset: true,
    });
  }
  assert.deepEqual(emitted, []);
  await catalog.list();
  await catalog.inspect("fake");
  assert.equal(pluginListRequests().length, 1);
  assert.equal(inspectRequests().length, 1);

  // Non-reset same-epoch stream resume must also preserve inspections and emit nothing.
  for (const listener of host.listeners) {
    listener({
      type: "hello",
      version: 1,
      cursor: { epoch: host.epoch, sequence: ++host.sequence },
      reset: false,
    });
  }
  assert.deepEqual(emitted, []);
  await catalog.inspect("fake");
  assert.equal(inspectRequests().length, 1);

  // Incremental harness-inspection-changed after same-epoch resume still invalidates normally.
  for (const listener of host.listeners) {
    listener({
      type: "harness-inspection-changed",
      harnessId: "fake",
      cursor: { epoch: host.epoch, sequence: ++host.sequence },
    });
  }
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);
  await catalog.inspect("fake");
  assert.equal(inspectRequests().length, 2);

  // Explicit refresh still penetrates cache and returns fresh models.
  host.inspection.catalog.models.push({ ref: { id: "refreshed-model" }, label: "Refreshed Model" });
  const refreshed = await catalog.models(true, "fake");
  assert.equal(
    refreshed.groups.find((group) => group.id === "fake")?.models.at(-1)?.id,
    "refreshed-model",
  );

  // Reset hello on same epoch clears caches and emits change.
  emitted.length = 0;
  const beforeReset = inspectRequests().length;
  for (const listener of host.listeners) {
    listener({
      type: "hello",
      version: 1,
      cursor: { epoch: host.epoch, sequence: ++host.sequence },
      reset: true,
    });
  }
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);
  await catalog.inspect("fake");
  assert.equal(inspectRequests().length, beforeReset + 1);

  // New epoch hello (Host restart) also clears caches even with reset: false.
  emitted.length = 0;
  host.epoch = "epoch-restarted";
  const beforeRestart = inspectRequests().length;
  for (const listener of host.listeners) {
    listener({
      type: "hello",
      version: 1,
      cursor: { epoch: host.epoch, sequence: 0 },
      reset: false,
    });
  }
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);
  await catalog.list();
  await catalog.inspect("fake");
  assert.equal(inspectRequests().length, beforeRestart + 1);
});

it("probes codex and external plugins in parallel in models() while keeping codex first", async (t) => {
  const { host, catalog } = fixture();
  t.after(() => catalog.close());
  nativeCodex(host);

  const pluginStarted = Promise.withResolvers<void>();
  const codexStarted = Promise.withResolvers<void>();
  const releaseBoth = Promise.withResolvers<void>();
  let codexStartedWhilePluginPending = false;
  let pluginPending = false;

  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect") {
      if (params.harnessId === "fake") {
        pluginPending = true;
        pluginStarted.resolve();
        await releaseBoth.promise;
        pluginPending = false;
      } else if (params.harnessId === "codex") {
        if (pluginPending) codexStartedWhilePluginPending = true;
        codexStarted.resolve();
        await releaseBoth.promise;
      }
    }
    return request<T>(method, params);
  };

  const pendingModels = catalog.models();
  await Promise.all([pluginStarted.promise, codexStarted.promise]);
  assert.equal(
    codexStartedWhilePluginPending,
    true,
    "codex inspection must start before external plugin inspection settles",
  );
  releaseBoth.resolve();

  const models = await pendingModels;
  assert.deepEqual(
    models.groups.map((group) => group.id),
    ["codex", "fake"],
  );
});

it("deduplicates concurrent non-refresh models() reads while refresh=true still forces a fresh read", async (t) => {
  const host = new FakeChChannel();
  const events = new EventHub("/unused");
  events.emit = () => {};
  let displayEntryReads = 0;
  const gate = Promise.withResolvers<void>();
  const catalog = new ChHarnessCatalog(host, events, async () => {
    displayEntryReads += 1;
    await gate.promise;
    return [];
  });
  t.after(() => catalog.close());

  const first = catalog.models();
  const second = catalog.models();
  gate.resolve();
  const [resultA, resultB] = await Promise.all([first, second]);
  assert.equal(resultA, resultB);
  assert.equal(displayEntryReads, 1);

  await catalog.models(true);
  assert.equal(displayEntryReads, 2);
});

it("surfaces Codex inspection timeout and RPC failures instead of silently dropping Codex, and avoids an infinite refresh loop", async (t) => {
  const host = new FakeChChannel();
  const events = new EventHub("/unused");
  const emitted: string[] = [];
  events.emit = (event) => {
    emitted.push(event);
  };
  const catalog = new ChHarnessCatalog(
    host,
    events,
    async () => [],
    undefined,
    undefined,
    undefined,
    30,
  );
  t.after(() => catalog.close());
  emitted.length = 0;

  let codexCalls = 0;
  const slowCodex = Promise.withResolvers<HarnessInspection>();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "codex") {
      codexCalls += 1;
      if (codexCalls === 1) return slowCodex.promise as Promise<T>;
      throw new RpcError("host/rejected", "Relay endpoint unreachable");
    }
    return request<T>(method, params);
  };

  // First read times out Codex -> Codex failure is surfaced instead of silently omitted.
  const first = await catalog.models();
  assert.deepEqual(first.routableProviders, ["fake"]);
  assert.equal(first.failures.length, 1);
  assert.equal(first.failures[0]?.id, "codex");
  assert.match(first.failures[0]?.message ?? "", /timed out/u);

  // When the timed-out probe later settles non-ready, one change event fires and the
  // immediate non-refresh reread consumes the settled error without starting another probe.
  slowCodex.resolve({
    status: "error",
    error: { code: "unavailable", message: "Upstream /models failed", retryable: true },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);

  const afterSettle = await catalog.models();
  assert.equal(codexCalls, 1, "settled failure should be consumed without re-probing");
  assert.deepEqual(afterSettle.failures, [
    { id: "codex", name: "Codex", message: "Upstream /models failed" },
  ]);

  // Explicit refresh probes fresh and surfaces thrown RPC errors in failures as well.
  const afterRefresh = await catalog.models(true, "codex");
  assert.equal(codexCalls, 2);
  assert.deepEqual(afterRefresh.failures, [
    { id: "codex", name: "Codex", message: "Relay endpoint unreachable" },
  ]);
});

it("includes concrete Codex failure details in host/no-harness when no Harness is ready", async (t) => {
  const { host, catalog } = fixture();
  t.after(() => catalog.close());
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/plugins/list") return { plugins: [] } as T;
    if (method === "codexhost/harness/inspect" && params.harnessId === "codex") {
      throw new RpcError("host/rejected", "Magpie relay timed out");
    }
    return request<T>(method, params);
  };
  await assert.rejects(catalog.models(), (error: unknown) => {
    assert.ok(error instanceof RpcError);
    assert.equal(error.code, "host/no-harness");
    assert.match(error.message, /Codex: Magpie relay timed out/u);
    return true;
  });
});

it("does not cache stale failure when a timed-out Codex inspection settles after invalidation", async (t) => {
  const { host, catalog, invalidate } = fixture(30);
  t.after(() => catalog.close());
  let codexCalls = 0;
  const stale = Promise.withResolvers<HarnessInspection>();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/plugins/list") return { plugins: [] } as T;
    if (method === "codexhost/harness/inspect" && params.harnessId === "codex") {
      codexCalls += 1;
      if (codexCalls === 1) return stale.promise as Promise<T>;
      return {
        status: "ready",
        catalog: {
          models: [{ ref: { id: "gpt-5.4" }, label: "GPT-5.4" }],
          defaultModel: { id: "gpt-5.4" },
          thinkingOptions: [],
        },
        capabilities: {
          configuration: {
            selectModel: true,
            selectThinkingOption: false,
            selectPermissionMode: false,
            permissionModeScope: "live",
          },
          history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        },
      } as T;
    }
    return request<T>(method, params);
  };

  // Initial read times out Codex while no other harness exists.
  await assert.rejects(catalog.models(), { code: "host/no-harness" });
  // Invalidate Codex before the timed-out probe settles.
  invalidate("codex");
  stale.reject(new RpcError("host/rejected", "Stale timeout error"));
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Next normal read must re-probe the recovered Host instead of returning the stale failure.
  const recovered = await catalog.models();
  assert.equal(codexCalls, 2);
  assert.deepEqual(recovered.routableProviders, ["codex"]);
  assert.deepEqual(recovered.failures, []);
});

it("uses an already resolved replacement when an older model read finishes last", async (t) => {
  const { host, catalog, invalidate } = fixture();
  t.after(() => catalog.close());
  nativeCodex(host);
  const request = host.request.bind(host);
  const started = Promise.withResolvers<void>();
  const stale = Promise.withResolvers<HarnessInspection>();
  let calls = 0;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "codex" && ++calls === 1) {
      started.resolve();
      return stale.promise as Promise<T>;
    }
    return request<T>(method, params);
  };
  const first = catalog.models();
  await started.promise;
  invalidate("codex");
  const current = await catalog.models();
  stale.resolve(failed);
  assert.deepEqual(current.routableProviders, ["codex", "fake"]);
  assert.deepEqual(await first, current);
  assert.equal(calls, 2);
});

it("ignores a Codex inspection invalidated before its timeout", async (t) => {
  const { host, catalog, emitted, invalidate } = fixture(30);
  t.after(() => catalog.close());
  nativeCodex(host);
  const request = host.request.bind(host);
  const started = Promise.withResolvers<void>();
  const stale = Promise.withResolvers<HarnessInspection>();
  let calls = 0;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "codex" && ++calls === 1) {
      started.resolve();
      return stale.promise as Promise<T>;
    }
    return request<T>(method, params);
  };
  const first = catalog.models();
  await started.promise;
  invalidate("codex");
  assert.deepEqual((await first).routableProviders, ["fake"]);
  stale.reject(new RpcError("host/rejected", "Obsolete inspection"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const next = await catalog.models();
  assert.deepEqual(next.routableProviders, ["codex", "fake"]);
  assert.deepEqual(next.failures, []);
  assert.equal(calls, 2);
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);
});

it("clears settled failed inspections on same-epoch resume hello while preserving ready and notInstalled caches", async (t) => {
  const host = new FakeChChannel();
  nativeCodex(host);
  const events = new EventHub("/unused");
  const emitted: string[] = [];
  events.emit = (event) => {
    emitted.push(event);
  };
  const catalog = new ChHarnessCatalog(
    host,
    events,
    async () => [],
    undefined,
    undefined,
    () => host.epoch,
  );
  t.after(() => catalog.close());
  emitted.length = 0;

  let fakeRecovered = false;
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/plugins/list") {
      return {
        plugins: [
          { id: "fake", name: "CH Harness", version: "1.0.0" },
          { id: "missing", name: "Missing Harness", version: "1.0.0" },
        ],
      } as T;
    }
    if (method === "codexhost/harness/inspect") {
      if (params.harnessId === "missing") {
        host.requests.push({ method, params });
        return {
          status: "notInstalled",
          error: { code: "notInstalled", message: "Not installed", retryable: false },
        } as T;
      }
      if (params.harnessId === "fake" && !fakeRecovered) {
        host.requests.push({ method, params });
        return {
          status: "unavailable",
          error: { code: "authenticationRequired", message: "Please sign in", retryable: false },
        } as T;
      }
    }
    return request<T>(method, params);
  };

  const countFor = (harnessId: string) =>
    host.requests.filter(
      (r) => r.method === "codexhost/harness/inspect" && r.params.harnessId === harnessId,
    ).length;

  const initial = await catalog.models();
  assert.deepEqual(initial.routableProviders, ["codex"]);
  assert.deepEqual(
    initial.failures.map((f) => f.id),
    ["fake"],
  );
  assert.deepEqual(
    initial.notInstalled.map((item) => item.id),
    ["missing"],
  );
  assert.equal(countFor("codex"), 1);
  assert.equal(countFor("fake"), 1);
  assert.equal(countFor("missing"), 1);

  // Same-epoch non-reset resume hello clears only failed caches, preserves ready & notInstalled,
  // and emits one change notification so clients re-read and recover immediately.
  fakeRecovered = true;
  for (const listener of host.listeners) {
    listener({
      type: "hello",
      version: 1,
      cursor: { epoch: host.epoch, sequence: ++host.sequence },
      reset: false,
    });
  }
  assert.deepEqual(emitted, ["codexhost/harness-inspection-changed"]);

  const recovered = await catalog.models();
  assert.deepEqual(recovered.routableProviders, ["codex", "fake"]);
  assert.deepEqual(recovered.failures, []);
  assert.deepEqual(
    recovered.notInstalled.map((item) => item.id),
    ["missing"],
  );
  assert.equal(countFor("codex"), 1, "ready Harness cache must stay warm across same-epoch resume");
  assert.equal(
    countFor("missing"),
    1,
    "notInstalled Harness cache must stay warm across same-epoch resume",
  );
  assert.equal(
    countFor("fake"),
    2,
    "previously failed Harness must be re-probed after same-epoch resume",
  );

  // Another same-epoch resume when nothing is failed emits nothing and triggers zero re-probes.
  emitted.length = 0;
  for (const listener of host.listeners) {
    listener({
      type: "hello",
      version: 1,
      cursor: { epoch: host.epoch, sequence: ++host.sequence },
      reset: false,
    });
  }
  assert.deepEqual(emitted, []);
  await catalog.models();
  assert.equal(countFor("codex"), 1);
  assert.equal(countFor("fake"), 2);
  assert.equal(countFor("missing"), 1);
});

it("includes expanded acp.* instances when restrictTo includes generic-acp", async (t) => {
  const host = new FakeChChannel();
  const events = new EventHub("/unused");
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/plugins/list") {
      return {
        plugins: [
          { id: "fake", name: "Fake", version: "1.0.0" },
          { id: "acp.showcase", name: "ACP Showcase", version: "0.0.0" },
          { id: "acp.opencode-acp", name: "OpenCode ACP", version: "0.0.0" },
        ],
      } as T;
    }
    return request<T>(method, params);
  };
  const included = new ChHarnessCatalog(
    host,
    events,
    async () => [],
    undefined,
    new Set(["fake", GENERIC_ACP_FACTORY_ID]),
  );
  const excluded = new ChHarnessCatalog(host, events, async () => [], undefined, new Set(["fake"]));
  t.after(() => {
    included.close();
    excluded.close();
  });
  assert.deepEqual(
    (await included.list()).map((plugin) => plugin.id),
    ["fake", "acp.showcase", "acp.opencode-acp"],
  );
  assert.deepEqual(
    (await excluded.list()).map((plugin) => plugin.id),
    ["fake"],
  );
});

it("includes uninstalled featured ACP agents in notInstalled with SVG fallback when enabled", async (t) => {
  const host = new FakeChChannel();
  const events = new EventHub("/unused");
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/plugins/list") {
      return {
        plugins: [
          { id: "fake", name: "Fake", version: "1.0.0" },
          { id: "acp.gemini", name: "Gemini CLI", version: "0.0.0" },
        ],
      } as T;
    }
    return request<T>(method, params);
  };
  const catalog = new ChHarnessCatalog(
    host,
    events,
    async () => [],
    undefined,
    new Set(["fake", GENERIC_ACP_FACTORY_ID]),
    undefined,
    undefined,
    undefined,
    true,
  );
  t.after(() => catalog.close());
  const models = await catalog.models();
  const notInstalledIds = models.notInstalled.map((item) => item.id);
  const clineEntry = models.notInstalled.find((item) => item.id === "acp.cline");
  assert.equal(notInstalledIds.includes("acp.gemini"), false);
  assert.equal(Boolean(clineEntry), true);
  assert.equal(clineEntry?.installUrl, undefined);
  assert.equal(notInstalledIds.includes("acp.goose"), true);
  assert.equal(models.moreHarnesses?.includes("acp.cline"), true);
  const clineIcon = await catalog.icon("acp.cline");
  assert.equal(clineIcon?.contentType, "image/svg+xml");
  assert.match(clineIcon?.body.toString("utf8") ?? "", /<svg /u);
});
