import { execFile, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type * as childProcess from "node:child_process";
import { accessSync, constants, readlinkSync, statSync, type Stats } from "node:fs";
import type * as filesystem from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  deepSeekEnvironment,
  deepSeekNpxVersionFile,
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
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof childProcess>()),
  spawnSync: vi.fn(),
  execFile: vi.fn(),
}));

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
const entries = new Map<string, "file" | "directory">();

function platform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

type ExecFileFailure = Error & {
  code?: string | number | null;
  signal?: NodeJS.Signals | null;
  killed?: boolean;
};
type ExecFileFinish = (
  error: ExecFileFailure | null,
  stdout: Buffer | string,
  stderr: Buffer | string,
) => void;

function queueExecFileResult(result: {
  error?: ExecFileFailure;
  stdout?: Buffer;
  stderr?: Buffer;
  beforeFinish?: () => void;
}): void {
  vi.mocked(execFile).mockImplementationOnce(((
    _command: string,
    _args: string[],
    _options: unknown,
    finish: ExecFileFinish,
  ) => {
    queueMicrotask(() => {
      result.beforeFinish?.();
      finish(
        result.error ?? null,
        result.stdout ?? Buffer.alloc(0),
        result.stderr ?? Buffer.alloc(0),
      );
    });
  }) as typeof execFile);
}

function cp936(hex: string): Buffer {
  return Buffer.from(hex, "hex");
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
        isDirectory: () => entries.get(String(file)) === "directory",
      }) as Stats,
  );
});

