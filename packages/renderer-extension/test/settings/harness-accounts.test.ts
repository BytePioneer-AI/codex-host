import { describe, expect, it, vi } from "vitest";
import {
  createRowQuotaRefresh,
  currentQuotaTarget,
} from "../../src/settings/accounts-quota-refresh.js";
import { harnessAuthEnglish } from "../../src/settings/harness-auth-messages.js";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import {
  createHarnessAccounts,
  type RendererHarnessAccountClient,
} from "../../src/settings/harness-accounts.js";

/** One request the page sent to the Host, as the Host client received it. */
type Request = { method: "sources" | "inspect" | "list"; params: Record<string, unknown> };
type Responder = (request: Request) => unknown;
type HarnessAccounts = ReturnType<typeof createHarnessAccounts>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

/** A macrotask boundary: every microtask of a refresh has run once it resolves. */
const settle = () => new Promise<void>((done) => setTimeout(done, 0));

const harnesses = [
  { harnessId: "sample-agent", harnessName: "Sample Agent" },
  { harnessId: "pi", harnessName: "Pi" },
];

/** A Host answer whose Account rows carry `mark`, so one read can be told from another. */
function answer(request: Request, mark: string): unknown {
  const credits = { usedPercent: 25, periodType: "weekly" };
  switch (request.method) {
    case "sources":
      return { sources: harnesses };
    case "inspect":
      // A single-Account Harness: the Host reports only `account` and omits `accounts`.
      return {
        harnessId: request.params.harnessId,
        harnessName: "Any",
        account: { label: mark, credits },
      };
    case "list":
      return { accounts: harnesses.map((source) => ({ ...source, label: mark, credits })) };
  }
}

/** The same read when the user forces it: every Account probe carries `refresh: true`. */
function forced(read: Request[]): Request[] {
  return read.map((request) =>
    request.method === "sources"
      ? request
      : { method: request.method, params: { ...request.params, refresh: true } },
  );
}

/** The same read when it is a silent notification re-read: no credential refresh. */
function silent(read: Request[]): Request[] {
  return read.map((request) =>
    request.method === "sources"
      ? request
      : {
          method: request.method,
          params: { ...request.params, allowCredentialRefresh: false },
        },
  );
}

const reads: Record<"progressive" | "aggregate", Request[]> = {
  progressive: [
    { method: "sources", params: {} },
    { method: "inspect", params: { harnessId: "sample-agent" } },
    { method: "inspect", params: { harnessId: "pi" } },
  ],
  aggregate: [{ method: "list", params: {} }],
};
const failedReads: Record<"progressive" | "aggregate", Request[]> = {
  progressive: [reads.progressive[0], { method: "list", params: {} }],
  aggregate: reads.aggregate,
};

/**
 * The Host client boundary. Every request is recorded and answered by the responder chain;
 * `hold` parks the next request of one method so that the test can answer it late.
 */
function fakeHost(progressive: boolean) {
  const requests: Request[] = [];
  let defaults: Responder = (request) => answer(request, "cached");
  let chain: Responder = (request) => defaults(request);
  const send = <T>(method: Request["method"], params: Record<string, unknown>): Promise<T> => {
    const request = { method, params };
    requests.push(request);
    return Promise.resolve(chain(request)) as Promise<T>;
  };
  const client: RendererHarnessAccountClient = progressive
    ? {
        listHarnessAccountSources: () => send("sources", {}),
        inspectHarnessAccount: (input) => send("inspect", { ...input }),
        listHarnessAccounts: (input) => send("list", { ...input }),
      }
    : { listHarnessAccounts: (input) => send("list", { ...input }) };
  const hold = (method: Request["method"]) => {
    const held = { request: undefined as Request | undefined, reply: deferred<unknown>() };
    const inner = chain;
    chain = (request) => {
      if (request.method !== method || held.request) return inner(request);
      held.request = request;
      return held.reply.promise;
    };
    return held;
  };
  return {
    client,
    requests,
    hold,
    release(held: ReturnType<typeof hold>, mark: string) {
      if (!held.request) throw new Error("Expected a held Host request");
      held.reply.resolve(answer(held.request, mark));
    },
    reply(next: Responder) {
      defaults = next;
    },
  };
}

