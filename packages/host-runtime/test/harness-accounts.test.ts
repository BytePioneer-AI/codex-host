import { describe, expect, it, vi } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { harnessIdSchema, type HarnessAccountSnapshot } from "@codexhost/shared-contracts";
import {
  HarnessAccountInspectionCache,
  inspectHarnessAccount,
  inspectHarnessAccounts,
  listHarnessAccountSources,
} from "../src/harness-accounts.js";

const snapshot: HarnessAccountSnapshot = {
  email: "person@example.com",
  plan: "max",
  credits: { usedPercent: 25, periodType: "five_hour" },
};
const adapter = (id: string) => new FakeHarnessAdapter(harnessIdSchema.parse(id));

describe("read-only Harness accounts", () => {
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
