import { describe, expect, it, vi } from "vitest";
import type { HarnessAdapter } from "@codexhost/harness-adapter";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { harnessIdSchema, type HarnessAccountSnapshot } from "@codexhost/shared-contracts";
import { DelegationControlError } from "../src/delegation-types.js";
import {
  listHarnessAccounts,
  recycleSessions,
  type HarnessMaintenanceHost,
} from "../src/session-recycle.js";

const snapshot: HarnessAccountSnapshot = {
  email: "person@example.com",
  plan: "max",
  credits: { usedPercent: 25, periodType: "five_hour" },
};
const adapter = (id: string) => new FakeHarnessAdapter(harnessIdSchema.parse(id));
const telemetry = (id: string) =>
  Object.assign(adapter(id), { inspectAccount: vi.fn(async () => snapshot) });
const entries = (prefix: string, harnessId: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({ threadId: `${prefix}-${index}`, harnessId }));
const skippedEntries = (prefix: string, harnessId: string, count: number) =>
  entries(prefix, harnessId, count).map((entry) => ({ ...entry, reason: "operation" as const }));

/** Records the order the recycle visits the live owners, as the Host supplies them. */
function maintenanceHost(adapters: HarnessAdapter[]) {
  const calls: string[] = [];
  const host: HarnessMaintenanceHost = {
    externalAdapters: () =>
      new Map<string, HarnessAdapter>(adapters.map((item) => [item.harnessId, item])),
    discardPrewarms: vi.fn(async (harnessId: string) => {
      calls.push(`discard:${harnessId}`);
      return { discarded: [], skipped: [] };
    }),
    releaseIdle: vi.fn(async (harnessId: string) => {
      calls.push(`release:${harnessId}`);
      return { released: [], skipped: [] };
    }),
    invalidateAccounts: vi.fn(),
    inspectAccount: vi.fn(async (item: HarnessAdapter) => ({
      harnessId: item.harnessId,
      harnessName: item.harnessId,
      account: snapshot,
    })),
  };
  return { host, calls };
}

