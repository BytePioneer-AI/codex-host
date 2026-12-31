import type { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import type { HarnessAdapter } from "@codexhost/harness-adapter";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import type { ExternalHarnessId, JsonObject } from "@codexhost/protocol-core";
import { harnessIdSchema, type HarnessInspection } from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";
import { AppServerHost } from "../src/app-server-host.js";
import {
  AVAILABILITY_INSPECT_TIMEOUT_MS,
  AVAILABILITY_REVALIDATION_COOLDOWN_MS,
  HarnessAvailabilityCache,
} from "../src/availability-cache.js";
import {
  FakeOfficialProcess,
  JsonLineCollector,
  closeFixture,
  createFixture,
  startPiThread,
  stopFixture,
} from "./app-server-host-fixture.js";

function readyInspection(label = "Pi Default"): HarnessInspection {
  return {
    status: "ready",
    catalog: {
      defaultModel: { id: "fake-model-v1.primary" },
      models: [{ ref: { id: "fake-model-v1.primary" }, label }],
      thinkingOptions: [],
    },
    capabilities: {
      configuration: {
        selectModel: true,
        selectThinkingOption: false,
        selectPermissionMode: false,
        permissionModeScope: "live",
      },
      history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: false },
      subagents: { observe: false, readTranscript: false },
    },
  };
}

function notInstalledInspection(): HarnessInspection {
  return {
    status: "notInstalled",
    error: { code: "notInstalled", message: "CLI not found", retryable: false },
  };
}

const authenticationRequired = {
  status: "unavailable",
  error: { code: "authenticationRequired", message: "Sign in again", retryable: true },
} satisfies HarnessInspection;

function createCachedHost(options: {
  adapter: HarnessAdapter;
  availabilityCache: HarnessAvailabilityCache;
  directory: string;
}) {
  const desktopInput = new PassThrough();
  const desktopOutput = new PassThrough();
  const diagnosticOutput = new PassThrough();
  const desktopMessages = new JsonLineCollector(desktopOutput);
  const official = new FakeOfficialProcess();
  const mappingStore = new MappingStore({ directory: options.directory });
  const spawnOfficial = vi.fn(() => official as unknown as ChildProcessWithoutNullStreams);
  const host = new AppServerHost({
    stockCodexPath: "/synthetic/codex",
    arguments: ["app-server"],
    externalOnly: true,
    desktopInput,
    desktopOutput,
    diagnosticOutput,
    mappingStore,
    environment: {
      HOME: options.directory,
      CODEX_HOME: path.join(options.directory, ".codex"),
      CODEXHOST_DATA_DIR: options.directory,
    },
    externalAdapters: new Map<ExternalHarnessId, HarnessAdapter>([
      [options.adapter.harnessId as ExternalHarnessId, options.adapter],
    ]),
    spawnOfficial: spawnOfficial as unknown as typeof spawn,
    officialCloseTimeoutMs: 50,
    availabilityCache: options.availabilityCache,
  });
  const running = host.run();
  return {
    host,
    desktopInput,
    desktopMessages,
    running,
    stop: async () => {
      desktopInput.end();
      await running;
    },
  };
}

function desktopInspectionChanges(messages: readonly { method?: unknown; params?: unknown }[]) {
  return messages
    .filter(({ method }) => method === "codexhost/harness/inspection/changed")
    .map(({ params }) => params);
}

