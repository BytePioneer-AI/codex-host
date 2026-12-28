import { afterEach, describe, expect, it } from "vitest";

import {
  disclaimedMacosAppInvocation,
  LAUNCHER_EXEC_DISCLAIMED_ENV,
  LAUNCHER_EXECUTABLE_ENV,
} from "../src/invocation.js";

describe("disclaimedMacosAppInvocation", () => {
  const originalLauncher = process.env[LAUNCHER_EXECUTABLE_ENV];
  const originalCapability = process.env[LAUNCHER_EXEC_DISCLAIMED_ENV];

  afterEach(() => {
    if (originalLauncher === undefined) delete process.env[LAUNCHER_EXECUTABLE_ENV];
    else process.env[LAUNCHER_EXECUTABLE_ENV] = originalLauncher;
    if (originalCapability === undefined) delete process.env[LAUNCHER_EXEC_DISCLAIMED_ENV];
    else process.env[LAUNCHER_EXEC_DISCLAIMED_ENV] = originalCapability;
  });

  const launcherEnv = {
    [LAUNCHER_EXECUTABLE_ENV]: "/Applications/codexhost.app/Contents/MacOS/codexhost",
    [LAUNCHER_EXEC_DISCLAIMED_ENV]: "1",
  };

  it.each([
    [
      "main external .app bundle",
      "/Applications/WorkBuddy AI.app/Contents/MacOS/Electron",
      ["--eval", "script", "/cli"],
    ],
    [
      "nested Helper .app bundle",
      "/Applications/ZCode.app/Contents/Frameworks/ZCode Helper.app/Contents/MacOS/ZCode Helper",
      ["/cli/zcode.cjs", "app-server", "--stdio"],
    ],
  ])("wraps %s on darwin when launcher capability is explicitly provided", (_label, cmd, args) => {
    expect(disclaimedMacosAppInvocation(cmd, args, launcherEnv, "darwin")).toEqual({
      command: launcherEnv[LAUNCHER_EXECUTABLE_ENV],
      arguments: ["internal", "exec-disclaimed", "--", cmd, ...args],
      windowsVerbatimArguments: false,
    });
  });

  it("ignores global process.env when explicit environment omits launcher capability", () => {
    process.env[LAUNCHER_EXECUTABLE_ENV] = launcherEnv[LAUNCHER_EXECUTABLE_ENV];
    process.env[LAUNCHER_EXEC_DISCLAIMED_ENV] = "1";

    const command = "/Applications/WorkBuddy AI.app/Contents/MacOS/Electron";
    expect(disclaimedMacosAppInvocation(command, ["--acp"], {}, "darwin")).toEqual({
      command,
      arguments: ["--acp"],
      windowsVerbatimArguments: false,
    });
  });

  it.each([
    [
      "missing capability flag",
      "/Applications/WorkBuddy AI.app/Contents/MacOS/Electron",
      { [LAUNCHER_EXECUTABLE_ENV]: "/Applications/codexhost.app/Contents/MacOS/codexhost" },
      "darwin" as const,
    ],
    [
      "capability flag not equal to 1",
      "/Applications/WorkBuddy AI.app/Contents/MacOS/Electron",
      {
        [LAUNCHER_EXECUTABLE_ENV]: "/Applications/codexhost.app/Contents/MacOS/codexhost",
        [LAUNCHER_EXEC_DISCLAIMED_ENV]: "0",
      },
      "darwin" as const,
    ],
    [
      "relative launcher path",
      "/Applications/WorkBuddy AI.app/Contents/MacOS/Electron",
      { [LAUNCHER_EXECUTABLE_ENV]: "codexhost", [LAUNCHER_EXEC_DISCLAIMED_ENV]: "1" },
      "darwin" as const,
    ],
    [
      "non-darwin platform",
      "/Applications/WorkBuddy AI.app/Contents/MacOS/Electron",
      launcherEnv,
      "linux" as const,
    ],
    ["plain CLI binary", "/opt/homebrew/bin/node", launcherEnv, "darwin" as const],
    [
      "relative .app path",
      "WorkBuddy AI.app/Contents/MacOS/Electron",
      launcherEnv,
      "darwin" as const,
    ],
    [
      "app Resources binary outside Contents/MacOS",
      "/Applications/WorkBuddy AI.app/Contents/Resources/cli/bin/codebuddy",
      launcherEnv,
      "darwin" as const,
    ],
    [
      "path traversal escaping Contents/MacOS",
      "/Applications/WorkBuddy AI.app/Contents/MacOS/../Resources/node",
      launcherEnv,
      "darwin" as const,
    ],
    [
      "codexhost.app itself",
      "/Applications/codexhost.app/Contents/MacOS/codexhost",
      launcherEnv,
      "darwin" as const,
    ],
    [
      "CodexHost.app (case-insensitive)",
      "/Applications/CodexHost.app/Contents/MacOS/CodexHost",
      launcherEnv,
      "darwin" as const,
    ],
    [
      "helper nested inside codexhost.app",
      "/Applications/codexhost.app/Contents/Helpers/CodexHost.app/Contents/MacOS/CodexHost",
      launcherEnv,
      "darwin" as const,
    ],
  ])("passes through unchanged for %s", (_label, command, environment, platform) => {
    expect(disclaimedMacosAppInvocation(command, ["--flag"], environment, platform)).toEqual({
      command,
      arguments: ["--flag"],
      windowsVerbatimArguments: false,
    });
  });
});
