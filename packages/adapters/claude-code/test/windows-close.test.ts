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

type TaskkillCallback = (error: ExecFileError | null, stdout: string, stderr: string) => void;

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
