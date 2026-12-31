import { describe, expect, it, vi } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { harnessIdSchema, type HarnessAccountSnapshot } from "@codexhost/shared-contracts";
import {
  HarnessAccountInspectionCache,
  inspectHarnessAccount,
  inspectHarnessAccounts,
  listHarnessAccountSources,
  listedHarnessAccounts,
  projectAccountInspection,
} from "../src/harness-accounts.js";

const snapshot: HarnessAccountSnapshot = {
  email: "person@example.com",
  plan: "max",
  credits: { usedPercent: 25, periodType: "five_hour" },
};
const adapter = (id: string) => new FakeHarnessAdapter(harnessIdSchema.parse(id));

describe("read-only Harness accounts", () => {
  it("drops both account caches and pending reads when the native login changes", async () => {
    const pending = Promise.withResolvers<HarnessAccountSnapshot | null>();
    let version = "first";
    const inspectAccount = vi.fn(async () => (version === "first" ? snapshot : null));
    const native = Object.assign(adapter("grok"), {
      inspectAccount,
      accountCacheVersion: () => version,
    });
    const cache = new HarnessAccountInspectionCache();
    const silent = { allowCredentialRefresh: false };
    expect((await cache.inspect(native, [], true)).account).toEqual(snapshot);
    expect((await cache.inspect(native, [], false, silent)).account).toEqual(snapshot);
    inspectAccount.mockReturnValueOnce(pending.promise);
    const previous = cache.inspect(native, [], true);
    version = "second";
    expect((await cache.inspect(native, [], false, silent)).account).toBeNull();
    expect((await cache.inspect(native, [])).account).toBeNull();
    pending.resolve(snapshot);
    expect((await previous).account).toBeNull();
    expect((await cache.inspect(native, [])).account).toBeNull();
    native.accountCacheVersion = () => {
      throw new Error("unavailable login metadata");
    };
    inspectAccount.mockResolvedValue(snapshot);
    expect((await cache.inspect(native, [])).account).toBeNull();
  });

  it("lists only progressive account sources with their plugin display names", () => {
    const ready = Object.assign(adapter("sample-agent"), {
      inspectAccount: vi.fn(async () => snapshot),
    });
    expect(
      listHarnessAccountSources(
        [ready, adapter("legacy-agent")],
        [{ id: ready.harnessId, name: "Sample Agent", version: "1.0.0" }],
      ),
    ).toEqual({
      sources: [{ harnessId: "sample-agent", harnessName: "Sample Agent" }],
    });
  });

  it("inspects one account without exposing plugin failures or malformed snapshots", async () => {
    const ready = Object.assign(adapter("sample-agent"), {
      inspectAccount: vi.fn(async () => snapshot),
    });
    const malformed = Object.assign(adapter("bad-agent"), {
      inspectAccount: async () => ({ ...snapshot, token: "must not escape" }),
    });
    await expect(
      inspectHarnessAccount(ready, [
        { id: ready.harnessId, name: "Sample Agent", version: "1.0.0" },
      ]),
    ).resolves.toEqual({
      harnessId: "sample-agent",
      harnessName: "Sample Agent",
      account: snapshot,
    });
    await expect(inspectHarnessAccount(malformed, [])).resolves.toEqual({
      harnessId: "bad-agent",
      harnessName: "bad-agent",
      account: null,
    });
  });

  it("returns only real quota, isolates failure, and uses plugin display metadata without opening Threads", async () => {
    const ready = Object.assign(adapter("sample-agent"), {
      inspectAccount: vi.fn(async () => snapshot),
    });
    const open = vi.spyOn(ready, "open");
    const api = Object.assign(adapter("api-agent"), { inspectAccount: vi.fn(async () => null) });
    const failed = Object.assign(adapter("broken-agent"), {
      inspectAccount: vi.fn(async () => {
        throw new Error("secret diagnostic");
      }),
    });
    expect(
      await inspectHarnessAccounts(
        [ready, api, failed, adapter("legacy-agent")],
        [{ id: ready.harnessId, name: "Sample Agent", version: "1.0.0" }],
      ),
    ).toEqual({
      accounts: [{ ...snapshot, harnessId: "sample-agent", harnessName: "Sample Agent" }],
    });
    expect(open).not.toHaveBeenCalled();
  });

  it("caches each Harness account for 15 seconds and forwards explicit refresh only", async () => {
    let now = 0;
    const inspectAccount = vi
      .fn<(input?: { refresh?: boolean }) => Promise<HarnessAccountSnapshot | null>>()
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(snapshot);
    const native = Object.assign(adapter("sample-agent"), { inspectAccount });
    const cache = new HarnessAccountInspectionCache(15_000, () => now);

    expect((await cache.inspect(native, [])).account).toEqual(snapshot);
    expect((await cache.inspect(native, [])).account).toEqual(snapshot);
    expect(inspectAccount).toHaveBeenCalledOnce();
    expect(inspectAccount).toHaveBeenLastCalledWith();

    expect((await cache.inspect(native, [], true)).account).toBeNull();
    expect(inspectAccount).toHaveBeenCalledTimes(2);
    expect(inspectAccount).toHaveBeenLastCalledWith({ refresh: true });
    expect((await cache.inspect(native, [])).account).toBeNull();

    now = 15_001;
    expect((await cache.inspect(native, [])).account).toEqual(snapshot);
    expect(inspectAccount).toHaveBeenCalledTimes(3);
    expect(inspectAccount).toHaveBeenLastCalledWith();
  });

  it.each(["old-first", "new-first"])(
    "refreshes independently of an older flight without caching its late result (%s)",
    async (order) => {
      const oldRead = Promise.withResolvers<HarnessAccountSnapshot | null>();
      const freshRead = Promise.withResolvers<HarnessAccountSnapshot | null>();
      const freshSnapshot: HarnessAccountSnapshot = {
        ...snapshot,
        credits: { usedPercent: 51, periodType: "five_hour" },
      };
      const inspectAccount = vi
        .fn<() => Promise<HarnessAccountSnapshot | null>>()
        .mockReturnValueOnce(oldRead.promise)
        .mockReturnValueOnce(freshRead.promise);
      const native = Object.assign(adapter("pi"), { inspectAccount });
      const cache = new HarnessAccountInspectionCache();

      const old = cache.inspect(native, []);
      expect(cache.inspect(native, [])).toBe(old);
      await vi.waitFor(() => expect(inspectAccount).toHaveBeenCalledOnce());

      const fresh = cache.inspect(native, [], true);
      expect(fresh).not.toBe(old);
      expect(cache.inspect(native, [])).toBe(fresh);
      await vi.waitFor(() => expect(inspectAccount).toHaveBeenCalledTimes(2));

      if (order === "old-first") {
        oldRead.resolve(snapshot);
        expect((await old).account).toEqual(snapshot);
        expect(cache.inspect(native, [])).toBe(fresh);
      }
      freshRead.resolve(freshSnapshot);
      expect((await fresh).account).toEqual(freshSnapshot);
      if (order === "new-first") {
        oldRead.resolve(snapshot);
        expect((await old).account).toEqual(snapshot);
      }
      expect((await cache.inspect(native, [])).account).toEqual(freshSnapshot);
      expect(inspectAccount).toHaveBeenCalledTimes(2);
    },
  );

  it("does not reuse the previous account when native authentication stops returning quota", async () => {
    const inspectAccount = vi
      .fn<() => Promise<HarnessAccountSnapshot | null>>()
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(null);
    const native = Object.assign(adapter("sample-agent"), { inspectAccount });
    expect((await inspectHarnessAccounts([native], [])).accounts).toHaveLength(1);
    expect(await inspectHarnessAccounts([native], [])).toEqual({ accounts: [] });
  });

  it("carries a cached fallback through inspection without changing legacy list rows", async () => {
    const cached = { ...snapshot, freshness: "cached" as const, billingSourceId: "provider:A" };
    const native = Object.assign(adapter("workbuddy"), { inspectAccounts: async () => [cached] });
    const result = await inspectHarnessAccount(native, [], 12_000, { refresh: true });
    expect(result.account).toEqual(cached);
    const group = { ...result, accounts: [cached, { ...cached, billingSourceId: "provider:B" }] };
    const legacy = projectAccountInspection(group);
    expect(legacy.account).toEqual(snapshot);
    expect(legacy.accounts).toEqual([snapshot, snapshot]);
    expect(projectAccountInspection(group, true).accounts?.[0]).toEqual(cached);
    expect(listedHarnessAccounts(result)).toEqual([
      { ...snapshot, harnessId: "workbuddy", harnessName: "workbuddy" },
    ]);
  });

  it("isolates source reads from aggregate snapshots, including invalidation during a read", async () => {
    const cache = new HarnessAccountInspectionCache();
    const a = { ...snapshot, billingSourceId: "provider:A" };
    const b = { ...snapshot, billingSourceId: "provider:B" };
    const newer = { ...a, plan: "new" };
    const held = Promise.withResolvers<HarnessAccountSnapshot[]>();
    const inspectAccounts = vi.fn(async (): Promise<HarnessAccountSnapshot[]> => [a, b]);
    const native = Object.assign(adapter("pi"), { inspectAccounts });
    const target = { billingSourceId: a.billingSourceId };
    await cache.inspect(native, []);
    inspectAccounts.mockResolvedValueOnce([newer]);
    expect((await cache.inspect(native, [], true, target)).account).toEqual(newer);
    expect(inspectAccounts).toHaveBeenLastCalledWith({ refresh: true, ...target });
    expect((await cache.inspect(native, [])).accounts).toEqual([newer, b]);
    inspectAccounts.mockReturnValueOnce(held.promise);
    const pending = cache.inspect(native, [], true, target);
    cache.invalidate(native.harnessId);
    await cache.inspect(native, [], true);
    held.resolve([newer]);
    await pending;
    expect((await cache.inspect(native, [])).accounts).toEqual([a, b]);
  });

  it("keeps every Billing Source reported by one Harness", async () => {
    const wallet = {
      label: "qingge",
      balance: { amount: 3, currency: "USD", label: "钱包余额" },
    };
    const other = {
      label: "qingge-2",
      balance: { amount: 1, currency: "USD", label: "钱包余额" },
    };
    const inspectAccounts = vi.fn(async () => [
      wallet,
      other,
      { ...wallet, token: "must not escape" },
    ]);
    const ready = Object.assign(adapter("pi"), { inspectAccounts });
    const inspected = await inspectHarnessAccount(ready, []);
    expect(inspectAccounts).toHaveBeenLastCalledWith();
    await inspectHarnessAccount(ready, [], 12_000, { refresh: true });
    expect(inspectAccounts).toHaveBeenLastCalledWith({ refresh: true });
    expect(inspected).toEqual({
      harnessId: "pi",
      harnessName: "pi",
      account: wallet,
      accounts: [wallet, other],
    });
    await expect(inspectHarnessAccounts([ready], [])).resolves.toEqual({
      accounts: [
        { ...wallet, harnessId: "pi", harnessName: "pi" },
        { ...other, harnessId: "pi", harnessName: "pi" },
      ],
    });
  });

  it("prefers multi-source inspection and caps the valid snapshots at eight", async () => {
    const inspectAccount = vi.fn(async () => snapshot);
    const wallets = Array.from({ length: 10 }, (_, index) => ({
      label: `wallet-${index}`,
      balance: { amount: index, currency: "USD" },
    }));
    const ready = Object.assign(adapter("pi"), {
      inspectAccount,
      inspectAccounts: async () => [{ ...wallets[0], token: "private" }, ...wallets],
    });
    const inspected = await inspectHarnessAccount(ready, []);
    expect(inspected.account).toEqual(wallets[0]);
    expect(inspected.accounts).toEqual(wallets.slice(0, 8));
    expect(inspectAccount).not.toHaveBeenCalled();
    expect(listHarnessAccountSources([ready], []).sources).toHaveLength(1);
  });

  it("bounds unresponsive plugins and rejects malformed or secret-bearing snapshots", async () => {
    const hung = Object.assign(adapter("hung-agent"), {
      inspectAccount: () => new Promise<null>(() => undefined),
    });
    const malformed = Object.assign(adapter("bad-agent"), {
      inspectAccount: async () => ({ ...snapshot, token: "must not escape" }),
    });
    expect(await inspectHarnessAccounts([hung, malformed], [], 5)).toEqual({ accounts: [] });
  });
});

