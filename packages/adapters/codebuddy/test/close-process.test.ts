import { EventEmitter } from "node:events";
import type { ExecFileException } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CodeBuddyAcpClient,
  PROCESS_EXIT_CONFIRM_MS,
  WINDOWS_PROCESS_TREE_TIMEOUT_MS,
  describeTaskkillResult,
  killWindowsProcessTree,
} from "../src/acp-client.js";

const state = vi.hoisted(() => ({
  child: undefined as unknown,
  execFile: vi.fn(),
}));
vi.mock("node:child_process", () => ({
  spawn: () => state.child,
  execFile: (...args: unknown[]) => state.execFile(...args),
}));
vi.mock("../src/command.js", () => ({
  codeBuddyInvocation: () => ({ command: "fixture", arguments: [], environment: {} }),
}));

function execError(overrides: Partial<ExecFileException> & { message?: string } = {}) {
  return Object.assign(new Error(overrides.message ?? "spawn timeout"), {
    killed: true,
    code: "ERR_TIMEOUT",
    ...overrides,
  }) as ExecFileException;
}

function fakeChild(pid = 4242) {
  return Object.assign(new EventEmitter(), {
    pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  });
}

function createClient(child = fakeChild()) {
  state.child = child;
  return {
    child,
    client: new CodeBuddyAcpClient({
      cwd: process.cwd(),
      environment: {},
      ephemeral: true,
      handlers: {
        update: vi.fn(),
        permission: vi.fn(),
        question: vi.fn(),
        fault: vi.fn(),
      },
    }),
  };
}

async function finish(child: EventEmitter, client: { close(): Promise<void> }) {
  (child as { stdout: PassThrough; stderr: PassThrough }).stdout.end();
  (child as { stdout: PassThrough; stderr: PassThrough }).stderr.end();
  child.emit("close", 0, null);
  await client.close();
}

describe("describeTaskkillResult", () => {
  it("returns undefined when taskkill succeeded", () => {
    expect(describeTaskkillResult(null, "", "")).toBeUndefined();
  });

  it("includes timeout, exit code, signal, and stdio from a failed taskkill", () => {
    expect(
      describeTaskkillResult(execError({ signal: "SIGTERM" }), "ok text", "access denied"),
    ).toBe(
      "timed out, code=ERR_TIMEOUT, signal=SIGTERM, spawn timeout, stderr=access denied, stdout=ok text",
    );
  });
});

describe("killWindowsProcessTree", () => {
  it("runs taskkill /T /F with a timeout longer than three seconds", async () => {
    expect(WINDOWS_PROCESS_TREE_TIMEOUT_MS).toBeGreaterThan(3_000);
    expect(PROCESS_EXIT_CONFIRM_MS).toBeGreaterThan(3_000);
    const run = vi.fn(((_command, _args, _options, callback) => {
      callback(null, "", "");
    }) as typeof import("node:child_process").execFile);
    await expect(killWindowsProcessTree(4242, { execFile: run })).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledWith(
      "taskkill",
      ["/PID", "4242", "/T", "/F"],
      { windowsHide: true, timeout: WINDOWS_PROCESS_TREE_TIMEOUT_MS },
      expect.any(Function),
    );
  });

  it("returns the failure detail instead of swallowing a timed-out taskkill", async () => {
    const run = vi.fn(((_command, _args, _options, callback) => {
      callback(execError(), "", "");
    }) as typeof import("node:child_process").execFile);
    await expect(killWindowsProcessTree(7, { execFile: run, timeoutMs: 15_000 })).resolves.toBe(
      "timed out, code=ERR_TIMEOUT, spawn timeout",
    );
    expect(run.mock.calls[0]?.[2]).toMatchObject({ timeout: 15_000 });
  });
});

describe("CodeBuddy ACP Windows process retirement", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    state.execFile.mockReset();
  });

  it("lets a slow taskkill finish and confirms close when the process later exits", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const { child, client } = createClient();
    let completeTaskkill: ((error: ExecFileException | null) => void) | undefined;
    state.execFile.mockImplementation(((_command, _args, _options, callback) => {
      completeTaskkill = (error) => callback(error, "", "");
    }) as typeof state.execFile);

    try {
      vi.useFakeTimers();
      const closed = client.close();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.execFile).toHaveBeenCalledWith(
        "taskkill",
        ["/PID", "4242", "/T", "/F"],
        { windowsHide: true, timeout: WINDOWS_PROCESS_TREE_TIMEOUT_MS },
        expect.any(Function),
      );
      // A previously used 3s bound would already have aborted taskkill here.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(completeTaskkill).toBeTypeOf("function");
      completeTaskkill!(null);
      child.emit("close", 1, null);
      await expect(closed).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      await finish(child, client);
    }
  });

  it("includes taskkill details when the process never exits, and retries after that rejection", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const { child, client } = createClient();
    state.execFile.mockImplementation(((_command, _args, _options, callback) => {
      callback(execError({ message: "killed by timeout" }), "", "");
    }) as typeof state.execFile);

    try {
      vi.useFakeTimers();
      const first = client.close();
      const concurrent = client.close();
      // Attach handlers before the timer fires so the rejection is not unhandled.
      const firstRejected = expect(first).rejects.toThrow(
        /ACP process exit timed out \(timed out, code=ERR_TIMEOUT, killed by timeout\)/,
      );
      const concurrentRejected = expect(concurrent).rejects.toThrow(/ACP process exit timed out/);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.execFile).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(PROCESS_EXIT_CONFIRM_MS);
      await firstRejected;
      await concurrentRejected;

      const second = client.close();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.execFile).toHaveBeenCalledTimes(2);
      child.emit("close", 1, null);
      await expect(second).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      await finish(child, client);
    }
  });
});
