import { execFile, type ChildProcess } from "node:child_process";
import type * as childProcess from "node:child_process";
import {
  terminateProcessTree,
  terminateWindowsProcessTree,
  WINDOWS_TASKKILL_TIMEOUT_MS,
} from "@codexhost/adapter-acp";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof childProcess>()),
  execFile: vi.fn(),
}));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(execFile).mockReset();
  if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
});

test("serializes taskkill, skips exited PIDs in the queue, and redacts failure diagnostics", async () => {
  type Finish = (error: Error | null, stdout: string, stderr: string) => void;
  const running: Finish[] = [];
  const commands: string[][] = [];
  vi.mocked(execFile).mockImplementation(((
    _command: string,
    args: string[],
    options: { timeout: number },
    finish: Finish,
  ) => {
    expect(options.timeout).toBeGreaterThan(0);
    expect(options.timeout).toBeLessThanOrEqual(WINDOWS_TASKKILL_TIMEOUT_MS);
    commands.push(args);
    running.push(finish);
  }) as typeof execFile);
  const first = { pid: 100, exitCode: null, signalCode: null };
  const second = {
    pid: 200,
    exitCode: null,
    signalCode: null,
  };
  const third = { pid: 300, exitCode: null, signalCode: null };
  const secondExit = Promise.withResolvers<void>();
  const live = new Promise<void>(() => {});
  const a = terminateWindowsProcessTree(first, live);
  const b = terminateWindowsProcessTree(second, secondExit.promise);
  const c = terminateWindowsProcessTree(third, live);
  await vi.waitFor(() => expect(commands).toEqual([["/PID", "100", "/T", "/F"]]));
  Object.assign(second, { exitCode: 0 });
  secondExit.resolve();
  await expect(b).resolves.toBeUndefined();
  running.shift()?.(new Error("failed"), "", "Authorization: Bearer fixture-secret");
  await expect(a).resolves.toMatch(/taskkill failed.*Authorization/iu);
  expect(await a).not.toContain("fixture-secret");
  await vi.waitFor(() =>
    expect(commands).toEqual([
      ["/PID", "100", "/T", "/F"],
      ["/PID", "300", "/T", "/F"],
    ]),
  );
  running.shift()?.(null, "", "");
  await expect(c).resolves.toBeUndefined();
});

test("terminateWindowsProcessTree returns undefined when the child already exited before taskkill callback", async () => {
  type Finish = (error: Error | null, stdout: string, stderr: string) => void;
  const child = { pid: 401, exitCode: null as number | null, signalCode: null };
  const live = new Promise<void>(() => {});
  vi.mocked(execFile).mockImplementation(((
    _command: string,
    _args: string[],
    _options: unknown,
    finish: Finish,
  ) => {
    child.exitCode = 0;
    const error = Object.assign(new Error("Command failed"), { code: 128, killed: false });
    finish(error, "", "ERROR: The process not found.");
  }) as typeof execFile);

  await expect(terminateWindowsProcessTree(child, live)).resolves.toBeUndefined();
});

test("terminateProcessTree on Windows succeeds when taskkill exits 128 and the child exits via SIGKILL fallback", async () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  type Finish = (error: Error | null, stdout: string, stderr: string) => void;
  const exited = Promise.withResolvers<void>();
  const child = {
    pid: 402,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn((signal?: NodeJS.Signals) => {
      if (signal === "SIGKILL") {
        child.exitCode = 1;
        exited.resolve();
      }
      return true;
    }),
  };
  vi.mocked(execFile).mockImplementation(((
    _command: string,
    _args: string[],
    _options: unknown,
    finish: Finish,
  ) => {
    const error = Object.assign(new Error("Command failed"), { code: 128, killed: false });
    finish(error, "", "ERROR: The process not found.");
  }) as typeof execFile);

  await expect(
    terminateProcessTree(child as unknown as ChildProcess, exited.promise),
  ).resolves.toBeUndefined();
  expect(child.kill).toHaveBeenCalledWith("SIGKILL");
});

test("terminateProcessTree on Windows returns redacted taskkill diagnostic if child never exits", async () => {
  vi.useFakeTimers();
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  type Finish = (error: Error | null, stdout: string, stderr: string) => void;
  const neverExits = new Promise<void>(() => {});
  const child = {
    pid: 403,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(() => false),
  };
  vi.mocked(execFile).mockImplementation(((
    _command: string,
    _args: string[],
    _options: unknown,
    finish: Finish,
  ) => {
    const error = Object.assign(new Error("Command failed"), { code: 1, killed: false });
    finish(error, "", "ERROR: Access is denied. Authorization: Bearer super-secret-token");
  }) as typeof execFile);

  const pending = terminateProcessTree(child as unknown as ChildProcess, neverExits);
  await vi.advanceTimersByTimeAsync(3_500);
  const detail = await pending;
  expect(detail).toMatch(/taskkill failed \(code=1, killed=false, stderr=ERROR: Access is denied/u);
  expect(detail).not.toContain("super-secret-token");
});