const rows = (accounts: HarnessAccounts) =>
  accounts.accounts.map((account) => `${account.harnessId}:${account.label}`);

function mount(
  host: ReturnType<typeof fakeHost>,
  initial?: Parameters<typeof createHarnessAccounts>[3],
) {
  const controller = new AbortController();
  const changed = vi.fn();
  const accounts = createHarnessAccounts(controller.signal, () => host.client, changed, initial);
  return { accounts, controller, changed };
}

describe("Harness Account auth change refresh", () => {
  it.each([true, false])(
    "keeps the last reading on manual failure without a list fallback (progressive: %s)",
    async (progressive) => {
      const host = fakeHost(progressive);
      const { accounts } = mount(host);
      await accounts.refresh();
      const before = rows(accounts);
      host.requests.length = 0;
      const id = harnessIdSchema.parse("pi");
      host.reply(() => ({ harnessId: id, harnessName: "Pi", account: null }));
      expect(await accounts.refreshHarness(id, true, { email: "user@example.test" })).toBe(false);
      expect(rows(accounts)).toEqual(before);
      expect(host.requests).toEqual(
        progressive ? [{ method: "inspect", params: { harnessId: "pi", refresh: true } }] : [],
      );
      // The Host publishes even a failed forced inspection. Replaying its notification must
      // leave the previous reading in place if the identity hasn't changed.
      if (progressive) {
        await accounts.refreshHarness(id);
        expect(rows(accounts)).toEqual(before);
      }
    },
  );

  it("keeps the manual request when automatic probing resumes during a row refresh", async () => {
    const host = fakeHost(true);
    const { accounts } = mount(host);
    const harnessId = harnessIdSchema.parse("pi");
    const billingSourceId = "provider:A";
    const held = host.hold("inspect");
    const manual = accounts.refreshHarness(harnessId, true, { email: undefined, billingSourceId });
    const resume = accounts.refreshHarness(harnessId, true);
    held.reply.resolve({
      harnessId,
      harnessName: "Pi",
      account: {
        label: "A",
        billingSourceId,
        balance: { amount: 10, currency: "USD" },
      },
    });
    await resume;
    expect(await manual).toBe(true);
    expect(rows(accounts)).toEqual(["pi:A"]);
    expect(host.requests).toEqual([
      { method: "inspect", params: { harnessId, refresh: true, billingSourceId } },
    ]);
    // Once the manual request settles, resuming may refresh normally.
    expect(await accounts.refreshHarness(harnessId, true)).toBe(true);
    expect(rows(accounts)).toEqual(["pi:cached"]);
  });

  it("requires a source ID for ZCode and preserves the order of same-label plans", async () => {
    const harnessId = harnessIdSchema.parse("zcode");
    const telemetry = {
      harnessId,
      harnessName: "ZCode",
      label: "Z.AI",
      credits: { usedPercent: 12, periodType: "weekly" as const },
    };
    const row = {
      key: "zcode:0",
      harnessId,
      harnessName: "ZCode",
      telemetry,
      displayName: "Z.AI",
      plan: "pro",
      provider: null,
      isCurrent: false,
      cachedQuotaSummary: null,
      importLookupLabel: "Z.AI",
    };
    expect(currentQuotaTarget(row, 1)).toBeUndefined();
    const billingSourceId = "individual-coding-plan";
    const coding = { ...telemetry, billingSourceId };
    const target = currentQuotaTarget({ ...row, telemetry: coding }, 2);
    expect(target).toMatchObject({ billingSourceId });
    const host = fakeHost(true);
    const start = { ...telemetry, billingSourceId: "start-plan" };
    const { accounts } = mount(host, { accounts: [coding, start] });
    const fresh = { ...coding, credits: { ...coding.credits, usedPercent: 30 } };
    host.reply(() => ({
      harnessId,
      harnessName: "ZCode",
      account: { billingSourceId, label: fresh.label, credits: fresh.credits },
    }));
    expect(await accounts.refreshHarness(harnessId, true, target)).toBe(true);
    expect(accounts.accounts).toEqual([fresh, start]);
  });

  it("targets a billing source and keeps sibling rows intact", async () => {
    const host = fakeHost(true);
    const harnessId = harnessIdSchema.parse("pi");
    const wallet = (label: string, amount: number) => ({
      label,
      billingSourceId: `provider:${label}`,
      balance: { amount, currency: "USD" },
    });
    const { accounts } = mount(host, {
      accounts: ["A", "B"].map((label) => ({ ...wallet(label, 12), harnessId, harnessName: "Pi" })),
    });
    host.reply(() => ({ harnessId, harnessName: "Pi", account: wallet("A", 20) }));
    expect(
      await accounts.refreshHarness(harnessId, true, {
        email: undefined,
        billingSourceId: "provider:A",
      }),
    ).toBe(true);
    expect(host.requests).toEqual([
      { method: "inspect", params: { harnessId, refresh: true, billingSourceId: "provider:A" } },
    ]);
    expect(accounts.accounts.map((row) => row.balance?.amount)).toEqual([20, 12]);
    host.reply(() => ({ harnessId, harnessName: "Pi", account: wallet("B", 90) }));
    expect(
      await accounts.refreshHarness(harnessId, true, {
        email: undefined,
        billingSourceId: "provider:A",
      }),
    ).toBe(false);
    expect(accounts.accounts.map((row) => row.balance?.amount)).toEqual([20, 12]);
  });

  it("distinguishes a cached fallback from a fresh reading of the same balance", async () => {
    const host = fakeHost(true);
    const { accounts } = mount(host);
    const target = { email: undefined };
    const harnessId = harnessIdSchema.parse("workbuddy");
    const account = { label: "WorkBuddy", balance: { amount: 42, currency: "credits" } };
    const live = { harnessId, harnessName: "WorkBuddy", account };
    host.reply(() => live);
    expect(await accounts.refreshHarness(harnessId, true, target)).toBe(true);
    host.reply(() => ({ ...live, account: { ...account, freshness: "cached" } }));
    expect(await accounts.refreshHarness(harnessId, true, target)).toBe(false);
    expect(accounts.accounts).toEqual([{ ...account, harnessId, harnessName: "WorkBuddy" }]);
    host.reply(() => live);
    expect(await accounts.refreshHarness(harnessId, true, target)).toBe(true);
  });

  it("coalesces a change during a row read and re-reads only the changed Harness after the old reply", async () => {
    const host = fakeHost(true);
    const { accounts, controller } = mount(host);
    const id = harnessIdSchema.parse("pi");
    const pending = host.hold("inspect");
    const row = createRowQuotaRefresh(
      controller.signal,
      () => {},
      harnessAuthEnglish,
      (changed) => accounts.refreshHarness(changed, false),
    );
    const flight = row
      .control(id, "a", false, async () => {
        await accounts.refreshHarness(id, true, { email: undefined });
      })
      .run();
    expect(row.deferChange(id)).toBe(true);
    expect(row.deferChange(id)).toBe(true);
    host.reply((request) => answer(request, "new"));
    host.release(pending, "old");
    await flight;
    expect(rows(accounts)).toEqual(["pi:new"]);
    expect(host.requests).toEqual([
      { method: "inspect", params: { harnessId: "pi", refresh: true } },
      { method: "inspect", params: { harnessId: "pi", allowCredentialRefresh: false } },
    ]);
    expect(row.deferChange(id)).toBe(false);
  });

  it.each(["refresh", "resync"] as const)(
    "replaces a paused account when the %s auth reply arrives after the quota pass",
    async (mode) => {
      const host = fakeHost(true);
      const harnessId = harnessIdSchema.parse("qwen-code");
      const source = { harnessId, harnessName: "Qwen Code" };
      const status = (id: string) => ({
        harnessId,
        mode: "single-slot" as const,
        authenticated: true,
        activeAccountId: id,
        accounts: [{ id, label: id, authKind: "oauth", active: true }],
        methods: [],
      });
      let active = status("A");
      const { accounts } = mount(host, {
        accounts: [{ ...source, label: "A", credits: { periodType: "weekly", usedPercent: 27 } }],
        shouldSkipHarness: () => active.activeAccountId === "A",
      });
      host.reply((request) =>
        request.method === "sources"
          ? { sources: [source] }
          : answer(request, active.activeAccountId),
      );
      await accounts.refresh(mode === "refresh", { silent: mode === "resync" });
      expect(rows(accounts)).toEqual(["qwen-code:A"]);

      const previous = active;
      active = status("B");
      await accounts.reconcileAuthProbe(previous, active, mode);
      expect(rows(accounts)).toEqual(["qwen-code:B"]);
      const flags = mode === "refresh" ? { refresh: true } : { allowCredentialRefresh: false };
      expect(host.requests).toEqual([
        { method: "sources", params: {} },
        { method: "inspect", params: { harnessId, ...flags } },
      ]);
    },
  );

  it.each(["refresh", "resync"] as const)(
    "recovers the new account after %s falls back to a legacy aggregate Host",
    async (mode) => {
      const host = fakeHost(true);
      const { accounts } = mount(host);
      host.reply((request) => {
        if (request.method === "sources") throw new Error("Legacy Host");
        return answer(request, "B");
      });
      await accounts.refresh(mode === "refresh", { silent: mode === "resync" });
      const sent = host.requests.length;
      const status = {
        harnessId: harnessIdSchema.parse("pi"),
        mode: "single-slot" as const,
        authenticated: true,
        accounts: [],
        methods: [],
      };
      await accounts.reconcileAuthProbe(
        { ...status, activeAccountId: "A" },
        { ...status, activeAccountId: "B" },
        mode,
      );
      expect(rows(accounts)).toEqual(["pi:B", "sample-agent:B"]);
      const read = mode === "refresh" ? forced : silent;
      expect(host.requests.slice(sent)).toEqual(read(failedReads.progressive));
    },
  );

  it("clears the old live account without probing a paused or disabled target", async () => {
    const host = fakeHost(true);
    let paused = false;
    const { accounts } = mount(host, { shouldSkipHarness: (id) => paused && id === "pi" });
    await accounts.refresh();
    expect(rows(accounts)).toEqual(["pi:cached", "sample-agent:cached"]);
    const sent = host.requests.length;

    paused = true;
    await accounts.refreshAfterAuthChange("pi" as never, true);
    expect(host.requests).toHaveLength(sent);
    expect(rows(accounts)).toEqual(["sample-agent:cached"]);

    paused = false;
    host.reply((request) => answer(request, "new-live"));
    await accounts.refreshAfterAuthChange("pi" as never, true);
    expect(host.requests.slice(sent)).toEqual([
      { method: "inspect", params: { harnessId: "pi", refresh: true } },
    ]);
    expect(rows(accounts)).toEqual(["pi:new-live", "sample-agent:cached"]);
  });

  it("ignores a late aggregate snapshot and queues the forced read for the new identity", async () => {
    const host = fakeHost(false);
    const { accounts, changed } = mount(host);
    await accounts.refresh();
    const previous = host.hold("list");
    const loading = accounts.refresh(true);
    const sent = host.requests.length;
    const rendered: string[][] = [];
    changed.mockImplementation(() => rendered.push(rows(accounts)));

    host.reply((request) => answer(request, "new-live"));
    await accounts.refreshAfterAuthChange("pi" as never, true);
    expect(rows(accounts)).toEqual(["sample-agent:cached"]);
    expect(host.requests).toHaveLength(sent);

    host.release(previous, "stale");
    await loading;
    await settle();
    expect(host.requests.slice(sent)).toEqual(forced(reads.aggregate));
    expect(rendered.every((snapshot) => !snapshot.includes("pi:stale"))).toBe(true);
    expect(rows(accounts)).toEqual(["pi:new-live", "sample-agent:new-live"]);
  });

  it("ignores late aggregate telemetry for a paused identity without requesting a new probe", async () => {
    const host = fakeHost(false);
    const { accounts } = mount(host, { shouldSkipHarness: (id) => id === "pi" });
    await accounts.refresh();
    const previous = host.hold("list");
    const loading = accounts.refresh(true);
    const sent = host.requests.length;

    await accounts.refreshAfterAuthChange("pi" as never, true);
    host.release(previous, "stale");
    await loading;
    await settle();
    expect(host.requests).toHaveLength(sent);
    expect(rows(accounts)).toEqual(["sample-agent:stale"]);
  });
});

