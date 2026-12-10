import { spawnSync, type ChildProcess } from "node:child_process";
import { accessSync, constants, readlinkSync, statSync, type Stats } from "node:fs";
import type * as filesystem from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  deepSeekEnvironment,
  deepSeekProcessInvocation,
  killDeepSeekProcessTree,
  resolveDeepSeekCommand,
  resolveWindowsTaskkillPath,
} from "../src/executable.js";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof filesystem>();
  const overrides = { accessSync: vi.fn(), readlinkSync: vi.fn(), statSync: vi.fn() };
  return { ...original, ...overrides, default: { ...original, ...overrides } };
});
vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }));

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
const entries = new Map<string, "file" | "directory">();

function platform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

beforeEach(() => {
  entries.clear();
  vi.mocked(readlinkSync).mockImplementation(() => {
    throw new Error("EINVAL");
  });
  vi.mocked(accessSync).mockImplementation((file) => {
    if (!entries.has(String(file))) throw new Error("ENOENT");
  });
  vi.mocked(statSync).mockImplementation(
    (file) =>
      ({
        isFile: () => entries.get(String(file)) === "file",
      }) as Stats,
  );
});

afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform);
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("DeepSeek executable helpers", () => {
  it("resolves taskkill from SystemRoot without consulting PATH", () => {
    expect(
      resolveWindowsTaskkillPath({
        PATH: String.raw`C:\attacker`,
        SystemRoot: String.raw`C:\Windows`,
      }),
    ).toBe(String.raw`C:\Windows\System32\taskkill.exe`);
    expect(() => resolveWindowsTaskkillPath({ SystemRoot: "relative" })).toThrow("SystemRoot");
  });

  it("accepts Windows system directory aliases but rejects PATH-only and relative values", () => {
    expect(resolveWindowsTaskkillPath({ systemroot: "D:/Windows" })).toBe(
      String.raw`D:\Windows\System32\taskkill.exe`,
    );
    expect(resolveWindowsTaskkillPath({ WINDIR: String.raw`C:\Windows` })).toBe(
      String.raw`C:\Windows\System32\taskkill.exe`,
    );
    for (const env of [
      {},
      { PATH: "C:\\Windows" },
      { SystemRoot: "C:Windows" },
      { SystemRoot: "\\Windows" },
      { SystemRoot: "" },
    ]) {
      expect(() => resolveWindowsTaskkillPath(env)).toThrow("SystemRoot");
    }
  });

  it("honors explicit executable identity and skips directories on POSIX PATH", () => {
    platform("linux");
    entries.set("/bin/dsh", "file");
    entries.set("./custom/dsh", "file");
    entries.set("relative\\dsh", "file");
    expect(resolveDeepSeekCommand("/missing/dsh", { PATH: "/bin" })).toBeNull();
    expect(resolveDeepSeekCommand("./custom/dsh", { PATH: "/bin" })).toEqual({
      command: "./custom/dsh",
      arguments: [],
      kind: "configured",
    });
    expect(resolveDeepSeekCommand("relative\\dsh", {})).toEqual({
      command: "relative\\dsh",
      arguments: [],
      kind: "configured",
    });
    entries.set("/first/dsh", "directory");
    expect(resolveDeepSeekCommand(undefined, { PATH: '  :"/first": /bin : /last ' })).toEqual({
      command: "/bin/dsh",
      arguments: [],
      kind: "dsh",
    });
    expect(accessSync).toHaveBeenCalledWith("/bin/dsh", constants.X_OK);
  });

  it("finds a user-bin dsh with a GUI PATH", () => {
    platform("darwin");
    const environment = { HOME: "/user", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
    const command = "/user/.local/bin/dsh";
    entries.set(command, "file");

    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command,
      arguments: [],
      kind: "dsh",
    });
    expect(resolveDeepSeekCommand("/missing/dsh", environment)).toBeNull();
    entries.set("/usr/bin/dsh", "file");
    expect(resolveDeepSeekCommand(undefined, environment)?.command).toBe("/usr/bin/dsh");
  });

  it("gives a linked DSH installation's Node priority over the alias directory", () => {
    const command = "/user/.local/bin/dsh";
    const runtimeDirectory = "/user/.local/node24/bin";
    const environment = { PATH: `/user/.local/bin:/usr/bin:${runtimeDirectory}` };
    entries.set(`${runtimeDirectory}/node`, "file");
    vi.mocked(readlinkSync).mockReturnValue("../node24/bin/dsh");

    const childEnvironment = deepSeekEnvironment(command, environment, "darwin");
    expect(childEnvironment.PATH?.split(":")[0]).toBe(runtimeDirectory);
    expect(
      childEnvironment.PATH?.split(":").filter((entry) => entry === runtimeDirectory),
    ).toHaveLength(1);
    expect(environment.PATH).toBe(`/user/.local/bin:/usr/bin:${runtimeDirectory}`);
  });

  it("uses local offline npx only when dsh is absent", () => {
    platform("linux");
    entries.set("/bin/npx", "file");
    expect(resolveDeepSeekCommand(undefined, { PATH: "/bin" })).toEqual({
      command: "/bin/npx",
      arguments: ["--offline", "--no-install", "@deepseek-ai/dsh"],
      kind: "npx",
    });
    expect(resolveDeepSeekCommand(undefined, {})).toBeNull();
  });

  it("uses Windows case-insensitive environment names, PATHEXT and quoted PATH entries", () => {
    platform("win32");
    entries.set(String.raw`C:\npm\dsh.CMD`, "file");
    expect(
      resolveDeepSeekCommand(undefined, { Path: ' ; "C:\\npm" ; ', PATHEXT: " .EXE ; ; .CMD " }),
    ).toEqual({ command: String.raw`C:\npm\dsh.CMD`, arguments: [], kind: "dsh" });
    expect(accessSync).toHaveBeenCalledWith(String.raw`C:\npm\dsh.CMD`, constants.F_OK);
    entries.set(String.raw`C:\npm\custom.exe`, "file");
    expect(resolveDeepSeekCommand("custom.exe", { PATH: String.raw`C:\npm` })).toEqual({
      command: String.raw`C:\npm\custom.exe`,
      arguments: [],
      kind: "configured",
    });
    entries.delete(String.raw`C:\npm\dsh.CMD`);
    entries.set(String.raw`C:\npm\npx.cmd`, "file");
    expect(resolveDeepSeekCommand(undefined, { PATH: String.raw`C:\npm` })).toMatchObject({
      command: String.raw`C:\npm\npx.cmd`,
      kind: "npx",
    });
  });

  it("discovers the Windows DeepSeek Harness desktop CLI via uninstall registry and default fallback", () => {
    platform("win32");
    const desktopShim = String.raw`D:\DSH\app\resources\runtime\cli\bin\dsh.cmd`;
    const defaultShim = String.raw`C:\Users\alice\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`;
    const npx = String.raw`C:\npm\npx.cmd`;
    const environment = {
      PATH: String.raw`C:\npm`,
      SystemRoot: String.raw`C:\Windows`,
      LOCALAPPDATA: String.raw`C:\Users\alice\AppData\Local`,
    };
    entries.set(desktopShim, "file");
    entries.set(npx, "file");
    vi.mocked(spawnSync).mockReturnValue({
      status: 0,
      signal: null,
      stdout:
        "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1bf39983-50d0-5fe0-9ef4-cece76f67c5e\r\n" +
        "    InstallLocation    REG_SZ    D:\\DSH\\app\r\n\r\n",
    } as ReturnType<typeof spawnSync>);

    // Explicit missing command never falls back to desktop or npx.
    expect(resolveDeepSeekCommand(String.raw`C:\missing\dsh.cmd`, environment)).toBeNull();
    expect(spawnSync).not.toHaveBeenCalled();

    // PATH dsh takes precedence over desktop without querying the registry.
    entries.set(String.raw`C:\npm\dsh.CMD`, "file");
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: String.raw`C:\npm\dsh.CMD`,
      arguments: [],
      kind: "dsh",
    });
    expect(spawnSync).not.toHaveBeenCalled();
    entries.delete(String.raw`C:\npm\dsh.CMD`);

    // Absent PATH dsh discovers desktop shim via UTF-8 hidden System32 chcp + reg.exe query.
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: desktopShim,
      arguments: [],
      kind: "dsh",
    });
    expect(spawnSync).toHaveBeenCalledWith(
      String.raw`C:\Windows\System32\cmd.exe`,
      [
        "/d",
        "/v:off",
        "/s",
        "/c",
        String.raw`""C:\Windows\System32\chcp.com" 65001>nul && "C:\Windows\System32\reg.exe" query "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\1bf39983-50d0-5fe0-9ef4-cece76f67c5e" /v InstallLocation"`,
      ],
      expect.objectContaining({
        encoding: "utf8",
        windowsHide: true,
        windowsVerbatimArguments: true,
        timeout: expect.any(Number),
      }),
    );

    // Unicode (Chinese) InstallLocation paths are preserved and resolved.
    const unicodeShim = String.raw`D:\测试目录\深寻 Harness\resources\runtime\cli\bin\dsh.cmd`;
    entries.set(unicodeShim, "file");
    vi.mocked(spawnSync).mockReturnValueOnce({
      status: 0,
      signal: null,
      stdout:
        "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1bf39983-50d0-5fe0-9ef4-cece76f67c5e\r\n" +
        "    InstallLocation    REG_SZ    D:\\测试目录\\深寻 Harness\r\n\r\n",
    } as ReturnType<typeof spawnSync>);
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: unicodeShim,
      arguments: [],
      kind: "dsh",
    });
    entries.delete(unicodeShim);

    // Stale registry entry falls back to default LocalAppData desktop install, then offline npx.
    entries.delete(desktopShim);
    entries.set(defaultShim, "file");
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: defaultShim,
      arguments: [],
      kind: "dsh",
    });
    entries.delete(defaultShim);
    expect(resolveDeepSeekCommand(undefined, environment)).toMatchObject({
      command: npx,
      kind: "npx",
    });

    // Missing, timed-out, or relative registry responses fall through to offline npx cleanly.
    for (const failure of [
      { status: 1, signal: null, stdout: "" },
      { status: null, signal: "SIGTERM", error: new Error("ETIMEDOUT") },
      { status: 0, signal: null, stdout: "    InstallLocation    REG_SZ    relative\\app\r\n" },
    ]) {
      vi.mocked(spawnSync).mockReturnValueOnce(failure as ReturnType<typeof spawnSync>);
      expect(resolveDeepSeekCommand(undefined, environment)).toMatchObject({
        command: npx,
        kind: "npx",
      });
    }
  });

  it("discovers the macOS DeepSeek Harness desktop bundle after PATH and before offline npx", () => {
    platform("darwin");
    const systemApp = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
    const userApp =
      "/Users/alice/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
    const environment = { HOME: "/Users/alice", PATH: "/usr/bin" };
    entries.set("/usr/bin/npx", "file");

    // Without desktop bundle, falls back to offline npx without spawning reg.exe.
    expect(resolveDeepSeekCommand(undefined, environment)).toMatchObject({
      command: "/usr/bin/npx",
      kind: "npx",
    });
    expect(spawnSync).not.toHaveBeenCalled();

    // User Applications bundle is found when /Applications has no bundle.
    entries.set(userApp, "file");
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: userApp,
      arguments: [],
      kind: "dsh",
    });

    // /Applications bundle takes precedence over ~/Applications.
    entries.set(systemApp, "file");
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: systemApp,
      arguments: [],
      kind: "dsh",
    });

    // Standard CLI install roots still win over the desktop bundle.
    entries.set("/Users/alice/.local/bin/dsh", "file");
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: "/Users/alice/.local/bin/dsh",
      arguments: [],
      kind: "dsh",
    });
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("prepends absolute executable directories on PATH without adding relative entries", () => {
    const posix = deepSeekEnvironment("/nvm/v22/bin/dsh", { PATH: "/usr/bin:/bin" }, "linux");
    expect(posix.PATH?.split(":")[0]).toBe("/nvm/v22/bin");

    const relative = deepSeekEnvironment("dsh", { PATH: "/usr/bin" }, "linux");
    expect(relative.PATH?.split(":")).not.toContain(".");

    const win = deepSeekEnvironment(
      String.raw`c:\nvm\v22\dsh.cmd`,
      { Path: String.raw`C:\NVM\V22;C:\Windows\System32` },
      "win32",
    );
    expect(
      win.Path?.split(";").filter((entry) => entry.toLowerCase() === String.raw`c:\nvm\v22`),
    ).toHaveLength(1);
  });

  it("quotes Windows shims and preserves direct native invocations", () => {
    const args = ["web", "a b", "100%", 'a"b'];
    expect(
      deepSeekProcessInvocation("dsh.cmd", args, { COMSPEC: "custom-cmd.exe" }, "win32"),
    ).toEqual({
      command: "custom-cmd.exe",
      windowsVerbatimArguments: true,
      arguments: ["/d", "/v:off", "/s", "/c", '""dsh.cmd" "web" "a b" "100"^%"" "a""b""'],
    });
    expect(deepSeekProcessInvocation("dsh.bat", [], {}, "win32").command).toBe("cmd.exe");
    expect(deepSeekProcessInvocation("dsh.exe", args, {}, "win32")).toEqual({
      command: "dsh.exe",
      arguments: args,
      windowsVerbatimArguments: false,
    });
    expect(deepSeekProcessInvocation("dsh.cmd", args, {}, "linux")).toEqual({
      command: "dsh.cmd",
      arguments: args,
      windowsVerbatimArguments: false,
    });
    expect(deepSeekProcessInvocation("dsh", [], {}).windowsVerbatimArguments).toBe(false);
  });

  it("never starts taskkill for a child that has no process id", () => {
    const kill = vi.fn();
    for (const state of [
      { exitCode: 0, signalCode: null },
      { exitCode: null, signalCode: "SIGTERM" },
    ]) {
      killDeepSeekProcessTree({ ...state, kill } as unknown as ChildProcess, "win32", 5);
    }
    expect(kill).not.toHaveBeenCalled();
    killDeepSeekProcessTree(
      { exitCode: null, signalCode: null, kill } as unknown as ChildProcess,
      "win32",
      5,
    );
    expect(kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("targets only the owned POSIX process group and propagates permission failures", () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const child = { pid: 1234 } as ChildProcess;
    killDeepSeekProcessTree(child, "linux", 5);
    expect(kill).toHaveBeenCalledWith(-1234, "SIGKILL");
    kill.mockImplementationOnce(() => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    expect(() => killDeepSeekProcessTree(child, "darwin", 5)).not.toThrow();
    for (const error of [
      Object.assign(new Error("permission"), { code: "EPERM" }),
      null,
      "failure",
    ]) {
      kill.mockImplementationOnce(() => {
        throw error;
      });
      expect(() => killDeepSeekProcessTree(child, "linux", 5)).toThrow();
    }
  });

  it("uses bounded hidden taskkill for the owned Windows tree and reports failures", () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    vi.mocked(spawnSync).mockReturnValue({ status: 0, signal: null } as ReturnType<
      typeof spawnSync
    >);
    const child = { pid: 1234 } as ChildProcess;
    killDeepSeekProcessTree(child, "win32", 50);
    expect(spawnSync).toHaveBeenCalledWith(
      String.raw`C:\Windows\System32\taskkill.exe`,
      ["/pid", "1234", "/t", "/f"],
      { stdio: "ignore", windowsHide: true, timeout: 50 },
    );
    vi.mocked(spawnSync).mockReturnValue({ status: 128, signal: null } as ReturnType<
      typeof spawnSync
    >);
    expect(() => killDeepSeekProcessTree(child, "win32", 50)).toThrow("status 128");
    vi.mocked(spawnSync).mockReturnValue({ status: 1, signal: null } as ReturnType<
      typeof spawnSync
    >);
    expect(() => killDeepSeekProcessTree(child, "win32", 50)).toThrow("status 1");
    vi.mocked(spawnSync).mockReturnValue({ status: null, signal: "SIGTERM" } as ReturnType<
      typeof spawnSync
    >);
    expect(() => killDeepSeekProcessTree(child, "win32", 50)).toThrow("signal SIGTERM");
    const error = new Error("taskkill could not start");
    vi.mocked(spawnSync).mockReturnValue({ error } as ReturnType<typeof spawnSync>);
    expect(() => killDeepSeekProcessTree(child, "win32", 50)).toThrow(error);
  });
});
