import { execFile } from "node:child_process";
import type * as childProcess from "node:child_process";
import { terminateWindowsProcessTree, WINDOWS_TASKKILL_TIMEOUT_MS } from "@codexhost/adapter-acp";
import { expect, test, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof childProcess>()),
  execFile: vi.fn(),
}));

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
