import { describe, expect, it, vi } from "vitest";
import {
  createInstallationManager,
  DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
  formatManualUpdateCommand,
  INSTALLATION_COMMAND_KILL_GRACE_MS,
  InstallationCommandError,
  InstallationDiagnosticError,
  installationVersion,
  newerInstallationVersion,
  runInstallationCommand,
  sanitizeInstallationOutput,
} from "../src/installation.js";

const state = (current = "1.0.0", canUpdate = true) => ({
  currentVersion: current,
  latestVersion: "1.1.0",
  updateAvailable: current === "1.0.0",
  canUpdate,
});

describe("Harness installation versions", () => {
  it("validates versions and never downgrades a newer local build", () => {
    expect(installationVersion("v1.2.3")).toBe("1.2.3");
    expect(newerInstallationVersion("1.2.3", "1.2.2")).toBe(false);
    expect(newerInstallationVersion("1.2.3-dev", "1.2.3")).toBe(true);
    expect(newerInstallationVersion("2026.09.23-abc", "2026.09.24-def")).toBe(true);
    expect(() => installationVersion("latest")).toThrow("invalid version");
    expect(() => installationVersion("1.2.3; echo secret")).toThrow();
  });

  it.each([
    ["0.2.0-rc.2", "0.2.0-rc.3", true],
    ["0.2.0-rc.10", "0.2.0-rc.2", false],
    ["0.2.0", "0.2.0-rc.3", false],
    ["0.2.0-rc.3", "0.2.0", true],
    ["0.2.0-1", "0.2.0-alpha", true],
    ["0.2.0-rc", "0.2.0-rc.1", true],
    ["1.2.3+local", "1.2.3+other", false],
    ["1.2.3-rc.2+local", "1.2.3-rc.3+other", true],
  ])("orders %s against %s without a downgrade", (current, latest, expected) => {
    expect(newerInstallationVersion(current, latest)).toBe(expected);
  });

  it("coalesces concurrent checks and updates, and verifies the installed version", async () => {
    const gate = Promise.withResolvers<undefined>();
    let version = "1.0.0";
    const check = vi.fn(async () => state(version));
    const update = vi.fn(async () => {
      await gate.promise;
      version = "1.1.0";
    });
    const installation = createInstallationManager({ check, update });
    const first = installation("check");
    expect(installation("check")).toBe(first);
    await first;
    const updating = installation("update");
    expect(installation("update")).toBe(updating);
    expect(installation("check")).toBe(updating);
    gate.resolve(undefined);
    await expect(updating).resolves.toEqual(state("1.1.0"));
    expect(update).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("does not run an updater when current or the installation is manual", async () => {
    const update = vi.fn(async () => undefined);
    await createInstallationManager({ check: async () => state("1.1.0"), update })("update");
    expect(update).not.toHaveBeenCalled();
    await expect(
      createInstallationManager({ check: async () => state("1.0.0", false), update })("update"),
    ).rejects.toThrow("cannot be updated automatically");
    expect(update).not.toHaveBeenCalled();
  });

  it("rejects unchanged versions and allows a new check after failure", async () => {
    const check = vi.fn(async () => state());
    const installation = createInstallationManager({ check, update: async () => undefined });
    await expect(installation("update")).rejects.toThrow("version did not change");
    await expect(installation("check")).resolves.toEqual(state());
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("bounds native commands and does not leak stderr into failures", async () => {
    const failed = await runInstallationCommand(
      process.execPath,
      ["-e", "process.stderr.write('secret-token');process.exit(1)"],
      process.env,
    ).catch((error) => error);
    expect(failed).toBeInstanceOf(InstallationCommandError);
    expect((failed as Error).message).toBe(
      "Harness command failed; check the native installation and retry",
    );
    expect((failed as InstallationCommandError).exitCode).toBe(1);
    expect((failed as InstallationCommandError).timedOut).toBe(false);

    const timedOut = await runInstallationCommand(
      process.execPath,
      ["-e", "setInterval(()=>{},1000)"],
      process.env,
      100,
      undefined,
      { killGraceMs: 100 },
    ).catch((error) => error);
    expect(timedOut).toBeInstanceOf(InstallationCommandError);
    expect((timedOut as Error).message).toContain("timed out");
    expect((timedOut as InstallationCommandError).timedOut).toBe(true);
  });

  it("uses 30 minutes default update timeout and 5s kill grace period", () => {
    expect(DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS).toBe(30 * 60 * 1_000);
    expect(INSTALLATION_COMMAND_KILL_GRACE_MS).toBe(5_000);
  });

  it.skipIf(process.platform === "win32")(
    "sends SIGTERM first on timeout so installers can clean up before exiting",
    async () => {
      const script = [
        "process.on('SIGTERM', () => {",
        "  process.stderr.write('rolled back cleanly\\n');",
        "  process.exit(143);",
        "});",
        "setInterval(() => {}, 1000);",
      ].join("\n");
      const error = await runInstallationCommand(
        process.execPath,
        ["-e", script],
        process.env,
        120,
        undefined,
        { killGraceMs: 1_500, displayCommand: "omp update" },
      ).catch((err) => err);
      expect(error).toBeInstanceOf(InstallationCommandError);
      const commandError = error as InstallationCommandError;
      expect(commandError.timedOut).toBe(true);
      expect(commandError.exitCode).toBe(143);
      expect(commandError.commandText).toBe("omp update");
      expect(commandError.stderrSummary).toContain("rolled back cleanly");
    },
  );

  it.skipIf(process.platform === "win32")(
    "escalates to SIGKILL when a timed-out child ignores SIGTERM past the grace period",
    async () => {
      const script = [
        "process.on('SIGTERM', () => {",
        "  process.stderr.write('ignoring sigterm\\n');",
        "});",
        "setInterval(() => {}, 1000);",
      ].join("\n");
      const started = Date.now();
      const error = await runInstallationCommand(
        process.execPath,
        ["-e", script],
        process.env,
        100,
        undefined,
        { killGraceMs: 180, displayCommand: "npm install -g @opencode/cli@latest" },
      ).catch((err) => err);
      const elapsed = Date.now() - started;
      expect(error).toBeInstanceOf(InstallationCommandError);
      const commandError = error as InstallationCommandError;
      expect(commandError.timedOut).toBe(true);
      expect(commandError.signal).toBe("SIGKILL");
      expect(commandError.commandText).toBe("npm install -g @opencode/cli@latest");
      expect(commandError.stderrSummary).toContain("ignoring sigterm");
      expect(elapsed).toBeGreaterThanOrEqual(220);
    },
  );

  it("redacts tokens, proxy credentials, JSON keys, and ANSI codes from stderr summaries", () => {
    const raw = [
      "\u001b[31mnpm ERR!\u001b[0m proxy https://alice:s3cr3t@proxy.internal:8080 failed",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk",
      "//registry.npmjs.org/:_authToken=npm_1234567890abcdef1234567890",
      "api_key=sk-proj-1234567890abcdef1234567890",
      '{"api_key":"json-canary-secret","token": "json-token-canary"}',
      "{'password':'single-quoted-canary'}",
      '{\\"api_key\\":\\"escaped-json-canary\\"}',
      '{"authorization":"Bearer opaque-json-auth-canary"}',
      "npm ERR! EACCES: permission denied, rename '/usr/local/lib/node_modules/@opencode/cli'",
    ].join("\n");
    const sanitized = sanitizeInstallationOutput(raw, { maxLines: 10, maxChars: 1200 });
    expect(sanitized).toBeDefined();
    expect(sanitized).not.toContain("\u001b");
    expect(sanitized).not.toContain("s3cr3t");
    expect(sanitized).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(sanitized).not.toContain("npm_1234567890abcdef");
    expect(sanitized).not.toContain("sk-proj-1234567890");
    expect(sanitized).not.toContain("json-canary-secret");
    expect(sanitized).not.toContain("json-token-canary");
    expect(sanitized).not.toContain("single-quoted-canary");
    expect(sanitized).not.toContain("escaped-json-canary");
    expect(sanitized).not.toContain("opaque-json-auth-canary");
    expect(sanitized).toContain("https://***:***@proxy.internal:8080");
    expect(sanitized).toContain("EACCES: permission denied");
  });

  it("formats safe manual commands preserving full paths and attaches manualUpdateCommand on version_unconfirmed", async () => {
    expect(formatManualUpdateCommand("/opt/homebrew/bin/omp", ["update"])).toBe(
      "/opt/homebrew/bin/omp update",
    );
    expect(formatManualUpdateCommand("/Users/Jane Doe/bin/omp", ["update"])).toBe(
      process.platform === "win32"
        ? '"/Users/Jane Doe/bin/omp" update'
        : "'/Users/Jane Doe/bin/omp' update",
    );
    expect(formatManualUpdateCommand("/usr/local/bin/node", ["script.js"])).toBeUndefined();
    const check = vi.fn(async () => state());
    const installation = createInstallationManager({
      check,
      update: async () => undefined,
      manualUpdateCommand: "/opt/homebrew/bin/omp update",
    });
    const error = await installation("update").catch((err) => err);
    expect(error).toBeInstanceOf(InstallationDiagnosticError);
    expect((error as InstallationDiagnosticError).reason).toBe("version_unconfirmed");
    expect((error as InstallationDiagnosticError).manualUpdateCommand).toBe(
      "/opt/homebrew/bin/omp update",
    );
  });

  it("omits commandText when displayCommand is not explicitly specified", async () => {
    const failed = await runInstallationCommand(
      process.execPath,
      ["-e", "process.exit(1)"],
      process.env,
    ).catch((error) => error);
    expect(failed).toBeInstanceOf(InstallationCommandError);
    expect((failed as InstallationCommandError).commandText).toBeUndefined();
  });
});
