import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CREDENTIAL_IMPORTS_METHOD,
  HARNESS_AUTH_METHOD,
  HARNESS_INSTALLATION_METHOD,
  harnessIdSchema,
  harnessModelRefIdSchema,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  type HarnessInspection,
} from "@codexhost/shared-contracts";

import { HarnessProbeCache } from "../src/harness-probe-cache.js";
import { createFixture, stopFixture } from "./app-server-host-fixture.js";

function readyInspection(modelLabel: string): HarnessInspection {
  const modelId = harnessModelRefIdSchema.parse("m1");
  return {
    status: "ready",
    catalog: {
      models: [{ ref: { id: modelId }, label: modelLabel }],
      defaultModel: { id: modelId },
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
  };
}

function authStatus(
  harnessId: string,
  overrides: Partial<HarnessAuthStatus> = {},
): HarnessAuthStatus {
  return {
    harnessId: harnessIdSchema.parse(harnessId),
    mode: "single-slot",
    authenticated: true,
    activeAccountId: "slot-1",
    accounts: [{ id: "slot-1", label: "Alice", authKind: "oauth", active: true }],
    methods: [],
    ...overrides,
  };
}

describe("HarnessProbeCache unit behavior", () => {
  it("caches ready inspect results with normalized cwd, deduplicates in-flight calls, respects TTL, and bypasses on refresh/retry", async () => {
    let now = 1_000;
    const cache = new HarnessProbeCache({ inspectTtlMs: 60_000, now: () => now });
    const pi = harnessIdSchema.parse("pi");
    const validateReady = (value: unknown) =>
      typeof value === "object" &&
      value !== null &&
      "status" in value &&
      (value as { status?: unknown }).status === "ready"
        ? (value as HarnessInspection)
        : undefined;

    // 1. In-flight deduplication across equivalent normalized cwds.
    const gate = Promise.withResolvers<HarnessInspection>();
    const probe = vi.fn(() => gate.promise);
    const first = cache.inspect({ harnessId: pi, cwd: "/tmp/a/../project" }, probe, validateReady);
    const second = cache.inspect({ harnessId: pi, cwd: "/tmp/project" }, probe, validateReady);
    expect(probe).toHaveBeenCalledTimes(1);
    gate.resolve(readyInspection("Model V1"));
    expect(await first).toEqual(readyInspection("Model V1"));
    expect(await second).toEqual(readyInspection("Model V1"));

    // 2. Subsequent call within TTL hits cache without re-invoking probe.
    const cached = await cache.inspect(
      { harnessId: pi, cwd: "/tmp/project" },
      vi.fn(async () => readyInspection("Should Not Run")),
      validateReady,
    );
    expect(cached).toEqual(readyInspection("Model V1"));

    // 3. Different cwd misses cache.
    const otherProbe = vi.fn(async () => readyInspection("Other Cwd"));
    expect(
      await cache.inspect({ harnessId: pi, cwd: "/tmp/other" }, otherProbe, validateReady),
    ).toEqual(readyInspection("Other Cwd"));
    expect(otherProbe).toHaveBeenCalledTimes(1);

    // 4. refresh: true bypasses cache, invalidates old entries, and stores refreshed ready result.
    const refreshProbe = vi.fn(async () => readyInspection("Model V2"));
    expect(
      await cache.inspect(
        { harnessId: pi, cwd: "/tmp/project", refresh: true },
        refreshProbe,
        validateReady,
      ),
    ).toEqual(readyInspection("Model V2"));
    expect(refreshProbe).toHaveBeenCalledTimes(1);
    expect(
      await cache.inspect(
        { harnessId: pi, cwd: "/tmp/project" },
        vi.fn(async () => readyInspection("Should Not Run")),
        validateReady,
      ),
    ).toEqual(readyInspection("Model V2"));

    // 5. credentialAccess: "retry" bypasses cache and invalidates stale entries without caching retry.
    const retryProbe = vi.fn(async () => readyInspection("Model Retry"));
    expect(
      await cache.inspect(
        { harnessId: pi, cwd: "/tmp/project", credentialAccess: "retry" },
        retryProbe,
        validateReady,
      ),
    ).toEqual(readyInspection("Model Retry"));
    expect(retryProbe).toHaveBeenCalledTimes(1);

    // 6. After TTL expiry, cache misses and re-probes.
    const afterRetry = vi.fn(async () => readyInspection("Model V3"));
    expect(
      await cache.inspect({ harnessId: pi, cwd: "/tmp/project" }, afterRetry, validateReady),
    ).toEqual(readyInspection("Model V3"));
    expect(afterRetry).toHaveBeenCalledTimes(1);

    now += 60_000;
    const afterExpiry = vi.fn(async () => readyInspection("Model V4"));
    expect(
      await cache.inspect({ harnessId: pi, cwd: "/tmp/project" }, afterExpiry, validateReady),
    ).toEqual(readyInspection("Model V4"));
    expect(afterExpiry).toHaveBeenCalledTimes(1);
  });

  it("never caches non-ready inspect results or pending/error auth status, and fences in-flight writes on invalidate", async () => {
    let now = 5_000;
    const cache = new HarnessProbeCache({
      inspectTtlMs: 60_000,
      authStatusTtlMs: 30_000,
      now: () => now,
    });
    const pi = harnessIdSchema.parse("pi");

    // Non-ready inspect is never cached.
    const failed: HarnessInspection = {
      status: "unavailable",
      error: { code: "authenticationRequired", message: "Sign in", retryable: false },
    };
    const inspectProbe = vi.fn(async () => failed);
    await cache.inspect({ harnessId: pi }, inspectProbe, () => undefined);
    await cache.inspect({ harnessId: pi }, inspectProbe, () => undefined);
    expect(inspectProbe).toHaveBeenCalledTimes(2);

    // Pending activeLogin auth status is never cached.
    const pendingAuth = vi.fn(async () =>
      authStatus("pi", {
        activeLogin: {
          loginId: "login-1",
          methodId: "oauth",
          primitive: "browser-oauth",
          state: "waiting",
        },
      }),
    );
    await cache.authStatus({ harnessId: pi, action: "status" }, pendingAuth);
    await cache.authStatus({ harnessId: pi, action: "status" }, pendingAuth);
    expect(pendingAuth).toHaveBeenCalledTimes(2);

    // Settled auth status is cached and deduped in-flight.
    const authGate = Promise.withResolvers<HarnessAuthStatus>();
    const liveAuth = vi.fn(() => authGate.promise);
    const a = cache.authStatus({ harnessId: pi, action: "status" }, liveAuth);
    const b = cache.authStatus({ harnessId: pi, action: "status" }, liveAuth);
    expect(liveAuth).toHaveBeenCalledTimes(1);
    authGate.resolve(authStatus("pi", { activeAccountId: "slot-a" }));
    expect((await a).activeAccountId).toBe("slot-a");
    expect((await b).activeAccountId).toBe("slot-a");

    // Invalidation fences an in-flight probe so its stale result cannot repopulate cache.
    cache.invalidate("pi");
    const staleGate = Promise.withResolvers<HarnessAuthStatus>();
    const staleFlight = cache.authStatus(
      { harnessId: pi, action: "status" },
      () => staleGate.promise,
    );
    cache.invalidate("pi");
    staleGate.resolve(authStatus("pi", { activeAccountId: "stale-slot" }));
    await staleFlight;

    const freshProbe = vi.fn(async () => authStatus("pi", { activeAccountId: "fresh-slot" }));
    expect(
      (await cache.authStatus({ harnessId: pi, action: "status" }, freshProbe)).activeAccountId,
    ).toBe("fresh-slot");
    expect(freshProbe).toHaveBeenCalledTimes(1);

    // refresh: true bypasses auth cache and updates it.
    const forcedProbe = vi.fn(async () => authStatus("pi", { activeAccountId: "forced-slot" }));
    expect(
      (await cache.authStatus({ harnessId: pi, action: "status", refresh: true }, forcedProbe))
        .activeAccountId,
    ).toBe("forced-slot");
    expect(forcedProbe).toHaveBeenCalledTimes(1);
    expect(
      (
        await cache.authStatus(
          { harnessId: pi, action: "status" },
          vi.fn(async () => authStatus("pi", { activeAccountId: "should-not-run" })),
        )
      ).activeAccountId,
    ).toBe("forced-slot");

    // Expiry triggers fresh probe.
    now += 30_000;
    const expiredProbe = vi.fn(async () => authStatus("pi", { activeAccountId: "post-expiry" }));
    expect(
      (await cache.authStatus({ harnessId: pi, action: "status" }, expiredProbe)).activeAccountId,
    ).toBe("post-expiry");
    expect(expiredProbe).toHaveBeenCalledTimes(1);
  });

  it("enforces entry count and byte budget limits while pruning expired entries", async () => {
    let now = 10_000;
    const pi = harnessIdSchema.parse("pi");
    const validateReady = (value: unknown) =>
      typeof value === "object" &&
      value !== null &&
      "status" in value &&
      (value as { status?: unknown }).status === "ready"
        ? (value as HarnessInspection)
        : undefined;

    // Entry cap evicts least-recently-used entry.
    const entryBounded = new HarnessProbeCache({
      inspectTtlMs: 60_000,
      maxEntries: 2,
      now: () => now,
    });
    const probeA = vi.fn(async () => readyInspection("A"));
    const probeB = vi.fn(async () => readyInspection("B"));
    const probeC = vi.fn(async () => readyInspection("C"));
    await entryBounded.inspect({ harnessId: pi, cwd: "/tmp/a" }, probeA, validateReady);
    await entryBounded.inspect({ harnessId: pi, cwd: "/tmp/b" }, probeB, validateReady);
    // Touch A so B becomes oldest.
    await entryBounded.inspect({ harnessId: pi, cwd: "/tmp/a" }, probeA, validateReady);
    await entryBounded.inspect({ harnessId: pi, cwd: "/tmp/c" }, probeC, validateReady);
    expect(probeA).toHaveBeenCalledTimes(1);
    expect(probeB).toHaveBeenCalledTimes(1);
    expect(probeC).toHaveBeenCalledTimes(1);

    const probeARepeat = vi.fn(async () => readyInspection("A-new"));
    const probeBRepeat = vi.fn(async () => readyInspection("B-new"));
    expect(
      await entryBounded.inspect({ harnessId: pi, cwd: "/tmp/a" }, probeARepeat, validateReady),
    ).toEqual(readyInspection("A"));
    expect(probeARepeat).toHaveBeenCalledTimes(0);
    expect(
      await entryBounded.inspect({ harnessId: pi, cwd: "/tmp/b" }, probeBRepeat, validateReady),
    ).toEqual(readyInspection("B-new"));
    expect(probeBRepeat).toHaveBeenCalledTimes(1);

    // Byte budget skips oversized entries and evicts older entries to stay within budget.
    const smallPayload = readyInspection("S");
    const smallBytes = Buffer.byteLength(JSON.stringify(smallPayload), "utf8");
    const byteBounded = new HarnessProbeCache({
      inspectTtlMs: 60_000,
      maxEntries: 10,
      maxBytes: smallBytes + 128,
      now: () => now,
    });
    const oversized = readyInspection("X".repeat(smallBytes + 512));
    const oversizedProbe = vi.fn(async () => oversized);
    await byteBounded.inspect({ harnessId: pi, cwd: "/tmp/big" }, oversizedProbe, validateReady);
    await byteBounded.inspect({ harnessId: pi, cwd: "/tmp/big" }, oversizedProbe, validateReady);
    expect(oversizedProbe).toHaveBeenCalledTimes(2);

    // Expired entry is pruned before inserting a new entry so live small entry stays cached.
    const expiring = vi.fn(async () => smallPayload);
    await byteBounded.inspect({ harnessId: pi, cwd: "/tmp/one" }, expiring, validateReady);
    now += 60_000;
    const replacement = vi.fn(async () => readyInspection("T"));
    await byteBounded.inspect({ harnessId: pi, cwd: "/tmp/two" }, replacement, validateReady);
    const hitTwo = vi.fn(async () => readyInspection("Should Not Run"));
    expect(
      await byteBounded.inspect({ harnessId: pi, cwd: "/tmp/two" }, hitTwo, validateReady),
    ).toEqual(readyInspection("T"));
    expect(hitTwo).toHaveBeenCalledTimes(0);
  });
});

describe("AppServerHost HarnessProbeCache integration & mutation invalidation", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("caches inspect and auth(status), bypasses on refresh/retry, and invalidates on auth/installation mutations", async () => {
    const fixture = createFixture();
    cleanups.push(() => stopFixture(fixture));

    let modelLabel = "Model One";
    let activeSlot = "slot-1";
    const inspectSpy = vi.spyOn(fixture.adapter, "inspect").mockImplementation(async () => ({
      status: "ready",
      catalog: {
        models: [{ ref: { id: "m1" as never }, label: modelLabel }],
        defaultModel: { id: "m1" as never },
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
    }));

    const authHandle = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "switchAccount") {
        activeSlot = params.accountId;
      }
      return authStatus("pi", { activeAccountId: activeSlot });
    });

    const installation = vi.fn(async () => ({
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      updateAvailable: false,
      canUpdate: false,
    }));

    Object.assign(fixture.adapter, {
      auth: { handle: authHandle },
      installation,
    });

    await fixture.ready;

    // 1. Repeat inspect hits TTL cache.
    const r1 = await fixture.host.handleConsoleRequest("codexhost/harness/inspect", {
      harnessId: "pi",
    });
    const r2 = await fixture.host.handleConsoleRequest("codexhost/harness/inspect", {
      harnessId: "pi",
    });
    expect(r1).toMatchObject({
      result: { status: "ready", catalog: { models: [{ label: "Model One" }] } },
    });
    expect(r2).toMatchObject({
      result: { status: "ready", catalog: { models: [{ label: "Model One" }] } },
    });
    expect(inspectSpy).toHaveBeenCalledTimes(1);

    // 2. refresh: true bypasses cache.
    modelLabel = "Model Two";
    const r3 = await fixture.host.handleConsoleRequest("codexhost/harness/inspect", {
      harnessId: "pi",
      refresh: true,
    });
    expect(r3).toMatchObject({
      result: { status: "ready", catalog: { models: [{ label: "Model Two" }] } },
    });
    expect(inspectSpy).toHaveBeenCalledTimes(2);

    // 3. Repeat auth status hits TTL cache, refresh: true bypasses it.
    const s1 = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
      harnessId: "pi",
      action: "status",
    });
    const s2 = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
      harnessId: "pi",
      action: "status",
    });
    expect(s1).toMatchObject({ result: { activeAccountId: "slot-1" } });
    expect(s2).toMatchObject({ result: { activeAccountId: "slot-1" } });
    expect(authHandle).toHaveBeenCalledTimes(1);

    // 4. Auth mutation invalidates BOTH auth status cache and inspect cache.
    modelLabel = "Model After Switch";
    await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
      harnessId: "pi",
      action: "switchAccount",
      accountId: "slot-2",
    });
    const sAfterSwitch = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
      harnessId: "pi",
      action: "status",
    });
    const rAfterSwitch = await fixture.host.handleConsoleRequest("codexhost/harness/inspect", {
      harnessId: "pi",
    });
    expect(sAfterSwitch).toMatchObject({ result: { activeAccountId: "slot-2" } });
    expect(rAfterSwitch).toMatchObject({
      result: { status: "ready", catalog: { models: [{ label: "Model After Switch" }] } },
    });

    // 5. Installation update invalidates inspect cache.
    modelLabel = "Model After Update";
    await fixture.host.handleConsoleRequest(HARNESS_INSTALLATION_METHOD, {
      harnessId: "pi",
      action: "update",
    });
    const rAfterUpdate = await fixture.host.handleConsoleRequest("codexhost/harness/inspect", {
      harnessId: "pi",
    });
    expect(rAfterUpdate).toMatchObject({
      result: { status: "ready", catalog: { models: [{ label: "Model After Update" }] } },
    });

    // 6. Credential import mutations invalidate both auth status and inspect caches, even on failure.
    let failRemove = false;
    Object.assign(fixture.adapter, {
      credentialImports: {
        providers: ["openai-codex"],
        list: async () => [],
        add: async () => undefined,
        reimport: async () => undefined,
        remove: async () => {
          if (failRemove) throw new Error("boom");
        },
      },
    });
    modelLabel = "Model After Credential Remove";
    activeSlot = "slot-3";
    await fixture.host.handleConsoleRequest(CREDENTIAL_IMPORTS_METHOD, {
      targetHarnessId: "pi",
      request: { action: "remove", name: "work", confirmed: true },
    });
    expect(
      await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "status",
      }),
    ).toMatchObject({ result: { activeAccountId: "slot-3" } });
    expect(
      await fixture.host.handleConsoleRequest("codexhost/harness/inspect", { harnessId: "pi" }),
    ).toMatchObject({
      result: {
        status: "ready",
        catalog: { models: [{ label: "Model After Credential Remove" }] },
      },
    });

    failRemove = true;
    modelLabel = "Model After Failed Remove";
    activeSlot = "slot-4";
    await fixture.host.handleConsoleRequest(CREDENTIAL_IMPORTS_METHOD, {
      targetHarnessId: "pi",
      request: { action: "remove", name: "work", confirmed: true },
    });
    expect(
      await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "status",
      }),
    ).toMatchObject({ result: { activeAccountId: "slot-4" } });
    expect(
      await fixture.host.handleConsoleRequest("codexhost/harness/inspect", { harnessId: "pi" }),
    ).toMatchObject({
      result: { status: "ready", catalog: { models: [{ label: "Model After Failed Remove" }] } },
    });
  });
});
