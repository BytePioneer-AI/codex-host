import {
  execFile,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type spawn,
} from "node:child_process";
import type * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof childProcess>()),
  execFile: vi.fn(),
}));

import { spawnOfficialAppServerConnection } from "../src/official-app-server-connection.js";
import {
  OfficialProcessLifecycle,
  OfficialProcessStopTimeoutError,
} from "../src/official-process-lifecycle.js";

class FakeProcess extends EventEmitter {
  pid: number | undefined = 123;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn<(signal?: NodeJS.Signals) => boolean>(() => true);
}

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

function lifecycle(child: FakeProcess, endInput?: () => void) {
  return new OfficialProcessLifecycle(child as unknown as ChildProcess, {
    timeoutMs: 10,
    ...(endInput ? { endInput } : {}),
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(execFile).mockReset();
  if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
});

describe("official process ownership", () => {
  it("waits for actual exit after stdout closes", async () => {
    const child = new FakeProcess();
    const process = lifecycle(child);
    const stopped = vi.fn();
    void process.closed.then(stopped);
    child.stdout.end();
    child.emit("close", 0, null);
    await Promise.resolve();
    expect(stopped).not.toHaveBeenCalled();
    child.emit("exit", 0, null);
    await expect(process.closed).resolves.toEqual({ code: 0, signal: null });
  });

  it("does not mistake a failed kill error for exit", async () => {
    const child = new FakeProcess();
    const process = lifecycle(child);
    const exited = vi.fn();
    void process.closed.then(exited);
    child.emit("error", new Error("kill EPERM"));
    await Promise.resolve();
    expect(exited).not.toHaveBeenCalled();
    child.emit("exit", null, "SIGTERM");
    await expect(process.closed).resolves.toMatchObject({ signal: "SIGTERM" });
  });

  it("recognizes a spawn failure without claiming a live child was stopped", async () => {
    const child = new FakeProcess();
    child.pid = undefined;
    const process = lifecycle(child);
    const error = new Error("spawn ENOENT");
    child.emit("error", error);
    await expect(process.stop()).resolves.toEqual({ code: null, signal: null, error });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("remembers the spawn event when no pid is available", async () => {
    const child = new FakeProcess();
    child.pid = undefined;
    const process = lifecycle(child);
    child.emit("spawn");
    child.emit("error", new Error("kill failed"));
    const exited = vi.fn();
    void process.closed.then(exited);
    await Promise.resolve();
    expect(exited).not.toHaveBeenCalled();
    child.emit("exit", 1, null);
    await expect(process.closed).resolves.toEqual({ code: 1, signal: null });
  });

  it("ends input and waits for graceful shutdown without killing", async () => {
    const child = new FakeProcess();
    const endInput = vi.fn(() => queueMicrotask(() => child.emit("exit", 0, null)));
    const process = lifecycle(child, endInput);
    const first = process.stop();
    const second = process.stop();
    expect(first).toBe(second);
    await expect(first).resolves.toEqual({ code: 0, signal: null });
    expect(endInput).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("escalates only after each preceding grace period expires", async () => {
    vi.useFakeTimers();
    const child = new FakeProcess();
    child.kill.mockImplementation((signal) => {
      if (signal === "SIGKILL") child.emit("exit", null, "SIGKILL");
      return true;
    });
    const endInput = vi.fn();
    const process = lifecycle(child, endInput);
    const stopping = process.stop();
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(10);
    await expect(stopping).resolves.toMatchObject({ signal: "SIGKILL" });
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  });

  it("rejects unconfirmed termination and can observe a late real exit", async () => {
    vi.useFakeTimers();
    const child = new FakeProcess();
    const process = lifecycle(child);
    const exited = vi.fn();
    void process.closed.then(exited);
    const failure = expect(process.stop()).rejects.toBeInstanceOf(OfficialProcessStopTimeoutError);
    await vi.advanceTimersByTimeAsync(20);
    await failure;
    expect(exited).not.toHaveBeenCalled();
    child.emit("exit", null, "SIGKILL");
    await expect(process.stop()).resolves.toMatchObject({ signal: "SIGKILL" });
    expect(child.kill).toHaveBeenCalledTimes(2);
  });

  it("does not treat a thrown kill failure as confirmed termination", async () => {
    vi.useFakeTimers();
    const child = new FakeProcess();
    child.kill.mockImplementation(() => {
      throw new Error("kill denied");
    });
    const process = lifecycle(child);
    const failure = expect(process.stop()).rejects.toBeInstanceOf(OfficialProcessStopTimeoutError);
    await vi.advanceTimersByTimeAsync(20);
    await failure;
    child.emit("exit", 0, null);
    await expect(process.closed).resolves.toMatchObject({ code: 0 });
  });

  it("terminates the entire Windows process tree with taskkill /T /F on stop and requestClose", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    vi.spyOn(process, "kill").mockImplementation(() => true);
    const child = new FakeProcess();
    child.pid = 4567;
    const calls: string[][] = [];
    vi.mocked(execFile).mockImplementation(((
      _command: string,
      args: string[],
      options: { windowsHide?: boolean },
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      expect(options.windowsHide).toBe(true);
      calls.push(args);
      if (args[1] === "4567") {
        child.exitCode = 1;
        child.emit("exit", 1, null);
      }
      callback(null, "", "");
    }) as typeof execFile);

    const owner = lifecycle(child, () => {
      // Simulate unresponsive codex.exe that ignores stdin EOF.
    });
    await expect(owner.stop()).resolves.toEqual({ code: 1, signal: null });
    expect(calls).toEqual([["/PID", "4567", "/T", "/F"]]);
    expect(child.kill).not.toHaveBeenCalled();

    const child2 = new FakeProcess();
    child2.pid = 4568;
    const owner2 = lifecycle(child2);
    owner2.requestClose();
    await vi.waitFor(() =>
      expect(calls).toEqual([
        ["/PID", "4567", "/T", "/F"],
        ["/PID", "4568", "/T", "/F"],
      ]),
    );
    expect(child2.kill).not.toHaveBeenCalled();
  });
});

describe("owned stdio connection", () => {
  it("exposes process shutdown separately from best-effort connection close", async () => {
    const child = new FakeProcess();
    const connection = spawnOfficialAppServerConnection({
      stockCodexPath: "synthetic-codex",
      arguments: ["app-server"],
      environment: {},
      spawnOfficial: vi.fn(
        () => child as unknown as ChildProcessWithoutNullStreams,
      ) as unknown as typeof spawn,
      closeTimeoutMs: 10,
    });
    child.stdin.once("finish", () => child.emit("exit", 0, null));
    await expect(connection.stopProcess?.()).resolves.toEqual({ code: 0, signal: null });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("waits for a real child to flush its final output and exit on stdin EOF", async () => {
    const connection = spawnOfficialAppServerConnection({
      stockCodexPath: process.execPath,
      arguments: [
        "-e",
        "process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write('stopped\\n'); });",
      ],
      environment: process.env,
      closeTimeoutMs: 5_000,
    });
    let output = "";
    connection.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    const ended = new Promise<void>((resolve) => connection.stdout.once("end", resolve));
    try {
      await expect(connection.stopProcess?.()).resolves.toEqual({ code: 0, signal: null });
      await ended;
      expect(output).toBe("stopped\n");
    } finally {
      connection.close();
    }
  });
});
