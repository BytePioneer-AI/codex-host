import { describe, expect, it } from "vitest";

import {
  OFFICIAL_REMOTE_CONTROL_DISABLED_ENV,
  needsOfficialRemoteControlDisabled,
  officialAppServerEnvironment,
} from "../src/official-remote-control.js";

const sharedHome = "/Users/example/.codex";
const separateHome = "/Users/example/.codexhost/profiles/work";

describe("managed app-server Remote Control registration", () => {
  it("disables upstream registration when the managed launch shares the desktop app's home", () => {
    expect(
      needsOfficialRemoteControlDisabled({ codexHome: sharedHome, sharedCodexHome: sharedHome }),
    ).toBe(true);
    const environment = officialAppServerEnvironment(
      { PATH: "/usr/bin" },
      { codexHome: sharedHome, sharedCodexHome: sharedHome },
    );
    expect(environment[OFFICIAL_REMOTE_CONTROL_DISABLED_ENV]).toBe("1");
  });

  it("keeps Remote Control for a separate CODEX_HOME, which has its own installation identity", () => {
    expect(
      needsOfficialRemoteControlDisabled({
        codexHome: separateHome,
        sharedCodexHome: sharedHome,
      }),
    ).toBe(false);
    const environment = { PATH: "/usr/bin" };
    expect(
      officialAppServerEnvironment(environment, {
        codexHome: separateHome,
        sharedCodexHome: sharedHome,
      }),
    ).toBe(environment);
  });

  it("keeps upstream registration for CodexHost's own Remote Control bridge", () => {
    expect(
      needsOfficialRemoteControlDisabled({
        codexHome: sharedHome,
        sharedCodexHome: sharedHome,
        remoteControlBridge: true,
      }),
    ).toBe(false);
  });

  it("keeps the official app's Remote Control enabled while Desktop is attached", () => {
    expect(
      needsOfficialRemoteControlDisabled({
        codexHome: sharedHome,
        sharedCodexHome: sharedHome,
        desktopAttached: true,
      }),
    ).toBe(false);
  });

  it("does not treat an empty shared home as a match", () => {
    expect(needsOfficialRemoteControlDisabled({ codexHome: sharedHome, sharedCodexHome: "" })).toBe(
      false,
    );
  });

  it("never mutates the environment it was handed", () => {
    const environment = { PATH: "/usr/bin" };
    officialAppServerEnvironment(environment, {
      codexHome: sharedHome,
      sharedCodexHome: sharedHome,
    });
    expect(environment).toEqual({ PATH: "/usr/bin" });
  });
});
