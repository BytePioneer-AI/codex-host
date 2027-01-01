import { describe, expect, it, vi } from "vitest";
import {
  isWindowsWslUncPath,
  resolveAntigravityProcessCwd,
} from "../src/antigravity-process-cwd.js";
import { runCli } from "../src/command.js";

describe("Antigravity process cwd", () => {
  it.each([
    "\\\\wsl.localhost\\Ubuntu\\home\\user\\project",
    "\\\\wsl$\\Ubuntu\\home\\user\\project",
    "//wsl.localhost/Ubuntu/home/user/project",
    "\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\user\\project",
    "//?/UNC/wsl$/Ubuntu/home/user/project",
  ])("recognizes WSL UNC path %s", (value) => {
    expect(isWindowsWslUncPath(value)).toBe(true);
  });

  it.each(["C:\\project", "/home/user/project", "\\\\server\\share\\project"])(
    "does not recognize local or unrelated path %s",
    (value) => expect(isWindowsWslUncPath(value)).toBe(false),
  );

  it("uses a local Windows home for a WSL UNC process cwd", () => {
    const localHome = process.cwd();
    expect(
      resolveAntigravityProcessCwd(
        "\\\\wsl.localhost\\Ubuntu\\home\\user\\project",
        { USERPROFILE: localHome },
        "win32",
      ),
    ).toBe(localHome);
  });

  it("matches Windows home environment variables case-insensitively and skips UNC or missing candidates", () => {
    const localHome = process.cwd();
    expect(
      resolveAntigravityProcessCwd(
        "\\\\wsl.localhost\\Ubuntu\\home\\user\\project",
        { UserProfile: localHome },
        "win32",
      ),
    ).toBe(localHome);

    expect(
      resolveAntigravityProcessCwd(
        "\\\\wsl.localhost\\Ubuntu\\home\\user\\project",
        {
          USERPROFILE: "\\\\wsl.localhost\\Ubuntu\\home\\user",
          HomeDrive: localHome.slice(0, 1),
          HomePath: localHome.slice(1),
        },
        "win32",
      ),
    ).toBe(localHome);
  });

  it("preserves non-Windows and non-WSL paths", () => {
    const windowsPath = "C:\\project";
    const wslPath = "\\\\wsl.localhost\\Ubuntu\\home\\user\\project";
    expect(resolveAntigravityProcessCwd(windowsPath, {}, "win32")).toBe(windowsPath);
    expect(resolveAntigravityProcessCwd(wslPath, { USERPROFILE: process.cwd() }, "linux")).toBe(
      wslPath,
    );
  });

  it("spawns runCli in a local directory for Windows WSL UNC workspaces", async () => {
    const localHome = process.cwd();
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const observedCwd = await runCli(
        process.execPath,
        ["-e", "process.stdout.write(process.cwd())"],
        "\\\\wsl.localhost\\Ubuntu\\home\\user\\project",
        { ...process.env, USERPROFILE: localHome },
        5_000,
        new AbortController().signal,
      );
      expect(observedCwd).toBe(localHome);
    } finally {
      platformSpy.mockRestore();
    }
  });
});
