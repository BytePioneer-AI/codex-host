import { type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  classifyDeepSeekVersionOutput,
  DEEPSEEK_NEWEST_VERIFIED_VERSION,
  DEEPSEEK_VERIFIED_VERSIONS,
  hasDeepSeekModernAuthenticationFingerprint,
  parseDeepSeekEndpoint,
  probeDeepSeekExecutableGeneration,
  type DeepSeekGenerationProbeError,
  type DeepSeekGenerationProbeDependencies,
} from "../src/generation-selector.js";
import { DEEPSEEK_MINIMUM_VERSION } from "../src/profiles/profile.js";
import { deepSeekProcessInvocation } from "../src/executable.js";

const temporaryDirectories: string[] = [];
const MAX_TIMER_MILLISECONDS = 2_147_483_647;
const MODERN_AUTHENTICATION_BODY =
  "dsh web authentication required; reopen the URL printed by dsh web.\n";
const MODERN_AUTHENTICATION_HEADERS = {
  "cache-control": "no-store",
  "content-type": "text/plain; charset=utf-8",
};

function executable(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codexhost-dsh-version-"));
  temporaryDirectories.push(directory);
  const target = path.join(directory, "dsh.exe");
  writeFileSync(target, "fixture");
  chmodSync(target, 0o755);
  return target;
}

interface FakeChild extends ChildProcess {
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
}

function childProcess(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  Object.assign(child, {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  });
  return child;
}

function close(
  child: ChildProcess,
  code: number | null,
  signal: NodeJS.Signals | null = null,
): void {
  Object.assign(child, { exitCode: code, signalCode: signal });
  child.emit("close", code, signal);
}

function dependencies(
  child: ChildProcess,
  overrides: Partial<DeepSeekGenerationProbeDependencies> = {},
): DeepSeekGenerationProbeDependencies {
  return {
    spawn: vi.fn(() => child),
    terminateProcessTree: vi.fn(() => {
      queueMicrotask(() => close(child, null, "SIGKILL"));
    }),
    ...overrides,
  };
}

