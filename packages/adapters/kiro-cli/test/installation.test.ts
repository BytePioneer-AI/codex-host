import { describe, expect, it, vi } from "vitest";

import { createKiroInstallation, parseKiroUpdateCheckOutput } from "../src/installation.js";

describe("parseKiroUpdateCheckOutput", () => {
  it("parses up-to-date output from kiro-cli 3.13.0", () => {
    expect(
      parseKiroUpdateCheckOutput(
        "Checking for updates...\nYou are on the current version (3.13.0)",
        "3.13.0",
      ),
    ).toEqual({
      latestVersion: "3.13.0",
      updateAvailable: false,
    });
  });

  it("parses newer available version", () => {
    expect(
      parseKiroUpdateCheckOutput(
        "Checking for updates...\nUpdate available: 3.13.0 -> 3.14.2",
        "3.13.0",
      ),
    ).toEqual({
      latestVersion: "3.14.2",
      updateAvailable: true,
    });
  });

  it("returns unknown latestVersionKind when output has no parseable version", () => {
    expect(parseKiroUpdateCheckOutput("Unable to determine release", "3.13.0")).toEqual({
      latestVersion: "Unknown",
      updateAvailable: false,
      latestVersionKind: "unknown",
    });
  });
});

describe("createKiroInstallation", () => {
  it("checks version via update --check and executes kiro-cli update on writable standalone installs", async () => {
    let installedVersion = "3.13.0";
    const run = vi.fn(async (_exec: string, args: readonly string[]) => {
      if (args[0] === "--version") return `kiro-cli ${installedVersion}`;
      if (args[0] === "update" && args[1] === "--check") {
        return installedVersion === "3.13.0"
          ? "Update available: 3.13.0 -> 3.14.0"
          : `You are on the current version (${installedVersion})`;
      }
      if (args[0] === "update") {
        installedVersion = "3.14.0";
        return "Updated to 3.14.0";
      }
      throw new Error(`Unexpected args: ${args.join(" ")}`);
    });

    const installation = createKiroInstallation({}, "/Users/dev/.local/bin/kiro-cli", {
      resolveExecutable: () => "/Users/dev/.local/bin/kiro-cli",
      run,
      resolveRealpath: async (p) => p,
      isWritablePath: async () => true,
    });

    const before = await installation("check");
    expect(before).toEqual({
      currentVersion: "3.13.0",
      latestVersion: "3.14.0",
      updateAvailable: true,
      canUpdate: true,
    });

    const after = await installation("update");
    expect(after).toEqual({
      currentVersion: "3.14.0",
      latestVersion: "3.14.0",
      updateAvailable: false,
      canUpdate: true,
    });
    expect(run).toHaveBeenCalledWith("/Users/dev/.local/bin/kiro-cli", ["update"], 1_800_000);
  });

  it("marks package-manager or read-only installations as canUpdate: false and refuses update", async () => {
    const run = vi.fn(async (_exec: string, args: readonly string[]) => {
      if (args[0] === "--version") return "kiro-cli 3.13.0";
      if (args[0] === "update" && args[1] === "--check") {
        return "Update available: 3.13.0 -> 3.14.0";
      }
      throw new Error("Should not run update");
    });

    const installation = createKiroInstallation({}, "/opt/homebrew/bin/kiro-cli", {
      resolveExecutable: () => "/opt/homebrew/bin/kiro-cli",
      run,
      resolveRealpath: async () => "/opt/homebrew/Cellar/kiro-cli/3.13.0/bin/kiro-cli",
      isWritablePath: async () => true,
    });

    const checked = await installation("check");
    expect(checked).toMatchObject({
      currentVersion: "3.13.0",
      latestVersion: "3.14.0",
      updateAvailable: true,
      canUpdate: false,
      messageCode: "kiro-manual-update",
      notice: {
        en: expect.stringContaining("package manager"),
        "zh-CN": expect.stringContaining("包管理器"),
      },
    });

    await expect(installation("update")).rejects.toThrow(/package manager/i);

    const caskInstallation = createKiroInstallation({}, "/usr/local/bin/kiro-cli", {
      resolveExecutable: () => "/usr/local/bin/kiro-cli",
      run,
      resolveRealpath: async () => "/usr/local/Caskroom/kiro-cli/3.13.0/kiro-cli",
      isWritablePath: async () => true,
    });
    await expect(caskInstallation("check")).resolves.toMatchObject({
      canUpdate: false,
      messageCode: "kiro-manual-update",
    });
  });

  it("degrades safely with latestVersionKind unknown when update --check fails", async () => {
    const run = vi.fn(async (_exec: string, args: readonly string[]) => {
      if (args[0] === "--version") return "kiro-cli 3.13.0";
      throw new Error("offline");
    });

    const installation = createKiroInstallation({}, "/Users/dev/.local/bin/kiro-cli", {
      resolveExecutable: () => "/Users/dev/.local/bin/kiro-cli",
      run,
      resolveRealpath: async (p) => p,
      isWritablePath: async () => true,
    });

    await expect(installation("check")).resolves.toMatchObject({
      currentVersion: "3.13.0",
      latestVersion: "Unknown",
      latestVersionKind: "unknown",
      updateAvailable: false,
      canUpdate: false,
      messageCode: "kiro-update-check-failed",
    });
  });
});
