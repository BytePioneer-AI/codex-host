import { describe, expect, it } from "vitest";
import {
  CLIENT_CHANNEL_METHODS,
  CODEX_INSTALLATION_METHOD,
  CODEX_INSTALLATION_START_METHOD,
  CODEX_INSTALLATION_STATUS_METHOD,
  CODEX_STATUS_METHOD,
  CONSOLE_HOST_METHODS,
  HARNESS_INSTALLATION_MUTATION_TIMEOUT_MS,
  codexInstallationParamsSchema,
  codexStatusResultSchema,
  harnessInstallationRequestTimeoutMs,
} from "../src/index.js";

describe("codex engine shared contracts", () => {
  it("registers codex engine RPC methods in client and console allowlists", () => {
    for (const method of [
      CODEX_STATUS_METHOD,
      CODEX_INSTALLATION_METHOD,
      CODEX_INSTALLATION_START_METHOD,
      CODEX_INSTALLATION_STATUS_METHOD,
    ]) {
      expect(CLIENT_CHANNEL_METHODS).toContain(method);
      expect(CONSOLE_HOST_METHODS).toContain(method);
    }
  });

  it("applies mutation timeouts only to install/update codex installation requests", () => {
    expect(
      harnessInstallationRequestTimeoutMs(CODEX_INSTALLATION_METHOD, { action: "check" }),
    ).toBeUndefined();
    expect(
      harnessInstallationRequestTimeoutMs(CODEX_INSTALLATION_METHOD, { action: "install" }),
    ).toBe(HARNESS_INSTALLATION_MUTATION_TIMEOUT_MS);
    expect(
      harnessInstallationRequestTimeoutMs(CODEX_INSTALLATION_METHOD, { action: "update" }),
    ).toBe(HARNESS_INSTALLATION_MUTATION_TIMEOUT_MS);
  });

  it("validates params and status schemas", () => {
    expect(
      codexInstallationParamsSchema.safeParse({ action: "install", confirmedVersion: "1.0.0" })
        .success,
    ).toBe(false);
    expect(
      codexInstallationParamsSchema.safeParse({ action: "update", confirmedVersion: "0.170.0" })
        .success,
    ).toBe(true);
    const parsed = codexStatusResultSchema.parse({
      status: "outdated",
      source: "cli",
      installChannel: "npm",
      executablePath: null,
      version: "0.150.0",
      minimumVersion: "0.161.0",
      rejectedCandidate: {
        executablePath: "/usr/local/bin/codex",
        version: "0.150.0",
        reason: "outdated",
      },
      running: false,
    });
    expect(parsed.status).toBe("outdated");
    expect(parsed.rejectedCandidate?.version).toBe("0.150.0");
  });
});