describe("explicit session recycle", () => {
  it("discards prewarms before releasing idle Sessions of each Harness and aggregates the counts", async () => {
    const pi = adapter("pi");
    const antigravity = adapter("antigravity");
    const f = maintenanceHost([pi, antigravity]);
    vi.mocked(f.host.discardPrewarms).mockImplementation(async (harnessId) => {
      f.calls.push(`discard:${harnessId}`);
      return {
        discarded: entries("discarded", harnessId, 1),
        skipped: entries("prewarm-skipped", harnessId, 2),
      };
    });
    vi.mocked(f.host.releaseIdle).mockImplementation(async (harnessId) => {
      f.calls.push(`release:${harnessId}`);
      return {
        released: entries("released", harnessId, 3),
        skipped: skippedEntries("skipped", harnessId, 4),
      };
    });

    expect(await recycleSessions(f.host, {})).toEqual({
      released: [...entries("released", "pi", 3), ...entries("released", "antigravity", 3)],
      skipped: [
        ...skippedEntries("skipped", "pi", 4),
        ...skippedEntries("skipped", "antigravity", 4),
      ],
      prewarmsDiscarded: entries("discarded", "pi", 1).concat(
        entries("discarded", "antigravity", 1),
      ),
      prewarmsSkipped: [
        ...entries("prewarm-skipped", "pi", 2),
        ...entries("prewarm-skipped", "antigravity", 2),
      ],
      harnesses: [
        {
          harnessId: "pi",
          status: "recycled",
          releasedCount: 3,
          skippedCount: 4,
          prewarmsDiscardedCount: 1,
          prewarmsSkippedCount: 2,
        },
        {
          harnessId: "antigravity",
          status: "recycled",
          releasedCount: 3,
          skippedCount: 4,
          prewarmsDiscardedCount: 1,
          prewarmsSkippedCount: 2,
        },
      ],
    });
    expect(f.calls).toEqual([
      "discard:pi",
      "release:pi",
      "discard:antigravity",
      "release:antigravity",
    ]);
  });

  it("targets one Harness only", async () => {
    const f = maintenanceHost([adapter("pi"), adapter("antigravity")]);
    expect(
      await recycleSessions(f.host, { harnessId: harnessIdSchema.parse("antigravity") }),
    ).toMatchObject({
      harnesses: [{ harnessId: "antigravity", status: "recycled" }],
    });
    expect(f.calls).toEqual(["discard:antigravity", "release:antigravity"]);
  });

  it("is an empty success without any external Adapter, even with an account refresh", async () => {
    const f = maintenanceHost([]);
    expect(await recycleSessions(f.host, { refreshAccount: true })).toEqual({
      released: [],
      skipped: [],
      prewarmsDiscarded: [],
      prewarmsSkipped: [],
      harnesses: [],
      accounts: [],
    });
    expect(await listHarnessAccounts(f.host, {})).toEqual({ accounts: [] });
    expect(f.host.invalidateAccounts).not.toHaveBeenCalled();
    expect(f.host.inspectAccount).not.toHaveBeenCalled();
  });

  it("reports an unknown Harness and never recycles or probes the official codex backend", async () => {
    const f = maintenanceHost([telemetry("pi")]);
    const unknown = harnessIdSchema.parse("unknown");
    const codex = harnessIdSchema.parse("codex");
    await expect(recycleSessions(f.host, { harnessId: unknown })).rejects.toMatchObject({
      name: "DelegationControlError",
      code: "HARNESS_NOT_FOUND",
    });
    await expect(listHarnessAccounts(f.host, { harnessId: unknown })).rejects.toBeInstanceOf(
      DelegationControlError,
    );

    expect(await recycleSessions(f.host, { harnessId: codex, refreshAccount: true })).toEqual({
      released: [],
      skipped: [],
      prewarmsDiscarded: [],
      prewarmsSkipped: [],
      harnesses: [{ harnessId: "codex", status: "skipped", reason: "unsupported" }],
    });
    expect(await listHarnessAccounts(f.host, { harnessId: codex, refresh: true })).toEqual({
      accounts: [],
    });
    expect(f.calls).toEqual([]);
    expect(f.host.invalidateAccounts).not.toHaveBeenCalled();
    expect(f.host.inspectAccount).not.toHaveBeenCalled();
  });

  it("recycles every Harness but refreshes only those with native account telemetry", async () => {
    const plain = adapter("pi");
    const withTelemetry = telemetry("antigravity");
    const f = maintenanceHost([plain, withTelemetry]);

    expect(await recycleSessions(f.host, { refreshAccount: true })).toMatchObject({
      harnesses: [
        { harnessId: "pi", status: "recycled" },
        { harnessId: "antigravity", status: "recycled" },
      ],
      accounts: [{ harnessId: "antigravity", account: snapshot }],
    });
    expect(f.calls).toEqual([
      "discard:pi",
      "release:pi",
      "discard:antigravity",
      "release:antigravity",
    ]);
    expect(f.host.invalidateAccounts).toHaveBeenCalledOnce();
    expect(f.host.invalidateAccounts).toHaveBeenCalledWith(undefined);
    expect(f.host.inspectAccount).toHaveBeenCalledOnce();
    expect(f.host.inspectAccount).toHaveBeenCalledWith(withTelemetry, true);
  });

  it("reports no accounts and leaves every account owner untouched without telemetry", async () => {
    const f = maintenanceHost([adapter("pi")]);
    expect(await recycleSessions(f.host, { refreshAccount: true })).toMatchObject({
      accounts: [],
    });
    expect(f.host.invalidateAccounts).not.toHaveBeenCalled();
    expect(f.host.inspectAccount).not.toHaveBeenCalled();
  });

  it("keeps recycling the other Harnesses when one scan throws", async () => {
    const f = maintenanceHost([adapter("pi"), adapter("kimi-code"), adapter("antigravity")]);
    vi.mocked(f.host.discardPrewarms).mockImplementation(async (harnessId) => {
      f.calls.push(`discard:${harnessId}`);
      if (harnessId === "kimi-code") throw new Error("prewarm close was not confirmed");
      return { discarded: [], skipped: [] };
    });
    expect(await recycleSessions(f.host, {})).toMatchObject({
      harnesses: [
        { harnessId: "pi", status: "recycled" },
        { harnessId: "kimi-code", status: "failed", reason: "prewarm close was not confirmed" },
        { harnessId: "antigravity", status: "recycled" },
      ],
    });
    expect(f.calls).toEqual([
      "discard:pi",
      "release:pi",
      "discard:kimi-code",
      "discard:antigravity",
      "release:antigravity",
    ]);
  });

  it("reads accounts through the cache owner and invalidates before a forced refresh", async () => {
    const ready = telemetry("pi");
    const f = maintenanceHost([ready, adapter("legacy")]);
    expect(await listHarnessAccounts(f.host, {})).toEqual({
      accounts: [{ harnessId: "pi", harnessName: "pi", account: snapshot }],
    });
    expect(f.host.inspectAccount).toHaveBeenLastCalledWith(ready, false);
    expect(f.host.invalidateAccounts).not.toHaveBeenCalled();

    expect(await listHarnessAccounts(f.host, { harnessId: "pi", refresh: true })).toEqual({
      accounts: [{ harnessId: "pi", harnessName: "pi", account: snapshot }],
    });
    expect(f.host.invalidateAccounts).toHaveBeenCalledOnce();
    expect(f.host.invalidateAccounts).toHaveBeenCalledWith("pi");
    expect(f.host.inspectAccount).toHaveBeenLastCalledWith(ready, true);
  });
});