describe("Harness Account cache invalidation and change notification", () => {
  const next: HarnessAccountSnapshot = {
    ...snapshot,
    credits: { usedPercent: 51, periodType: "five_hour" },
  };
  const staleSnapshot: HarnessAccountSnapshot = {
    ...snapshot,
    credits: { usedPercent: 90, periodType: "five_hour" },
  };

  it.each(["one Harness", "every Harness"] as const)(
    "starts a fresh read-only flight after invalidate() of %s; a stale flight settling first changes nothing",
    async (scope) => {
      const oldRead = Promise.withResolvers<HarnessAccountSnapshot | null>();
      const newRead = Promise.withResolvers<HarnessAccountSnapshot | null>();
      const inspectAccount = vi
        .fn<() => Promise<HarnessAccountSnapshot | null>>()
        .mockReturnValueOnce(oldRead.promise)
        .mockReturnValueOnce(newRead.promise);
      const native = Object.assign(adapter("pi"), { inspectAccount });
      const cache = new HarnessAccountInspectionCache();

      const stale = cache.inspect(native, []);
      await vi.waitFor(() => expect(inspectAccount).toHaveBeenCalledOnce());
      if (scope === "one Harness") cache.invalidate(native.harnessId);
      else cache.invalidate();
      const fresh = cache.inspect(native, []);
      expect(fresh).not.toBe(stale);
      await vi.waitFor(() => expect(inspectAccount).toHaveBeenCalledTimes(2));
      expect(inspectAccount).toHaveBeenLastCalledWith();

      // The dropped flight still answers its caller, but stores nothing and keeps the new flight.
      oldRead.resolve(snapshot);
      expect((await stale).account).toEqual(snapshot);
      expect(cache.inspect(native, [])).toBe(fresh);
      newRead.resolve(next);
      expect((await fresh).account).toEqual(next);
      expect((await cache.inspect(native, [])).account).toEqual(next);
      expect(inspectAccount).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps the newer snapshot when a flight dropped by invalidate() settles after it", async () => {
    const oldRead = Promise.withResolvers<HarnessAccountSnapshot | null>();
    const newRead = Promise.withResolvers<HarnessAccountSnapshot | null>();
    const inspectAccount = vi
      .fn<() => Promise<HarnessAccountSnapshot | null>>()
      .mockReturnValueOnce(oldRead.promise)
      .mockReturnValueOnce(newRead.promise);
    const native = Object.assign(adapter("pi"), { inspectAccount });
    const cache = new HarnessAccountInspectionCache();

    const stale = cache.inspect(native, []);
    await vi.waitFor(() => expect(inspectAccount).toHaveBeenCalledOnce());
    cache.invalidate(native.harnessId);
    const fresh = cache.inspect(native, []);
    newRead.resolve(next);
    expect((await fresh).account).toEqual(next);
    oldRead.resolve(snapshot);
    expect((await stale).account).toEqual(snapshot);
    expect((await cache.inspect(native, [])).account).toEqual(next);
    expect(inspectAccount).toHaveBeenCalledTimes(2);
  });

  it("keeps a credential-disabled null out of the default cache bucket", async () => {
    const inspectAccount = vi.fn(async (input?: { allowCredentialRefresh?: boolean }) =>
      input?.allowCredentialRefresh === false ? null : snapshot,
    );
    const native = Object.assign(adapter("kimi-code"), { inspectAccount });
    const cache = new HarnessAccountInspectionCache();

    expect(
      (await cache.inspect(native, [], false, { allowCredentialRefresh: false })).account,
    ).toBeNull();
    expect(
      (await cache.inspect(native, [], false, { allowCredentialRefresh: false })).account,
    ).toBeNull();
    expect(inspectAccount).toHaveBeenCalledOnce();
    expect(inspectAccount).toHaveBeenLastCalledWith({ allowCredentialRefresh: false });
    expect((await cache.inspect(native, [])).account).toEqual(snapshot);
    expect(inspectAccount).toHaveBeenCalledTimes(2);
    expect(inspectAccount).toHaveBeenLastCalledWith();
  });

  it("keeps a forced maintenance null out of the default cache bucket", async () => {
    const listener = vi.fn();
    const inspectAccount = vi.fn(async (input?: { allowCredentialRefresh?: boolean }) =>
      input?.allowCredentialRefresh === false ? null : snapshot,
    );
    const native = Object.assign(adapter("kimi-code"), { inspectAccount });
    const cache = new HarnessAccountInspectionCache();
    cache.subscribe(listener);

    // The maintenance CLI found no quota: an expired token it may not refresh answers 401.
    expect(
      (await cache.inspect(native, [], true, { allowCredentialRefresh: false })).account,
    ).toBeNull();
    expect(listener).toHaveBeenCalledOnce();

    // The settings page still probes for itself instead of inheriting that null.
    expect((await cache.inspect(native, [])).account).toEqual(snapshot);
    expect(inspectAccount).toHaveBeenCalledTimes(2);
  });

  it.each(["one Harness", "every Harness"] as const)(
    "starts a fresh read-only flight after invalidate() of %s",
    async (scope) => {
      let answer: HarnessAccountSnapshot | null = null;
      const inspectAccount = vi.fn(async (): Promise<HarnessAccountSnapshot | null> => answer);
      const native = Object.assign(adapter("kimi-code"), { inspectAccount });
      const cache = new HarnessAccountInspectionCache();

      await cache.inspect(native, [], false, { allowCredentialRefresh: false });
      answer = snapshot;
      // The read-only null is a valid cached answer until something drops it.
      expect(
        (await cache.inspect(native, [], false, { allowCredentialRefresh: false })).account,
      ).toBeNull();

      if (scope === "one Harness") cache.invalidate(native.harnessId);
      else cache.invalidate();
      expect(
        (await cache.inspect(native, [], false, { allowCredentialRefresh: false })).account,
      ).toEqual(snapshot);
      expect(inspectAccount).toHaveBeenCalledTimes(2);
    },
  );

  it("publishes a credential-enabled forced snapshot to the read-only bucket without an older flight overwriting it", async () => {
    const oldRead = Promise.withResolvers<HarnessAccountSnapshot | null>();
    const inspectAccount = vi.fn(async (input?: { allowCredentialRefresh?: boolean }) => {
      if (input?.allowCredentialRefresh === false) return oldRead.promise;
      return snapshot;
    });
    const native = Object.assign(adapter("kimi-code"), { inspectAccount });
    const cache = new HarnessAccountInspectionCache();

    const old = cache.inspect(native, [], false, { allowCredentialRefresh: false });
    await vi.waitFor(() => expect(inspectAccount).toHaveBeenCalledOnce());
    await expect(cache.inspect(native, [], true)).resolves.toMatchObject({ account: snapshot });

    oldRead.resolve(null);
    expect((await old).account).toBeNull();
    expect(
      (await cache.inspect(native, [], false, { allowCredentialRefresh: false })).account,
    ).toEqual(snapshot);
    expect(inspectAccount).toHaveBeenCalledTimes(2);
  });

  it("notifies once per forced refresh only: never for a cache fill, a cache hit, or the re-read a notification triggers", async () => {
    let version = 0;
    const native = Object.assign(adapter("pi"), {
      inspectAccount: vi.fn(async (): Promise<HarnessAccountSnapshot | null> => ({
        ...snapshot,
        credits: { usedPercent: ++version, periodType: "five_hour" },
      })),
    });
    const cache = new HarnessAccountInspectionCache();
    const listener = vi.fn();
    const unsubscribe = cache.subscribe(listener);

    expect((await cache.inspect(native, [])).account?.credits?.usedPercent).toBe(1);
    expect((await cache.inspect(native, [])).account?.credits?.usedPercent).toBe(1);
    expect(listener).not.toHaveBeenCalled();

    const forced = await cache.inspect(native, [], true);
    expect(forced.account?.credits?.usedPercent).toBe(2);
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenLastCalledWith(native.harnessId, forced);

    expect((await cache.inspect(native, [])).account?.credits?.usedPercent).toBe(2);
    expect(listener).toHaveBeenCalledOnce();

    unsubscribe();
    await cache.inspect(native, [], true);
    expect(listener).toHaveBeenCalledOnce();
  });

  it("does not notify when a forced flight dropped by invalidate() settles late", async () => {
    const droppedRead = Promise.withResolvers<HarnessAccountSnapshot | null>();
    const liveRead = Promise.withResolvers<HarnessAccountSnapshot | null>();
    const inspectAccount = vi
      .fn<() => Promise<HarnessAccountSnapshot | null>>()
      .mockReturnValueOnce(droppedRead.promise)
      .mockReturnValueOnce(liveRead.promise);
    const native = Object.assign(adapter("pi"), { inspectAccount });
    const cache = new HarnessAccountInspectionCache();
    const listener = vi.fn();
    cache.subscribe(listener);

    const dropped = cache.inspect(native, [], true);
    await vi.waitFor(() => expect(inspectAccount).toHaveBeenCalledOnce());
    cache.invalidate(native.harnessId);
    const live = cache.inspect(native, [], true);
    liveRead.resolve(snapshot);
    expect((await live).account).toEqual(snapshot);
    droppedRead.resolve(staleSnapshot);
    expect((await dropped).account).toEqual(staleSnapshot);
    expect(listener).toHaveBeenCalledOnce();
    expect((await cache.inspect(native, [])).account).toEqual(snapshot);
  });

  it("keeps notifying the remaining subscribers when one throws, without failing the refresh", async () => {
    const native = Object.assign(adapter("pi"), { inspectAccount: vi.fn(async () => snapshot) });
    const cache = new HarnessAccountInspectionCache();
    cache.subscribe(() => {
      throw new Error("listener failed");
    });
    const healthy = vi.fn();
    cache.subscribe(healthy);
    cache.subscribe(() => {
      throw new Error("another listener failed");
    });
    const last = vi.fn();
    cache.subscribe(last);

    await expect(cache.inspect(native, [], true)).resolves.toMatchObject({ account: snapshot });
    expect(healthy).toHaveBeenCalledOnce();
    expect(last).toHaveBeenCalledOnce();
  });

  it("reuses a fresh credential-enabled cached snapshot for read-only callers while explicit refresh probes again", async () => {
    let now = 1_000;
    const inspectAccount = vi
      .fn<() => Promise<HarnessAccountSnapshot | null>>()
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(next);
    const native = Object.assign(adapter("pi"), { inspectAccount });
    const cache = new HarnessAccountInspectionCache(15_000, () => now);

    expect((await cache.inspect(native, [])).account).toEqual(snapshot);
    expect(inspectAccount).toHaveBeenCalledTimes(1);

    // Within TTL, a read-only caller reuses the fresh credential-enabled snapshot without probing again.
    now += 2_000;
    expect(
      (await cache.inspect(native, [], false, { allowCredentialRefresh: false })).account,
    ).toEqual(snapshot);
    expect(inspectAccount).toHaveBeenCalledTimes(1);

    // Explicit refresh still bypasses cache and probes the adapter.
    expect((await cache.inspect(native, [], true)).account).toEqual(next);
    expect(inspectAccount).toHaveBeenCalledTimes(2);
  });
});
