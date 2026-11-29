import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ExecFileOptions } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodeBuddyAcpClient, type CodeBuddyClient } from "../src/acp-client.js";
import { CodeBuddyError } from "../src/common.js";
import { copyCodeBuddySession } from "../src/derivation.js";
import { CodeBuddySession } from "../src/session.js";

type ExecFileCallback = (
  error: (NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null }) | null,
  stdout: string,
  stderr: string,
) => void;

const mocked = vi.hoisted(() => ({
  children: [] as FakeChild[],
  execFile:
    vi.fn<
      (
        file: string,
        args: readonly string[],
        options: ExecFileOptions,
        callback: ExecFileCallback,
      ) => void
    >(),
}));

interface FakeChild extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn>;
}

vi.mock("node:child_process", () => ({
  spawn: () => {
    const child = mocked.children.shift();
    if (!child) throw new Error("No fake child configured for spawn");
    return child;
  },
  execFile: (
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: ExecFileCallback,
  ) => mocked.execFile(file, args, options, callback),
}));

vi.mock("../src/command.js", () => ({
  codeBuddyInvocation: () => ({
    command: "fixture-codebuddy",
    arguments: [],
    environment: {},
    windowsVerbatimArguments: false,
  }),
}));

function createFakeChild(pid: number): FakeChild {
  const child = Object.assign(new EventEmitter(), {
    pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(),
  });
  return child;
}

function closeFakeChild(child: FakeChild, code = 0) {
  child.exitCode = code;
  child.stdout.end();
  child.stderr.end();
  child.emit("exit", code, null);
  child.emit("close", code, null);
}

function createClient() {
  return new CodeBuddyAcpClient({
    cwd: process.cwd(),
    environment: {},
    ephemeral: false,
    handlers: {
      update: vi.fn(),
      permission: vi.fn(async () => ({ outcome: { outcome: "cancelled" as const } })),
      question: vi.fn(async () => ({ outcome: "cancelled" })),
      fault: vi.fn(),
    },
  });
}

function stubPlatform(value: NodeJS.Platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value, configurable: true });
  return () => {
    if (original) Object.defineProperty(process, "platform", original);
  };
}