describe("HarnessAvailabilityCache", () => {
  it("returns undefined on missing, corrupt, or invalid-schema files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-avail-cache-"));
    try {
      const missing = new HarnessAvailabilityCache(path.join(dir, "missing.json"));
      await expect(missing.get("pi")).resolves.toBeUndefined();

      const corruptPath = path.join(dir, "corrupt.json");
      await writeFile(corruptPath, "{not json", "utf8");
      const corrupt = new HarnessAvailabilityCache(corruptPath);
      await expect(corrupt.get("pi")).resolves.toBeUndefined();

      const wrongSchemaPath = path.join(dir, "wrong-schema.json");
      await writeFile(wrongSchemaPath, JSON.stringify({ schemaVersion: 99, entries: {} }), "utf8");
      const wrongSchema = new HarnessAvailabilityCache(wrongSchemaPath);
      await expect(wrongSchema.get("pi")).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists ready and non-retryable notInstalled entries across instances while skipping retryable failures and expired entries", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-avail-cache-"));
    try {
      const cachePath = path.join(dir, "cache", "harness-availability-v1.json");
      let now = 1_000;
      const writer = new HarnessAvailabilityCache(cachePath, {
        ttlMs: 1_000,
        now: () => now,
        flushDelayMs: 50,
      });

      await writer.set("pi", readyInspection() as unknown as JsonObject);
      await writer.set("claude-code", notInstalledInspection() as unknown as JsonObject);
      await writer.set("opencode", {
        status: "unavailable",
        error: { code: "timeout", message: "timed out", retryable: true },
      });
      await writer.flush();

      const persisted = JSON.parse(await readFile(cachePath, "utf8")) as {
        schemaVersion: number;
        entries: Record<string, unknown>;
      };
      expect(persisted.schemaVersion).toBe(1);
      expect(Object.keys(persisted.entries).sort()).toEqual(["claude-code", "pi"]);

      const reader = new HarnessAvailabilityCache(cachePath, {
        ttlMs: 1_000,
        now: () => now,
      });
      await expect(reader.get("pi")).resolves.toMatchObject({ inspection: { status: "ready" } });
      await expect(reader.get("claude-code")).resolves.toMatchObject({
        inspection: { status: "notInstalled" },
      });
      await expect(reader.get("opencode")).resolves.toBeUndefined();

      now = 2_001;
      await expect(reader.get("pi")).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps an expired retryable failure as the baseline for change notifications", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-avail-cache-"));
    try {
      let now = 1_000;
      const cache = new HarnessAvailabilityCache(path.join(dir, "cache.json"), {
        now: () => now,
      });
      await cache.set("pi", readyInspection());
      await expect(cache.set("pi", authenticationRequired)).resolves.toBe(true);
      now += AVAILABILITY_REVALIDATION_COOLDOWN_MS;
      await expect(cache.get("pi")).resolves.toBeUndefined();
      await expect(cache.set("pi", authenticationRequired)).resolves.toBe(false);
      now += AVAILABILITY_REVALIDATION_COOLDOWN_MS;
      await expect(cache.get("pi")).resolves.toBeUndefined();
      await expect(cache.set("pi", readyInspection())).resolves.toBe(true);
      await cache.flush();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("asks the Adapter to refresh when the cached answer has expired", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-avail-cache-"));
    try {
      let now = 0;
      const cache = new HarnessAvailabilityCache(path.join(dir, "cache.json"), {
        ttlMs: 1_000,
        now: () => now,
      });
      const probe = vi.fn(async () => readyInspection());
      await expect(cache.inspect({ harnessId: "pi" }, probe)).resolves.toMatchObject({
        status: "ready",
      });
      now += 1_001;
      await expect(cache.inspect({ harnessId: "pi" }, probe)).resolves.toMatchObject({
        status: "ready",
      });
      expect(probe.mock.calls).toEqual([[false], [true]]);
      await cache.flush();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("filters out retryable unavailable entries pre-seeded on disk", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-avail-cache-"));
    try {
      const cachePath = path.join(dir, "cache.json");
      await mkdir(path.dirname(cachePath), { recursive: true });
      await writeFile(
        cachePath,
        JSON.stringify({
          schemaVersion: 1,
          entries: {
            pi: {
              updatedAtMs: 1_000,
              inspection: {
                status: "error",
                error: { code: "transient", message: "try again", retryable: true },
              },
            },
          },
        }),
        "utf8",
      );
      const cache = new HarnessAvailabilityCache(cachePath, { now: () => 1_050 });
      await expect(cache.get("pi")).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("drops loadTimeout placeholders from memory and disk, including legacy 0.65.0 entries", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-avail-cache-"));
    try {
      const cachePath = path.join(dir, "cache.json");
      await writeFile(
        cachePath,
        JSON.stringify({
          schemaVersion: 1,
          entries: {
            "slow-agent": {
              updatedAtMs: 1_000,
              inspection: {
                status: "unavailable",
                error: {
                  code: "unavailable",
                  stage: "pluginLoad",
                  message: "Harness plugin is unavailable (loadTimeout)",
                  retryable: false,
                },
              },
            },
          },
        }),
        "utf8",
      );
      const cache = new HarnessAvailabilityCache(cachePath, { now: () => 1_050, flushDelayMs: 0 });
      await expect(cache.get("slow-agent")).resolves.toBeUndefined();
      await cache.set("new-slow", {
        status: "unavailable",
        error: {
          code: "unavailable",
          stage: "pluginLoad",
          message: "Harness plugin is unavailable (loadTimeout)",
          retryable: true,
        },
      });
      await cache.flush();
      const persisted = JSON.parse(await readFile(cachePath, "utf8")) as {
        entries: Record<string, unknown>;
      };
      expect(persisted.entries).toEqual({});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("AppServerHost availability SWR & cold history capabilities", () => {
  it("lets four availability probes run while a fifth waits for a slot", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-availability-limit-"));
    const gates = Array.from({ length: 5 }, () => Promise.withResolvers<HarnessInspection>());
    const workspaces = gates.map((_, index) => path.join(dir, `workspace-${index}`));
    const started: string[] = [];
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    vi.spyOn(adapter, "inspect").mockImplementation(({ cwd } = {}) => {
      started.push(cwd ?? "");
      return gates[workspaces.indexOf(cwd ?? "")]!.promise;
    });
    const setup = createCachedHost({
      adapter,
      availabilityCache: new HarnessAvailabilityCache(path.join(dir, "cache.json")),
      directory: dir,
    });
    const responses = workspaces.map((cwd) =>
      setup.host.handleClientRequest("codexhost/harness/inspect", {
        harnessId: "pi",
        purpose: "availability",
        cwd,
      }),
    );
    try {
      await vi.waitFor(() => expect(started).toHaveLength(4));
      const waiting = workspaces.find((cwd) => !started.includes(cwd));
      gates[workspaces.indexOf(started[0]!)]!.resolve(readyInspection());
      await vi.waitFor(() => expect(started).toContain(waiting));
    } finally {
      for (const gate of gates) gate.resolve(readyInspection());
      await Promise.all(responses);
      await setup.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("waits for an Adapter's declared long probe and persists its answer", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-availability-budget-"));
    const cachePath = path.join(dir, "cache.json");
    const cache = new HarnessAvailabilityCache(cachePath);
    const answer = Promise.withResolvers<HarnessInspection>();
    const entered = Promise.withResolvers<void>();
    const adapter = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("codebuddy")), {
      availabilityTimeoutMs: 75_000,
      inspect: async () => {
        entered.resolve();
        return answer.promise;
      },
    });
    const setup = createCachedHost({ adapter, availabilityCache: cache, directory: dir });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const settled = vi.fn();
      const response = setup.host
        .handleClientRequest("codexhost/harness/inspect", {
          harnessId: "codebuddy",
          purpose: "availability",
        })
        .then(settled);
      await entered.promise;
      await vi.advanceTimersByTimeAsync(74_999);
      expect(settled).not.toHaveBeenCalled();
      answer.resolve(readyInspection());
      await response;
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ result: readyInspection() }));
      await cache.flush();
      const reader = new HarnessAvailabilityCache(cachePath);
      await expect(reader.get("codebuddy")).resolves.toMatchObject({
        inspection: readyInspection(),
      });
    } finally {
      answer.resolve(readyInspection());
      vi.useRealTimers();
      await setup.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { timeoutMs: 75_000, limitMs: 15_000 },
    { timeoutMs: 75_000, limitMs: undefined },
    { timeoutMs: Number.NaN, limitMs: undefined },
    { timeoutMs: Infinity, limitMs: undefined },
    { timeoutMs: 0, limitMs: undefined },
    { timeoutMs: -1, limitMs: undefined },
  ])(
    "shares the actual probe deadline for request $timeoutMs and instance limit $limitMs",
    async ({ timeoutMs, limitMs }) => {
      const cache = new HarnessAvailabilityCache(
        "unused.json",
        limitMs === undefined ? {} : { timeoutMs: limitMs },
      );
      const request = { harnessId: "codebuddy", cwd: process.cwd(), timeoutMs };
      const gate = Promise.withResolvers<HarnessInspection>();
      const probe = vi.fn(() => gate.promise);
      const laterProbe = vi.fn(async () => readyInspection());
      const budget = timeoutMs === 75_000 && limitMs === undefined ? 75_000 : 15_000;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const first = cache.inspect(request, probe);
        const firstSettled = vi.fn();
        void first.then(firstSettled);
        await vi.advanceTimersByTimeAsync(10);
        const joined = cache.inspect({ ...request, timeoutMs: 1 }, laterProbe);
        const joinedSettled = vi.fn();
        void joined.then(joinedSettled);
        await vi.advanceTimersByTimeAsync(budget - 11);
        expect(firstSettled).not.toHaveBeenCalled();
        expect(joinedSettled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        const timeout = {
          status: "unavailable",
          error: {
            code: "timeout",
            message: `Harness 'codebuddy' availability check timed out after ${budget}ms`,
            retryable: true,
          },
        };
        expect(firstSettled).toHaveBeenCalledExactlyOnceWith(timeout);
        expect(joinedSettled).toHaveBeenCalledExactlyOnceWith(timeout);
        expect(probe).toHaveBeenCalledOnce();
        expect(laterProbe).not.toHaveBeenCalled();
      } finally {
        gate.resolve(readyInspection());
        vi.useRealTimers();
      }
    },
  );

  it("frees the slot of an overdue probe and lets repeat requests join it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-availability-timeout-"));
    const stalled = Promise.withResolvers<HarnessInspection>();
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const inspect = vi
      .spyOn(adapter, "inspect")
      .mockImplementation(({ cwd } = {}) =>
        cwd === path.join(dir, "queued") ? Promise.resolve(readyInspection()) : stalled.promise,
      );
    const setup = createCachedHost({
      adapter,
      availabilityCache: new HarnessAvailabilityCache(path.join(dir, "cache.json")),
      directory: dir,
    });
    const check = (name: string) =>
      setup.host.handleClientRequest("codexhost/harness/inspect", {
        harnessId: "pi",
        purpose: "availability",
        cwd: path.join(dir, name),
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stalledRequests = ["one", "two", "three", "four"].map(check);
      await vi.waitFor(() => expect(inspect).toHaveBeenCalledTimes(4));
      const queued = check("queued");
      await setImmediate();
      expect(inspect).toHaveBeenCalledTimes(4);

      await vi.advanceTimersByTimeAsync(AVAILABILITY_INSPECT_TIMEOUT_MS);
      for (const response of await Promise.all(stalledRequests)) {
        expect(response).toMatchObject({
          result: { status: "unavailable", error: { code: "timeout", retryable: true } },
        });
      }
      await expect(queued).resolves.toMatchObject({ result: { status: "ready" } });

      await expect(check("one")).resolves.toMatchObject({
        result: { status: "unavailable", error: { code: "timeout" } },
      });
      expect(inspect).toHaveBeenCalledTimes(5);
    } finally {
      stalled.resolve(readyInspection());
      vi.useRealTimers();
      await setup.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps same-key ownership across timeout while releasing slots for healthy keys", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-availability-same-key-"));
    const cache = new HarnessAvailabilityCache(path.join(dir, "cache.json"), { timeoutMs: 50 });
    const gate = Promise.withResolvers<HarnessInspection>();
    const probe = vi.fn(() => gate.promise);
    const healthyProbe = vi.fn(async () => readyInspection("Healthy"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = cache.inspect({ harnessId: "pi", cwd: "/workspace", refresh: true }, probe);
      await vi.advanceTimersByTimeAsync(50);
      await expect(first).resolves.toMatchObject({
        status: "unavailable",
        error: { code: "timeout", retryable: true },
      });
      expect(probe).toHaveBeenCalledOnce();

      await expect(
        cache.inspect({ harnessId: "grok", cwd: "/workspace" }, healthyProbe),
      ).resolves.toMatchObject({ status: "ready" });

      await expect(
        cache.inspect({ harnessId: "pi", cwd: "/workspace", refresh: true }, probe),
      ).resolves.toMatchObject({
        status: "unavailable",
        error: { code: "timeout", retryable: true },
      });
      await expect(
        cache.inspect({ harnessId: "pi", cwd: "/workspace", credentialAccess: "retry" }, probe),
      ).resolves.toMatchObject({
        status: "unavailable",
        error: { code: "timeout", retryable: true },
      });
      expect(probe).toHaveBeenCalledOnce();

      gate.resolve(readyInspection());
      await vi.advanceTimersByTimeAsync(0);
      const nextProbe = vi.fn(async () => readyInspection("Fresh"));
      await expect(
        cache.inspect({ harnessId: "pi", cwd: "/workspace", refresh: true }, nextProbe),
      ).resolves.toMatchObject({
        status: "ready",
        catalog: { models: [{ label: "Fresh" }] },
      });
      expect(nextProbe).toHaveBeenCalledOnce();
    } finally {
      gate.resolve(readyInspection());
      vi.useRealTimers();
      await cache.flush();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["a changed", notInstalledInspection()],
    ["an unchanged", readyInspection()],
  ])("publishes %s answer of an overdue refresh once the Harness responds", async (_, late) => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-availability-overdue-"));
    const gate = Promise.withResolvers<HarnessInspection>();
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const inspect = vi.spyOn(adapter, "inspect").mockImplementation(() => gate.promise);
    const cache = new HarnessAvailabilityCache(path.join(dir, "cache.json"), { timeoutMs: 50 });
    await cache.set("pi", readyInspection());
    const setup = createCachedHost({ adapter, availabilityCache: cache, directory: dir });
    const check = (refresh: boolean) =>
      setup.host.handleClientRequest("codexhost/harness/inspect", {
        harnessId: "pi",
        purpose: "availability",
        refresh,
      });
    try {
      await expect(check(true)).resolves.toMatchObject({
        result: { status: "unavailable", error: { code: "timeout", retryable: true } },
      });
      expect(desktopInspectionChanges(setup.desktopMessages.messages)).toEqual([]);

      gate.resolve(late);
      // The caller already saw a timeout, so even an unchanged answer must be announced.
      await vi.waitFor(() =>
        expect(desktopInspectionChanges(setup.desktopMessages.messages)).toEqual([
          { harnessId: "pi" },
        ]),
      );
      await expect(check(false)).resolves.toMatchObject({ result: late });
      expect(inspect).toHaveBeenCalledOnce();
    } finally {
      gate.resolve(readyInspection());
      await setup.stop();
      await cache.flush();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("drops the cached answer and notifies when background revalidation fails", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-availability-failure-"));
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    vi.spyOn(adapter, "inspect").mockRejectedValue(new Error("CLI crashed"));
    let now = 0;
    const cache = new HarnessAvailabilityCache(path.join(dir, "cache.json"), { now: () => now });
    await cache.set("pi", readyInspection());
    now += AVAILABILITY_REVALIDATION_COOLDOWN_MS;
    const setup = createCachedHost({ adapter, availabilityCache: cache, directory: dir });
    try {
      await expect(
        setup.host.handleClientRequest("codexhost/harness/inspect", {
          harnessId: "pi",
          purpose: "availability",
        }),
      ).resolves.toMatchObject({ result: { status: "ready" } });
      await vi.waitFor(() =>
        expect(desktopInspectionChanges(setup.desktopMessages.messages)).toEqual([
          { harnessId: "pi" },
        ]),
      );
      await expect(cache.get("pi")).resolves.toBeUndefined();
    } finally {
      await setup.stop();
      await cache.flush();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("coalesces background revalidation across connections and notifies each of them", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-availability-shared-"));
    const gate = Promise.withResolvers<HarnessInspection>();
    let now = 0;
    const cache = new HarnessAvailabilityCache(path.join(dir, "cache.json"), { now: () => now });
    await cache.set("pi", readyInspection("Cached"));
    now += AVAILABILITY_REVALIDATION_COOLDOWN_MS;
    const adapters = [0, 1].map(() => new FakeHarnessAdapter(harnessIdSchema.parse("pi")));
    const inspects = adapters.map((adapter) =>
      vi.spyOn(adapter, "inspect").mockImplementation(() => gate.promise),
    );
    const connections = await Promise.all(
      adapters.map(async (adapter, index) => {
        const directory = path.join(dir, `connection-${index}`);
        await mkdir(directory, { recursive: true });
        return createCachedHost({ adapter, availabilityCache: cache, directory });
      }),
    );
    try {
      for (const connection of connections) {
        await expect(
          connection.host.handleClientRequest("codexhost/harness/inspect", {
            harnessId: "pi",
            purpose: "availability",
          }),
        ).resolves.toMatchObject({
          result: { status: "ready", catalog: { models: [{ label: "Cached" }] } },
        });
      }
      expect(inspects.reduce((total, spy) => total + spy.mock.calls.length, 0)).toBe(1);

      gate.resolve(notInstalledInspection());
      for (const connection of connections) {
        await vi.waitFor(() =>
          expect(desktopInspectionChanges(connection.desktopMessages.messages)).toEqual([
            { harnessId: "pi" },
          ]),
        );
      }
    } finally {
      gate.resolve(readyInspection());
      for (const connection of connections) await connection.stop();
      await cache.flush();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serializes forced refresh behind an ordinary probe and coalesces repeat refresh", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-availability-refresh-"));
    const background = Promise.withResolvers<HarnessInspection>();
    const refreshed = Promise.withResolvers<HarnessInspection>();
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const inspect = vi
      .spyOn(adapter, "inspect")
      .mockReturnValueOnce(background.promise)
      .mockReturnValueOnce(refreshed.promise);
    let now = 0;
    const cache = new HarnessAvailabilityCache(path.join(dir, "cache.json"), { now: () => now });
    await cache.set("pi", readyInspection("Cached"));
    now += AVAILABILITY_REVALIDATION_COOLDOWN_MS;
    const setup = createCachedHost({ adapter, availabilityCache: cache, directory: dir });
    const check = (refresh = false) =>
      setup.host.handleClientRequest("codexhost/harness/inspect", {
        harnessId: "pi",
        purpose: "availability",
        refresh,
      });
    try {
      await expect(check()).resolves.toMatchObject({ result: { status: "ready" } });
      const firstRefresh = check(true);
      const secondRefresh = check(true);
      await setImmediate();
      expect(inspect).toHaveBeenCalledOnce();
      background.resolve(readyInspection("Cached"));
      await vi.waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
      refreshed.resolve(notInstalledInspection());
      await expect(firstRefresh).resolves.toMatchObject({
        result: { status: "notInstalled" },
      });
      await expect(secondRefresh).resolves.toMatchObject({
        result: { status: "notInstalled" },
      });

      await expect(cache.get("pi")).resolves.toMatchObject({
        inspection: notInstalledInspection(),
      });
      expect(desktopInspectionChanges(setup.desktopMessages.messages)).toEqual([
        { harnessId: "pi" },
      ]);
    } finally {
      background.resolve(readyInspection());
      refreshed.resolve(readyInspection());
      await setup.stop();
      await cache.flush();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps in-flight ownership across invalidate and rejects stale cache writes", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-availability-invalidate-"));
    try {
      const cache = new HarnessAvailabilityCache(path.join(dir, "cache.json"));
      const gates = [
        Promise.withResolvers<HarnessInspection>(),
        Promise.withResolvers<HarnessInspection>(),
      ];
      let call = 0;
      const probe = vi.fn(() => gates[call++]!.promise);
      await cache.set("pi", readyInspection("Initial"));

      const first = cache.inspect({ harnessId: "pi", refresh: true }, probe);
      const firstOutcome = first.then(
        () => null,
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
      await cache.invalidate("pi");
      const second = cache.inspect({ harnessId: "pi", refresh: true }, probe);
      await setImmediate();
      expect(probe).toHaveBeenCalledOnce();

      gates[0]!.resolve(readyInspection("Stale"));
      const firstError = await firstOutcome;
      expect(firstError).toBeInstanceOf(Error);
      expect(String(firstError)).toContain("invalidated");
      await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
      gates[1]!.resolve(readyInspection("Fresh"));
      await expect(second).resolves.toMatchObject({
        status: "ready",
        catalog: { models: [{ label: "Fresh" }] },
      });
      await expect(cache.get("pi")).resolves.toMatchObject({
        inspection: { status: "ready", catalog: { models: [{ label: "Fresh" }] } },
      });
      await cache.flush();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not revive an invalidated Harness when a waiting refresh resumes", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-availability-revive-"));
    const cache = new HarnessAvailabilityCache(path.join(dir, "cache.json"));
    const gate = Promise.withResolvers<HarnessInspection>();
    const probe = vi.fn(() => gate.promise);
    const events: string[] = [];
    const stop = cache.subscribe((id) => events.push(id));
    try {
      const first = cache.inspect({ harnessId: "pi" }, probe);
      const firstOutcome = first.then(
        () => null,
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
      const waiting = cache.inspect({ harnessId: "pi", refresh: true }, probe);
      const waitingOutcome = waiting.then(
        () => null,
        (error: unknown) => error,
      );
      await setImmediate();
      await cache.invalidate("pi");
      gate.resolve(readyInspection("Late"));

      const waitingError = await waitingOutcome;
      expect(waitingError).toBeInstanceOf(Error);
      expect(String(waitingError)).toContain("invalidated");
      const firstError = await firstOutcome;
      expect(firstError).toBeInstanceOf(Error);
      expect(String(firstError)).toContain("invalidated");
      expect(probe).toHaveBeenCalledOnce();
      expect(events).toEqual([]);
      await expect(cache.get("pi")).resolves.toBeUndefined();
    } finally {
      stop();
      gate.resolve(readyInspection());
      await cache.flush();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("publishes a late overdue result when a waiting forced refresh returns without starting", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-availability-late-"));
    const cache = new HarnessAvailabilityCache(path.join(dir, "cache.json"), { timeoutMs: 30 });
    const gate = Promise.withResolvers<HarnessInspection>();
    const probe = vi.fn(() => gate.promise);
    const events: string[] = [];
    const stop = cache.subscribe((id) => events.push(id));
    await cache.set("pi", readyInspection("Initial"));
    events.length = 0;

    try {
      const first = cache.inspect({ harnessId: "pi", refresh: true }, probe);
      await expect(first).resolves.toMatchObject({
        status: "unavailable",
        error: { code: "timeout", retryable: true },
      });
      await expect(
        cache.inspect({ harnessId: "pi", credentialAccess: "retry" }, probe),
      ).resolves.toMatchObject({
        status: "unavailable",
        error: { code: "timeout", retryable: true },
      });
      expect(probe).toHaveBeenCalledOnce();
      gate.resolve(readyInspection("Late"));
      await vi.waitFor(() => expect(events).toEqual(["pi"]));
      await expect(cache.get("pi")).resolves.toMatchObject({
        inspection: { status: "ready", catalog: { models: [{ label: "Late" }] } },
      });
    } finally {
      stop();
      gate.resolve(readyInspection());
      await cache.flush();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([readyInspection("Updated Label"), notInstalledInspection(), authenticationRequired])(
    "serves cached availability and notifies clients when revalidation returns $status",
    async (updated) => {
      const dir = await mkdtemp(path.join(tmpdir(), "codexhost-swr-host-"));
      const refreshGate = Promise.withResolvers<HarnessInspection>();
      const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
      const inspectSpy = vi.spyOn(adapter, "inspect").mockImplementation(() => refreshGate.promise);
      const cachePath = path.join(dir, "cache", "harness-availability-v1.json");
      let now = 0;
      const cache = new HarnessAvailabilityCache(cachePath, { now: () => now });
      await cache.set("pi", readyInspection("Cached Label") as unknown as JsonObject);
      await cache.flush();
      now += AVAILABILITY_REVALIDATION_COOLDOWN_MS;

      const setup = createCachedHost({ adapter, availabilityCache: cache, directory: dir });
      const events: string[] = [];
      const unsubscribe = setup.host.clientEvents.subscribe((event) => {
        if (event.type === "harness-inspection-changed") events.push(event.harnessId);
      });
      try {
        const first = await setup.host.handleClientRequest("codexhost/harness/inspect", {
          harnessId: "pi",
          purpose: "availability",
        });
        expect(first).toMatchObject({
          result: { status: "ready", catalog: { models: [{ label: "Cached Label" }] } },
        });

        // Concurrent warm request reuses the single in-flight background probe and still returns immediately.
        const second = await setup.host.handleClientRequest("codexhost/harness/inspect", {
          harnessId: "pi",
          purpose: "availability",
        });
        expect(second).toMatchObject({
          result: { status: "ready", catalog: { models: [{ label: "Cached Label" }] } },
        });
        expect(inspectSpy).toHaveBeenCalledTimes(1);
        // Revalidation bypasses Adapter caches so the durable TTL is the only staleness bound.
        expect(inspectSpy).toHaveBeenCalledWith({ purpose: "availability", refresh: true });
        expect(events).toEqual([]);

        refreshGate.resolve(updated);
        await vi.waitFor(() => expect(events).toEqual(["pi"]));
        // Desktop has no client-channel subscription; it needs its own JSON-RPC notification.
        await vi.waitFor(() =>
          expect(desktopInspectionChanges(setup.desktopMessages.messages)).toEqual([
            { harnessId: "pi" },
          ]),
        );
        const reread = await setup.host.handleClientRequest("codexhost/harness/inspect", {
          harnessId: "pi",
          purpose: "availability",
        });
        expect(reread.result).toEqual(updated);
        expect(inspectSpy).toHaveBeenCalledOnce();

        await cache.flush();
        if (updated.status === "unavailable") {
          const restarted = new HarnessAvailabilityCache(cachePath, { now: () => now });
          await expect(restarted.get("pi")).resolves.toBeUndefined();
        }
      } finally {
        unsubscribe();
        refreshGate.resolve(updated);
        await setup.stop();
        await cache.flush();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("revalidates after the cooldown and ignores volatile failure diagnostics when notifying clients", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-swr-same-"));
    const failure = (durationMs: number): HarnessInspection => ({
      status: "notInstalled",
      error: {
        code: "notInstalled",
        message: "CLI not found",
        retryable: false,
        durationMs,
        stderrTail: `stderr ${durationMs}`,
        diagnostic: `diagnostic ${durationMs}`,
      },
    });
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const inspect = vi.spyOn(adapter, "inspect").mockResolvedValue(failure(20));
    let now = 0;
    const cache = new HarnessAvailabilityCache(path.join(dir, "cache.json"), { now: () => now });
    await cache.set("pi", failure(10));

    const setup = createCachedHost({ adapter, availabilityCache: cache, directory: dir });
    const events: string[] = [];
    const unsubscribe = setup.host.clientEvents.subscribe((event) => {
      if (event.type === "harness-inspection-changed") events.push(event.harnessId);
    });
    const check = () =>
      setup.host.handleClientRequest("codexhost/harness/inspect", {
        harnessId: "pi",
        purpose: "availability",
      });
    try {
      now = AVAILABILITY_REVALIDATION_COOLDOWN_MS - 1;
      await expect(check()).resolves.toMatchObject({ result: failure(10) });
      expect(inspect).not.toHaveBeenCalled();

      now += 1;
      await expect(check()).resolves.toMatchObject({ result: failure(10) });
      await vi.waitFor(async () => {
        await expect(cache.get("pi")).resolves.toMatchObject({ inspection: failure(20) });
      });
      await expect(check()).resolves.toMatchObject({ result: failure(20) });
      expect(inspect).toHaveBeenCalledOnce();
      expect(events).toEqual([]);
    } finally {
      unsubscribe();
      await setup.stop();
      await cache.flush();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("evicts durable availability when an explicit refresh finds a retryable failure", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codexhost-swr-explicit-"));
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const inspect = vi.spyOn(adapter, "inspect").mockResolvedValue(authenticationRequired);
    const cachePath = path.join(dir, "cache.json");
    let now = 0;
    const cache = new HarnessAvailabilityCache(cachePath, { now: () => now });
    const setup = createCachedHost({ adapter, availabilityCache: cache, directory: dir });
    const check = (refresh: boolean) =>
      setup.host.handleClientRequest("codexhost/harness/inspect", {
        harnessId: "pi",
        purpose: "availability",
        refresh,
      });
    const changes = () => desktopInspectionChanges(setup.desktopMessages.messages);
    try {
      await cache.set("pi", readyInspection());
      await cache.flush();

      await expect(check(true)).resolves.toMatchObject({ result: authenticationRequired });
      await vi.waitFor(() => expect(changes()).toEqual([{ harnessId: "pi" }]));
      await expect(check(false)).resolves.toMatchObject({ result: authenticationRequired });
      expect(inspect).toHaveBeenCalledOnce();
      await cache.flush();
      await expect(new HarnessAvailabilityCache(cachePath).get("pi")).resolves.toBeUndefined();

      await expect(check(true)).resolves.toMatchObject({ result: authenticationRequired });
      expect(changes()).toEqual([{ harnessId: "pi" }]);

      now += AVAILABILITY_REVALIDATION_COOLDOWN_MS;
      inspect.mockResolvedValueOnce(readyInspection());
      await expect(check(false)).resolves.toMatchObject({ result: { status: "ready" } });
      await vi.waitFor(() => expect(changes()).toHaveLength(2));
    } finally {
      await setup.stop();
      await cache.flush();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Cold Thread history capabilities", () => {
  it("bounds passive inspection at 400ms but lets Fork wait for the Harness answer", async () => {
    const first = createFixture();
    const threadId = await startPiThread(first);
    const directory = first.mappingStoreDirectory;
    await closeFixture(first);

    const inspectGate = Promise.withResolvers<HarnessInspection>();
    const restartedAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    vi.spyOn(restartedAdapter, "inspect").mockImplementation(() => inspectGate.promise);
    const restarted = createFixture({
      externalAdapters: new Map([["pi", restartedAdapter]]),
      mappingStoreDirectory: directory,
    });
    const events: string[] = [];
    const unsubscribe = restarted.host.clientEvents.subscribe((event) => {
      if (event.type === "harness-inspection-changed") events.push(event.harnessId);
    });
    try {
      await restarted.ready;
      const passive = await restarted.host.handleClientRequest("codexhost/thread/inspect", {
        threadId,
      });
      expect(passive).toMatchObject({
        result: {
          owner: "external",
          harnessId: "pi",
          history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        },
      });

      let settled = false;
      const explicit = restarted.host
        .handleClientRequest("codexhost/thread/inspect", {
          threadId,
          awaitHistoryCapabilities: true,
        })
        .finally(() => {
          settled = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(settled).toBe(false);
      expect(events).toEqual([]);

      inspectGate.resolve(readyInspection());
      await expect(explicit).resolves.toMatchObject({
        result: { history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: false } },
      });
      expect(events).toEqual(["pi"]);
    } finally {
      unsubscribe();
      inspectGate.resolve(readyInspection());
      await stopFixture(restarted);
    }
  });
});

it("fences queued and in-flight probes when a Harness leaves the execution directory", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "codexhost-retire-probes-"));
  const file = path.join(directory, "availability.json");
  const cache = new HarnessAvailabilityCache(file);
  const events: string[] = [];
  const stop = cache.subscribe((id) => events.push(id));
  const blocking = Promise.withResolvers<HarnessInspection>();
  try {
    const current = cache.inspect({ harnessId: "retired", refresh: true }, () => blocking.promise);
    const others = [1, 2, 3].map((i) =>
      cache.inspect({ harnessId: `other-${i}`, cwd: "/elsewhere" }, () => blocking.promise),
    );
    const queued = cache.inspect({ harnessId: "retired", cwd: "/queued" }, async () => {
      throw new Error("queued probe ran");
    });
    const retired = Promise.allSettled([current, queued]);
    await setImmediate();
    await cache.invalidate("retired");
    blocking.resolve(readyInspection());
    expect(
      (await retired).map((value) =>
        value.status === "rejected" ? String(value.reason) : value.value,
      ),
    ).toEqual([
      "Error: Harness availability check was invalidated",
      "Error: Harness availability check was invalidated",
    ]);
    await Promise.all(others);
    expect(await cache.get("retired")).toBeUndefined();
    expect(events).toEqual([]);
  } finally {
    stop();
    await cache.flush();
    await rm(file, { force: true });
    const { rmdir } = await import("node:fs/promises");
    await rmdir(directory);
  }
});