function errorCode(code: DeepSeekGenerationProbeError["code"]): {
  code: DeepSeekGenerationProbeError["code"];
} {
  return { code };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("DeepSeek executable generation probe", () => {
  it("retains prior releases and includes the live-tested 0.4.0-rc.2", () => {
    expect(DEEPSEEK_VERIFIED_VERSIONS).toContain("0.3.0-rc.5");
    expect(DEEPSEEK_VERIFIED_VERSIONS.slice(-2)).toEqual(["0.4.0-rc.1", "0.4.0-rc.2"]);
    expect(DEEPSEEK_NEWEST_VERIFIED_VERSION).toBe("0.4.0-rc.2");
  });

  it("keeps both plugin notices in sync with the minimum and newest verified versions", () => {
    const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
    for (const text of [manifest.notice.en, manifest.notice["zh-CN"]]) {
      expect(text).toContain(DEEPSEEK_MINIMUM_VERSION);
      expect(text).toContain(DEEPSEEK_NEWEST_VERIFIED_VERSION);
      expect(text).toContain("V4");
      expect(text).not.toContain("0.2.1-rc.1");
    }
  });

  it("matches an exact Modern authentication fingerprint split across body chunks", async () => {
    const bytes = new TextEncoder().encode(MODERN_AUTHENTICATION_BODY);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes.subarray(0, 7));
            controller.enqueue(bytes.subarray(7, 31));
            controller.enqueue(bytes.subarray(31));
            controller.close();
          },
        }),
        { status: 401, headers: MODERN_AUTHENTICATION_HEADERS },
      ),
    );

    await expect(
      hasDeepSeekModernAuthenticationFingerprint("http://127.0.0.1:43123/"),
    ).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith(
      "http://127.0.0.1:43123/",
      expect.objectContaining({ method: "GET", credentials: "omit", redirect: "manual" }),
    );
  });

  it("falls back to GET /connect when GET / serves the 0.4.0+ HTML authentication page", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response("<!doctype html><title>Sign in</title>", {
          status: 401,
          headers: { "cache-control": "no-store", "content-type": "text/html; charset=utf-8" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(MODERN_AUTHENTICATION_BODY, {
          status: 401,
          headers: MODERN_AUTHENTICATION_HEADERS,
        }),
      );

    await expect(
      hasDeepSeekModernAuthenticationFingerprint("http://127.0.0.1:43123/"),
    ).resolves.toBe(true);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      "http://127.0.0.1:43123/",
      expect.objectContaining({ method: "GET", credentials: "omit", redirect: "manual" }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:43123/connect",
      expect.objectContaining({ method: "GET", credentials: "omit", redirect: "manual" }),
    );
  });

  it("rejects an HTML 401 root when GET /connect does not return the plain-text fingerprint", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response("<!doctype html><title>Unauthorized</title>", {
          status: 401,
          headers: { "cache-control": "no-store", "content-type": "text/html; charset=utf-8" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("not found", {
          status: 404,
          headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
        }),
      );

    await expect(
      hasDeepSeekModernAuthenticationFingerprint("http://127.0.0.1:43123/"),
    ).resolves.toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      "wrong cache-control",
      () =>
        new Response("secret-canary", {
          status: 401,
          headers: { ...MODERN_AUTHENTICATION_HEADERS, "cache-control": "public" },
        }),
    ],
    [
      "wrong content-type",
      () =>
        new Response("secret-canary", {
          status: 401,
          headers: { ...MODERN_AUTHENTICATION_HEADERS, "content-type": "text/html" },
        }),
    ],
    [
      "missing body",
      () => new Response(null, { status: 401, headers: MODERN_AUTHENTICATION_HEADERS }),
    ],
    [
      "redirect",
      () =>
        new Response("secret-canary", {
          status: 302,
          headers: { ...MODERN_AUTHENTICATION_HEADERS, location: "https://example.invalid/secret" },
        }),
    ],
  ] as const)("rejects a Modern authentication fingerprint with %s", async (_label, response) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(response());

    await expect(
      hasDeepSeekModernAuthenticationFingerprint("http://127.0.0.1:43123/"),
    ).resolves.toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("times out when an exact fingerprint prefix never ends", async () => {
    const timeout = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      const signal = init?.signal;
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(MODERN_AUTHENTICATION_BODY));
              const abort = (): void => controller.error(signal?.reason);
              if (signal?.aborted) abort();
              else signal?.addEventListener("abort", abort, { once: true });
            },
          }),
          { status: 401, headers: MODERN_AUTHENTICATION_HEADERS },
        ),
      );
    });

    const result = hasDeepSeekModernAuthenticationFingerprint("http://127.0.0.1:43123/");
    await Promise.resolve();
    timeout.abort(new DOMException("secret-canary", "TimeoutError"));

    await expect(result).resolves.toBe(false);
    expect(timeoutSpy).toHaveBeenCalledWith(1_000);
  });

  it.each([
    "http://user:password-canary@127.0.0.1:3080/",
    "http://127.0.0.1:3080/api",
    "http://127.0.0.1:3080/#fragment-canary",
    "http://127.0.0.1:3080/?mode=canary",
    "http://127.0.0.1.example:3080/",
  ])("rejects a non-exact DSH probe endpoint %s without echoing it", (endpoint) => {
    try {
      parseDeepSeekEndpoint(endpoint);
      throw new Error("expected endpoint validation to fail");
    } catch (error) {
      expect(error).toMatchObject({ code: "protocolError" });
      expect((error as Error).message).not.toContain("canary");
    }
  });

  it.each([
    ["0.1.7-rc.1", "modern", "0.1.7-rc.1"],
    ["0.1.7-rc.2", "modern", "0.1.7-rc.2"],
    ["0.2.0-rc.1", "modern", "0.2.0-rc.1"],
    ["0.2.0-rc.2", "modern", "0.2.0-rc.2"],
    ["0.2.1-rc.1", "modern", "0.2.1-rc.1"],
    ["0.2.1-rc.2", "modern", "0.2.1-rc.2"],
    ["0.2.1-rc.3", "modern", "0.2.1-rc.3"],
    ["0.2.1-rc.4", "modern", "0.2.1-rc.4"],
    ["0.2.1-rc.5", "modern", "0.2.1-rc.5"],
    ["0.2.2-rc.1", "modern", "0.2.2-rc.1"],
    ["0.2.2-rc.2", "modern", "0.2.2-rc.2"],
    ["0.2.2-rc.3", "modern", "0.2.2-rc.3"],
    ["0.2.2-rc.4", "modern", "0.2.2-rc.4"],
    ["0.2.2-rc.5", "modern", "0.2.2-rc.5"],
    ["0.3.0-rc.1", "modern", "0.3.0-rc.1"],
    ["0.3.0-rc.2", "modern", "0.3.0-rc.2"],
    ["0.3.0-rc.3", "modern", "0.3.0-rc.3"],
    ["0.3.0-rc.4", "modern", "0.3.0-rc.4"],
    ["0.3.0-rc.5", "modern", "0.3.0-rc.5"],
    ["0.4.0-rc.1", "modern", "0.4.0-rc.1"],
    ["0.4.0-rc.2", "modern", "0.4.0-rc.2"],
    ["0.2.0-rc.2\n", "modern", "0.2.0-rc.2"],
    ["0.2.0-rc.2\r\n", "modern", "0.2.0-rc.2"],
    ["0.1.7-rc.1\n", "modern", "0.1.7-rc.1"],
    ["0.1.7-rc.1\r\n", "modern", "0.1.7-rc.1"],
  ] as const)("classifies the exact supported output %j", (output, generation, version) => {
    expect(classifyDeepSeekVersionOutput(output)).toEqual({ generation, version });
  });

  it.each(["", " 0.2.0-rc.2", "v0.2.0-rc.2", "0.2.0-rc.2\n\n", "version\n", "0.1.2-rc.1\n\n"])(
    "rejects non-canonical or multi-line output %j",
    (output) => {
      expect(() => classifyDeepSeekVersionOutput(output)).toThrowError(
        expect.objectContaining(errorCode("protocolError")),
      );
    },
  );

  it.each([
    "0.1.7",
    "0.1.7-rc.1+build.1",
    "0.1.7-rc.3",
    "0.1.7-rc.10",
    "0.1.8-alpha.1",
    "0.2.0-alpha.1",
    "0.2.0-rc.3",
    "0.2.0",
    "0.2.1",
    "0.3.0",
    "1.0.0",
  ])("accepts untested semantic version %s for a native protocol check", (output) => {
    expect(classifyDeepSeekVersionOutput(output)).toEqual({
      generation: "modern",
      version: output,
    });
  });

  it.each([
    "0.0.9",
    "0.1.0-rc.7",
    "0.1.2-rc.1",
    "0.1.2-rc.1+build.1",
    "0.1.2",
    "0.1.5-rc.2",
    "0.1.5-rc.3",
    "0.1.6",
    "0.1.7-alpha.2",
    "0.1.7-rc",
    "0.1.7-rc.0",
  ])("refuses %s, which predates Session Format V4, before Web starts", (output) => {
    let failure: unknown;
    try {
      classifyDeepSeekVersionOutput(`${output}\n`);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "unsupported", retryable: false, cleanupFailed: false });
    expect((failure as Error).message).toBe(
      `当前 DeepSeek Harness 版本 ${output} 低于最低版本 0.1.7-rc.1，不受支持。` +
        "请运行 `npm install -g @deepseek-ai/dsh@latest` 升级，然后重新运行连接诊断。\n" +
        `DeepSeek Harness ${output} is older than the minimum version 0.1.7-rc.1 and is not supported. ` +
        "Run `npm install -g @deepseek-ai/dsh@latest` to upgrade, then run connection diagnostics again.",
    );
  });

  it("runs the resolved executable with an argument array and returns its generation", async () => {
    const command = executable();
    const child = childProcess();
    const probeDependencies = dependencies(child);
    const environment = { PATH: "fixture-path", TEST_MARKER: "yes" };
    const pending = probeDeepSeekExecutableGeneration({ command, environment }, probeDependencies);
    child.stdout.emit("data", Buffer.from("0.2.0-rc.2\n"));
    close(child, 0);

    await expect(pending).resolves.toEqual({
      generation: "modern",
      version: "0.2.0-rc.2",
      command: { command, arguments: [], kind: "configured" },
    });
    expect(probeDependencies.spawn).toHaveBeenCalledWith(command, ["--version"], {
      env: expect.objectContaining({
        TEST_MARKER: "yes",
        PATH: expect.stringContaining("fixture-path"),
      }),
      detached: process.platform !== "win32",
      stdio: "pipe",
      windowsHide: true,
      windowsVerbatimArguments: false,
    });
  });

  it("refuses a CLI older than the V4 line once its version process exits", async () => {
    const child = childProcess();
    const pending = probeDeepSeekExecutableGeneration(
      { command: executable() },
      dependencies(child),
    );
    child.stdout.emit("data", "0.1.5-rc.2\n");
    close(child, 0);

    await expect(pending).rejects.toMatchObject({ code: "unsupported", retryable: false });
  });

  it("directs desktop-bundled low-version installs to update the desktop app instead of npm", async () => {
    expect(() => classifyDeepSeekVersionOutput("0.1.5-rc.2\n", { desktopBundle: true })).toThrow(
      /Update the DeepSeek Harness desktop app/u,
    );
    try {
      classifyDeepSeekVersionOutput("0.1.5-rc.2\n", { desktopBundle: true });
      throw new Error("expected unsupported version error");
    } catch (error) {
      expect(error).toMatchObject({ code: "unsupported", retryable: false });
      expect((error as Error).message).toContain("DeepSeek Harness 桌面应用");
      expect((error as Error).message).not.toContain("npm install -g");
    }

    const root = mkdtempSync(path.join(os.tmpdir(), "codexhost-dsh-desktop-"));
    temporaryDirectories.push(root);
    const relative =
      process.platform === "darwin"
        ? ["Contents", "Resources", "runtime", "cli", "bin", "dsh"]
        : process.platform === "win32"
          ? ["resources", "runtime", "cli", "bin", "dsh.cmd"]
          : ["resources", "runtime", "cli", "bin", "dsh"];
    const bundled = path.join(root, ...relative);
    mkdirSync(path.dirname(bundled), { recursive: true });
    writeFileSync(bundled, "fixture");
    chmodSync(bundled, 0o755);

    const child = childProcess();
    const pending = probeDeepSeekExecutableGeneration({ command: root }, dependencies(child));
    child.stdout.emit("data", "0.1.5-rc.2\n");
    close(child, 0);

    await expect(pending).rejects.toMatchObject({
      code: "unsupported",
      retryable: false,
      message: expect.stringContaining("DeepSeek Harness 桌面应用"),
    });
  });

  it("classifies missing commands and spawn ENOENT as not installed", async () => {
    await expect(
      probeDeepSeekExecutableGeneration({ command: path.join(os.tmpdir(), "missing-dsh") }),
    ).rejects.toMatchObject(errorCode("notInstalled"));

    const child = childProcess();
    const pending = probeDeepSeekExecutableGeneration(
      { command: executable() },
      dependencies(child),
    );
    const error = Object.assign(new Error("missing"), { code: "ENOENT" });
    child.emit("error", error);
    await expect(pending).rejects.toMatchObject(errorCode("notInstalled"));
  });

  it("maps a nonzero version process to a retryable process exit", async () => {
    const child = childProcess();
    const pending = probeDeepSeekExecutableGeneration(
      { command: executable() },
      dependencies(child),
    );
    close(child, 7);
    await expect(pending).rejects.toMatchObject({ code: "processExited", retryable: true });
  });

  it("rejects successful probes that write stderr", async () => {
    const child = childProcess();
    const pending = probeDeepSeekExecutableGeneration(
      { command: executable() },
      dependencies(child),
    );
    child.stdout.emit("data", "0.2.0-rc.2\n");
    child.stderr.emit("data", "API_KEY=secret-canary unexpected warning\n");
    close(child, 0);
    await expect(pending).rejects.toMatchObject({
      code: "protocolError",
      stderrTail: "API_KEY=[redacted] unexpected warning\n",
    });
  });

  it("accepts version probes whose only stderr is ambient Node warnings", async () => {
    const child = childProcess();
    const pending = probeDeepSeekExecutableGeneration(
      { command: executable() },
      dependencies(child),
    );
    child.stdout.emit("data", "0.2.0-rc.2\n");
    // Two separate data chunks, exactly how Node's undici emits them.
    child.stderr.emit(
      "data",
      "(node:34177) [UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental, expect them to change at any time.\n",
    );
    child.stderr.emit(
      "data",
      "(Use `node --trace-warnings ...` to show where the warning was created)\n",
    );
    close(child, 0);
    await expect(pending).resolves.toMatchObject({
      generation: "modern",
      version: "0.2.0-rc.2",
    });
  });

  it("still rejects when real stderr accompanies ambient Node warnings", async () => {
    const child = childProcess();
    const pending = probeDeepSeekExecutableGeneration(
      { command: executable() },
      dependencies(child),
    );
    child.stdout.emit("data", "0.2.0-rc.2\n");
    child.stderr.emit(
      "data",
      "(node:34177) [UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental, expect them to change at any time.\n",
    );
    child.stderr.emit(
      "data",
      "(Use `node --trace-warnings ...` to show where the warning was created)\n",
    );
    child.stderr.emit("data", "EADDRINUSE port 3080 is taken\n");
    close(child, 0);
    await expect(pending).rejects.toMatchObject({
      code: "protocolError",
      stderrTail: "EADDRINUSE port 3080 is taken\n",
    });
  });

  it("accepts version probes whose only stderr is the macOS Electron codesign log", async () => {
    const child = childProcess();
    const pending = probeDeepSeekExecutableGeneration(
      { command: executable() },
      dependencies(child),
    );
    child.stdout.emit("data", "0.3.0-rc.4\n");
    child.stderr.emit(
      "data",
      '[1220/115556.982747:ERROR:electron/shell/common/mac/codesign_util.cc:131] SecCodeCopyGuestWithAttributes: Error Domain=NSOSStatusErrorDomain Code=100002 "ENOENT: No such file or directory" (100002)\n',
    );
    close(child, 0);
    await expect(pending).resolves.toMatchObject({
      generation: "modern",
      version: "0.3.0-rc.4",
    });
  });

  it("still rejects when real stderr accompanies the macOS Electron codesign log", async () => {
    const child = childProcess();
    const pending = probeDeepSeekExecutableGeneration(
      { command: executable() },
      dependencies(child),
    );
    child.stdout.emit("data", "0.3.0-rc.4\n");
    child.stderr.emit(
      "data",
      '[1220/115556.982747:ERROR:electron/shell/common/mac/codesign_util.cc:131] SecCodeCopyGuestWithAttributes: Error Domain=NSOSStatusErrorDomain Code=100002 "ENOENT: No such file or directory" (100002)\n',
    );
    child.stderr.emit("data", "EADDRINUSE port 3080 is taken\n");
    close(child, 0);
    await expect(pending).rejects.toMatchObject({
      code: "protocolError",
      stderrTail: "EADDRINUSE port 3080 is taken\n",
    });
  });

  it("bounds both output streams and terminates an overflowing probe", async () => {
    for (const stream of ["stdout", "stderr"] as const) {
      const child = childProcess();
      const probeDependencies = dependencies(child);
      const pending = probeDeepSeekExecutableGeneration(
        { command: executable(), outputLimitBytes: 8 },
        probeDependencies,
      );
      child[stream].emit("data", "123456789");
      await expect(pending).rejects.toMatchObject(errorCode("protocolError"));
      expect(probeDependencies.terminateProcessTree).toHaveBeenCalledOnce();
    }
  });

  it("retains and redacts the tail of one oversized stderr chunk", async () => {
    const child = childProcess();
    const probeDependencies = dependencies(child);
    const pending = probeDeepSeekExecutableGeneration(
      { command: executable(), outputLimitBytes: 64 },
      probeDependencies,
    );
    child.stderr.emit("data", `${"discarded ".repeat(100)}API_KEY=secret-canary diagnostic-tail`);

    await expect(pending).rejects.toMatchObject({
      code: "protocolError",
      stderrTail: expect.stringContaining("API_KEY=[redacted] diagnostic-tail"),
    });
    await expect(pending).rejects.not.toMatchObject({
      stderrTail: expect.stringContaining("secret-canary"),
    });
    expect(probeDependencies.terminateProcessTree).toHaveBeenCalledOnce();
  });

  it("supports caller cancellation and a bounded timeout", async () => {
    const cancelledChild = childProcess();
    const controller = new AbortController();
    const cancelledDependencies = dependencies(cancelledChild);
    const cancelled = probeDeepSeekExecutableGeneration(
      { command: executable(), signal: controller.signal },
      cancelledDependencies,
    );
    controller.abort();
    await expect(cancelled).rejects.toMatchObject(errorCode("cancelled"));
    expect(cancelledDependencies.terminateProcessTree).toHaveBeenCalledOnce();

    const timedOutChild = childProcess();
    const timedOutDependencies = dependencies(timedOutChild);
    const timedOut = probeDeepSeekExecutableGeneration(
      { command: executable(), timeoutMs: 10 },
      timedOutDependencies,
    );
    await expect(timedOut).rejects.toMatchObject({ code: "unavailable", retryable: true });
    expect(timedOutDependencies.terminateProcessTree).toHaveBeenCalledOnce();
  });

  it("accepts the Node timer limit and rejects limit plus one before spawn", async () => {
    const child = childProcess();
    const probeDependencies = dependencies(child);
    const pending = probeDeepSeekExecutableGeneration(
      {
        command: executable(),
        timeoutMs: MAX_TIMER_MILLISECONDS,
        cleanupTimeoutMs: MAX_TIMER_MILLISECONDS,
      },
      probeDependencies,
    );
    child.stdout.emit("data", "0.2.0-rc.2\n");
    close(child, 0);
    await expect(pending).resolves.toMatchObject({ generation: "modern", version: "0.2.0-rc.2" });

    for (const option of ["timeoutMs", "cleanupTimeoutMs"] as const) {
      const rejectedDependencies = dependencies(childProcess());
      await expect(
        probeDeepSeekExecutableGeneration(
          { command: executable(), [option]: MAX_TIMER_MILLISECONDS + 1 },
          rejectedDependencies,
        ),
      ).rejects.toThrow(`${option} must be a positive safe integer`);
      expect(rejectedDependencies.spawn).not.toHaveBeenCalled();
    }
  });

  it("waits for delayed process close before rejecting cancellation", async () => {
    const child = childProcess();
    const terminateProcessTree = vi.fn(() => undefined);
    const controller = new AbortController();
    const pending = probeDeepSeekExecutableGeneration(
      { command: executable(), signal: controller.signal, cleanupTimeoutMs: 100 },
      dependencies(child, { terminateProcessTree }),
    );
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    controller.abort();
    await Promise.resolve();
    await Promise.resolve();
    expect(terminateProcessTree).toHaveBeenCalledOnce();
    expect(settled).toBe(false);

    close(child, null, "SIGKILL");
    await expect(pending).rejects.toMatchObject(errorCode("cancelled"));
  });

  it("reports bounded cleanup failure when the process never closes", async () => {
    const child = childProcess();
    const pending = probeDeepSeekExecutableGeneration(
      { command: executable(), outputLimitBytes: 8, cleanupTimeoutMs: 10 },
      dependencies(child, {
        terminateProcessTree: vi.fn(() => undefined),
      }),
    );
    child.stdout.emit("data", "123456789");
    await expect(pending).rejects.toMatchObject({
      code: "processExited",
      retryable: false,
      cleanupFailed: true,
      cause: expect.any(AggregateError),
    });
  });

  it("contains process-tree termination errors during cleanup", async () => {
    const child = childProcess();
    const terminateProcessTree = vi.fn(() => {
      queueMicrotask(() => close(child, null, "SIGKILL"));
      throw new Error("kill failed");
    });
    const controller = new AbortController();
    const pending = probeDeepSeekExecutableGeneration(
      { command: executable(), signal: controller.signal },
      dependencies(child, { terminateProcessTree }),
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: "processExited",
      retryable: false,
      cleanupFailed: true,
      cause: expect.any(AggregateError),
    });
  });

  it.each([
    {
      label: "Windows root already exited",
      message:
        "DeepSeek Harness process tree exit could not be confirmed: Windows root already exited",
    },
    {
      label: "Windows taskkill exit 128 rootNotFound",
      message:
        'Windows taskkill exited with status 128 (reason=rootNotFound, code=128, killed=false, stderr=ERROR: The process "1234" not found.)',
    },
    {
      label: "Windows taskkill exit 255 rootNotFound",
      message:
        'Windows taskkill exited with status 255 (reason=rootNotFound, code=255, killed=false, stderr=ERROR: The process "1234" not found.)',
    },
  ])(
    "treats $label cleanup errors as resolved for read-only version probes once closed",
    async ({ message }) => {
      const child = childProcess();
      const terminateProcessTree = vi.fn(() => {
        queueMicrotask(() => close(child, 1, null));
        throw new Error(message);
      });
      const pending = probeDeepSeekExecutableGeneration(
        { command: executable(), timeoutMs: 10, cleanupTimeoutMs: 100 },
        dependencies(child, { terminateProcessTree }),
      );
      await expect(pending).rejects.toMatchObject({
        code: "unavailable",
        retryable: true,
        cleanupFailed: false,
      });
    },
  );

  it.each([
    {
      label: "Windows root already exited when close times out",
      message:
        "DeepSeek Harness process tree exit could not be confirmed: Windows root already exited",
      onTerminate: (child: ChildProcess) => {
        Object.assign(child, { exitCode: 1 });
      },
    },
    {
      label: "Windows taskkill exit 128 rootNotFound when close times out",
      message: "Windows taskkill exited with status 128 (reason=rootNotFound, code=128)",
      onTerminate: (child: ChildProcess) => {
        Object.assign(child, { exitCode: 1 });
      },
    },
    {
      label: "Windows taskkill exit 128 rootNotFound without exitCode or signalCode",
      message: "Windows taskkill exited with status 128 (reason=rootNotFound, code=128)",
      onTerminate: (child: ChildProcess) => {
        queueMicrotask(() => child.emit("close", null, null));
      },
    },
    {
      label: "Windows taskkill exit 128 unmatchedOutput",
      message: "Windows taskkill exited with status 128 (reason=unmatchedOutput, code=128)",
      onTerminate: (child: ChildProcess) => {
        queueMicrotask(() => close(child, 1, null));
      },
    },
    {
      label: "Windows taskkill exit 128 emptyOutput",
      message: "Windows taskkill exited with status 128 (reason=emptyOutput, code=128)",
      onTerminate: (child: ChildProcess) => {
        queueMicrotask(() => close(child, 1, null));
      },
    },
  ])("still reports cleanup failure for $label", async ({ message, onTerminate }) => {
    const child = childProcess();
    const terminateProcessTree = vi.fn(() => {
      onTerminate(child);
      throw new Error(message);
    });
    const pending = probeDeepSeekExecutableGeneration(
      { command: executable(), timeoutMs: 10, cleanupTimeoutMs: 15 },
      dependencies(child, { terminateProcessTree }),
    );
    await expect(pending).rejects.toMatchObject({
      code: "processExited",
      retryable: false,
      cleanupFailed: true,
      cause: expect.any(AggregateError),
    });
  });

  it("uses the Windows 45s cleanup budget by default but honors an explicit cleanupTimeoutMs", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    const run = async (cleanupTimeoutMs?: number): Promise<number> => {
      const child = childProcess();
      let observed = 0;
      const terminateProcessTree = vi.fn((_child: ChildProcess, timeoutMs: number): void => {
        observed = timeoutMs;
        queueMicrotask(() => close(child, null, "SIGKILL"));
      });
      const controller = new AbortController();
      const pending = probeDeepSeekExecutableGeneration(
        {
          command: executable(),
          signal: controller.signal,
          ...(cleanupTimeoutMs === undefined ? {} : { cleanupTimeoutMs }),
        },
        dependencies(child, { terminateProcessTree }),
      );
      controller.abort();
      await expect(pending).rejects.toMatchObject(errorCode("cancelled"));
      return observed;
    };
    try {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      await expect(run()).resolves.toBe(45_000);
      await expect(run(25)).resolves.toBe(25);
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      await expect(run()).resolves.toBe(1_000);
    } finally {
      if (platform) Object.defineProperty(process, "platform", platform);
    }
  });

  it("cleans up a spawned process whose stdout pipe is unavailable", async () => {
    const child = childProcess();
    Object.assign(child, { stdout: null });
    const probeDependencies = dependencies(child);
    await expect(
      probeDeepSeekExecutableGeneration(
        { command: executable(), cleanupTimeoutMs: 100 },
        probeDependencies,
      ),
    ).rejects.toMatchObject(errorCode("protocolError"));
    expect(probeDependencies.terminateProcessTree).toHaveBeenCalledOnce();
  });

  it("normalizes the selector's raw .cmd command again for full Modern Web startup", () => {
    const webArguments = ["web", "--no-open", "--host", "127.0.0.1", "--port", "0"];
    expect(
      deepSeekProcessInvocation(
        String.raw`C:\Program Files\Deep%Seek\dsh.cmd`,
        webArguments,
        { ComSpec: String.raw`C:\Windows\System32\cmd.exe` },
        "win32",
      ),
    ).toEqual({
      command: String.raw`C:\Windows\System32\cmd.exe`,
      arguments: [
        "/d",
        "/v:off",
        "/s",
        "/c",
        String.raw`""C:\Program Files\Deep"^%"Seek\dsh.cmd" "web" "--no-open" "--host" "127.0.0.1" "--port" "0""`,
      ],
      windowsVerbatimArguments: true,
    });
  });
});