describe("CodeBuddy Windows taskkill and close recovery", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    vi.useRealTimers();
    mocked.children.length = 0;
    mocked.execFile.mockReset();
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  });

  it("allows slow Windows taskkill (>3s) to finish using SystemRoot taskkill.exe", async () => {
    vi.useFakeTimers();
    cleanups.push(stubPlatform("win32"));
    vi.stubEnv("SystemRoot", "C:\\Windows");
    cleanups.push(() => vi.unstubAllEnvs());

    const child = createFakeChild(4242);
    mocked.children.push(child);

    // Simulate Node execFile timeout behavior: if taskkill takes 5s, a 3s timeout kills it early.
    mocked.execFile.mockImplementation((_file, _args, options, callback) => {
      const timeout = options.timeout ?? Infinity;
      const workDurationMs = 5_000;
      if (timeout < workDurationMs) {
        setTimeout(() => {
          const error = Object.assign(new Error("Command timed out"), {
            code: null as unknown as string,
            killed: true,
            signal: "SIGTERM" as const,
          });
          callback(error, "", "");
        }, timeout);
        return;
      }
      setTimeout(() => {
        closeFakeChild(child, 1);
        callback(null, "SUCCESS", "");
      }, workDurationMs);
    });

    const client = createClient();
    const closing = client.close();
    const settled = closing.then(
      () => ({ ok: true as const }),
      (error) => ({ ok: false as const, error }),
    );

    await vi.advanceTimersByTimeAsync(1_000 + 5_000 + 5_000);

    const outcome = await settled;
    expect(outcome).toEqual({ ok: true });
    expect(mocked.execFile).toHaveBeenCalledOnce();
    const [file, args, options] = mocked.execFile.mock.calls[0]!;
    expect(file).toBe("C:\\Windows\\System32\\taskkill.exe");
    expect(args).toEqual(["/PID", "4242", "/T", "/F"]);
    expect(options.timeout).toBeGreaterThanOrEqual(45_000);
    expect(options.timeout).toBeLessThan(60_000);
  });

  it("includes redacted taskkill diagnostics on timeout and falls back to bare taskkill without SystemRoot", async () => {
    vi.useFakeTimers();
    cleanups.push(stubPlatform("win32"));
    vi.stubEnv("SystemRoot", "");
    vi.stubEnv("SYSTEMROOT", "");
    cleanups.push(() => vi.unstubAllEnvs());

    const child = createFakeChild(5151);
    mocked.children.push(child);

    mocked.execFile.mockImplementation((_file, _args, _options, callback) => {
      const error = Object.assign(new Error("Command failed"), {
        code: "1",
        killed: true,
        signal: "SIGTERM" as const,
      });
      callback(error, "", "ERROR: Access is denied. Authorization: Bearer super-secret-token\r\n");
    });

    const client = createClient();
    const closing = client.close();
    const caught = closing.then(
      () => undefined,
      (error) => error,
    );

    await vi.advanceTimersByTimeAsync(10_000);

    const error = await caught;
    expect(error).toBeInstanceOf(CodeBuddyError);
    expect(error.message).toContain("ACP process exit timed out");
    expect(error.message).toContain("code=1");
    expect(error.message).toContain("killed=true");
    expect(error.message).toContain("ERROR: Access is denied.");
    expect(error.message).toContain("[redacted]");
    expect(error.message).not.toContain("super-secret-token");
    expect(mocked.execFile.mock.calls[0]?.[0]).toBe("taskkill");
  });

  it("clears failed close state on CodeBuddyAcpClient so retries converge once the process exits", async () => {
    vi.useFakeTimers();
    cleanups.push(stubPlatform("win32"));
    vi.stubEnv("SystemRoot", "C:\\Windows");
    cleanups.push(() => vi.unstubAllEnvs());

    const child = createFakeChild(6161);
    mocked.children.push(child);

    let attempt = 0;
    mocked.execFile.mockImplementation((_file, _args, _options, callback) => {
      attempt += 1;
      if (attempt === 1) {
        callback(Object.assign(new Error("timed out"), { killed: true }), "", "");
        return;
      }
      closeFakeChild(child, 1);
      callback(null, "SUCCESS", "");
    });

    const client = createClient();
    const first = client.close().then(
      () => undefined,
      (error) => error,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await first).toBeInstanceOf(CodeBuddyError);

    // Client remains closed to new requests even after close() failed.
    await expect(client.prompt("native", "should fail")).rejects.toThrow("ACP client is closed");

    // Retrying close() attempts taskkill again and converges.
    const second = client.close();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(second).resolves.toBeUndefined();
    expect(attempt).toBe(2);

    // Once closed, subsequent close() calls resolve without running taskkill again.
    await expect(client.close()).resolves.toBeUndefined();
    expect(attempt).toBe(2);
  });

  it("converges immediately on retry if the child exited after a failed close()", async () => {
    vi.useFakeTimers();
    cleanups.push(stubPlatform("win32"));
    vi.stubEnv("SystemRoot", "C:\\Windows");
    cleanups.push(() => vi.unstubAllEnvs());

    const child = createFakeChild(6262);
    mocked.children.push(child);

    mocked.execFile.mockImplementation((_file, _args, _options, callback) => {
      callback(Object.assign(new Error("timed out"), { killed: true }), "", "");
    });

    const client = createClient();
    const first = client.close().then(
      () => undefined,
      (error) => error,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await first).toBeInstanceOf(CodeBuddyError);

    // Process exits later on its own.
    closeFakeChild(child, 0);

    await expect(client.close()).resolves.toBeUndefined();
    expect(mocked.execFile).toHaveBeenCalledTimes(1);
  });

  it("serializes concurrent Windows taskkill calls and skips queued children that exit early", async () => {
    vi.useFakeTimers();
    cleanups.push(stubPlatform("win32"));
    vi.stubEnv("SystemRoot", "C:\\Windows");
    cleanups.push(() => vi.unstubAllEnvs());

    const childA = createFakeChild(7101);
    const childB = createFakeChild(7102);
    mocked.children.push(childA, childB);

    let inFlight = 0;
    let maxInFlight = 0;
    const callbacks: ExecFileCallback[] = [];
    mocked.execFile.mockImplementation((_file, _args, _options, callback) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      callbacks.push((error, stdout, stderr) => {
        inFlight -= 1;
        callback(error, stdout, stderr);
      });
    });

    const clientA = createClient();
    const clientB = createClient();
    const closeA = clientA.close();
    const closeB = clientB.close();

    // Advance past the 1s stdin EOF grace period.
    await vi.advanceTimersByTimeAsync(1_000);

    // Only one taskkill should be active at a time.
    expect(mocked.execFile).toHaveBeenCalledTimes(1);
    expect(maxInFlight).toBe(1);

    // Child B exits while waiting in the queue: closeB converges early without spawning taskkill.
    closeFakeChild(childB, 0);
    await expect(closeB).resolves.toBeUndefined();
    expect(mocked.execFile).toHaveBeenCalledTimes(1);

    // Finish child A's taskkill.
    closeFakeChild(childA, 1);
    callbacks[0]?.(null, "SUCCESS", "");
    await expect(closeA).resolves.toBeUndefined();
    expect(mocked.execFile).toHaveBeenCalledTimes(1);
  });

  it("allows CodeBuddySession.close() to retry after failure while invoking onClose only once", async () => {
    const closeClient = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new CodeBuddyError("unavailable", "ACP process exit timed out"))
      .mockResolvedValueOnce(undefined);
    const onClose = vi.fn();

    const fakeClient: CodeBuddyClient = {
      initialize: vi.fn(async () => ({})),
      open: vi.fn(async () => ({ sessionId: "native-1" })),
      configure: vi.fn(async () => ({})),
      prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
      cancel: vi.fn(async () => {}),
      answer: vi.fn(async () => {}),
      close: closeClient,
    };

    const session = new CodeBuddySession(
      { kind: "create", cwd: process.cwd(), environment: {} },
      {},
      () => fakeClient,
      async () => "",
      onClose,
    );

    await expect(session.close()).rejects.toThrow("ACP process exit timed out");
    await expect(session.close()).resolves.toBeUndefined();
    await expect(session.close()).resolves.toBeUndefined();

    expect(closeClient).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("uses extended SystemRoot taskkill timeout in copyCodeBuddySession on Windows abort", async () => {
    vi.useFakeTimers();
    cleanups.push(stubPlatform("win32"));
    vi.stubEnv("SystemRoot", "C:\\Windows");
    cleanups.push(() => vi.unstubAllEnvs());

    const child = createFakeChild(8181);
    mocked.children.push(child);

    mocked.execFile.mockImplementation((_file, _args, options, callback) => {
      const timeout = options.timeout ?? Infinity;
      const workDurationMs = 5_000;
      if (timeout < workDurationMs) {
        setTimeout(() => {
          callback(Object.assign(new Error("timed out"), { killed: true }), "", "");
        }, timeout);
        return;
      }
      setTimeout(() => {
        closeFakeChild(child, 1);
        callback(null, "SUCCESS", "");
      }, workDurationMs);
    });

    const controller = new AbortController();
    const copy = copyCodeBuddySession(process.cwd(), "src", "dst", {}, controller.signal).then(
      () => undefined,
      (error) => error,
    );
    controller.abort();

    await vi.advanceTimersByTimeAsync(10_000);
    const error = await copy;
    expect(error).toBeInstanceOf(CodeBuddyError);
    expect(mocked.execFile).toHaveBeenCalledOnce();
    const [file, args, options] = mocked.execFile.mock.calls[0]!;
    expect(file).toBe("C:\\Windows\\System32\\taskkill.exe");
    expect(args).toEqual(["/PID", "8181", "/T", "/F"]);
    expect(options.timeout).toBeGreaterThanOrEqual(45_000);
  });
});