afterEach(() => {
  vi.mocked(execFile).mockReset();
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

  it("discovers dsh.cmd under Windows APPDATA\\npm after version-manager roots", () => {
    platform("win32");
    const appData = String.raw`C:\Users\alice\AppData\Roaming`;
    const globalShim = String.raw`C:\Users\alice\AppData\Roaming\npm\dsh.cmd`;
    const pnpmHome = String.raw`D:\pnpm`;
    const versionManagerShim = String.raw`D:\pnpm\dsh.cmd`;
    entries.set(globalShim, "file");

    expect(
      resolveDeepSeekCommand(undefined, {
        APPDATA: appData,
        PNPM_HOME: pnpmHome,
        USERPROFILE: String.raw`C:\Users\alice`,
        PATH: "",
      }),
    ).toEqual({
      command: globalShim,
      arguments: [],
      kind: "dsh",
    });

    entries.set(versionManagerShim, "file");
    expect(
      resolveDeepSeekCommand(undefined, {
        APPDATA: appData,
        PNPM_HOME: pnpmHome,
        USERPROFILE: String.raw`C:\Users\alice`,
        PATH: "",
      }),
    ).toEqual({
      command: versionManagerShim,
      arguments: [],
      kind: "dsh",
    });
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("discovers the Windows DeepSeek Harness desktop CLI in registry and default-folder priority order", () => {
    platform("win32");
    const commandShim = String.raw`D:\DSH\command-bin\dsh.cmd`;
    const hkcuShim = String.raw`D:\DSH\hkcu-app\resources\runtime\cli\bin\dsh.cmd`;
    const hklmShim = String.raw`C:\Program Files\DeepSeek Harness Custom\resources\runtime\cli\bin\dsh.cmd`;
    const wow64Shim = String.raw`C:\Program Files (x86)\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`;
    const localDefaultShim = String.raw`C:\Users\alice\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`;
    const programFilesShim = String.raw`C:\Program Files\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`;
    const npx = String.raw`C:\npm\npx.cmd`;
    const environment = {
      PATH: String.raw`C:\npm`,
      SystemRoot: String.raw`C:\Windows`,
      LOCALAPPDATA: String.raw`C:\Users\alice\AppData\Local`,
      ProgramFiles: String.raw`C:\Program Files`,
    };
    entries.set(commandShim, "file");
    entries.set(hkcuShim, "file");
    entries.set(hklmShim, "file");
    entries.set(wow64Shim, "file");
    entries.set(localDefaultShim, "file");
    entries.set(programFilesShim, "file");
    entries.set(npx, "file");

    const allRegistryStdout =
      "\r\nHKEY_CURRENT_USER\\Software\\DeepSeekHarness\\Command\r\n" +
      "    Directory    REG_SZ    D:\\DSH\\command-bin\r\n" +
      "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1bf39983-50d0-5fe0-9ef4-cece76f67c5e\r\n" +
      "    InstallLocation    REG_SZ    D:\\DSH\\hkcu-app\r\n" +
      "\r\nHKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1bf39983-50d0-5fe0-9ef4-cece76f67c5e\r\n" +
      "    InstallLocation    REG_SZ    C:\\Program Files\\DeepSeek Harness Custom\r\n" +
      "\r\nHKEY_LOCAL_MACHINE\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1bf39983-50d0-5fe0-9ef4-cece76f67c5e\r\n" +
      "    InstallLocation    REG_SZ    C:\\Program Files (x86)\\DeepSeek Harness\r\n\r\n";

    // status: 1 mirrors real cmd.exe when later keys are missing while earlier ones succeeded.
    vi.mocked(spawnSync).mockReturnValue({
      status: 1,
      signal: null,
      stdout: allRegistryStdout,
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

    // 1. HKCU\Software\DeepSeekHarness\Command (Directory) wins in a single bounded reg.exe batch.
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: commandShim,
      arguments: [],
      kind: "dsh",
      desktopBundle: true,
    });
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync).toHaveBeenCalledWith(
      String.raw`C:\Windows\System32\cmd.exe`,
      [
        "/d",
        "/v:off",
        "/s",
        "/c",
        expect.stringContaining(
          String.raw`"C:\Windows\System32\chcp.com" 65001>nul && ("C:\Windows\System32\reg.exe" query "HKCU\Software\DeepSeekHarness\Command" /v Directory & `,
        ),
      ],
      expect.objectContaining({
        encoding: "utf8",
        windowsHide: true,
        windowsVerbatimArguments: true,
        timeout: expect.any(Number),
      }),
    );

    // 2. HKCU Uninstall -> 3. HKLM Uninstall -> 4. WOW6432Node Uninstall -> 5. LOCALAPPDATA -> 6. ProgramFiles -> 7. npx.
    entries.delete(commandShim);
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: hkcuShim,
      arguments: [],
      kind: "dsh",
      desktopBundle: true,
    });

    entries.delete(hkcuShim);
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: hklmShim,
      arguments: [],
      kind: "dsh",
      desktopBundle: true,
    });

    entries.delete(hklmShim);
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: wow64Shim,
      arguments: [],
      kind: "dsh",
      desktopBundle: true,
    });

    entries.delete(wow64Shim);
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: localDefaultShim,
      arguments: [],
      kind: "dsh",
      desktopBundle: true,
    });

    entries.delete(localDefaultShim);
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: programFilesShim,
      arguments: [],
      kind: "dsh",
      desktopBundle: true,
    });

    entries.delete(programFilesShim);
    expect(resolveDeepSeekCommand(undefined, environment)).toMatchObject({
      command: npx,
      kind: "npx",
    });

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
      desktopBundle: true,
    });
    entries.delete(unicodeShim);

    // Missing, timed-out, or relative registry responses fall through to offline npx cleanly.
    for (const failure of [
      { status: 1, signal: null, stdout: "" },
      { status: null, signal: "SIGTERM", error: new Error("ETIMEDOUT") },
      {
        status: 0,
        signal: null,
        stdout:
          "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1bf39983-50d0-5fe0-9ef4-cece76f67c5e\r\n" +
          "    InstallLocation    REG_SZ    relative\\app\r\n",
      },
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
      desktopBundle: true,
    });

    // /Applications bundle takes precedence over ~/Applications.
    entries.set(systemApp, "file");
    expect(resolveDeepSeekCommand(undefined, environment)).toEqual({
      command: systemApp,
      arguments: [],
      kind: "dsh",
      desktopBundle: true,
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

  it("supports explicit desktop directories without falling back on invalid directories", () => {
    platform("darwin");
    const macApp = "/Custom/DeepSeek Harness.app";
    const macBundled = `${macApp}/Contents/Resources/runtime/cli/bin/dsh`;
    entries.set(macApp, "directory");
    entries.set(macBundled, "file");
    entries.set("/usr/bin/dsh", "file");
    entries.set("/Custom/Empty.app", "directory");

    expect(resolveDeepSeekCommand(macApp, { PATH: "/usr/bin" })).toEqual({
      command: macBundled,
      arguments: [],
      kind: "configured",
      desktopBundle: true,
    });
    expect(resolveDeepSeekCommand("/Custom/Empty.app", { PATH: "/usr/bin" })).toBeNull();

    platform("win32");
    const winDir = String.raw`D:\Apps\DeepSeek Harness`;
    const winBundled = String.raw`D:\Apps\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`;
    entries.set(winDir, "directory");
    entries.set(winBundled, "file");
    entries.set(String.raw`D:\Apps\Empty`, "directory");
    expect(resolveDeepSeekCommand(winDir, {})).toEqual({
      command: winBundled,
      arguments: [],
      kind: "configured",
      desktopBundle: true,
    });
    expect(resolveDeepSeekCommand(String.raw`D:\Apps\Empty`, {})).toBeNull();

    platform("linux");
    const linuxDir = "/opt/DeepSeek Harness";
    const linuxBundled = "/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh";
    entries.set(linuxDir, "directory");
    entries.set(linuxBundled, "file");
    entries.set("/opt/Empty", "directory");
    expect(resolveDeepSeekCommand(linuxDir, {})).toEqual({
      command: linuxBundled,
      arguments: [],
      kind: "configured",
      desktopBundle: true,
    });
    expect(resolveDeepSeekCommand("/opt/Empty", {})).toBeNull();
  });

  it("identifies a PATH symlink pointing to the desktop-bundled CLI shim", () => {
    platform("darwin");
    const linked = "/usr/local/bin/dsh";
    const desktopShim = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
    entries.set(linked, "file");
    vi.mocked(readlinkSync).mockImplementation((file) => {
      if (String(file) === linked) return desktopShim;
      throw new Error("EINVAL");
    });

    expect(resolveDeepSeekCommand(undefined, { PATH: "/usr/local/bin" })).toEqual({
      command: linked,
      arguments: [],
      kind: "dsh",
      desktopBundle: true,
    });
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

  it("never starts taskkill for a child that has no process id", async () => {
    const kill = vi.fn();
    for (const state of [
      { exitCode: 0, signalCode: null },
      { exitCode: null, signalCode: "SIGTERM" },
    ]) {
      await killDeepSeekProcessTree({ ...state, kill } as unknown as ChildProcess, "win32", 5);
    }
    expect(kill).not.toHaveBeenCalled();
    await killDeepSeekProcessTree(
      { exitCode: null, signalCode: null, kill } as unknown as ChildProcess,
      "win32",
      5,
    );
    expect(kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(spawnSync).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });

  it("targets only the owned POSIX process group and propagates permission failures", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const child = { pid: 1234 } as ChildProcess;
    await killDeepSeekProcessTree(child, "linux", 5);
    expect(kill).toHaveBeenCalledWith(-1234, "SIGKILL");
    kill.mockImplementationOnce(() => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    await expect(killDeepSeekProcessTree(child, "darwin", 5)).resolves.toBeUndefined();
    for (const error of [
      Object.assign(new Error("permission"), { code: "EPERM" }),
      null,
      "failure",
    ]) {
      kill.mockImplementationOnce(() => {
        throw error;
      });
      await expect(killDeepSeekProcessTree(child, "linux", 5)).rejects.toThrow();
    }
  });

  it("accepts a partial Windows tree stop only for confirmed missing descendants of the terminated root", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const child = { pid: 1234, exitCode: null, signalCode: null } as ChildProcess;
    const around = cp936("28caf4d3da20"); // "(属于 "
    const suffix = cp936("20d7d3bdf8b3cc29b5c4bdf8b3cca1a3"); // " 子进程)的进程。"
    const success = (root: number, parent: number): Buffer =>
      Buffer.concat([
        cp936("b3c9b9a63a20d2d1d6d5d6b920"), // "成功: 已终止 "
        Buffer.from(`PID ${root} `),
        around,
        Buffer.from(`PID ${parent}`),
        suffix,
      ]);
    const errorLine = (pid: number, parent: number): Buffer =>
      Buffer.concat([
        cp936("b4edcef33a20cedeb7a8d6d5d6b920"), // "错误: 无法终止 "
        Buffer.from(`PID ${pid} `),
        around,
        Buffer.from(`PID ${parent}`),
        suffix,
      ]);
    const reason = cp936("d4add2f23a20c3bbd3d0b4cbc8cecef1b5c4cab5c0fdd4dad4cbd0d0a1a3"); // "原因: 没有此任务的实例在运行。"
    const stderr = Buffer.concat([
      errorLine(3456, 2345),
      Buffer.from("\r\n"),
      reason,
      Buffer.from("\r\n"),
      errorLine(2345, 1234),
      Buffer.from("\r\n"),
      reason,
    ]);
    const stop = (
      out = success(1234, process.pid),
      err = stderr,
      beforeFinish?: () => void,
    ): Promise<void> => {
      queueExecFileResult({
        error: Object.assign(new Error("taskkill failed"), { code: 128, killed: false }),
        stdout: out,
        stderr: err,
        ...(beforeFinish ? { beforeFinish } : {}),
      });
      return killDeepSeekProcessTree(child, "win32", 50);
    };
    const gone = () => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    };
    const probe = vi.spyOn(process, "kill").mockImplementation(gone);
    await expect(stop()).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledWith(3456, 0);
    expect(probe).toHaveBeenCalledWith(2345, 0);
    const englishSuccess = Buffer.from(
      `SUCCESS: The process with PID 1234 (child process of PID ${process.pid}) has been terminated.`,
    );
    const englishStderr = Buffer.from(
      [
        "ERROR: The process with PID 3456 (child process of PID 2345) could not be terminated.",
        "Reason: Access is denied.",
        "ERROR: The process with PID 2345 (child process of PID 1234) could not be terminated.",
        "Reason: Access is denied.",
      ].join("\r\n"),
    );
    const truncatedSuccess = Buffer.concat([
      cp936("b3c9b9a63a20d2d1d6d5d6b920"),
      Buffer.from("PID 1234 "),
      around,
      Buffer.from(`PID ${process.pid}`),
    ]);
    await expect(stop(truncatedSuccess)).rejects.toThrow("status 128");
    const truncatedReason = reason.subarray(0, reason.length - 2);
    const truncatedReasonStderr = Buffer.concat([
      errorLine(3456, 2345),
      Buffer.from("\r\n"),
      truncatedReason,
      Buffer.from("\r\n"),
      errorLine(2345, 1234),
      Buffer.from("\r\n"),
      reason,
    ]);
    await expect(stop(success(1234, process.pid), truncatedReasonStderr)).rejects.toThrow(
      "status 128",
    );
    const deniedEnglish = await stop(englishSuccess, englishStderr).catch(
      (error: unknown) => error,
    );
    expect((deniedEnglish as Error).message).toContain("status 128");
    expect((deniedEnglish as Error).message).toContain("Access is denied");
    await expect(stop(Buffer.alloc(0))).rejects.toThrow("status 128");
    await expect(stop(success(1234, process.pid), Buffer.alloc(0))).rejects.toThrow("status 128");
    await expect(
      stop(success(1234, process.pid), stderr, () => Object.assign(child, { exitCode: 1 })),
    ).resolves.toBeUndefined();
    Object.assign(child, { exitCode: null });
    await expect(stop(success(9876, process.pid))).rejects.toThrow("status 128");
    await expect(
      stop(success(1234, process.pid), Buffer.concat([stderr, Buffer.from("\r\nunknown failure")])),
    ).rejects.toThrow("status 128");
    const unknownFormat = Buffer.concat([
      cp936("b3c9b9a63a20d2d1d6d5d6b920"),
      Buffer.from("PID は 1234 (PID は "),
      Buffer.from(String(process.pid)),
      suffix,
    ]);
    await expect(stop(unknownFormat)).rejects.toThrow("status 128");
    probe.mockImplementation((pid) => (pid === 3456 ? true : gone()));
    await expect(stop()).rejects.toThrow("status 128");
    probe.mockImplementation(() => {
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    });
    await expect(stop()).rejects.toThrow("status 128");
  });

  it("accepts empty stdout on Windows taskkill 128 only when root and descendants all exited with no running instance", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const root = 101;
    const childPid = 102;
    const child = { pid: root, exitCode: null, signalCode: null } as ChildProcess;
    const cp936NoInstanceReason = cp936(
      "d4add2f23a20c3bbd3d0b4cbc8cecef1b5c4cab5c0fdd4dad4cbd0d0a1a3",
    ); // "原因: 没有此任务的实例在运行。"
    const cp936AccessDeniedReason = cp936("d4add2f23a20bedcbef8b7c3cecaa1a3"); // "原因: 拒绝访问。"
    const cp936Error = (pid: number, parent: number, withWei = false): Buffer => {
      const pidLabel = withWei
        ? Buffer.concat([Buffer.from("PID "), cp936("ceaa"), Buffer.from(` ${pid} `)])
        : Buffer.from(`PID ${pid} `);
      const parentLabel = withWei
        ? Buffer.concat([Buffer.from("PID "), cp936("ceaa"), Buffer.from(` ${parent}`)])
        : Buffer.from(`PID ${parent}`);
      return Buffer.concat([
        cp936("b4edcef33a20cedeb7a8d6d5d6b920"), // "错误: 无法终止 "
        pidLabel,
        cp936("28caf4d3da20"), // "(属于 "
        parentLabel,
        cp936("20d7d3bdf8b3cc29b5c4bdf8b3cca1a3"), // " 子进程)的进程。"
      ]);
    };
    const cp936Stderr = (
      pairs: Array<[number, number]>,
      reason = cp936NoInstanceReason,
      withWei = false,
    ): Buffer =>
      Buffer.concat(
        pairs.flatMap(([pid, parent], index) => [
          ...(index > 0 ? [Buffer.from("\r\n")] : []),
          cp936Error(pid, parent, withWei),
          Buffer.from("\r\n"),
          reason,
        ]),
      );
    const utf8Stderr = (
      pairs: Array<[number, number]>,
      reason = "原因: 没有此任务的实例在运行。",
      withWei = false,
    ): Buffer => {
      const label = (pid: number) => (withWei ? `PID 为 ${pid}` : `PID ${pid}`);
      return Buffer.from(
        pairs
          .flatMap(([pid, parent]) => [
            `错误: 无法终止 ${label(pid)} (属于 ${label(parent)} 子进程)的进程。`,
            reason,
          ])
          .join("\r\n"),
        "utf8",
      );
    };
    const enStderr = (
      pairs: Array<[number, number]>,
      reason = "Reason: There is no running instance of the task.",
    ): Buffer =>
      Buffer.from(
        pairs
          .flatMap(([pid, parent]) => [
            `ERROR: The process with PID ${pid} (child process of PID ${parent}) could not be terminated.`,
            reason,
          ])
          .join("\r\n"),
      );
    const stopWithEmptyStdout = (stderr: Buffer): Promise<void> => {
      queueExecFileResult({
        error: Object.assign(new Error("taskkill failed"), { code: 128, killed: false }),
        stdout: Buffer.alloc(0),
        stderr,
      });
      return killDeepSeekProcessTree(child, "win32", 50);
    };
    const gone = () => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    };
    const probe = vi.spyOn(process, "kill").mockImplementation(gone);

    // CP936 ZH (PID and PID 为)
    await expect(
      stopWithEmptyStdout(
        cp936Stderr([
          [childPid, root],
          [root, process.pid],
        ]),
      ),
    ).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledWith(root, 0);
    expect(probe).toHaveBeenCalledWith(childPid, 0);
    await expect(
      stopWithEmptyStdout(
        cp936Stderr(
          [
            [childPid, root],
            [root, process.pid],
          ],
          cp936NoInstanceReason,
          true,
        ),
      ),
    ).resolves.toBeUndefined();

    // UTF-8 ZH (PID and PID 为)
    await expect(
      stopWithEmptyStdout(
        utf8Stderr([
          [childPid, root],
          [root, process.pid],
        ]),
      ),
    ).resolves.toBeUndefined();
    await expect(
      stopWithEmptyStdout(
        utf8Stderr(
          [
            [childPid, root],
            [root, process.pid],
          ],
          undefined,
          true,
        ),
      ),
    ).resolves.toBeUndefined();

    // English
    await expect(
      stopWithEmptyStdout(
        enStderr([
          [childPid, root],
          [root, process.pid],
        ]),
      ),
    ).resolves.toBeUndefined();

    // Negative guards: empty stdout+stderr, Access Denied / 拒绝访问, wrong root parent PID,
    // missing root, duplicate PID, truncated stderr
    await expect(stopWithEmptyStdout(Buffer.alloc(0))).rejects.toThrow("status 128");
    await expect(
      stopWithEmptyStdout(
        enStderr(
          [
            [childPid, root],
            [root, process.pid],
          ],
          "Reason: Access is denied.",
        ),
      ),
    ).rejects.toThrow("status 128");
    await expect(
      stopWithEmptyStdout(
        cp936Stderr(
          [
            [childPid, root],
            [root, process.pid],
          ],
          cp936AccessDeniedReason,
        ),
      ),
    ).rejects.toThrow("status 128");
    await expect(
      stopWithEmptyStdout(
        utf8Stderr(
          [
            [childPid, root],
            [root, process.pid],
          ],
          "原因: 拒绝访问。",
        ),
      ),
    ).rejects.toThrow("status 128");
    await expect(
      stopWithEmptyStdout(
        utf8Stderr([
          [childPid, root],
          [root, process.pid + 1],
        ]),
      ),
    ).rejects.toThrow("status 128");
    await expect(stopWithEmptyStdout(utf8Stderr([[childPid, root]]))).rejects.toThrow("status 128");
    await expect(
      stopWithEmptyStdout(
        utf8Stderr([
          [childPid, root],
          [childPid, root],
          [root, process.pid],
        ]),
      ),
    ).rejects.toThrow("status 128");
    await expect(
      stopWithEmptyStdout(
        utf8Stderr([
          [childPid, root],
          [root, process.pid],
        ]).subarray(0, -3),
      ),
    ).rejects.toThrow("status 128");

    // Negative guards: alive root or child
    probe.mockImplementation((pid) => (pid === root ? true : gone()));
    await expect(
      stopWithEmptyStdout(
        utf8Stderr([
          [childPid, root],
          [root, process.pid],
        ]),
      ),
    ).rejects.toThrow("status 128");
    probe.mockImplementation((pid) => (pid === childPid ? true : gone()));
    await expect(
      stopWithEmptyStdout(
        enStderr([
          [childPid, root],
          [root, process.pid],
        ]),
      ),
    ).rejects.toThrow("status 128");
  });

  it("confirms Windows taskkill exit 255 and 128 trees only for absent descendants and an exited root", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const child = { pid: 34364, exitCode: null, signalCode: null } as ChildProcess;
    const cp936Success = (root: number, parent: number): Buffer =>
      Buffer.concat([
        cp936("b3c9b9a63a20d2d1d6d5d6b920"),
        Buffer.from(`PID ${root} `),
        cp936("28caf4d3da20"),
        Buffer.from(`PID ${parent}`),
        cp936("20d7d3bdf8b3cc29b5c4bdf8b3cca1a3"),
      ]);
    const cp936ErrorWithReason = (pid: number, parent: number, reasonHex: string): Buffer =>
      Buffer.concat([
        cp936("b4edcef33a20cedeb7a8d6d5d6b920"),
        Buffer.from(`PID ${pid} `),
        cp936("28caf4d3da20"),
        Buffer.from(`PID ${parent}`),
        cp936("20d7d3bdf8b3cc29b5c4bdf8b3cca1a3"),
        Buffer.from("\r\n"),
        cp936(reasonHex),
        Buffer.from("\r\n"),
      ]);
    const stop = (
      code: number,
      stdout: Buffer,
      stderr: Buffer,
      beforeFinish?: () => void,
    ): Promise<void> => {
      queueExecFileResult({
        error: Object.assign(new Error("taskkill failed"), { code, killed: false }),
        stdout,
        stderr,
        ...(beforeFinish ? { beforeFinish } : {}),
      });
      return killDeepSeekProcessTree(child, "win32", 50);
    };
    const gone = () => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    };
    const probe = vi.spyOn(process, "kill").mockImplementation(gone);

    const cp936RootSuccess = cp936Success(34364, process.pid);
    const cp936MissingChild = cp936ErrorWithReason(
      11580,
      34364,
      "d4add2f23a20c3bbd3d0b4cbc8cecef1b5c4cab5c0fdd4dad4cbd0d0a1a3",
    );
    const utf8RootSuccess = Buffer.from(
      `成功: 已终止 PID 34364 (属于 PID ${process.pid} 子进程)的进程。\r\n`,
      "utf8",
    );
    const utf8MissingChild = Buffer.from(
      "错误: 无法终止 PID 11580 (属于 PID 34364 子进程)的进程。\r\n原因: 没有此任务的实例在运行。\r\n",
      "utf8",
    );
    const englishRootSuccess = Buffer.from(
      `SUCCESS: The process with PID 34364 (child process of PID ${process.pid}) has been terminated.\r\n`,
    );
    const englishMissingChild = Buffer.from(
      "ERROR: The process with PID 11580 (child process of PID 34364) could not be terminated.\r\nReason: There is no running instance of the task.\r\n",
    );
    const englishNotFoundChild = Buffer.from(
      'ERROR: The process with PID 11580 (child process of PID 34364) could not be terminated.\r\nReason: The process "11580" not found.\r\n',
    );
    const chineseNotFoundChild = Buffer.from(
      '错误: 无法终止 PID 11580 (属于 PID 34364 子进程)的进程。\r\n原因: 没有找到进程 "11580"。\r\n',
    );
    for (const code of [128, 255] as const) {
      await expect(stop(code, cp936RootSuccess, cp936MissingChild)).resolves.toBeUndefined();
      await expect(stop(code, utf8RootSuccess, utf8MissingChild)).resolves.toBeUndefined();
      await expect(stop(code, englishRootSuccess, englishMissingChild)).resolves.toBeUndefined();
      await expect(stop(code, englishRootSuccess, englishNotFoundChild)).resolves.toBeUndefined();
      await expect(
        stop(
          code,
          Buffer.from(
            `SUCCESS: The process with PID 34364 (child process of PID ${process.pid}) has been terminated.\r\n`,
          ),
          chineseNotFoundChild,
        ),
      ).resolves.toBeUndefined();
    }
    expect(probe).toHaveBeenCalledWith(11580, 0);
    expect(probe).toHaveBeenCalledWith(34364, 0);

    // Root exit observed while waiting confirms a missing child race even before kill(0) reports ESRCH.
    probe.mockImplementation((pid) => {
      if (pid === 34364) return true;
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    await expect(
      stop(255, cp936RootSuccess, cp936MissingChild, () => Object.assign(child, { exitCode: 1 })),
    ).resolves.toBeUndefined();
    Object.assign(child, { exitCode: null });
    probe.mockImplementation(gone);

    // Real refusal reasons and surviving processes must still fail.
    const deniedEn = Buffer.from(
      "ERROR: The process with PID 11580 (child process of PID 34364) could not be terminated.\r\nReason: Access is denied.\r\n",
    );
    await expect(stop(255, englishRootSuccess, deniedEn)).rejects.toThrow("status 255");
    const deniedZh = Buffer.from(
      "错误: 无法终止 PID 11580 (属于 PID 34364 子进程)的进程。\r\n原因: 拒绝访问。\r\n",
      "utf8",
    );
    await expect(stop(255, utf8RootSuccess, deniedZh)).rejects.toThrow("status 255");
    const deniedCp936 = cp936ErrorWithReason(11580, 34364, "d4add2f23a20bedcbef8b7c3cecaa1a3");
    const deniedCp936Failure = await stop(255, cp936RootSuccess, deniedCp936).catch(
      (error: unknown) => error,
    );
    expect((deniedCp936Failure as Error).message).toContain("拒绝访问");
    const deniedFailure = await stop(255, englishRootSuccess, deniedEn).catch(
      (error: unknown) => error,
    );
    expect((deniedFailure as Error).message).toContain("Access is denied");

    // A failed descendant still alive rejects even when the reason says it is absent.
    probe.mockImplementation((pid) => (pid === 11580 ? true : gone()));
    await expect(stop(255, englishRootSuccess, englishMissingChild)).rejects.toThrow("status 255");
    // A still-alive root rejects even with valid missing-child output.
    probe.mockImplementation((pid) => (pid === 34364 ? true : gone()));
    await expect(stop(255, englishRootSuccess, englishMissingChild)).rejects.toThrow("status 255");
    probe.mockImplementation(gone);
    // Parent ownership must match this Host and the terminated root.
    await expect(
      stop(255, cp936Success(34364, process.pid + 1), englishMissingChild),
    ).rejects.toThrow("status 255");
    await expect(
      stop(
        255,
        englishRootSuccess,
        Buffer.from(
          "ERROR: The process with PID 11580 (child process of PID 9999) could not be terminated.\r\nReason: There is no running instance of the task.\r\n",
        ),
      ),
    ).rejects.toThrow("status 255");
    // Single-line root-not-found remains an explicit diagnostic on either status.
    await expect(
      stop(255, Buffer.alloc(0), Buffer.from('ERROR: The process "34364" not found.\r\n')),
    ).rejects.toThrow("status 255 (reason=rootNotFound,");
    await expect(
      stop(128, Buffer.alloc(0), Buffer.from('错误: 没有找到进程 "34364"。\r\n', "utf8")),
    ).rejects.toThrow("status 128 (reason=rootNotFound,");
  });

  it("waits for a Windows root to exit within the remaining close budget on exit 255 and 128", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const stdout = Buffer.from(
      `SUCCESS: The process with PID 34364 (child process of PID ${process.pid}) has been terminated.\r\n`,
    );
    const stderr = Buffer.from(
      "ERROR: The process with PID 11580 (child process of PID 34364) could not be terminated.\r\nReason: There is no running instance of the task.\r\n",
    );

    for (const code of [255, 128] as const) {
      const child = { pid: 34364, exitCode: null, signalCode: null } as ChildProcess;
      let rootAlive = true;
      const probe = vi.spyOn(process, "kill").mockImplementation((pid) => {
        if (pid === 34364 && rootAlive) return true;
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      queueExecFileResult({
        error: Object.assign(new Error("taskkill failed"), { code, killed: false }),
        stdout,
        stderr,
        beforeFinish: () => {
          setTimeout(() => {
            rootAlive = false;
            Object.assign(child, { exitCode: 1 });
          }, 10);
        },
      });
      await expect(killDeepSeekProcessTree(child, "win32", 300)).resolves.toBeUndefined();
      expect(probe).toHaveBeenCalledWith(34364, 0);
      probe.mockRestore();
    }

    const survivingChild = { pid: 34364, exitCode: null, signalCode: null } as ChildProcess;
    vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid === 34364) return true;
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    queueExecFileResult({
      error: Object.assign(new Error("taskkill failed"), { code: 255, killed: false }),
      stdout,
      stderr,
    });
    await expect(killDeepSeekProcessTree(survivingChild, "win32", 30)).rejects.toThrow(
      "status 255",
    );
  });

  it("waits for SUCCESS-reported descendants within the remaining budget and rejects survivors", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const stdout = Buffer.from(
      [
        `SUCCESS: The process with PID 34364 (child process of PID ${process.pid}) has been terminated.`,
        "SUCCESS: The process with PID 11580 (child process of PID 34364) has been terminated.",
        "",
      ].join("\r\n"),
    );
    const stderr = Buffer.from(
      "ERROR: The process with PID 11581 (child process of PID 34364) could not be terminated.\r\nReason: There is no running instance of the task.\r\n",
    );
    for (const code of [255, 128] as const) {
      const child = { pid: 34364, exitCode: null, signalCode: null } as ChildProcess;
      let childAlive = true;
      const probe = vi.spyOn(process, "kill").mockImplementation((pid) => {
        if (pid === 11580 && childAlive) return true;
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      queueExecFileResult({
        error: Object.assign(new Error("taskkill failed"), { code, killed: false }),
        stdout,
        stderr,
        beforeFinish: () => {
          setTimeout(() => {
            childAlive = false;
          }, 10);
        },
      });
      await expect(killDeepSeekProcessTree(child, "win32", 300)).resolves.toBeUndefined();
      probe.mockRestore();

      const survivingChild = { pid: 34364, exitCode: null, signalCode: null } as ChildProcess;
      vi.spyOn(process, "kill").mockImplementation((pid) => {
        if (pid === 11580) return true;
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      queueExecFileResult({
        error: Object.assign(new Error("taskkill failed"), { code, killed: false }),
        stdout,
        stderr,
      });
      await expect(killDeepSeekProcessTree(survivingChild, "win32", 30)).rejects.toThrow(
        "status " + String(code),
      );
    }
  });

  it("keeps the remaining budget after root exit until SUCCESS descendants also exit", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const stdout = Buffer.from(
      [
        `SUCCESS: The process with PID 34364 (child process of PID ${process.pid}) has been terminated.`,
        "SUCCESS: The process with PID 11580 (child process of PID 34364) has been terminated.",
        "",
      ].join("\r\n"),
    );
    const stderr = Buffer.from(
      "ERROR: The process with PID 11581 (child process of PID 34364) could not be terminated.\r\nReason: There is no running instance of the task.\r\n",
    );
    for (const code of [255, 128] as const) {
      const child = Object.assign(new EventEmitter(), {
        pid: 34364,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
      }) as unknown as ChildProcess;
      let rootAlive = true;
      let descendantAlive = true;
      const probe = vi.spyOn(process, "kill").mockImplementation((pid) => {
        if (pid === 34364 && rootAlive) return true;
        if (pid === 11580 && descendantAlive) return true;
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      queueExecFileResult({
        error: Object.assign(new Error("taskkill failed"), { code, killed: false }),
        stdout,
        stderr,
        beforeFinish: () => {
          setTimeout(() => {
            rootAlive = false;
            Object.assign(child, { exitCode: 1 });
            child.emit("exit", 1, null);
          }, 10);
          setTimeout(() => {
            descendantAlive = false;
          }, 30);
        },
      });
      await expect(killDeepSeekProcessTree(child, "win32", 300)).resolves.toBeUndefined();
      expect(probe).toHaveBeenCalledWith(34364, 0);
      expect(probe).toHaveBeenCalledWith(11580, 0);
      probe.mockRestore();
    }
  });

  it("requires exact absent-process reason templates with a matching PID", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const child = { pid: 34364, exitCode: null, signalCode: null } as ChildProcess;
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    const stdout = Buffer.from(
      `SUCCESS: The process with PID 34364 (child process of PID ${process.pid}) has been terminated.\r\n`,
    );
    const run = (errorLine: string, reasonLine: string): Promise<void> => {
      queueExecFileResult({
        error: Object.assign(new Error("taskkill failed"), { code: 255, killed: false }),
        stdout,
        stderr: Buffer.from(`${errorLine}\r\n${reasonLine}\r\n`),
      });
      return killDeepSeekProcessTree(child, "win32", 50);
    };
    const englishError =
      "ERROR: The process with PID 11580 (child process of PID 34364) could not be terminated.";
    const chineseError = "错误: 无法终止 PID 11580 (属于 PID 34364 子进程)的进程。";
    await expect(run(englishError, "Reason: Element not found.")).rejects.toThrow("status 255");
    await expect(run(englishError, 'Reason: The process "99999" not found.')).rejects.toThrow(
      "status 255",
    );
    await expect(run(chineseError, '原因: 没有找到进程 "99999"。')).rejects.toThrow("status 255");
    await expect(
      run(englishError, 'Reason: The process "11580" not found.'),
    ).resolves.toBeUndefined();
    await expect(run(chineseError, '原因: 没有找到进程 "11580"。')).resolves.toBeUndefined();
  });

  it("rejects malformed Windows tree reports: root failure without stdout, cycles, and duplicate PIDs", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const child = { pid: 34364, exitCode: null, signalCode: null } as ChildProcess;
    const stop = (stdout: Buffer, stderr: Buffer): Promise<void> => {
      queueExecFileResult({
        error: Object.assign(new Error("taskkill failed"), { code: 255, killed: false }),
        stdout,
        stderr,
      });
      return killDeepSeekProcessTree(child, "win32", 50);
    };
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    const missing = (pid: number, parent: number): string =>
      [
        `ERROR: The process with PID ${pid} (child process of PID ${parent}) could not be terminated.`,
        "Reason: There is no running instance of the task.",
      ].join("\r\n");
    const rootFailure = Buffer.from(
      [missing(34364, process.pid), missing(11580, 34364), ""].join("\r\n"),
    );
    await expect(stop(Buffer.alloc(0), rootFailure)).resolves.toBeUndefined();

    const rootSuccess = Buffer.from(
      `SUCCESS: The process with PID 34364 (child process of PID ${process.pid}) has been terminated.\r\n`,
    );
    const cycle = Buffer.from([missing(100, 200), missing(200, 100), ""].join("\r\n"));
    await expect(stop(rootSuccess, cycle)).rejects.toThrow("status 255");

    const duplicateRoot = Buffer.from([missing(34364, process.pid), ""].join("\r\n"));
    await expect(stop(rootSuccess, duplicateRoot)).rejects.toThrow("status 255");
  });

  it("classifies Windows taskkill exit 128 root-not-found output without reporting unconfirmed tree exit as stopped", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const child = { pid: 1234, exitCode: null, signalCode: null } as ChildProcess;
    const enNotFound = Buffer.from('ERROR: The process "1234" not found.\r\n');
    const cp936NotFound = Buffer.concat([
      cp936("b4edcef33a20c3bbd3d0d5d2b5bdbdf8b3cc2022"), // 错误: 没有找到进程 "
      Buffer.from("1234"),
      cp936("22a1a3"), // "。
      Buffer.from("\r\n"),
    ]);
    const utf8NotFound = Buffer.from('错误: 没有找到进程 "1234"。\r\n', "utf8");
    const run = (
      stderr: Buffer,
      stdout: Buffer = Buffer.alloc(0),
      beforeFinish?: () => void,
    ): Promise<void> => {
      queueExecFileResult({
        error: Object.assign(new Error("taskkill failed"), { code: 128, killed: false }),
        stdout,
        stderr,
        ...(beforeFinish ? { beforeFinish } : {}),
      });
      return killDeepSeekProcessTree(child, "win32", 50);
    };

    const probe = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    await expect(run(enNotFound)).rejects.toThrow("status 128 (reason=rootNotFound,");
    await expect(run(cp936NotFound)).rejects.toThrow("status 128 (reason=rootNotFound,");
    await expect(run(utf8NotFound)).rejects.toThrow("status 128 (reason=rootNotFound,");
    await expect(
      run(enNotFound, Buffer.alloc(0), () => Object.assign(child, { exitCode: 0 })),
    ).rejects.toThrow("status 128 (reason=rootNotFound,");
    Object.assign(child, { exitCode: null });

    probe.mockReturnValue(true);
    await expect(run(enNotFound)).rejects.toThrow("status 128 (reason=rootNotFound,");
    probe.mockImplementation(() => {
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    });
    await expect(run(cp936NotFound)).rejects.toThrow("status 128 (reason=rootNotFound,");
    expect(probe).not.toHaveBeenCalled();

    await expect(run(Buffer.from('ERROR: The process "9876" not found.\r\n'))).rejects.toThrow(
      "status 128 (reason=unmatchedOutput,",
    );
    await expect(run(enNotFound, Buffer.from("unexpected stdout"))).rejects.toThrow(
      "status 128 (reason=unmatchedOutput,",
    );
    await expect(
      run(Buffer.from('ERROR: The process "1234" not found.\r\nextra line')),
    ).rejects.toThrow("status 128 (reason=unmatchedOutput,");
    await expect(run(Buffer.from("unknown failure"))).rejects.toThrow(
      "status 128 (reason=unmatchedOutput,",
    );
    await expect(run(Buffer.alloc(0))).rejects.toThrow("status 128 (reason=emptyOutput,");
  });

  it("uses bounded hidden async taskkill for the owned Windows tree and reports failures", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const child = { pid: 1234, exitCode: null, signalCode: null } as ChildProcess;
    queueExecFileResult({});
    await expect(killDeepSeekProcessTree(child, "win32", 50)).resolves.toBeUndefined();
    expect(execFile).toHaveBeenCalledWith(
      String.raw`C:\Windows\System32\taskkill.exe`,
      ["/PID", "1234", "/T", "/F"],
      expect.objectContaining({ windowsHide: true, encoding: "buffer" }),
      expect.any(Function),
    );
    const timeoutOption = (vi.mocked(execFile).mock.calls[0]![2] as { timeout: number }).timeout;
    expect(timeoutOption).toBeGreaterThan(0);
    expect(timeoutOption).toBeLessThanOrEqual(50);
    queueExecFileResult({
      error: Object.assign(new Error("taskkill failed"), { code: 128, killed: false }),
    });
    await expect(killDeepSeekProcessTree(child, "win32", 50)).rejects.toThrow("status 128");
    queueExecFileResult({
      error: Object.assign(new Error("taskkill failed"), { code: 1, killed: false }),
    });
    await expect(killDeepSeekProcessTree(child, "win32", 50)).rejects.toThrow("status 1");
    queueExecFileResult({
      error: Object.assign(new Error("taskkill failed"), { code: 1, killed: false }),
      stderr: cp936("bedcbef8b7c3cecaa1a3"), // "拒绝访问。"
    });
    const decodedFailure = await killDeepSeekProcessTree(child, "win32", 50).catch(
      (error: unknown) => error,
    );
    expect(decodedFailure).toBeInstanceOf(Error);
    expect((decodedFailure as Error).message).toContain("拒绝访问");
    expect((decodedFailure as Error).message).not.toContain("\uFFFD");
    queueExecFileResult({
      error: Object.assign(new Error("taskkill failed"), { code: 1, killed: false }),
      stderr: Buffer.from(`stderr ${"x".repeat(600)}`),
    });
    const longFailure = await killDeepSeekProcessTree(child, "win32", 50).catch(
      (error: unknown) => error,
    );
    const longMessage = (longFailure as Error).message;
    const longDetail = longMessage.slice(longMessage.indexOf("stderr=") + "stderr=".length);
    expect(longDetail.replace(/\)$/u, "").length).toBe(400);
    expect(longDetail.replace(/\)$/u, "").endsWith("...")).toBe(true);
    queueExecFileResult({
      error: Object.assign(new Error("taskkill failed"), {
        code: null,
        signal: "SIGTERM",
        killed: false,
      }),
    });
    await expect(killDeepSeekProcessTree(child, "win32", 50)).rejects.toThrow("signal SIGTERM");
    queueExecFileResult({
      error: Object.assign(new Error("taskkill failed"), {
        code: null,
        signal: "SIGTERM",
        killed: true,
      }),
    });
    await expect(killDeepSeekProcessTree(child, "win32", 50)).rejects.toThrow(
      "Windows taskkill timed out after 50ms (stage=taskkill",
    );
    const error = new Error("taskkill could not start");
    queueExecFileResult({ error });
    await expect(killDeepSeekProcessTree(child, "win32", 50)).rejects.toBe(error);
  });

  it("serializes Windows taskkill calls", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const pending: ExecFileFinish[] = [];
    vi.mocked(execFile).mockImplementation(((
      _command: string,
      _args: string[],
      _options: unknown,
      finish: ExecFileFinish,
    ) => {
      pending.push(finish);
    }) as typeof execFile);
    const first = { pid: 101, exitCode: null, signalCode: null } as ChildProcess;
    const second = { pid: 102, exitCode: null, signalCode: null } as ChildProcess;
    const firstStop = killDeepSeekProcessTree(first, "win32", 5_000);
    const secondStop = killDeepSeekProcessTree(second, "win32", 5_000);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()!(null, Buffer.alloc(0), Buffer.alloc(0));
    await expect(firstStop).resolves.toBeUndefined();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()!(new Error("failed"), Buffer.alloc(0), Buffer.alloc(0));
    await expect(secondStop).rejects.toThrow("failed");
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it("honors the taskkill timeout budget and releases the queue after a timeout", async () => {
    vi.useFakeTimers();
    try {
      vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
      interface Task {
        readonly timeout: number;
        readonly finish: ExecFileFinish;
        readonly timer: ReturnType<typeof setTimeout>;
        completed: boolean;
      }
      const tasks: Task[] = [];
      const complete = (
        task: Task,
        error: Error | null,
        stdout = Buffer.alloc(0),
        stderr = Buffer.alloc(0),
      ): void => {
        if (task.completed) return;
        task.completed = true;
        clearTimeout(task.timer);
        task.finish(error, stdout, stderr);
      };
      vi.mocked(execFile).mockImplementation(((
        _command: string,
        _args: string[],
        options: unknown,
        callback: ExecFileFinish,
      ) => {
        const timeout = Number((options as { timeout?: unknown }).timeout);
        let task!: Task;
        const timer = setTimeout(() => {
          if (task.completed) return;
          complete(
            task,
            Object.assign(new Error("Command failed"), {
              code: null,
              signal: "SIGTERM",
              killed: true,
            }),
          );
        }, timeout);
        task = { timeout, finish: callback, timer, completed: false };
        tasks.push(task);
      }) as typeof execFile);

      const slowChild = { pid: 301, exitCode: null, signalCode: null } as ChildProcess;
      const slow = killDeepSeekProcessTree(slowChild, "win32", 45_000);
      void slow.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.timeout).toBe(45_000);
      expect(tasks[0]!.completed).toBe(false);
      complete(tasks[0]!, null);
      await expect(slow).resolves.toBeUndefined();

      const timedChild = { pid: 302, exitCode: null, signalCode: null } as ChildProcess;
      const timed = killDeepSeekProcessTree(timedChild, "win32", 3_000);
      const timedOutcome = timed.then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(tasks).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(3_000);
      const timeoutError = await timedOutcome;
      expect(timeoutError).toBeInstanceOf(Error);
      expect((timeoutError as Error).message).toContain("timed out after 3000ms (stage=taskkill");

      const nextChild = { pid: 303, exitCode: null, signalCode: null } as ChildProcess;
      const next = killDeepSeekProcessTree(nextChild, "win32", 45_000);
      void next.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(tasks).toHaveLength(3);
      complete(tasks[2]!, null);
      await expect(next).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses Windows taskkill when the root exits before dequeuing or is already exited", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const alreadyExited = { pid: 401, exitCode: 0, signalCode: null } as ChildProcess;
    await expect(killDeepSeekProcessTree(alreadyExited, "win32", 50)).rejects.toThrow(
      "could not be confirmed",
    );
    expect(execFile).not.toHaveBeenCalled();
    const pending: ExecFileFinish[] = [];
    vi.mocked(execFile).mockImplementation(((
      _command: string,
      _args: string[],
      _options: unknown,
      finish: ExecFileFinish,
    ) => {
      pending.push(finish);
    }) as typeof execFile);
    const first = { pid: 402, exitCode: null, signalCode: null } as ChildProcess;
    const second = { pid: 403, exitCode: null, signalCode: null } as ChildProcess;
    const firstStop = killDeepSeekProcessTree(first, "win32", 5_000);
    const secondStop = killDeepSeekProcessTree(second, "win32", 5_000);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    Object.assign(second, { exitCode: 1 });
    pending.shift()!(null, Buffer.alloc(0), Buffer.alloc(0));
    await expect(firstStop).resolves.toBeUndefined();
    await expect(secondStop).rejects.toThrow("could not be confirmed");
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it("trims CODEXHOST_DATA_DIR and falls back for blank env values in deepSeekNpxVersionFile", () => {
    expect(deepSeekNpxVersionFile({ CODEXHOST_DATA_DIR: "", HOME: "/home/alice" })).toBe(
      path.join("/home/alice", ".codexhost", "deepseek-npx-version"),
    );
    expect(deepSeekNpxVersionFile({ CODEXHOST_DATA_DIR: "   ", HOME: "/home/alice" })).toBe(
      path.join("/home/alice", ".codexhost", "deepseek-npx-version"),
    );
    expect(
      deepSeekNpxVersionFile({
        CODEXHOST_DATA_DIR: "   ",
        HOME: "   ",
        USERPROFILE: " C:\\Users\\alice ",
      }),
    ).toBe(path.join("C:\\Users\\alice", ".codexhost", "deepseek-npx-version"));
    expect(
      deepSeekNpxVersionFile({ CODEXHOST_DATA_DIR: " /custom/data ", HOME: "/home/alice" }),
    ).toBe(path.join("/custom/data", "deepseek-npx-version"));
  });
});