describe("Harness Account silent re-read", () => {
  it.each([
    ["progressive", reads.progressive],
    ["aggregate", reads.aggregate],
  ])(
    "re-reads the Host cache over the %s path without clearing, blocking, or forcing a probe",
    async (path, read) => {
      const host = fakeHost(path === "progressive");
      const { accounts } = mount(host);
      await accounts.refresh();
      host.reply((request) => answer(request, "changed"));
      const sent = host.requests.length;

      const held = host.hold(read[0].method);
      const reading = accounts.refresh(false, { silent: true });
      expect(rows(accounts)).toEqual(["pi:cached", "sample-agent:cached"]);
      expect(accounts.refreshing).toBe(false);

      host.release(held, "changed");
      await reading;
      expect(host.requests.slice(sent)).toEqual(silent(read));
      expect(rows(accounts)).toEqual(["pi:changed", "sample-agent:changed"]);
      expect(accounts.refreshing).toBe(false);
    },
  );

  it.each([
    ["progressive", failedReads.progressive],
    ["aggregate", failedReads.aggregate],
  ])(
    "keeps the shown list when the silent re-read fails over the %s path",
    async (path, failed) => {
      const host = fakeHost(path === "progressive");
      const { accounts } = mount(host);
      await accounts.refresh();
      host.reply(() => Promise.reject(new Error("Host unavailable")));
      const sent = host.requests.length;

      await accounts.refresh(false, { silent: true });
      expect(host.requests.slice(sent)).toEqual(silent(failed));
      expect(rows(accounts)).toEqual(["pi:cached", "sample-agent:cached"]);
      expect(accounts.refreshing).toBe(false);

      // Only a silent re-read keeps the list: a forced refresh that fails the same way clears it.
      await accounts.refresh(true);
      expect(rows(accounts)).toEqual([]);
    },
  );

  // A failed Harness inspection drops that Harness's rows even in a silent re-read; only a
  // failed whole read keeps every row that is already shown.
  it("drops only the Harness whose inspection fails during a silent re-read", async () => {
    const host = fakeHost(true);
    const { accounts } = mount(host);
    await accounts.refresh();
    host.reply((request) =>
      request.method === "inspect" && request.params.harnessId === "sample-agent"
        ? Promise.reject(new Error("inspection unavailable"))
        : answer(request, "changed"),
    );

    await accounts.refresh(false, { silent: true });
    expect(rows(accounts)).toEqual(["pi:changed"]);
  });

  it.each(["sources", "inspect"] as const)(
    "lets a manual refresh supersede a silent re-read held at %s and discards its late answer",
    async (heldAt) => {
      const host = fakeHost(true);
      const { accounts } = mount(host);
      await accounts.refresh();

      const silent = host.hold(heldAt);
      const reading = accounts.refresh(false, { silent: true });
      await settle();
      host.reply((request) => answer(request, "probed"));
      const manual = host.hold("sources");
      const sent = host.requests.length;
      const refreshing = accounts.refresh(true);
      expect(rows(accounts)).toEqual(["pi:cached", "sample-agent:cached"]);
      expect(accounts.refreshing).toBe(true);

      host.release(silent, "stale");
      await reading;
      expect(rows(accounts)).toEqual(["pi:cached", "sample-agent:cached"]);
      expect(host.requests).toHaveLength(sent + 1);

      host.release(manual, "probed");
      await refreshing;
      expect(host.requests.slice(sent)).toEqual(forced(reads.progressive));
      expect(rows(accounts)).toEqual(["pi:probed", "sample-agent:probed"]);
      expect(accounts.refreshing).toBe(false);
    },
  );

  it("replays notifications that land during a manual refresh as one silent re-read", async () => {
    const host = fakeHost(true);
    const { accounts } = mount(host);
    await accounts.refresh();

    const manual = host.hold("sources");
    const sent = host.requests.length;
    const refreshing = accounts.refresh(true);
    for (let notification = 0; notification < 3; notification++) {
      await accounts.refresh(false, { silent: true });
    }
    expect(host.requests).toHaveLength(sent + 1);

    host.release(manual, "probed");
    await refreshing;
    await settle();
    expect(host.requests.slice(sent)).toEqual([
      ...forced(reads.progressive),
      ...silent(reads.progressive),
    ]);
    expect(rows(accounts)).toEqual(["pi:cached", "sample-agent:cached"]);
    expect(accounts.refreshing).toBe(false);
  });

  it("stops updating and drops a replayed notification once the page signal aborts", async () => {
    const host = fakeHost(true);
    const { accounts, controller, changed } = mount(host);
    await accounts.refresh();

    const manual = host.hold("sources");
    const refreshing = accounts.refresh(true);
    await accounts.refresh(false, { silent: true });
    controller.abort();
    changed.mockClear();
    const sent = host.requests.length;

    host.release(manual, "probed");
    await refreshing;
    await settle();
    await accounts.refresh(false, { silent: true });
    await accounts.refresh(true);

    expect(changed).not.toHaveBeenCalled();
    expect(host.requests).toHaveLength(sent);
    expect(rows(accounts)).toEqual(["pi:cached", "sample-agent:cached"]);
    expect(accounts.refreshing).toBe(false);
  });

  it("drops cached rows for one harness on clearHarness and ignores earlier in-flight probes for it", async () => {
    const host = fakeHost(true);
    const { accounts } = mount(host);
    await accounts.refresh();
    expect(rows(accounts)).toEqual(["pi:cached", "sample-agent:cached"]);

    const pendingInspect = host.hold("inspect");
    const refreshing = accounts.refresh(true);
    await settle();

    accounts.clearHarness("sample-agent" as never);
    expect(rows(accounts)).toEqual(["pi:cached"]);
    expect(accounts.settledAt).toBeUndefined();

    host.release(pendingInspect, "stale");
    await refreshing;
    expect(rows(accounts)).toEqual(["pi:cached"]);
    expect(accounts.settledAt).toBeUndefined();
  });

  it("caps concurrent progressive harness account probes to 2 across many harnesses", async () => {
    const many = ["h1", "h2", "h3", "h4", "h5"].map((id) => ({
      harnessId: id,
      harnessName: id.toUpperCase(),
    }));
    let inFlight = 0;
    let maxInFlight = 0;
    const client: RendererHarnessAccountClient = {
      listHarnessAccountSources: async () => ({ sources: many as never }),
      inspectHarnessAccount: async ({ harnessId }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return {
          harnessId,
          harnessName: harnessId.toUpperCase(),
          account: { label: harnessId, credits: { usedPercent: 10, periodType: "weekly" } },
        };
      },
    };
    const controller = new AbortController();
    const accounts = createHarnessAccounts(
      controller.signal,
      () => client,
      () => undefined,
    );
    await accounts.refresh();
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(accounts.accounts).toHaveLength(5);
  });
});
