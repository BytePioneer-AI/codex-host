import { execFile, spawnSync } from "node:child_process";
import type * as childProcess from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WINDOWS_TASKKILL_TIMEOUT_MS,
  isProcessAlive,
  resolveWindowsTaskkillPath,
  terminateWindowsProcessTree,
  terminateWindowsProcessTreeSync,
} from "../src/process-tree.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof childProcess>()),
  execFile: vi.fn(),
  spawnSync: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(execFile).mockReset();
  vi.mocked(spawnSync).mockReset();
});

describe("Windows process-tree termination helper", () => {
  it("resolves taskkill.exe from SystemRoot and falls back to taskkill.exe", () => {
    expect(resolveWindowsTaskkillPath({ SystemRoot: String.raw`C:\Windows` })).toBe(
      String.raw`C:\Windows\System32\taskkill.exe`,
    );
    expect(resolveWindowsTaskkillPath({ SYSTEMROOT: String.raw`D:\Win` })).toBe(
      String.raw`D:\Win\System32\taskkill.exe`,
    );
    expect(resolveWindowsTaskkillPath({})).toBe("taskkill.exe");
    expect(resolveWindowsTaskkillPath({ SystemRoot: "relative/windows" })).toBe("taskkill.exe");
  });

  it("detects process liveness via process.kill(pid, 0)", () => {
    const killSpy = vi.spyOn(process, "kill");
    killSpy.mockImplementationOnce(() => true);
    expect(isProcessAlive(101)).toBe(true);
    expect(killSpy).toHaveBeenCalledWith(101, 0);

    killSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });
    expect(isProcessAlive(102)).toBe(false);

    killSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    });
    expect(isProcessAlive(103)).toBe(true);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
  });

  it("serializes concurrent taskkill /PID /T /F calls and skips dead PIDs before running", async () => {
    type Callback = (error: Error | null, stdout: string, stderr: string) => void;
    const alivePids = new Set([1001, 1002, 1003]);
    vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
      expect(signal).toBe(0);
      if (alivePids.has(pid)) return true;
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    });

    const dispatched: Array<{ command: string; args: string[]; finish: Callback }> = [];
    vi.mocked(execFile).mockImplementation(((
      command: string,
      args: string[],
      options: { windowsHide?: boolean; timeout?: number },
      callback: Callback,
    ) => {
      expect(options.windowsHide).toBe(true);
      expect(options.timeout).toBeGreaterThan(0);
      expect(options.timeout).toBeLessThanOrEqual(DEFAULT_WINDOWS_TASKKILL_TIMEOUT_MS);
      dispatched.push({ command, args, finish: callback });
    }) as typeof execFile);

    const env = { SystemRoot: String.raw`C:\Windows` };
    const first = terminateWindowsProcessTree(1001, { env });
    const second = terminateWindowsProcessTree(1002, { env });
    const third = terminateWindowsProcessTree(1003, { env });
    const dead = terminateWindowsProcessTree(9999, { env });

    await expect(dead).resolves.toEqual({ ok: true, skipped: true });
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    expect(dispatched[0]!.command).toBe(String.raw`C:\Windows\System32\taskkill.exe`);
    expect(dispatched[0]!.args).toEqual(["/PID", "1001", "/T", "/F"]);

    // PID 1002 exits while waiting behind 1001 in the queue -> must be skipped without spawning taskkill.
    alivePids.delete(1002);
    dispatched.shift()!.finish(null, "", "");

    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true, skipped: true });

    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    expect(dispatched[0]!.args).toEqual(["/PID", "1003", "/T", "/F"]);
    dispatched.shift()!.finish(null, "", "");
    await expect(third).resolves.toEqual({ ok: true });
  });

  it("preserves each queued PID's full taskkill timeout budget after waiting in line", async () => {
    type Callback = (error: Error | null, stdout: string, stderr: string) => void;
    vi.spyOn(process, "kill").mockImplementation(() => true);
    const callbacks: Callback[] = [];
    const argsList: string[][] = [];
    const timeouts: Array<number | undefined> = [];
    vi.mocked(execFile).mockImplementation(((
      _command: string,
      args: string[],
      options: { timeout?: number },
      callback: Callback,
    ) => {
      argsList.push(args);
      timeouts.push(options.timeout);
      callbacks.push(callback);
    }) as typeof execFile);

    const first = terminateWindowsProcessTree(2001, { timeoutMs: 2_000 });
    const queuedShort = terminateWindowsProcessTree(2002, { timeoutMs: 25 });
    const third = terminateWindowsProcessTree(2003, { timeoutMs: 1_500 });

    await vi.waitFor(() => expect(argsList).toEqual([["/PID", "2001", "/T", "/F"]]));
    // Wait past queuedShort's timeoutMs while first still holds the queue slot.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(argsList).toEqual([["/PID", "2001", "/T", "/F"]]);

    callbacks.shift()!(null, "", "");
    await expect(first).resolves.toEqual({ ok: true });
    await vi.waitFor(() =>
      expect(argsList).toEqual([
        ["/PID", "2001", "/T", "/F"],
        ["/PID", "2002", "/T", "/F"],
      ]),
    );
    expect(timeouts[1]).toBe(25);

    callbacks.shift()!(null, "", "");
    await expect(queuedShort).resolves.toEqual({ ok: true });
    await vi.waitFor(() =>
      expect(argsList).toEqual([
        ["/PID", "2001", "/T", "/F"],
        ["/PID", "2002", "/T", "/F"],
        ["/PID", "2003", "/T", "/F"],
      ]),
    );
    expect(timeouts[2]).toBe(1_500);
    callbacks.shift()!(null, "", "");
    await expect(third).resolves.toEqual({ ok: true });
  });

  it("releases the queue slot and skips taskkill if exited resolves while queued", async () => {
    type Callback = (error: Error | null, stdout: string, stderr: string) => void;
    vi.spyOn(process, "kill").mockImplementation(() => true);
    const callbacks: Callback[] = [];
    const argsList: string[][] = [];
    vi.mocked(execFile).mockImplementation(((
      _command: string,
      args: string[],
      _options: unknown,
      callback: Callback,
    ) => {
      argsList.push(args);
      callbacks.push(callback);
    }) as typeof execFile);

    let markSecondExited!: () => void;
    const secondExited = new Promise<void>((resolve) => {
      markSecondExited = resolve;
    });

    const first = terminateWindowsProcessTree(2101, { timeoutMs: 2_000 });
    const second = terminateWindowsProcessTree(2102, { exited: secondExited, timeoutMs: 2_000 });
    const third = terminateWindowsProcessTree(2103, { timeoutMs: 2_000 });

    await vi.waitFor(() => expect(argsList).toEqual([["/PID", "2101", "/T", "/F"]]));
    markSecondExited();
    await expect(second).resolves.toEqual({ ok: true, skipped: true });

    callbacks.shift()!(null, "", "");
    await expect(first).resolves.toEqual({ ok: true });
    await vi.waitFor(() =>
      expect(argsList).toEqual([
        ["/PID", "2101", "/T", "/F"],
        ["/PID", "2103", "/T", "/F"],
      ]),
    );
    callbacks.shift()!(null, "", "");
    await expect(third).resolves.toEqual({ ok: true });
  });

  it("terminateWindowsProcessTreeSync skips exited PIDs and uses SystemRoot taskkill with timeout", () => {
    const alive = new Set([3001]);
    vi.spyOn(process, "kill").mockImplementation((pid: number) => {
      if (alive.has(pid)) return true;
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    });

    terminateWindowsProcessTreeSync(3002, { env: { SystemRoot: String.raw`C:\Windows` } });
    expect(spawnSync).not.toHaveBeenCalled();

    terminateWindowsProcessTreeSync(3001, {
      env: { SystemRoot: String.raw`C:\Windows` },
      timeoutMs: 1_500,
    });
    expect(spawnSync).toHaveBeenCalledWith(
      String.raw`C:\Windows\System32\taskkill.exe`,
      ["/PID", "3001", "/T", "/F"],
      expect.objectContaining({ stdio: "ignore", windowsHide: true, timeout: 1_500 }),
    );
  });
});
