import type { ChildProcess, ExecFileOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { harnessThinkingOptionIdSchema } from "@codexhost/shared-contracts";

import { withCloseFailureDetail } from "../src/close-diagnostics.js";
import { closeClaudeProcessGroup, DEFAULT_WINDOWS_CLOSE_TIMEOUT_MS } from "../src/process-fence.js";
import { ClaudeSdkTransport, type ClaudeSdkTransportOptions } from "../src/sdk-transport.js";
import { FakeQuery } from "./fake-sdk-query.js";

/** What `execFile` reports on failure: `code` is the numeric exit code, or a string errno. */
type ExecFileError = Error & {
  code?: number | string | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
};

type TaskkillCallback = (
  error: ExecFileError | null,
  stdout: string | Buffer,
  stderr: string | Buffer,
) => void;

const mocked = vi.hoisted(() => ({
  children: [] as FakeChild[],
  execFile:
    vi.fn<
      (
        file: string,
        args: readonly string[],
        options: ExecFileOptions,
        callback: TaskkillCallback,
      ) => void
    >(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: () => {
    const child = mocked.children.shift();
    if (!child) throw new Error("No fake child configured for spawn");
    return child;
  },
  execFile: mocked.execFile,
}));

interface FakeChild extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

function createFakeChild(pid: number): FakeChild {
  return Object.assign(new EventEmitter(), {
    pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  });
}

/** Node sets `exitCode` before it emits `exit`, and a later `taskkill` resolves the SDK's wait. */
function exitFakeChild(child: FakeChild, code = 1): void {
  child.exitCode = code;
  child.emit("exit", code, null);
}

function accessDenied(): ExecFileError {
  return Object.assign(new Error("Command failed"), { code: 5, killed: false, signal: null });
}

function taskkillExit(code: number): ExecFileError {
  return Object.assign(new Error("Command failed"), { code, killed: false, signal: null });
}

function cp936(hex: string): Buffer {
  return Buffer.from(hex, "hex");
}

function cp936Success(root: number, parent: number): Buffer {
  return Buffer.concat([
    cp936("b3c9b9a63a20d2d1d6d5d6b920"),
    Buffer.from(`PID ${root} `),
    cp936("28caf4d3da20"),
    Buffer.from(`PID ${parent}`),
    cp936("20d7d3bdf8b3cc29b5c4bdf8b3cca1a3"),
  ]);
}

function cp936ErrorWithReason(pid: number, parent: number, reasonHex: string): Buffer {
  return Buffer.concat([
    cp936("b4edcef33a20cedeb7a8d6d5d6b920"),
    Buffer.from(`PID ${pid} `),
    cp936("28caf4d3da20"),
    Buffer.from(`PID ${parent}`),
    cp936("20d7d3bdf8b3cc29b5c4bdf8b3cca1a3"),
    Buffer.from("\r\n"),
    cp936(reasonHex),
    Buffer.from("\r\n"),
  ]);
}

const CP936_ABSENT_REASON = "d4add2f23a20c3bbd3d0b4cbc8cecef1b5c4cab5c0fdd4dad4cbd0d0a1a3";
const CP936_DENIED_REASON = "d4add2f23a20bedcbef8b7c3cecaa1a3";

/** Held `taskkill` callbacks: released by the test, or by afterEach so the queue never stalls. */
const held: TaskkillCallback[] = [];

function holdTaskkill(): TaskkillCallback[] {
  held.length = 0;
  mocked.execFile.mockImplementation((_file, _args, _options, callback) => {
    held.push(callback);
  });
  return held;
}

function closeGroup(child: FakeChild, timeoutMs = 1_000, retry = false) {
  const exited = Promise.withResolvers<void>();
  // The fence only reads `pid`, `exitCode`, and `signalCode`, which the fake child carries.
  const closing = closeClaudeProcessGroup(
    child as unknown as ChildProcess,
    timeoutMs,
    retry,
    exited.promise,
  );
  return { closing, exited };
}

/** Settled state of one close, read while other closes are still pending. */
function track(closing: Promise<void>) {
  const state = { status: "pending" as "pending" | "resolved" | "rejected", message: "" };
  void closing.then(
    () => {
      state.status = "resolved";
    },
    (error: Error) => {
      state.status = "rejected";
      state.message = error.message;
    },
  );
  return state;
}

function startTransport(fakeQuery: FakeQuery, closeTimeoutMs: number): ClaudeSdkTransport {
  const queryFactory: NonNullable<ClaudeSdkTransportOptions["queryFactory"]> = vi.fn((input) => {
    const spawnClaudeCodeProcess = input.options?.spawnClaudeCodeProcess;
    if (!spawnClaudeCodeProcess) throw new Error("Missing native process ownership hook");
    spawnClaudeCodeProcess({
      command: process.execPath,
      args: [],
      cwd: process.cwd(),
      env: process.env,
      signal: new AbortController().signal,
    });
    return fakeQuery as unknown as Query;
  });
  return new ClaudeSdkTransport({
    command: process.execPath,
    cwd: process.cwd(),
    sessionId: "00000000-0000-4000-8000-000000000001",
    openMode: "create",
    permissionMode: "default",
    thinkingOptionId: harnessThinkingOptionIdSchema.parse("auto"),
    allowDangerouslySkipPermissions: true,
    closeTimeoutMs,
    onPermissionModeChanged: vi.fn(),
    onFault: vi.fn(),
    onPlanLimit: vi.fn(),
    queryFactory,
  });
}

describe("Claude Code Windows process-tree close", () => {
  const cleanups: (() => void)[] = [];

  beforeEach(() => {
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    cleanups.push(() => {
      if (original) Object.defineProperty(process, "platform", original);
    });
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.stubEnv("SYSTEMROOT", "C:\\Windows");
    // An unexpected taskkill fails loudly instead of leaving its callback, and the queue slot, held.
    mocked.execFile.mockImplementation((_file, _args, _options, callback) => {
      callback(accessDenied(), "", "ERROR: Access is denied.");
    });
  });

  afterEach(async () => {
    for (const callback of held.splice(0)) callback(null, "SUCCESS", "");
    await (vi.isFakeTimers()
      ? vi.advanceTimersByTimeAsync(0)
      : new Promise((resolve) => setImmediate(resolve)));
    vi.useRealTimers();
    mocked.children.length = 0;
    mocked.execFile.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  });

  describe("closeClaudeProcessGroup", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it("never issues taskkill for a root that already exited", async () => {
      const child = createFakeChild(1101);
      exitFakeChild(child, 0);
      const { closing } = closeGroup(child);
      await expect(closing).rejects.toThrow(
        "Claude process tree cannot be confirmed after its Windows root exited",
      );
      expect(mocked.execFile).not.toHaveBeenCalled();
    });

    it("still reports an unconfirmed tree on retry after a failed taskkill and a later root exit", async () => {
      const child = createFakeChild(1102);
      const first = closeGroup(child);
      await expect(first.closing).rejects.toThrow(
        "Claude process tree did not stop: taskkill failed (code=5, killed=false, stderr=ERROR: Access is denied.)",
      );

      // "a kill was attempted earlier" is not evidence that descendants exited.
      exitFakeChild(child, 1);
      await expect(closeGroup(child, 1_000, true).closing).rejects.toThrow(
        "Claude process tree cannot be confirmed after its Windows root exited",
      );
      expect(mocked.execFile).toHaveBeenCalledOnce();
    });

    it("waits for the taskkill result after the root exits and reports its redacted failure", async () => {
      const child = createFakeChild(1103);
      const callbacks = holdTaskkill();
      const { closing, exited } = closeGroup(child);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocked.execFile).toHaveBeenCalledOnce();
      const [file, args, options] = mocked.execFile.mock.calls[0]!;
      expect(file).toBe("C:\\Windows\\System32\\taskkill.exe");
      expect(args).toEqual(["/PID", "1103", "/T", "/F"]);
      expect(options.timeout).toBe(1_000);

      // The root exiting first is not a finished kill: a late `Access is denied` must survive.
      const state = track(closing);
      exitFakeChild(child, 1);
      exited.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(state.status).toBe("pending");

      callbacks[0]?.(
        accessDenied(),
        "",
        "ERROR: Access is denied. Authorization: Bearer fixture-bearer-token API_KEY=fixture-api-key",
      );
      const error: unknown = await closing.catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) {
        throw new Error("Expected the close to reject with an Error");
      }
      expect(error.message).toBe(
        "Claude process tree did not stop: taskkill failed (code=5, killed=false, stderr=ERROR: Access is denied. Authorization: [redacted] [redacted] API_KEY=[redacted])",
      );
    });

    it("truncates long taskkill stderr in the failure detail", async () => {
      mocked.execFile.mockImplementation((_file, _args, _options, callback) => {
        callback(accessDenied(), "", `ERROR: ${"x".repeat(1_000)}`);
      });
      await expect(closeGroup(createFakeChild(1104)).closing).rejects.toThrow(
        /^Claude process tree did not stop: taskkill failed \(code=5, killed=false, stderr=ERROR: x{393}\.\.\.\)$/,
      );
    });

    it("serializes concurrent taskkill calls", async () => {
      const callbacks = holdTaskkill();
      const first = track(closeGroup(createFakeChild(1105)).closing);
      const second = track(closeGroup(createFakeChild(1106)).closing);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocked.execFile).toHaveBeenCalledOnce();
      expect(first.status).toBe("pending");

      callbacks[0]?.(null, "SUCCESS", "");
      await vi.advanceTimersByTimeAsync(0);
      expect(first.status).toBe("resolved");
      expect(mocked.execFile).toHaveBeenCalledTimes(2);
      expect(second.status).toBe("pending");

      callbacks[1]?.(null, "SUCCESS", "");
      await vi.advanceTimersByTimeAsync(0);
      expect(second.status).toBe("resolved");
    });

    it("ends a queued close early and frees its queue slot when its root exits", async () => {
      const callbacks = holdTaskkill();
      const childA = createFakeChild(1107);
      const childB = createFakeChild(1108);
      const childC = createFakeChild(1109);
      const first = track(closeGroup(childA).closing);
      const queued = closeGroup(childB);
      const second = track(queued.closing);
      await vi.advanceTimersByTimeAsync(0);
      expect(callbacks).toHaveLength(1);

      // A root that dies while queued leaves no tree to enumerate, and no confirmation either.
      exitFakeChild(childB, 0);
      queued.exited.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(second.status).toBe("rejected");
      expect(second.message).toMatch(
        /^Claude process tree cannot be confirmed after its Windows root exited after \d+ms in the termination queue$/,
      );
      expect(callbacks).toHaveLength(1);
      expect(first.status).toBe("pending");

      // The Session queued behind it still gets its turn once the in-flight kill completes.
      const third = track(closeGroup(childC).closing);
      await vi.advanceTimersByTimeAsync(0);
      expect(callbacks).toHaveLength(1);
      callbacks[0]?.(null, "SUCCESS", "");
      await vi.advanceTimersByTimeAsync(0);
      expect(first.status).toBe("resolved");
      expect(callbacks).toHaveLength(2);
      callbacks[1]?.(null, "SUCCESS", "");
      await vi.advanceTimersByTimeAsync(0);
      expect(third.status).toBe("resolved");
    });

    it("rejects a queued close at its deadline and frees its queue slot", async () => {
      const callbacks = holdTaskkill();
      const childA = createFakeChild(1110);
      const childB = createFakeChild(1111);
      const childC = createFakeChild(1112);
      const first = track(closeGroup(childA).closing);
      const second = track(closeGroup(childB, 100).closing);
      await vi.advanceTimersByTimeAsync(99);
      expect(second.status).toBe("pending");

      await vi.advanceTimersByTimeAsync(1);
      expect(second.status).toBe("rejected");
      expect(second.message).toBe(
        "Claude process tree did not stop: taskkill timed out waiting in the termination queue after 100ms",
      );

      const third = track(closeGroup(childC).closing);
      callbacks[0]?.(null, "SUCCESS", "");
      await vi.advanceTimersByTimeAsync(0);
      expect(first.status).toBe("resolved");
      expect(callbacks).toHaveLength(2);
      callbacks[1]?.(null, "SUCCESS", "");
      await vi.advanceTimersByTimeAsync(0);
      expect(third.status).toBe("resolved");
    });

    it.each([
      {
        outcome: "callback error",
        fail: (callback: TaskkillCallback) =>
          callback(accessDenied(), "", "ERROR: Access is denied."),
        detail: "taskkill failed (code=5, killed=false, stderr=ERROR: Access is denied.)",
      },
      {
        outcome: "synchronous throw",
        fail: () => {
          throw new Error("Windows SystemRoot is unavailable");
        },
        detail: "taskkill failed (killed=false, error=Windows SystemRoot is unavailable)",
      },
    ])("releases the queue slot after a taskkill $outcome", async ({ fail, detail }) => {
      const callbacks = holdTaskkill();
      mocked.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
        fail(callback);
      });
      const first = track(closeGroup(createFakeChild(1113)).closing);
      const second = track(closeGroup(createFakeChild(1114)).closing);
      await vi.advanceTimersByTimeAsync(0);
      expect(first).toMatchObject({
        status: "rejected",
        message: `Claude process tree did not stop: ${detail}`,
      });
      expect(callbacks).toHaveLength(1);

      callbacks[0]?.(null, "SUCCESS", "");
      await vi.advanceTimersByTimeAsync(0);
      expect(second.status).toBe("resolved");
    });
  });

  it.each([255, 128] as const)(
    "confirms Windows tree exit on taskkill status %i across English, CP936, and UTF-8",
    async (code) => {
      const child = createFakeChild(34364);
      const probe = vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      const englishRoot = Buffer.from(
        `SUCCESS: The process with PID 34364 (child process of PID ${process.pid}) has been terminated.\r\n`,
      );
      const englishMissing = Buffer.from(
        "ERROR: The process with PID 11580 (child process of PID 34364) could not be terminated.\r\nReason: There is no running instance of the task.\r\n",
      );
      const utf8Root = Buffer.from(
        `成功: 已终止 PID 34364 (属于 PID ${process.pid} 子进程)的进程。\r\n`,
        "utf8",
      );
      const utf8Missing = Buffer.from(
        "错误: 无法终止 PID 11580 (属于 PID 34364 子进程)的进程。\r\n原因: 没有此任务的实例在运行。\r\n",
        "utf8",
      );
      const cp936Root = cp936Success(34364, process.pid);
      const cp936Missing = cp936ErrorWithReason(11580, 34364, CP936_ABSENT_REASON);

      for (const [stdout, stderr] of [
        [englishRoot, englishMissing],
        [utf8Root, utf8Missing],
        [cp936Root, cp936Missing],
      ] as const) {
        mocked.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
          callback(taskkillExit(code), stdout, stderr);
        });
        await expect(closeGroup(child).closing).resolves.toBeUndefined();
        const options = mocked.execFile.mock.calls.at(-1)?.[2];
        expect(options?.encoding).toBe("buffer");
      }
      expect(probe).toHaveBeenCalledWith(11580, 0);
      expect(probe).toHaveBeenCalledWith(34364, 0);
    },
  );

  it.each([255, 128] as const)(
    "rejects Windows tree exit on taskkill status %i when the failed descendant or root survives",
    async (code) => {
      vi.useFakeTimers();
      const stdout = Buffer.from(
        `SUCCESS: The process with PID 34364 (child process of PID ${process.pid}) has been terminated.\r\n`,
      );
      const stderr = Buffer.from(
        "ERROR: The process with PID 11580 (child process of PID 34364) could not be terminated.\r\nReason: There is no running instance of the task.\r\n",
      );
      mocked.execFile.mockImplementation((_file, _args, _options, callback) => {
        callback(taskkillExit(code), stdout, stderr);
      });

      vi.spyOn(process, "kill").mockImplementation((pid) => {
        if (pid === 11580) return true;
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      await expect(closeGroup(createFakeChild(34364)).closing).rejects.toThrow(
        "Claude process tree did not stop: taskkill failed (code=" + String(code),
      );

      vi.restoreAllMocks();
      vi.spyOn(process, "kill").mockImplementation((pid) => {
        if (pid === 34364) return true;
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      const rootSurvives = closeGroup(createFakeChild(34364), 40);
      const rootState = track(rootSurvives.closing);
      await vi.advanceTimersByTimeAsync(39);
      expect(rootState.status).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      expect(rootState).toMatchObject({
        status: "rejected",
        message:
          "Claude process tree did not stop: taskkill failed (code=" +
          String(code) +
          ", killed=false, stderr=ERROR: The process with PID 11580 (child process of PID 34364) could not be terminated. Reason: There is no running instance of the task.)",
      });
    },
  );

  it.each([255, 128] as const)(
    "waits for the Windows root to exit within the remaining budget on taskkill status %i",
    async (code) => {
      vi.useFakeTimers();
      const child = createFakeChild(34364);
      let rootAlive = true;
      vi.spyOn(process, "kill").mockImplementation((pid) => {
        if (pid === 34364 && rootAlive) return true;
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      mocked.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
        callback(
          taskkillExit(code),
          Buffer.from(
            `SUCCESS: The process with PID 34364 (child process of PID ${process.pid}) has been terminated.\r\n`,
          ),
          Buffer.from(
            "ERROR: The process with PID 11580 (child process of PID 34364) could not be terminated.\r\nReason: There is no running instance of the task.\r\n",
          ),
        );
      });
      const { closing, exited } = closeGroup(child, 100);
      const state = track(closing);
      await vi.advanceTimersByTimeAsync(0);
      expect(state.status).toBe("pending");
      rootAlive = false;
      child.exitCode = 1;
      child.emit("exit", 1, null);
      exited.resolve();
      await expect(closing).resolves.toBeUndefined();
    },
  );

  it.each([255, 128] as const)(
    "waits for SUCCESS-reported descendants within the remaining budget on taskkill status %i",
    async (code) => {
      vi.useFakeTimers();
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
      let childAlive = true;
      vi.spyOn(process, "kill").mockImplementation((pid) => {
        if (pid === 11580 && childAlive) return true;
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      mocked.execFile.mockImplementation((_file, _args, _options, callback) => {
        callback(taskkillExit(code), stdout, stderr);
      });
      const child = createFakeChild(34364);
      const accepted = closeGroup(child, 100);
      const acceptedState = track(accepted.closing);
      await vi.advanceTimersByTimeAsync(0);
      expect(acceptedState.status).toBe("pending");
      childAlive = false;
      await vi.advanceTimersByTimeAsync(10);
      await expect(accepted.closing).resolves.toBeUndefined();

      childAlive = true;
      const survivingChild = createFakeChild(34364);
      const rejected = closeGroup(survivingChild, 40);
      const rejectedState = track(rejected.closing);
      await vi.advanceTimersByTimeAsync(39);
      expect(rejectedState.status).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      expect(rejectedState.status).toBe("rejected");
      expect(rejectedState.message).toContain("taskkill failed (code=" + String(code));
    },
  );

  it.each([255, 128] as const)(
    "keeps waiting after root exit until SUCCESS descendants exit on status %i",
    async (code) => {
      vi.useFakeTimers();
      const child = createFakeChild(34364);
      let rootAlive = true;
      let descendantAlive = true;
      vi.spyOn(process, "kill").mockImplementation((pid) => {
        if (pid === 34364 && rootAlive) return true;
        if (pid === 11580 && descendantAlive) return true;
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      mocked.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
        callback(
          taskkillExit(code),
          Buffer.from(
            [
              `SUCCESS: The process with PID 34364 (child process of PID ${process.pid}) has been terminated.`,
              "SUCCESS: The process with PID 11580 (child process of PID 34364) has been terminated.",
              "",
            ].join("\r\n"),
          ),
          Buffer.from(
            "ERROR: The process with PID 11581 (child process of PID 34364) could not be terminated.\r\nReason: There is no running instance of the task.\r\n",
          ),
        );
      });
      const { closing, exited } = closeGroup(child, 100);
      const state = track(closing);
      await vi.advanceTimersByTimeAsync(10);
      expect(state.status).toBe("pending");

      rootAlive = false;
      child.exitCode = 1;
      child.emit("exit", 1, null);
      exited.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(state.status).toBe("pending");

      descendantAlive = false;
      await vi.advanceTimersByTimeAsync(10);
      await expect(closing).resolves.toBeUndefined();
    },
  );

  it("requires exact absent-process reason templates with matching PIDs", async () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    const rootSuccess = Buffer.from(
      `SUCCESS: The process with PID 34364 (child process of PID ${process.pid}) has been terminated.\r\n`,
    );
    const englishError =
      "ERROR: The process with PID 11580 (child process of PID 34364) could not be terminated.";
    const chineseError = "错误: 无法终止 PID 11580 (属于 PID 34364 子进程)的进程。";
    const run = (errorLine: string, reasonLine: string): Promise<void> => {
      mocked.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
        callback(taskkillExit(255), rootSuccess, Buffer.from(`${errorLine}\r\n${reasonLine}\r\n`));
      });
      return closeGroup(createFakeChild(34364), 100).closing;
    };
    await expect(run(englishError, "Reason: Element not found.")).rejects.toThrow(
      "taskkill failed",
    );
    await expect(run(englishError, 'Reason: The process "99999" not found.')).rejects.toThrow(
      "taskkill failed",
    );
    await expect(run(chineseError, '原因: 没有找到进程 "99999"。')).rejects.toThrow(
      "taskkill failed",
    );
    await expect(
      run(englishError, 'Reason: The process "11580" not found.'),
    ).resolves.toBeUndefined();
    await expect(run(chineseError, '原因: 没有找到进程 "11580"。')).resolves.toBeUndefined();
  });

  it.each([255, 128] as const)(
    "rejects Access denied on taskkill status %i while decoding CP936 diagnostics",
    async (code) => {
      const stdout = Buffer.from(
        `SUCCESS: The process with PID 34364 (child process of PID ${process.pid}) has been terminated.\r\n`,
      );
      vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      const englishDenied = Buffer.from(
        "ERROR: The process with PID 11580 (child process of PID 34364) could not be terminated.\r\nReason: Access is denied.\r\n",
      );
      mocked.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
        callback(taskkillExit(code), stdout, englishDenied);
      });
      await expect(closeGroup(createFakeChild(34364)).closing).rejects.toThrow("Access is denied");

      const cp936Denied = cp936ErrorWithReason(11580, 34364, CP936_DENIED_REASON);
      mocked.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
        callback(taskkillExit(code), cp936Success(34364, process.pid), cp936Denied);
      });
      const rejected = await closeGroup(createFakeChild(34364)).closing.catch(
        (error: unknown) => error as Error,
      );
      expect(rejected.message).toContain("taskkill failed");
      expect(rejected.message).toContain("拒绝访问");
      expect(rejected.message).not.toContain("\uFFFD");
    },
  );

  it("rejects forged parents, cycles, duplicate PIDs, and truncated output on exit 255", async () => {
    const stdoutFor = (parent: number): Buffer =>
      Buffer.from(
        `SUCCESS: The process with PID 34364 (child process of PID ${parent}) has been terminated.\r\n`,
      );
    const missing = (pid: number, parent: number): string =>
      [
        `ERROR: The process with PID ${pid} (child process of PID ${parent}) could not be terminated.`,
        "Reason: There is no running instance of the task.",
      ].join("\r\n");
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    const reject = async (stdout: Buffer, stderr: Buffer): Promise<string> => {
      mocked.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
        callback(taskkillExit(255), stdout, stderr);
      });
      const error = await closeGroup(createFakeChild(34364)).closing.catch(
        (reason: unknown) => reason as Error,
      );
      expect(error).toBeInstanceOf(Error);
      return error.message;
    };
    await expect(
      reject(stdoutFor(process.pid + 1), Buffer.from([missing(11580, 34364), ""].join("\r\n"))),
    ).resolves.toContain("taskkill failed");
    await expect(
      reject(
        stdoutFor(process.pid),
        Buffer.from([missing(100, 200), missing(200, 100), ""].join("\r\n")),
      ),
    ).resolves.toContain("taskkill failed");
    await expect(
      reject(stdoutFor(process.pid), Buffer.from([missing(34364, process.pid), ""].join("\r\n"))),
    ).resolves.toContain("taskkill failed");
    const truncatedSuccess = cp936Success(34364, process.pid).subarray(0, -4);
    await expect(
      reject(truncatedSuccess, cp936ErrorWithReason(11580, 34364, CP936_ABSENT_REASON)),
    ).resolves.toContain("taskkill failed");
    const truncatedReason = cp936ErrorWithReason(11580, 34364, CP936_ABSENT_REASON).subarray(0, -4);
    await expect(reject(cp936Success(34364, process.pid), truncatedReason)).resolves.toContain(
      "taskkill failed",
    );
  });

  describe("ClaudeSdkTransport shutdown", () => {
    it("never confirms a retried close once the root exited after a failed taskkill", async () => {
      const child = createFakeChild(1201);
      mocked.children.push(child);
      const transport = startTransport(new FakeQuery(), 50);
      await transport.start();

      await expect(transport.close()).rejects.toThrow(
        "Claude SDK shutdown could not be confirmed: Claude process tree did not stop: taskkill failed (code=5, killed=false, stderr=ERROR: Access is denied.)",
      );

      exitFakeChild(child, 1);
      await expect(transport.close()).rejects.toThrow(
        "Claude process tree cannot be confirmed after its Windows root exited",
      );
      expect(mocked.execFile).toHaveBeenCalledOnce();
    });

    it("keeps most of an explicit Windows budget for taskkill when background tasks never stop", async () => {
      const child = createFakeChild(1202);
      mocked.children.push(child);
      mocked.execFile.mockImplementation((_file, _args, _options, callback) => {
        setTimeout(() => {
          exitFakeChild(child, 1);
          callback(null, "SUCCESS", "");
        }, 100);
      });
      const fakeQuery = new FakeQuery();
      fakeQuery.stopTask.mockImplementation(async () => undefined);
      const transport = startTransport(fakeQuery, 400);
      await transport.start();
      fakeQuery.push({
        type: "system",
        subtype: "task_started",
        task_id: "still-running",
      } as unknown as SDKMessage);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(transport.hasBackgroundTasks()).toBe(true);

      vi.useFakeTimers();
      const closing = transport.close();
      const state = track(closing);
      // The background stop gets at most a quarter of the budget; the tree kill keeps the rest.
      await vi.advanceTimersByTimeAsync(99);
      expect(mocked.execFile).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mocked.execFile).toHaveBeenCalledOnce();
      const [file, args, options] = mocked.execFile.mock.calls[0]!;
      expect(file).toBe("C:\\Windows\\System32\\taskkill.exe");
      expect(args).toEqual(["/PID", "1202", "/T", "/F"]);
      expect(options.timeout).toBeGreaterThanOrEqual(200);
      expect(options.timeout).toBeLessThanOrEqual(300);

      // A slow tree enumeration is awaited even though the root's exit arrives with it.
      await vi.advanceTimersByTimeAsync(99);
      expect(state.status).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await expect(closing).resolves.toBeUndefined();
    });
  });

  it("bounds the Windows default inside the Host's 60s close budget", () => {
    expect(DEFAULT_WINDOWS_CLOSE_TIMEOUT_MS).toBe(45_000);
  });
});

