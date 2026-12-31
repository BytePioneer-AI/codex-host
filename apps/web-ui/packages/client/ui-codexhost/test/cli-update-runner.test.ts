import { describe, expect, it, vi } from "vitest";
import type {
  CodexInstallationState,
  CodexInstallationTask,
  HarnessInstallationState,
  HarnessInstallationTask,
} from "@codexhost/shared-contracts";
import { HostRpcError } from "../src/client/api.ts";
import {
  createCliInstallationCache,
  summarizeCachedCliUpdates,
} from "../src/client/cli-installation-cache.ts";
import {
  createCliUpdateRunner,
  createCliUpdateTransport,
  resolveCliUpdatesPillState,
  type CliUpdateRpcClient,
  type CliUpdateTransport,
} from "../src/client/cli-update-runner.ts";

function makeHarnessState(
  currentVersion: string,
  latestVersion: string,
  overrides: Partial<HarnessInstallationState> = {},
): HarnessInstallationState {
  return {
    currentVersion,
    latestVersion,
    updateAvailable: currentVersion !== latestVersion,
    canUpdate: true,
    versionKind: "cli",
    ...overrides,
  };
}

function makeCodexState(
  currentVersion: string,
  latestVersion: string,
  overrides: Partial<CodexInstallationState> = {},
): CodexInstallationState {
  return {
    currentVersion,
    latestVersion,
    updateAvailable: currentVersion !== latestVersion,
    canInstall: false,
    canUpdate: true,
    source: "cli",
    installChannel: "npm",
    status: {
      status: "ready",
      source: "cli",
      installChannel: "npm",
      executablePath: "/usr/local/bin/codex",
      version: currentVersion,
      minimumVersion: "0.161.0",
      running: false,
    },
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("cli-update-runner", () => {
  it("updates a single CLI, writes back to shared cache, and preserves completed row until popover closes", async () => {
    const cache = createCliInstallationCache();
    cache.setHarness("claude-code", makeHarnessState("1.0.0", "1.1.0"), {
      pluginName: "Claude Code",
    });

    const gate = deferred<HarnessInstallationState>();
    const transport: CliUpdateTransport = {
      updateHarness: vi.fn(() => gate.promise),
      updateCodex: vi.fn(),
    };

    const runner = createCliUpdateRunner({ cache, transport });
    runner.setPopoverOpen(true);

    const run = runner.updateOne("claude-code");
    expect(runner.getSnapshot().updatingCount).toBe(1);
    expect(runner.getSnapshot().waveTotal).toBe(1);
    expect(runner.getSnapshot().waveCompleted).toBe(0);
    expect(runner.getSnapshot().rows[0]?.status).toBe("updating");

    gate.resolve(makeHarnessState("1.1.0", "1.1.0"));
    const outcome = await run;

    expect(outcome).toBe("updated");
    // Shared cache reflects the updated state immediately for Settings sync.
    expect(cache.getHarness("claude-code")?.state.currentVersion).toBe("1.1.0");
    expect(summarizeCachedCliUpdates(cache)).toEqual([]);

    // While Popover stays open, the updated row stays visible and pill stays mounted in "done".
    const whileOpen = runner.getSnapshot();
    expect(whileOpen.rows).toHaveLength(1);
    expect(whileOpen.rows[0]).toMatchObject({
      harnessId: "claude-code",
      status: "updated",
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
    });
    expect(
      resolveCliUpdatesPillState({
        wide: true,
        muted: false,
        popoverOpen: true,
        dismissedVersions: {},
        snapshot: whileOpen,
      }),
    ).toEqual({ mode: "done" });

    // Closing the Popover prunes settled rows cleanly.
    runner.setPopoverOpen(false);
    expect(runner.getSnapshot().rows).toEqual([]);
    expect(
      resolveCliUpdatesPillState({
        wide: true,
        muted: false,
        popoverOpen: false,
        dismissedVersions: {},
        snapshot: runner.getSnapshot(),
      }),
    ).toEqual({ mode: "hidden" });
    runner.dispose();
  });

  it("triggers updateAll concurrently via Promise.all and retries only failed entries", async () => {
    const cache = createCliInstallationCache();
    cache.setHarness("claude-code", makeHarnessState("1.0.0", "1.1.0"), {
      pluginName: "Claude Code",
    });
    cache.setHarness("gemini-cli", makeHarnessState("0.4.0", "0.5.0"), {
      pluginName: "Gemini CLI",
    });
    cache.setHarness("opencode", makeHarnessState("0.2.0", "0.3.0"), {
      pluginName: "OpenCode",
    });

    const gates = {
      "claude-code": deferred<HarnessInstallationState>(),
      "gemini-cli": deferred<HarnessInstallationState>(),
      opencode: deferred<HarnessInstallationState>(),
    };
    const started: string[] = [];
    let geminiAttempts = 0;

    const transport: CliUpdateTransport = {
      updateHarness: vi.fn((id: string) => {
        started.push(id);
        if (id === "gemini-cli") {
          geminiAttempts += 1;
          if (geminiAttempts === 1) return gates["gemini-cli"].promise;
          return Promise.resolve(makeHarnessState("0.5.0", "0.5.0"));
        }
        return gates[id as keyof typeof gates].promise;
      }),
      updateCodex: vi.fn(),
    };

    const runner = createCliUpdateRunner({ cache, transport });
    runner.setPopoverOpen(true);

    const batch = runner.updateAll();
    // All 3 updates must start immediately in parallel (no serial queue).
    expect(started.sort()).toEqual(["claude-code", "gemini-cli", "opencode"]);
    expect(runner.getSnapshot().updatingCount).toBe(3);
    expect(runner.getSnapshot().waveTotal).toBe(3);
    expect(runner.getSnapshot().waveCompleted).toBe(0);

    gates["claude-code"].resolve(makeHarnessState("1.1.0", "1.1.0"));
    await Promise.resolve();
    await Promise.resolve();
    expect(runner.getSnapshot().waveCompleted).toBe(1);
    expect(runner.getSnapshot().waveTotal).toBe(3);

    gates["gemini-cli"].reject(new Error("npm registry timeout"));
    gates.opencode.resolve(makeHarnessState("0.3.0", "0.3.0"));
    await batch;

    const afterBatch = runner.getSnapshot();
    expect(afterBatch.updatingCount).toBe(0);
    expect(afterBatch.updatedCount).toBe(2);
    expect(afterBatch.failedCount).toBe(1);
    expect(
      resolveCliUpdatesPillState({
        wide: true,
        muted: false,
        popoverOpen: false,
        dismissedVersions: {},
        snapshot: afterBatch,
      }),
    ).toEqual({ mode: "failed", count: 1 });

    // Retry failed only invokes the failed CLI.
    started.length = 0;
    await runner.retryFailed();
    expect(started).toEqual(["gemini-cli"]);
    expect(runner.getSnapshot().failedCount).toBe(0);
    expect(runner.getSnapshot().updatedCount).toBe(3);
    runner.dispose();
  });

  it("handles inline confirmationRequired without blocking parallel siblings and supports confirm/skip", async () => {
    const cache = createCliInstallationCache();
    cache.setHarness("claude-code", makeHarnessState("1.0.0", "1.1.0"), {
      pluginName: "Claude Code",
    });
    cache.setHarness(
      "pi-cli",
      makeHarnessState("2.0.0", "2.1.0", { latestVerifiedVersion: "2.0.5" }),
      { pluginName: "Pi" },
    );
    cache.setHarness("qwen-cli", makeHarnessState("0.8.0", "0.9.0"), {
      pluginName: "Qwen",
    });

    const updateHarness = vi.fn(async (id: string, confirmedVersion?: string) => {
      if (id === "qwen-cli" && !confirmedVersion) {
        return makeHarnessState("0.8.0", "0.9.0", {
          confirmationRequired: true,
          latestVerifiedVersion: "0.8.5",
        });
      }
      if (id === "qwen-cli" && confirmedVersion === "0.9.0") {
        return makeHarnessState("0.9.0", "0.9.0");
      }
      if (id === "pi-cli" && confirmedVersion === "2.1.0") {
        return makeHarnessState("2.1.0", "2.1.0");
      }
      return makeHarnessState("1.1.0", "1.1.0");
    });

    const runner = createCliUpdateRunner({
      cache,
      transport: { updateHarness, updateCodex: vi.fn() },
    });
    runner.setPopoverOpen(true);

    await runner.updateAll();

    // Claude succeeded; Pi paused at preflight; Qwen paused after server confirmationRequired.
    const rowsById = new Map(runner.getSnapshot().rows.map((row) => [row.harnessId, row]));
    expect(rowsById.get("claude-code")?.status).toBe("updated");
    expect(rowsById.get("pi-cli")).toMatchObject({
      status: "confirming",
      targetVersion: "2.1.0",
      verifiedVersion: "2.0.5",
    });
    expect(rowsById.get("qwen-cli")).toMatchObject({
      status: "confirming",
      targetVersion: "0.9.0",
      verifiedVersion: "0.8.5",
    });

    // Skip Pi -> returns cleanly to idle.
    runner.skipConfirmation("pi-cli");
    expect(runner.getSnapshot().rows.find((row) => row.harnessId === "pi-cli")?.status).toBe(
      "idle",
    );

    // Confirm Qwen -> passes confirmedVersion and finishes update.
    const outcome = await runner.confirmUpdate("qwen-cli");
    expect(outcome).toBe("updated");
    expect(updateHarness).toHaveBeenCalledWith("qwen-cli", "0.9.0");
    expect(runner.getSnapshot().rows.find((row) => row.harnessId === "qwen-cli")?.status).toBe(
      "updated",
    );
    runner.dispose();
  });

  it("treats Codex activeWork as a retryable failure instead of success", async () => {
    const cache = createCliInstallationCache();
    cache.setCodex(makeCodexState("0.165.0", "0.170.0"));

    let attempt = 0;
    const transport: CliUpdateTransport = {
      updateHarness: vi.fn(),
      updateCodex: vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          return makeCodexState("0.165.0", "0.170.0", {
            reasonCode: "activeWork",
            message: "Official Codex has an active task running.",
          });
        }
        return makeCodexState("0.170.0", "0.170.0", { reasonCode: "ok" });
      }),
    };

    const runner = createCliUpdateRunner({ cache, transport });
    runner.setPopoverOpen(true);

    const first = await runner.updateOne("codex");
    expect(first).toBe("failed");
    expect(runner.getSnapshot().rows[0]).toMatchObject({
      harnessId: "codex",
      status: "failed",
      errorKind: "activeWork",
    });

    const second = await runner.updateOne("codex");
    expect(second).toBe("updated");
    expect(runner.getSnapshot().rows[0]).toMatchObject({
      harnessId: "codex",
      status: "updated",
      toVersion: "0.170.0",
    });
    expect(cache.getCodex()?.state.currentVersion).toBe("0.170.0");
    runner.dispose();
  });

  it("keeps updates alive after Popover closes and signals background completion", async () => {
    const cache = createCliInstallationCache();
    cache.setHarness("claude-code", makeHarnessState("1.0.0", "1.1.0"), {
      pluginName: "Claude Code",
    });

    const gate = deferred<HarnessInstallationState>();
    const runner = createCliUpdateRunner({
      cache,
      transport: { updateHarness: vi.fn(() => gate.promise), updateCodex: vi.fn() },
    });

    runner.setPopoverOpen(true);
    const run = runner.updateOne("claude-code");
    // User closes Popover while update is still running.
    runner.setPopoverOpen(false);

    expect(
      resolveCliUpdatesPillState({
        wide: true,
        muted: false,
        popoverOpen: false,
        dismissedVersions: {},
        snapshot: runner.getSnapshot(),
      }),
    ).toEqual({ mode: "updating", done: 0, total: 1 });

    gate.resolve(makeHarnessState("1.1.0", "1.1.0"));
    await run;

    expect(runner.getSnapshot().completedAllInBackground).toBe(true);
    expect(
      resolveCliUpdatesPillState({
        wide: true,
        muted: false,
        popoverOpen: false,
        dismissedVersions: {},
        snapshot: runner.getSnapshot(),
      }),
    ).toEqual({ mode: "done" });

    runner.clearBackgroundCompletion();
    expect(
      resolveCliUpdatesPillState({
        wide: true,
        muted: false,
        popoverOpen: false,
        dismissedVersions: {},
        snapshot: runner.getSnapshot(),
      }),
    ).toEqual({ mode: "hidden" });
    runner.dispose();
  });

  it("reconciles stale errors automatically when Settings updates the shared cache", async () => {
    const cache = createCliInstallationCache();
    cache.setHarness("claude-code", makeHarnessState("1.0.0", "1.1.0"), {
      pluginName: "Claude Code",
    });

    const runner = createCliUpdateRunner({
      cache,
      transport: {
        updateHarness: vi.fn(async () => {
          throw new Error("temporary failure");
        }),
        updateCodex: vi.fn(),
      },
    });

    await runner.updateOne("claude-code");
    expect(runner.getSnapshot().failedCount).toBe(1);

    // Settings updates Claude Code externally and writes to shared cache.
    cache.setHarness("claude-code", makeHarnessState("1.1.0", "1.1.0"), {
      pluginName: "Claude Code",
    });
    expect(runner.getSnapshot().failedCount).toBe(0);
    expect(runner.getSnapshot().rows).toEqual([]);
    runner.dispose();
  });

  it("polls async start/status tasks and falls back to direct update on -32601 hosts", async () => {
    const sleeps: number[] = [];
    let pollCount = 0;
    const harnessResult = makeHarnessState("1.2.0", "1.2.0");
    const codexResult = makeCodexState("0.170.0", "0.170.0");

    const rpc: CliUpdateRpcClient = {
      startHarnessUpdate: vi.fn(async (): Promise<HarnessInstallationTask> => ({
        taskId: "11111111-1111-4111-8111-111111111111",
        status: "running",
      })),
      getHarnessUpdateStatus: vi.fn(async (): Promise<HarnessInstallationTask> => {
        pollCount += 1;
        if (pollCount === 1) {
          return { taskId: "11111111-1111-4111-8111-111111111111", status: "running" };
        }
        return {
          taskId: "11111111-1111-4111-8111-111111111111",
          status: "succeeded",
          result: harnessResult,
        };
      }),
      updateHarnessInstallationDirect: vi.fn(),
      startCodexUpdate: vi.fn(async (): Promise<CodexInstallationTask> => {
        throw new HostRpcError("Method not found", -32601);
      }),
      getCodexUpdateStatus: vi.fn(),
      updateCodexInstallationDirect: vi.fn(async () => codexResult),
    };

    const transport = createCliUpdateTransport({
      rpc,
      pollIntervalMs: 500,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const updatedHarness = await transport.updateHarness("claude-code", "1.2.0");
    expect(updatedHarness).toEqual(harnessResult);
    expect(sleeps).toEqual([500, 500]);

    const updatedCodex = await transport.updateCodex();
    expect(updatedCodex).toEqual(codexResult);
    expect(rpc.updateCodexInstallationDirect).toHaveBeenCalledTimes(1);
  });

  it("propagates structured timeout, command_failed, and manualUpdateCommand details from failed tasks", async () => {
    const cache = createCliInstallationCache();
    cache.setHarness("omp", makeHarnessState("1.0.0", "1.1.0"), { pluginName: "Oh My Pi" });
    cache.setHarness("opencode", makeHarnessState("2.0.0", "2.1.0"), { pluginName: "OpenCode" });
    cache.setCodex(makeCodexState("0.165.0", "0.170.0"));

    const rpc: CliUpdateRpcClient = {
      startHarnessUpdate: vi.fn(async (harnessId: string): Promise<HarnessInstallationTask> => ({
        taskId:
          harnessId === "omp"
            ? "22222222-2222-4222-8222-222222222222"
            : "33333333-3333-4333-8333-333333333333",
        status: "running",
      })),
      getHarnessUpdateStatus: vi.fn(async (taskId: string): Promise<HarnessInstallationTask> => {
        if (taskId === "22222222-2222-4222-8222-222222222222") {
          return {
            taskId,
            status: "failed",
            error: {
              code: -32077,
              message: "Harness update timed out after 30 minutes and was terminated.",
              reason: "timeout",
              detail: "Timed out after 30m (SIGTERM): Downloading release archive",
              manualUpdateCommand: "omp update",
            },
          };
        }
        return {
          taskId,
          status: "failed",
          error: {
            code: -32077,
            message: "Harness update failed",
            reason: "command_failed",
            detail: "Exit code 1: npm ERR! EACCES permission denied",
            manualUpdateCommand: "npm install -g @opencode/cli@latest",
          },
        };
      }),
      updateHarnessInstallationDirect: vi.fn(),
      startCodexUpdate: vi.fn(async (): Promise<CodexInstallationTask> => ({
        taskId: "44444444-4444-4444-8444-444444444444",
        status: "succeeded",
        result: makeCodexState("0.165.0", "0.170.0", {
          reasonCode: "failed",
          errorReason: "command_failed",
          errorDetail: "Exit code 243: npm ERR! EACCES",
          manualUpdateCommand: "npm install -g @openai/codex@latest",
        }),
      })),
      getCodexUpdateStatus: vi.fn(),
      updateCodexInstallationDirect: vi.fn(),
    };

    const transport = createCliUpdateTransport({
      rpc,
      pollIntervalMs: 1,
      sleep: async () => undefined,
    });
    const runner = createCliUpdateRunner({ cache, transport });
    runner.setPopoverOpen(true);

    await runner.updateAll();

    const byId = new Map(runner.getSnapshot().rows.map((row) => [row.harnessId, row]));
    expect(byId.get("omp")).toMatchObject({
      status: "failed",
      errorKind: "timeout",
      errorDetail: "Timed out after 30m (SIGTERM): Downloading release archive",
      manualUpdateCommand: "omp update",
    });
    expect(byId.get("opencode")).toMatchObject({
      status: "failed",
      errorKind: "command_failed",
      errorDetail: "Exit code 1: npm ERR! EACCES permission denied",
      manualUpdateCommand: "npm install -g @opencode/cli@latest",
    });
    expect(byId.get("codex")).toMatchObject({
      status: "failed",
      errorKind: "command_failed",
      errorDetail: "Exit code 243: npm ERR! EACCES",
      manualUpdateCommand: "npm install -g @openai/codex@latest",
    });
    runner.dispose();
  });
});
