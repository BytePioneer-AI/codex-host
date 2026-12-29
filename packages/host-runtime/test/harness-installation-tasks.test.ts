import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import {
  DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
  INSTALLATION_COMMAND_ERROR_BRAND,
  INSTALLATION_DIAGNOSTIC_ERROR_BRAND,
  InstallationCommandError,
  InstallationDiagnosticError,
} from "@codexhost/harness-discovery";
import { harnessIdSchema } from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";
import {
  HARNESS_INSTALLATION_CHECK_TTL_MS,
  HarnessInstallationError,
  handleHarnessInstallation,
  invalidateHarnessInstallationCache,
} from "../src/harness-installation.js";
import { HarnessInstallationTasks } from "../src/harness-installation-tasks.js";

const state = {
  currentVersion: "1.1.0",
  latestVersion: "1.1.0",
  updateAvailable: false,
  canUpdate: true,
};

describe("Harness installation background tasks", () => {
  it("submits independent updates immediately, merges duplicates, and retains sanitized outcomes on this Host", async () => {
    const first = Promise.withResolvers<typeof state>();
    const second = Promise.withResolvers<typeof state>();
    const pi = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("pi")), {
      installation: vi.fn(() => first.promise),
    });
    const grok = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("grok")), {
      installation: vi.fn(() => second.promise),
    });
    const adapters = new Map([
      ["pi", pi],
      ["grok", grok],
    ]);
    const tasks = new HarnessInstallationTasks();
    const a = tasks.start({ harnessId: "pi", action: "update" }, adapters);
    const b = tasks.start({ harnessId: "grok", action: "update" }, adapters);
    expect(a.status).toBe("running");
    expect(b.status).toBe("running");
    expect(tasks.activeAction("pi")).toBe("update");
    expect(tasks.activeAction("hermes")).toBeUndefined();
    expect(tasks.start({ harnessId: "pi", action: "update" }, adapters)).toEqual(a);
    expect(pi.installation).toHaveBeenCalledTimes(1);
    expect(grok.installation).toHaveBeenCalledTimes(1);
    expect(() => new HarnessInstallationTasks().status({ taskId: a.taskId })).toThrow(
      "unavailable on this Host",
    );
    expect(() =>
      tasks.start({ harnessId: "pi", action: "update", command: "evil" }, adapters),
    ).toThrow("Invalid");
    expect(() => tasks.status({ taskId: a.taskId, command: "evil" })).toThrow("Invalid");
    second.reject(new Error("private-native-token"));
    await vi.waitFor(() =>
      expect(tasks.status({ taskId: b.taskId })).toMatchObject({
        status: "failed",
        error: { code: -32077 },
      }),
    );
    expect(JSON.stringify(tasks.status({ taskId: b.taskId }))).not.toContain(
      "private-native-token",
    );
    expect(tasks.status({ taskId: a.taskId }).status).toBe("running");
    first.resolve(state);
    await vi.waitFor(() =>
      expect(tasks.status({ taskId: a.taskId })).toEqual({
        taskId: a.taskId,
        status: "succeeded",
        result: state,
      }),
    );
    expect(tasks.activeAction("pi")).toBeUndefined();
  });

  it("expires completed outcomes without removing an active update", async () => {
    vi.useFakeTimers();
    try {
      const pending = Promise.withResolvers<typeof state>();
      const adapter = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("pi")), {
        installation: vi.fn(() => pending.promise),
      });
      const tasks = new HarnessInstallationTasks();
      const task = tasks.start({ harnessId: "pi", action: "update" }, new Map([["pi", adapter]]));
      vi.advanceTimersByTime(16 * 60_000);
      expect(tasks.status({ taskId: task.taskId }).status).toBe("running");
      pending.resolve(state);
      await vi.waitFor(() =>
        expect(tasks.status({ taskId: task.taskId }).status).toBe("succeeded"),
      );
      vi.advanceTimersByTime(16 * 60_000);
      expect(() => tasks.status({ taskId: task.taskId })).toThrow("unavailable");
    } finally {
      vi.useRealTimers();
    }
  });

  it("caches installation checks within TTL, deduplicates concurrent checks, and invalidates on mutating actions", async () => {
    vi.useFakeTimers();
    try {
      invalidateHarnessInstallationCache();
      let currentVersion = "1.0.0";
      const inFlightCheck = Promise.withResolvers<typeof state>();
      let firstCall = true;
      const adapter = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("pi")), {
        installation: vi.fn(async (action: "check" | "update") => {
          if (action === "update") {
            currentVersion = "1.1.0";
            return {
              currentVersion,
              latestVersion: "1.1.0",
              updateAvailable: false,
              canUpdate: true,
            };
          }
          if (firstCall) {
            firstCall = false;
            return inFlightCheck.promise;
          }
          return {
            currentVersion,
            latestVersion: "1.1.0",
            updateAvailable: currentVersion !== "1.1.0",
            canUpdate: true,
          };
        }),
      });
      const adapters = new Map([["pi", adapter]]);

      // Concurrent checks share one in-flight call.
      const c1 = handleHarnessInstallation({ harnessId: "pi", action: "check" }, adapters);
      const c2 = handleHarnessInstallation({ harnessId: "pi", action: "check" }, adapters);
      expect(adapter.installation).toHaveBeenCalledTimes(1);
      inFlightCheck.resolve({
        currentVersion: "1.0.0",
        latestVersion: "1.1.0",
        updateAvailable: true,
        canUpdate: true,
      });
      const [r1, r2] = await Promise.all([c1, c2]);
      expect(r1.updateAvailable).toBe(true);
      expect(r2).toEqual(r1);

      // Subsequent check within 5m TTL hits cache without re-running discovery.
      vi.advanceTimersByTime(HARNESS_INSTALLATION_CHECK_TTL_MS - 1_000);
      const cached = await handleHarnessInstallation(
        { harnessId: "pi", action: "check" },
        adapters,
      );
      expect(cached).toEqual(r1);
      expect(adapter.installation).toHaveBeenCalledTimes(1);

      // Mutating `update` immediately invalidates the cached check entry.
      const updated = await handleHarnessInstallation(
        { harnessId: "pi", action: "update" },
        adapters,
      );
      expect(updated.currentVersion).toBe("1.1.0");
      expect(adapter.installation).toHaveBeenCalledTimes(2);

      const postUpdateCheck = await handleHarnessInstallation(
        { harnessId: "pi", action: "check" },
        adapters,
      );
      expect(postUpdateCheck.currentVersion).toBe("1.1.0");
      expect(postUpdateCheck.updateAvailable).toBe(false);
      expect(adapter.installation).toHaveBeenCalledTimes(3);

      // Advancing past TTL expires the cached check.
      vi.advanceTimersByTime(HARNESS_INSTALLATION_CHECK_TTL_MS + 1);
      await handleHarnessInstallation({ harnessId: "pi", action: "check" }, adapters);
      expect(adapter.installation).toHaveBeenCalledTimes(4);

      // Global invalidation prevents a stale in-flight check from repopulating the cache.
      invalidateHarnessInstallationCache();
      const staleInFlight = Promise.withResolvers<typeof state>();
      adapter.installation.mockImplementationOnce(async () => staleInFlight.promise);
      const staleCheck = handleHarnessInstallation({ harnessId: "pi", action: "check" }, adapters);
      expect(adapter.installation).toHaveBeenCalledTimes(5);
      invalidateHarnessInstallationCache();
      staleInFlight.resolve({
        currentVersion: "0.9.0",
        latestVersion: "1.1.0",
        updateAvailable: true,
        canUpdate: true,
      });
      await staleCheck;
      const freshAfterGlobalInvalidation = await handleHarnessInstallation(
        { harnessId: "pi", action: "check" },
        adapters,
      );
      expect(freshAfterGlobalInvalidation.currentVersion).toBe("1.1.0");
      expect(adapter.installation).toHaveBeenCalledTimes(6);
    } finally {
      invalidateHarnessInstallationCache();
      vi.useRealTimers();
    }
  });

  it("logs sanitized diagnostics and forwards structured timeout, command_failed, and version_unconfirmed errors with manualUpdateCommand", async () => {
    const logs: string[] = [];
    const timeoutAdapter = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("omp")), {
      installation: vi.fn(async () => {
        throw new InstallationCommandError("Harness command timed out", {
          timedOut: true,
          timeoutMs: DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
          durationMs: DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
          exitCode: null,
          signal: "SIGTERM",
          commandText: "omp update",
          stderrSummary: "Downloading omp-348MB.tar.gz...",
          stderrLog: "Downloading omp-348MB.tar.gz...\nSIGTERM received",
        });
      }),
    });
    const failedAdapter = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("opencode")), {
      installation: vi.fn(async () => {
        throw new InstallationCommandError("Harness command failed", {
          timedOut: false,
          timeoutMs: DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
          durationMs: 4_200,
          exitCode: 1,
          signal: null,
          commandText: "npm install -g @opencode/cli@latest",
          stderrSummary: "npm ERR! EACCES: permission denied",
          stderrLog: "npm ERR! code EACCES\nnpm ERR! EACCES: permission denied",
        });
      }),
    });
    const unconfirmedAdapter = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("pi")), {
      installation: vi.fn(async () => {
        throw new InstallationDiagnosticError(
          "version_unconfirmed",
          "The Harness version did not change",
          { manualUpdateCommand: "pi update" },
        );
      }),
    });
    const adapters = new Map([
      ["omp", timeoutAdapter],
      ["opencode", failedAdapter],
      ["pi", unconfirmedAdapter],
    ]);

    const timeoutErr = await handleHarnessInstallation(
      { harnessId: "omp", action: "update" },
      adapters,
      { log: (line) => logs.push(line) },
    ).catch((error) => error);
    expect(timeoutErr).toBeInstanceOf(HarnessInstallationError);
    expect((timeoutErr as HarnessInstallationError).details).toEqual({
      reason: "timeout",
      detail: "Timed out after 30m (SIGTERM): Downloading omp-348MB.tar.gz...",
      manualUpdateCommand: "omp update",
    });

    const failedErr = await handleHarnessInstallation(
      { harnessId: "opencode", action: "update" },
      adapters,
      { log: (line) => logs.push(line) },
    ).catch((error) => error);
    expect(failedErr).toBeInstanceOf(HarnessInstallationError);
    expect((failedErr as HarnessInstallationError).details).toEqual({
      reason: "command_failed",
      detail: "Exit code 1: npm ERR! EACCES: permission denied",
      manualUpdateCommand: "npm install -g @opencode/cli@latest",
    });

    const unconfirmedErr = await handleHarnessInstallation(
      { harnessId: "pi", action: "update" },
      adapters,
      { log: (line) => logs.push(line) },
    ).catch((error) => error);
    expect(unconfirmedErr).toBeInstanceOf(HarnessInstallationError);
    expect((unconfirmedErr as HarnessInstallationError).details).toEqual({
      reason: "version_unconfirmed",
      manualUpdateCommand: "pi update",
    });

    expect(logs).toHaveLength(3);
    expect(logs[0]).toContain('"harnessId":"omp"');
    expect(logs[0]).toContain('"reason":"timeout"');
    expect(logs[0]).toContain("SIGTERM received");
    expect(logs[1]).toContain('"harnessId":"opencode"');
    expect(logs[1]).toContain('"exitCode":1');

    // Also verify HarnessInstallationTasks forwards structured error details on failed status.
    const tasks = new HarnessInstallationTasks();
    const task = tasks.start({ harnessId: "opencode", action: "update" }, adapters);
    await vi.waitFor(() =>
      expect(tasks.status({ taskId: task.taskId })).toMatchObject({
        status: "failed",
        error: {
          code: -32077,
          reason: "command_failed",
          detail: "Exit code 1: npm ERR! EACCES: permission denied",
          manualUpdateCommand: "npm install -g @opencode/cli@latest",
        },
      }),
    );
  });

  it("recognizes cross-bundle branded installation errors, sanitizes JSON secrets, and avoids hardcoded 30-minute timeout text", async () => {
    const crossBundleTimeout = Object.assign(new Error("Harness command timed out"), {
      [INSTALLATION_COMMAND_ERROR_BRAND]: true,
      timedOut: true,
      timeoutMs: 30_000,
      durationMs: 30_010,
      exitCode: null,
      signal: "SIGTERM",
      commandText: "/opt/homebrew/bin/pi update",
      stderrSummary: '{"api_key":"cross-bundle-secret"}',
    });
    const crossBundleDiagnostic = Object.assign(new Error("Version unchanged"), {
      [INSTALLATION_DIAGNOSTIC_ERROR_BRAND]: true,
      reason: "version_unconfirmed",
      detail: '{"token":"diag-secret"}',
      manualUpdateCommand: "/chosen/qodercli update",
    });
    const adapters = new Map([
      [
        "pi",
        Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("pi")), {
          installation: vi.fn(async () => {
            throw crossBundleTimeout;
          }),
        }),
      ],
      [
        "qoder",
        Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("qoder")), {
          installation: vi.fn(async () => {
            throw crossBundleDiagnostic;
          }),
        }),
      ],
    ]);

    const timeoutErr = (await handleHarnessInstallation(
      { harnessId: "pi", action: "update" },
      adapters,
      { log: () => undefined },
    ).catch((error) => error)) as HarnessInstallationError;
    expect(timeoutErr).toBeInstanceOf(HarnessInstallationError);
    expect(timeoutErr.message).not.toContain("30 minutes");
    expect(timeoutErr.details?.reason).toBe("timeout");
    expect(timeoutErr.details?.detail).toContain("Timed out after 30s");
    expect(timeoutErr.details?.detail).not.toContain("cross-bundle-secret");
    expect(timeoutErr.details?.manualUpdateCommand).toBe("/opt/homebrew/bin/pi update");

    const diagErr = (await handleHarnessInstallation(
      { harnessId: "qoder", action: "update" },
      adapters,
      { log: () => undefined },
    ).catch((error) => error)) as HarnessInstallationError;
    expect(diagErr).toBeInstanceOf(HarnessInstallationError);
    expect(diagErr.details?.reason).toBe("version_unconfirmed");
    expect(diagErr.details?.detail).not.toContain("diag-secret");
    expect(diagErr.details?.manualUpdateCommand).toBe("/chosen/qodercli update");
  });
});