describe("withCloseFailureDetail", () => {
  it("appends the first AggregateError member carrying a reason", () => {
    expect(
      withCloseFailureDetail("close failed", [
        new AggregateError(["", new Error("taskkill failed (code=5)")], "aggregate"),
      ]),
    ).toBe("close failed: taskkill failed (code=5)");
  });

  it("falls back to the aggregate's own message when no member carries a reason", () => {
    expect(
      withCloseFailureDetail("close failed", [
        new AggregateError([new AggregateError([], "inner")], "outer"),
      ]),
    ).toBe("close failed: inner");
    expect(withCloseFailureDetail("close failed", [new AggregateError([""], "only empty")])).toBe(
      "close failed: only empty",
    );
    expect(withCloseFailureDetail("close failed", [])).toBe("close failed");
  });

  it("keeps the summary once and appends the concrete reason of a nested shutdown failure", () => {
    const transport = new AggregateError(
      [new Error("Claude process tree did not stop: taskkill failed (code=5)")],
      "Claude SDK shutdown could not be confirmed: Claude process tree did not stop: taskkill failed (code=5)",
    );
    expect(withCloseFailureDetail("Claude Code Session could not stop safely", [transport])).toBe(
      "Claude Code Session could not stop safely: Claude process tree did not stop: taskkill failed (code=5)",
    );
  });
});
