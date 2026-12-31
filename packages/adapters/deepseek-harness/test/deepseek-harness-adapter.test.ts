import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { setImmediate as waitImmediate } from "node:timers/promises";

import type {
  HarnessAdapter,
  HarnessError,
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  InspectHarnessInput,
} from "@codexhost/harness-adapter";
import { harnessIdSchema, type DeepSeekModernSessionCandidate } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DeepSeekHarnessAdapter } from "../src/deepseek-harness-adapter.js";
import { killDeepSeekProcessTree } from "../src/executable.js";
import {
  classifyDeepSeekVersionOutput,
  DeepSeekGenerationProbeError,
  probeDeepSeekExecutableGeneration,
  type DeepSeekExecutableGeneration,
} from "../src/generation-selector.js";

const VERIFIED_VERSIONS = [
  "0.1.7-rc.1",
  "0.1.7-rc.2",
  "0.2.0-rc.1",
  "0.2.0-rc.2",
  "0.2.1-rc.1",
  "0.2.1-rc.2",
  "0.2.1-rc.3",
  "0.2.1-rc.4",
  "0.2.1-rc.5",
  "0.2.2-rc.1",
  "0.2.2-rc.2",
  "0.2.2-rc.3",
  "0.2.2-rc.4",
  "0.2.2-rc.5",
  "0.3.0-rc.1",
  "0.3.0-rc.2",
  "0.3.0-rc.3",
  "0.3.0-rc.4",
  "0.3.0-rc.5",
  "0.4.0-rc.1",
  "0.4.0-rc.2",
] as const;

const readyInspection: HarnessInspection = {
  status: "ready",
  catalog: { models: [], thinkingOptions: [] },
  capabilities: {
    configuration: {
      selectModel: false,
      selectThinkingOption: false,
      selectPermissionMode: false,
      permissionModeScope: "live",
    },
    history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
  },
};

const modernExecutable: DeepSeekExecutableGeneration = {
  generation: "modern",
  version: "0.2.0-rc.2",
  command: { command: "resolved-dsh", arguments: ["--offline"], kind: "npx" },
};

const MODERN_AUTHENTICATION_BODY =
  "dsh web authentication required; reopen the URL printed by dsh web.\n";

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new TypeError("fetch failed"))),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

class FakeAdapter implements HarnessAdapter {
  readonly harnessId = harnessIdSchema.parse("deepseek-harness");
  inspectCalls = 0;
  openCalls = 0;
  closeCalls = 0;
  listCalls = 0;

  constructor(
    readonly inspectResult: (input?: InspectHarnessInput) => Promise<HarnessInspection> = () =>
      Promise.resolve(readyInspection),
    readonly closeResult: () => Promise<void> = () => Promise.resolve(),
  ) {}

  inspect(input?: InspectHarnessInput): Promise<HarnessInspection> {
    this.inspectCalls += 1;
    return this.inspectResult(input);
  }

  async open(): Promise<HarnessResult<HarnessSession>> {
    this.openCalls += 1;
    return { ok: true, value: {} as HarnessSession };
  }

  readonly sessionImport = {
    listCandidates: async (): Promise<HarnessResult<DeepSeekModernSessionCandidate[]>> => {
      this.listCalls += 1;
      return { ok: true, value: [] };
    },
  };

  close(): Promise<void> {
    this.closeCalls += 1;
    return this.closeResult();
  }
}

const unavailableInspection: HarnessInspection = {
  status: "unavailable",
  error: {
    code: "unavailable",
    message: "DeepSeek Harness managed Web is unavailable",
    retryable: true,
  },
};

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("DeepSeek public generation selector", () => {
  it("forwards Session discovery only to the selected Modern generation", async () => {
    const modern = new FakeAdapter();
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter: () => modern,
      },
    );

    await expect(adapter.sessionImport.listCandidates()).resolves.toEqual({
      ok: true,
      value: [],
    });
    expect(modern.listCalls).toBe(1);
    await adapter.close();
  });

  it.each(VERIFIED_VERSIONS)(
    "revalidates import metadata and preserves %s native identity",
    async (version) => {
      const modern = new FakeAdapter();
      const list = vi
        .spyOn(modern.sessionImport, "listCandidates")
        .mockResolvedValueOnce({
          ok: true,
          value: [
            {
              nativeSessionId: "native",
              cwd: "/project",
              title: "Fresh",
              updatedAt: 1,
              running: true,
            },
          ],
        })
        .mockResolvedValueOnce({ ok: true, value: [] });
      const adapter = new DeepSeekHarnessAdapter(
        {},
        {
          probeExecutable: () => Promise.resolve({ ...modernExecutable, version }),
          createModernAdapter: () => modern,
        },
      );
      expect(await adapter.sessionImport.resolveCandidate("native")).toEqual({
        ok: true,
        value: {
          candidate: {
            nativeSessionId: "native",
            cwd: "/project",
            title: "Fresh",
            updatedAt: 1,
            running: true,
          },
          nativeRef: {
            harnessId: "deepseek-harness",
            nativeSessionId: "native",
            formatVersion: 1,
            locator: { dshVersion: version },
          },
        },
      });
      expect(await adapter.sessionImport.resolveCandidate("native")).toMatchObject({
        ok: false,
        error: { code: "sessionNotFound" },
      });
      expect(list).toHaveBeenCalledTimes(2);
      await adapter.close();
    },
  );

  it.each(VERIFIED_VERSIONS)(
    "passes exact %s through the managed Modern Adapter factory",
    async (version) => {
      const executable = { ...modernExecutable, version };
      const modernDelegate = new FakeAdapter();
      const createModernAdapter = vi.fn(() => modernDelegate);
      const adapter = new DeepSeekHarnessAdapter(
        {},
        {
          probeExecutable: () => Promise.resolve(executable),
          createModernAdapter,
        },
      );

      await expect(adapter.inspect()).resolves.toBe(readyInspection);
      expect(createModernAdapter).toHaveBeenCalledWith(
        expect.objectContaining({
          command: executable.command.command,
          commandArguments: executable.command.arguments,
          version,
        }),
      );
      await adapter.close();
      expect(modernDelegate.closeCalls).toBe(1);
    },
  );

  it("forwards the Host-owned Web handoff only to the selected Modern Adapter", async () => {
    const handoff = vi.fn<(url: URL) => Promise<void>>(() => Promise.resolve());
    const open = vi.fn<() => Promise<HarnessResult<void>>>(() =>
      Promise.resolve({ ok: true, value: undefined }),
    );
    const webReady = { ...readyInspection, webUi: { open: true as const } };
    const modernDelegate = Object.assign(new FakeAdapter(() => Promise.resolve(webReady)), {
      webUi: { open },
    });
    const createModernAdapter = vi.fn(() => modernDelegate);
    const adapter = new DeepSeekHarnessAdapter(
      { openWebUi: handoff },
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter,
      },
    );

    await expect(adapter.inspect()).resolves.toBe(webReady);
    expect(createModernAdapter).toHaveBeenCalledWith(
      expect.objectContaining({ openWebUi: handoff }),
    );
    await expect(adapter.webUi.open()).resolves.toEqual({ ok: true, value: undefined });
    expect(open).toHaveBeenCalledOnce();
    await adapter.close();
  });

  it("does not reject an untested CLI version before inspecting the native Web", async () => {
    const createModernAdapter = vi.fn(() => new FakeAdapter());
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: async () => ({
          ...classifyDeepSeekVersionOutput("0.2.1"),
          command: modernExecutable.command,
        }),
        createModernAdapter,
      },
    );

    await expect(adapter.inspect()).resolves.toBe(readyInspection);
    expect(createModernAdapter).toHaveBeenCalledWith(expect.objectContaining({ version: "0.2.1" }));
    await adapter.close();
  });

  it("refuses a CLI older than the V4 line before starting its Web", async () => {
    const createModernAdapter = vi.fn(() => new FakeAdapter());
    const probeExecutable = vi.fn(async () => ({
      ...classifyDeepSeekVersionOutput("0.1.5-rc.2\n"),
      command: modernExecutable.command,
    }));
    const adapter = new DeepSeekHarnessAdapter({}, { probeExecutable, createModernAdapter });

    const expected = {
      code: "unsupported",
      message: expect.stringContaining("npm install -g @deepseek-ai/dsh@latest"),
      retryable: false,
      diagnostic: "unsupported",
      stage: "version",
    };
    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "unavailable",
      error: expected,
    });
    await expect(adapter.open({} as never)).resolves.toMatchObject({ ok: false, error: expected });
    await expect(adapter.sessionImport.listCandidates()).resolves.toMatchObject({
      ok: false,
      error: expected,
    });
    expect(probeExecutable).toHaveBeenCalledOnce();

    await expect(adapter.inspect({ refresh: true })).resolves.toMatchObject({ error: expected });
    expect(probeExecutable).toHaveBeenCalledTimes(2);
    expect(createModernAdapter).not.toHaveBeenCalled();
    await adapter.close();
  });

  it("never retries a version probe whose process cleanup was not confirmed", async () => {
    const probeExecutable = vi.fn(() =>
      Promise.reject(
        new DeepSeekGenerationProbeError(
          "processExited",
          "DeepSeek Harness version process cleanup did not complete",
          { cleanupFailed: true, retryable: false },
        ),
      ),
    );
    const adapter = new DeepSeekHarnessAdapter({}, { probeExecutable });

    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "processExited", retryable: false, stage: "version" },
    });
    await expect(adapter.inspect({ refresh: true })).resolves.toMatchObject({
      error: { code: "processExited", retryable: false },
    });
    expect(probeExecutable).toHaveBeenCalledOnce();
    await adapter.close();
  });

  it.each(["rootNotFound", "emptyOutput", "unmatchedOutput"] as const)(
    "includes sanitized taskkill exit 128 sub-reason %s in probe cleanup diagnostics",
    async (reason) => {
      const probeExecutable = vi.fn(() =>
        Promise.reject(
          new DeepSeekGenerationProbeError(
            "processExited",
            "DeepSeek Harness version probe failed and its process cleanup did not complete",
            {
              cleanupFailed: true,
              retryable: false,
              cause: new AggregateError([
                new DeepSeekGenerationProbeError(
                  "unavailable",
                  "DeepSeek Harness version probe timed out",
                ),
                new Error(
                  `Windows taskkill exited with status 128 (reason=${reason}, code=128, killed=false, stderr=raw-secret-canary)`,
                ),
              ]),
            },
          ),
        ),
      );
      const adapter = new DeepSeekHarnessAdapter({}, { probeExecutable });
      const result = await adapter.inspect();
      expect(result).toMatchObject({
        status: "unavailable",
        error: {
          code: "processExited",
          retryable: false,
          stage: "version",
          diagnostic: `probe=unavailable;cleanup=cleanupFailed:taskkillExit128,${reason}`,
        },
      });
      expect(JSON.stringify(result)).not.toContain("raw-secret-canary");
      await adapter.close();
    },
  );

  it("does not lock terminal failure when a closed read-only version probe hits taskkill exit 128 rootNotFound", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "codexhost-dsh-3585-"));
    const command = path.join(directory, "dsh.exe");
    writeFileSync(command, "fixture");
    chmodSync(command, 0o755);

    const probeExecutable = vi.fn(() => {
      const child = new EventEmitter() as ChildProcess & {
        stdout: PassThrough;
        stderr: PassThrough;
      };
      Object.assign(child, {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        signalCode: null,
        kill: vi.fn(() => true),
      });
      return probeDeepSeekExecutableGeneration(
        { command, timeoutMs: 10, cleanupTimeoutMs: 100 },
        {
          spawn: () => child,
          terminateProcessTree: () => {
            queueMicrotask(() => {
              Object.assign(child, { exitCode: 1 });
              child.emit("close", 1, null);
            });
            throw new Error(
              'Windows taskkill exited with status 128 (reason=rootNotFound, code=128, killed=false, stderr=ERROR: The process "1234" not found.)',
            );
          },
        },
      );
    });
    const adapter = new DeepSeekHarnessAdapter({}, { probeExecutable });
    try {
      await expect(adapter.inspect()).resolves.toMatchObject({
        status: "unavailable",
        error: { code: "unavailable", retryable: true, stage: "version" },
      });
      await expect(adapter.inspect({ refresh: true })).resolves.toMatchObject({
        status: "unavailable",
        error: { code: "unavailable", retryable: true, stage: "version" },
      });
      expect(probeExecutable).toHaveBeenCalledTimes(2);
    } finally {
      await adapter.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "timeout",
      expectedProbeCode: "unavailable",
      expectedMessagePart: "timed out",
      runProbe: (command: string, deps: Parameters<typeof probeDeepSeekExecutableGeneration>[1]) =>
        probeDeepSeekExecutableGeneration({ command, timeoutMs: 25, cleanupTimeoutMs: 50 }, deps),
      trigger: () => undefined,
    },
    {
      name: "output overflow",
      expectedProbeCode: "protocolError",
      expectedMessagePart: "output limit exceeded",
      runProbe: (command: string, deps: Parameters<typeof probeDeepSeekExecutableGeneration>[1]) =>
        probeDeepSeekExecutableGeneration(
          { command, outputLimitBytes: 8, cleanupTimeoutMs: 50 },
          deps,
        ),
      trigger: (child: PassThrough) => {
        child.emit("data", "123456789");
      },
    },
  ])(
    "preserves $name probe and cleanup reason codes and refreshes cached terminal diagnostics",
    async ({ expectedProbeCode, expectedMessagePart, runProbe, trigger }) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "codexhost-dsh-3532-"));
      const command = path.join(directory, "dsh.exe");
      writeFileSync(command, "fixture");
      chmodSync(command, 0o755);

      let now = 1_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      const probeExecutable = vi.fn(() => {
        const child = new EventEmitter() as ChildProcess & {
          stdout: PassThrough;
          stderr: PassThrough;
        };
        Object.assign(child, {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          exitCode: null,
          signalCode: null,
          kill: vi.fn(() => true),
        });
        const pending = runProbe(command, {
          spawn: () => {
            queueMicrotask(() => trigger(child.stdout));
            return child;
          },
          terminateProcessTree: () => {
            now = 22_344;
            queueMicrotask(() => {
              Object.assign(child, { exitCode: null, signalCode: "SIGKILL" });
              child.emit("close", null, "SIGKILL");
            });
            throw Object.assign(
              new Error("taskkill C:\\secret-path\\dsh.cmd stderr=raw-secret-canary"),
              { code: "EPERM" },
            );
          },
        });
        return pending;
      });
      const adapter = new DeepSeekHarnessAdapter({}, { probeExecutable });
      try {
        const first = await adapter.inspect();
        expect(first).toMatchObject({
          status: "unavailable",
          error: {
            code: "processExited",
            retryable: false,
            stage: "version",
            durationMs: 21_344,
          },
        });
        if (first.status !== "unavailable") throw new Error("expected unavailable inspection");
        expect(first.error.diagnostic).toBe(
          `probe=${expectedProbeCode};cleanup=cleanupFailed:EPERM`,
        );
        expect(first.error.message).toContain(expectedProbeCode);
        expect(first.error.message).toContain(expectedMessagePart);
        expect(first.error.message).toContain("cleanup");
        expect(JSON.stringify(first)).not.toContain("raw-secret-canary");
        expect(JSON.stringify(first)).not.toContain("secret-path");

        now = 30_000;
        const refreshed = await adapter.inspect({ refresh: true });
        expect(refreshed).toMatchObject({
          status: "unavailable",
          error: {
            code: "processExited",
            retryable: false,
            stage: "version",
            diagnostic: first.error.diagnostic,
          },
        });
        if (refreshed.status !== "unavailable") throw new Error("expected unavailable inspection");
        expect(refreshed.error.durationMs).toBe(0);
        expect(refreshed.error.durationMs).not.toBe(21_344);
        expect(refreshed.error.message).toMatch(/restart.*Host/iu);
        expect(refreshed.error.message).toContain("重启 Host");

        const refreshedAvailability = await adapter.inspect({
          purpose: "availability",
          refresh: true,
        });
        expect(refreshedAvailability).toMatchObject({
          status: "unavailable",
          error: {
            code: "processExited",
            stage: "version",
            diagnostic: first.error.diagnostic,
            durationMs: 0,
          },
        });
        expect(probeExecutable).toHaveBeenCalledOnce();
      } finally {
        nowSpy.mockRestore();
        await adapter.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("rejects an external bootstrap URL without probing or echoing its token", async () => {
    const probeExecutable = vi.fn();
    const adapter = new DeepSeekHarnessAdapter(
      { endpoint: "http://127.0.0.1:3080/?token=secret-canary" },
      { probeExecutable },
    );

    const inspection = await adapter.inspect();
    expect(inspection).toMatchObject({
      status: "unavailable",
      error: {
        code: "authenticationRequired",
        message: expect.stringContaining("cannot be used as an endpoint"),
        stage: "wire-handshake",
      },
    });
    expect(JSON.stringify(inspection)).not.toContain("secret-canary");
    expect(probeExecutable).not.toHaveBeenCalled();
  });

  it("identifies an authenticated Modern endpoint without starting or attaching to it", async () => {
    let externalWebRunning = true;
    const fetch = vi.fn((input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (!externalWebRunning) return Promise.reject(new TypeError("fetch failed"));
      if (url.pathname === "/") {
        expect(init).toMatchObject({
          method: "GET",
          credentials: "omit",
          redirect: "manual",
          signal: expect.any(AbortSignal),
        });
      }
      return Promise.resolve(
        url.pathname === "/"
          ? new Response(MODERN_AUTHENTICATION_BODY, {
              status: 401,
              headers: {
                "cache-control": "no-store",
                "content-type": "text/plain; charset=utf-8",
              },
            })
          : new Response("unauthorized", { status: 401 }),
      );
    });
    vi.stubGlobal("fetch", fetch);
    const modernDelegate = new FakeAdapter();
    const createModernAdapter = vi.fn(() => modernDelegate);
    const probeExecutable = vi.fn(() =>
      externalWebRunning
        ? Promise.reject(
            new DeepSeekGenerationProbeError(
              "notInstalled",
              "No local DeepSeek Harness executable was found",
            ),
          )
        : Promise.resolve(modernExecutable),
    );
    const endpoint = "http://127.0.0.1:43123/";
    const adapter = new DeepSeekHarnessAdapter(
      { endpoint },
      {
        probeExecutable,
        createModernAdapter,
      },
    );

    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "unavailable",
      error: {
        code: "authenticationRequired",
        message:
          "检测到配置的端点上已有 DeepSeek Harness Modern Web 实例，但当前 codexhost 实例没有其认证凭据。请关闭该 DSH Web 实例，然后重新运行连接诊断。\nA DeepSeek Harness Modern Web instance is listening at the configured endpoint, but this codexhost instance does not have its authentication credentials. Close that DSH Web instance, then run connection diagnostics again.",
        retryable: false,
        stage: "wire-handshake",
        diagnostic: "externalModernWeb",
      },
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toBe(endpoint);
    expect(fetch.mock.calls.every(([input]) => new URL(String(input)).port === "43123")).toBe(true);
    expect(createModernAdapter).not.toHaveBeenCalled();
    externalWebRunning = false;
    await expect(adapter.inspect({ refresh: true })).resolves.toBe(readyInspection);
    expect(probeExecutable).toHaveBeenCalledTimes(2);
    expect(createModernAdapter).toHaveBeenCalledOnce();
    await adapter.close();
    expect(modernDelegate.closeCalls).toBe(1);
  });

  it.each([401, 403])(
    "does not identify an arbitrary HTTP %i service as Modern DSH",
    async (status) => {
      let cancellations = 0;
      const body = new TextEncoder().encode(`${MODERN_AUTHENTICATION_BODY}secret-canary`);
      const fetch = vi.fn((input: string | URL) => {
        const url = new URL(String(input));
        return Promise.resolve(
          url.pathname === "/"
            ? new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(body);
                  },
                  cancel() {
                    cancellations += 1;
                  },
                }),
                {
                  status,
                  headers: {
                    "cache-control": "no-store",
                    "content-type": "text/plain; charset=utf-8",
                  },
                },
              )
            : new Response(null, { status }),
        );
      });
      vi.stubGlobal("fetch", fetch);
      const createModernAdapter = vi.fn(() => new FakeAdapter());
      const adapter = new DeepSeekHarnessAdapter(
        {},
        {
          probeExecutable: () => Promise.resolve(modernExecutable),
          createModernAdapter,
        },
      );

      const inspection = await adapter.inspect();
      expect(inspection).toBe(readyInspection);
      expect(JSON.stringify(inspection)).not.toContain("secret-canary");
      expect(cancellations).toBe(1);
      expect(createModernAdapter).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledOnce();
      expect(new URL(String(fetch.mock.calls[0]?.[0])).pathname).toBe("/");
      await adapter.close();
    },
  );

  it("shares one concurrent selection and stays on the selected generation after refresh", async () => {
    const generation = deferred<DeepSeekExecutableGeneration>();
    const probeExecutable = vi.fn(() => generation.promise);
    const modernDelegate = new FakeAdapter();
    const createModernAdapter = vi.fn(() => modernDelegate);
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable,
        createModernAdapter,
      },
    );

    const inspection = adapter.inspect();
    const opened = adapter.open({ kind: "create", cwd: "fixture" });
    generation.resolve(modernExecutable);

    await expect(inspection).resolves.toBe(readyInspection);
    await expect(opened).resolves.toMatchObject({ ok: true });
    await expect(adapter.inspect({ refresh: true })).resolves.toBe(readyInspection);
    expect(probeExecutable).toHaveBeenCalledOnce();
    expect(createModernAdapter).toHaveBeenCalledOnce();
    expect(modernDelegate.inspectCalls).toBe(2);
    expect(modernDelegate.openCalls).toBe(1);
    await adapter.close();
  });

  it("caches a failed selection until an explicit inspect refresh", async () => {
    let probeCalls = 0;
    const modernDelegate = new FakeAdapter();
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => {
          probeCalls += 1;
          return probeCalls === 1
            ? Promise.reject(
                new DeepSeekGenerationProbeError(
                  "notInstalled",
                  "No local DeepSeek Harness executable was found",
                ),
              )
            : Promise.resolve(modernExecutable);
        },
        createModernAdapter: () => modernDelegate,
      },
    );

    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "notInstalled",
      error: { code: "notInstalled", stage: "resolve-executable" },
    });
    await expect(adapter.open({ kind: "create", cwd: "fixture" })).resolves.toMatchObject({
      ok: false,
      error: { code: "notInstalled" },
    });
    expect(probeCalls).toBe(1);
    await expect(adapter.inspect({ refresh: true })).resolves.toBe(readyInspection);
    expect(probeCalls).toBe(2);
    await adapter.close();
  });

  it("retries failed candidate cleanup and recovers once the old owner confirms exit", async () => {
    let closeAttempts = 0;
    const cleanupError = new Error("process tree survived; Authorization: Bearer fixture-secret");
    const first = new FakeAdapter(
      () => Promise.resolve(unavailableInspection),
      () => {
        closeAttempts += 1;
        return closeAttempts === 1 ? Promise.reject(cleanupError) : Promise.resolve();
      },
    );
    const second = new FakeAdapter();
    const createModernAdapter = vi.fn(() =>
      createModernAdapter.mock.calls.length === 1 ? first : second,
    );
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter,
      },
    );

    const failed = await adapter.inspect();
    expect(failed).toMatchObject({
      status: "unavailable",
      error: {
        code: "internalError",
        retryable: true,
        stage: "cleanup",
        diagnostic: expect.stringContaining("process tree survived"),
        durationMs: expect.any(Number),
      },
    });
    if (failed.status !== "unavailable") throw new Error("expected cleanup failure");
    expect(failed.error.message).toContain("process tree survived");
    expect(failed.error.diagnostic).not.toContain("fixture-secret");
    expect(first.closeCalls).toBe(1);
    expect(createModernAdapter).toHaveBeenCalledOnce();

    await expect(adapter.inspect({ refresh: true })).resolves.toBe(readyInspection);
    expect(first.closeCalls).toBe(2);
    expect(createModernAdapter).toHaveBeenCalledTimes(2);
    await expect(adapter.inspect({ refresh: true })).resolves.toBe(readyInspection);
    expect(createModernAdapter).toHaveBeenCalledTimes(2);
    await expect(adapter.close()).resolves.toBeUndefined();
  });

  it("preserves the unresolved non-process cleanup diagnostic across later stop retries", async () => {
    const nonProcessError = new Error("delegate1 unresolved socket cleanup failed");
    const solvedStopError = new Error("delegate2 transient process tree timeout");
    const delegate1 = new FakeAdapter(
      () => Promise.resolve(unavailableInspection),
      () => Promise.reject(nonProcessError),
    );
    Object.defineProperty(delegate1, "processStopped", { get: () => true });
    let delegate2CloseAttempts = 0;
    const delegate2 = new FakeAdapter(undefined, () => {
      delegate2CloseAttempts += 1;
      return delegate2CloseAttempts === 1 ? Promise.reject(solvedStopError) : Promise.resolve();
    });
    Object.defineProperty(delegate2, "processStopped", { get: () => false });
    let faultDelegate2: ((error: HarnessError) => void) | undefined;
    const createModernAdapter = vi.fn((options) => {
      const index = createModernAdapter.mock.calls.length;
      if (index === 1) return delegate1;
      if (index === 2) {
        faultDelegate2 = (error) => options.onFault?.(error, undefined);
        return delegate2;
      }
      return new FakeAdapter();
    });
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter,
      },
    );

    await expect(adapter.inspect()).resolves.toMatchObject({ status: "unavailable" });
    await expect(adapter.inspect({ refresh: true })).resolves.toBe(readyInspection);
    expect(createModernAdapter).toHaveBeenCalledTimes(2);

    faultDelegate2?.({
      code: "unavailable",
      message: "DSH exited",
      retryable: true,
    });
    await waitImmediate();
    expect(delegate2CloseAttempts).toBe(1);
    expect(createModernAdapter).toHaveBeenCalledTimes(2);

    await expect(adapter.inspect({ refresh: true })).resolves.toBe(readyInspection);
    expect(delegate2CloseAttempts).toBe(2);
    expect(createModernAdapter).toHaveBeenCalledTimes(3);

    const closing = await adapter.close().catch((error: unknown) => error as Error);
    expect(closing).toBeInstanceOf(Error);
    expect(closing.message).toContain("DeepSeek Harness Adapter cleanup did not complete");
    expect(closing.message).toContain("delegate1 unresolved socket cleanup failed");
    expect(closing.message).not.toContain("delegate2 transient process tree timeout");
  });

  it("locks managed cleanup terminally when the Windows root already exited", async () => {
    const exitedChild = {
      pid: 1234,
      exitCode: 1,
      signalCode: null,
    } as unknown as ChildProcess;
    const rootExitedError = await killDeepSeekProcessTree(exitedChild, "win32", 50).catch(
      (error: unknown) => error as Error,
    );
    expect(rootExitedError.message).toContain("Windows root already exited");
    const failedDelegate = new FakeAdapter(
      () => Promise.resolve(unavailableInspection),
      () => Promise.reject(rootExitedError),
    );
    const createModernAdapter = vi.fn(() => failedDelegate);
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter,
      },
    );

    const first = await adapter.inspect();
    expect(first).toMatchObject({
      status: "unavailable",
      error: {
        code: "internalError",
        retryable: false,
        stage: "cleanup",
        diagnostic: expect.stringContaining("Windows root already exited"),
      },
    });
    if (first.status !== "unavailable") throw new Error("expected terminal cleanup failure");
    expect(first.error.message).toMatch(/restart.*Host/iu);
    expect(first.error.message).toContain("重启 Host");
    expect(failedDelegate.closeCalls).toBe(1);

    const second = await adapter.inspect({ refresh: true });
    expect(second).toMatchObject({
      status: "unavailable",
      error: {
        code: "internalError",
        retryable: false,
        stage: "cleanup",
        diagnostic: first.error.diagnostic,
      },
    });
    if (second.status !== "unavailable") throw new Error("expected reused terminal failure");
    expect(second.error.message).toMatch(/restart.*Host/iu);
    expect(failedDelegate.closeCalls).toBe(1);
    expect(createModernAdapter).toHaveBeenCalledOnce();

    await expect(
      adapter.inspect({ purpose: "availability", refresh: true }),
    ).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "internalError", retryable: false, stage: "cleanup" },
    });
    expect(failedDelegate.closeCalls).toBe(1);

    await expect(adapter.close()).rejects.toThrow(
      "DeepSeek Harness Adapter cleanup did not complete",
    );
    expect(failedDelegate.closeCalls).toBe(2);
  });

  it("retries residual pending owners through retryClose during adapter close", async () => {
    const first = new FakeAdapter(
      () => Promise.resolve(unavailableInspection),
      () => Promise.reject(new Error("process tree survived")),
    );
    const retryClose = vi.fn(() => Promise.resolve());
    Object.assign(first, { retryClose });
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter: () => first,
      },
    );
    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "internalError", retryable: true, stage: "cleanup" },
    });
    expect(first.closeCalls).toBe(1);
    await expect(adapter.close()).resolves.toBeUndefined();
    expect(retryClose).toHaveBeenCalledOnce();
    expect(first.closeCalls).toBe(1);
  });

  it("waits for an in-flight cleanup retry before adapter close finishes", async () => {
    const retryGate = deferred<undefined>();
    let closeAttempts = 0;
    const first = new FakeAdapter(
      () => Promise.resolve(unavailableInspection),
      () => {
        closeAttempts += 1;
        return closeAttempts === 1
          ? Promise.reject(new Error("process tree survived"))
          : retryGate.promise;
      },
    );
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter: () => first,
      },
    );
    await expect(adapter.inspect()).resolves.toMatchObject({ status: "unavailable" });
    expect(first.closeCalls).toBe(1);

    const retrying = adapter.inspect({ refresh: true });
    await waitImmediate();
    expect(first.closeCalls).toBe(2);
    let closed = false;
    const closing = adapter.close().then(() => {
      closed = true;
    });
    await waitImmediate();
    expect(closed).toBe(false);
    retryGate.resolve(undefined);
    await expect(closing).resolves.toBeUndefined();
    await expect(retrying).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "invalidState" },
    });
    expect(first.closeCalls).toBe(2);
  });

  it("keeps non-process cleanup failure after process stop retry recovers", async () => {
    let stopped = false;
    let closeAttempts = 0;
    const first = new FakeAdapter(
      () => Promise.resolve(unavailableInspection),
      () => {
        closeAttempts += 1;
        return Promise.reject(
          new Error(
            stopped
              ? "socket cleanup failed; https://127.0.0.1:4567/?token=secret-token&x=1"
              : "process tree survived",
          ),
        );
      },
    );
    Object.defineProperty(first, "processStopped", {
      get: () => stopped,
    });
    const second = new FakeAdapter();
    const createModernAdapter = vi.fn(() =>
      createModernAdapter.mock.calls.length === 1 ? first : second,
    );
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter,
      },
    );
    const failed = await adapter.inspect();
    expect(failed).toMatchObject({
      status: "unavailable",
      error: { retryable: true, stage: "cleanup" },
    });
    expect(first.closeCalls).toBe(1);

    stopped = true;
    await expect(adapter.inspect({ refresh: true })).resolves.toBe(readyInspection);
    expect(first.closeCalls).toBe(2);
    expect(createModernAdapter).toHaveBeenCalledTimes(2);
    const closing = await adapter.close().catch((error: unknown) => error);
    expect(closing).toBeInstanceOf(Error);
    expect((closing as Error).message).toContain(
      "DeepSeek Harness Adapter cleanup did not complete",
    );
    expect((closing as Error).message).toContain("socket cleanup failed");
    expect((closing as Error).message).not.toContain("secret-token");
    expect((closing as Error).message).toContain("?token=<redacted>");
  });

  it("redacts Modern DSH tokens and auth cookies from cleanup diagnostics", async () => {
    const credentialError = new Error(
      "process tree survived; open https://127.0.0.1:4567/?token=secret-token&x=1 dsh-auth-sample=v1.aaa.bbb",
    );
    const failedDelegate = new FakeAdapter(
      () => Promise.resolve(unavailableInspection),
      () => Promise.reject(credentialError),
    );
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter: () => failedDelegate,
      },
    );
    const failed = await adapter.inspect();
    expect(failed).toMatchObject({
      status: "unavailable",
      error: {
        code: "internalError",
        retryable: true,
        stage: "cleanup",
      },
    });
    if (failed.status !== "unavailable") throw new Error("expected cleanup failure");
    for (const value of [failed.error.diagnostic ?? "", failed.error.message]) {
      expect(value).not.toContain("secret-token");
      expect(value).not.toContain("v1.aaa.bbb");
      expect(value).toContain("?token=<redacted>");
      expect(value).toContain("dsh-auth-sample=<redacted>");
    }
    await expect(adapter.close()).rejects.toThrow(
      "DeepSeek Harness Adapter cleanup did not complete",
    );
  });

  it("closes an in-flight candidate exactly once even when candidate close rejects", async () => {
    const pendingInspection = deferred<HarnessInspection>();
    const modernDelegate = new FakeAdapter(
      () => pendingInspection.promise,
      () => Promise.reject(new Error("candidate close failed")),
    );
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const adapter = new DeepSeekHarnessAdapter(
        {},
        {
          probeExecutable: () => Promise.resolve(modernExecutable),
          createModernAdapter: () => modernDelegate,
        },
      );
      const inspection = adapter.inspect();
      while (modernDelegate.inspectCalls === 0) await waitImmediate();

      await expect(adapter.close()).rejects.toThrow(
        "DeepSeek Harness Adapter cleanup did not complete",
      );
      await expect(inspection).resolves.toMatchObject({
        status: "unavailable",
        error: { code: "invalidState" },
      });
      await waitImmediate();
      expect(modernDelegate.closeCalls).toBe(2);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("propagates a selected delegate cleanup failure exactly once", async () => {
    const modernDelegate = new FakeAdapter(undefined, () =>
      Promise.reject(new Error("owned process survived")),
    );
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter: () => modernDelegate,
      },
    );
    await adapter.inspect();

    await expect(adapter.close()).rejects.toThrow(
      "DeepSeek Harness Adapter cleanup did not complete",
    );
    await expect(adapter.close()).rejects.toThrow(
      "DeepSeek Harness Adapter cleanup did not complete",
    );
    expect(modernDelegate.closeCalls).toBe(1);
  });

  it("does not inspect a selected delegate after close begins", async () => {
    const delegateClose = deferred<undefined>();
    const modernDelegate = new FakeAdapter(undefined, () => delegateClose.promise);
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter: () => modernDelegate,
      },
    );
    await expect(adapter.inspect()).resolves.toBe(readyInspection);

    const closing = adapter.close();
    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "invalidState" },
    });
    expect(modernDelegate.inspectCalls).toBe(1);
    delegateClose.resolve(undefined);
    await closing;
  });

  it("aborts an in-flight version probe without creating a candidate", async () => {
    let probeSignal: AbortSignal | undefined;
    const createModernAdapter = vi.fn();
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: ({ signal }) => {
          probeSignal = signal;
          return new Promise((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () =>
                reject(
                  new DeepSeekGenerationProbeError(
                    "cancelled",
                    "DeepSeek Harness version probe was cancelled",
                  ),
                ),
              { once: true },
            );
          });
        },
        createModernAdapter,
      },
    );
    const inspection = adapter.inspect();
    while (!probeSignal) await waitImmediate();

    await adapter.close();
    await expect(inspection).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "invalidState" },
    });
    expect(probeSignal.aborted).toBe(true);
    expect(createModernAdapter).not.toHaveBeenCalled();
  });

  it("reports version process cleanup failure when close aborts the probe", async () => {
    let probeSignal: AbortSignal | undefined;
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: ({ signal }) => {
          probeSignal = signal;
          return new Promise((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () =>
                reject(
                  new DeepSeekGenerationProbeError(
                    "processExited",
                    "DeepSeek Harness version process cleanup did not complete",
                    { cleanupFailed: true, retryable: false },
                  ),
                ),
              { once: true },
            );
          });
        },
      },
    );
    const inspection = adapter.inspect();
    while (!probeSignal) await waitImmediate();

    await expect(adapter.close()).rejects.toThrow(
      "DeepSeek Harness Adapter cleanup did not complete",
    );
    await expect(inspection).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "invalidState", retryable: false },
    });
  });

  it("closes while an injected Modern Adapter ignores cancellation", async () => {
    const delegate = new FakeAdapter(() => new Promise<HarnessInspection>(() => undefined));
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter: () => delegate,
      },
    );
    const inspection = adapter.inspect();
    while (delegate.inspectCalls === 0) await waitImmediate();

    await expect(adapter.close()).resolves.toBeUndefined();
    await expect(inspection).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "invalidState" },
    });
    expect(delegate.closeCalls).toBe(1);
  });

  it("does not create a late candidate when a version probe resolves after close", async () => {
    const generation = deferred<DeepSeekExecutableGeneration>();
    const createModernAdapter = vi.fn(() => new FakeAdapter());
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => generation.promise,
        createModernAdapter,
      },
    );
    const inspection = adapter.inspect();
    const closing = adapter.close();
    generation.resolve(modernExecutable);
    await expect(closing).resolves.toBeUndefined();
    await expect(inspection).resolves.toMatchObject({ error: { code: "invalidState" } });
    expect(createModernAdapter).not.toHaveBeenCalled();
  });

  it("rejects all operations after close and never opens an unmanaged Web UI", async () => {
    const adapter = new DeepSeekHarnessAdapter();
    await expect(adapter.webUi.open()).resolves.toMatchObject({ error: { code: "unsupported" } });
    await adapter.close();
    await expect(adapter.webUi.open()).resolves.toMatchObject({ error: { code: "invalidState" } });
    await expect(adapter.open({ kind: "create", cwd: "fixture" })).resolves.toMatchObject({
      error: { code: "invalidState" },
    });
    await expect(adapter.sessionImport.listCandidates()).resolves.toMatchObject({
      error: { code: "invalidState" },
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("preserves startup diagnostics and closes the failed managed candidate", async () => {
    const error = {
      code: "protocolError",
      message: "Invalid startup payload",
      retryable: false,
      diagnostic: "invalidPayload",
      stage: "handshake",
      durationMs: 3,
      stderrTail: "redacted detail",
    };
    const candidate = new FakeAdapter(() => Promise.resolve({ status: "unavailable", error }));
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter: () => candidate,
      },
    );
    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "unavailable",
      error: { ...error, durationMs: expect.any(Number) },
    });
    await adapter.close();
    expect(candidate.closeCalls).toBe(1);
  });

  it("preserves the first candidate fault when startup inspection returns unavailable", async () => {
    const firstFault: HarnessError = {
      code: "protocolError",
      message: "Invalid startup event",
      retryable: false,
      diagnostic: "invalidStartupEvent",
    };
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter: (options) =>
          new FakeAdapter(() => {
            options.onFault?.(firstFault);
            options.onFault?.({
              code: "unavailable",
              message: "Connection closed",
              retryable: true,
            });
            return Promise.resolve(unavailableInspection);
          }),
      },
    );
    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "unavailable",
      error: firstFault,
    });
    await expect(adapter.close()).resolves.toBeUndefined();
  });

  it.each([readyInspection, unavailableInspection])(
    "preserves the first candidate fault when inspection returns $status and cleanup fails",
    async (inspection) => {
      const firstFault: HarnessError = {
        code: "protocolError",
        message: "Invalid startup event",
        retryable: false,
        diagnostic: "invalidStartupEvent",
      };
      const adapter = new DeepSeekHarnessAdapter(
        {},
        {
          probeExecutable: () => Promise.resolve(modernExecutable),
          createModernAdapter: (options) =>
            new FakeAdapter(
              () => {
                options.onFault?.(firstFault);
                options.onFault?.({
                  code: "unavailable",
                  message: "Connection closed",
                  retryable: true,
                });
                return Promise.resolve(inspection);
              },
              () =>
                Promise.reject(
                  new Error(
                    `process tree survived; Authorization: Bearer fixture-secret ${"x".repeat(600)}`,
                  ),
                ),
            ),
        },
      );
      await expect(adapter.inspect()).resolves.toMatchObject({
        status: "unavailable",
        error: firstFault,
      });
      const refreshed = await adapter.inspect({ refresh: true });
      expect(refreshed).toMatchObject({
        status: "unavailable",
        error: { code: "internalError", stage: "cleanup", retryable: true },
      });
      if (refreshed.status !== "unavailable") throw new Error("expected cleanup failure");
      expect(refreshed.error.diagnostic).toContain("process tree survived");
      expect(refreshed.error.diagnostic).not.toContain("fixture-secret");
      expect(refreshed.error.diagnostic!.length).toBeLessThanOrEqual(400);
      expect(refreshed.error.diagnostic!.endsWith("...")).toBe(true);
      await expect(adapter.close()).rejects.toThrow(
        "DeepSeek Harness Adapter cleanup did not complete",
      );
    },
  );

  it("retires a faulted delegate after cleanup completes and starts a fresh delegate on demand", async () => {
    const firstClose = deferred<undefined>();
    const first = new FakeAdapter(undefined, () => firstClose.promise);
    const second = new FakeAdapter();
    let firstOnFault: (() => void) | undefined;
    const createModernAdapter = vi.fn((options) => {
      if (createModernAdapter.mock.calls.length === 1) {
        firstOnFault = () =>
          options.onFault?.({
            code: "unavailable",
            message: "DeepSeek Harness Remote stream closed unexpectedly",
            retryable: true,
          });
        return first;
      }
      return second;
    });
    const probeExecutable = vi.fn(() => Promise.resolve(modernExecutable));
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable,
        createModernAdapter,
      },
    );

    await expect(adapter.inspect()).resolves.toBe(readyInspection);
    expect(createModernAdapter).toHaveBeenCalledTimes(1);

    firstOnFault?.();
    const reopened = adapter.open({ kind: "create", cwd: "fixture" });
    const reinspected = adapter.inspect();
    await waitImmediate();
    // Do not start a second managed dsh web before the faulted one confirms exit.
    expect(first.closeCalls).toBe(1);
    expect(createModernAdapter).toHaveBeenCalledTimes(1);

    firstClose.resolve(undefined);
    await expect(reopened).resolves.toMatchObject({ ok: true });
    await expect(reinspected).resolves.toBe(readyInspection);
    expect(probeExecutable).toHaveBeenCalledTimes(2);
    expect(createModernAdapter).toHaveBeenCalledTimes(2);
    expect(second.openCalls).toBe(1);
    await adapter.close();
    expect(second.closeCalls).toBe(1);
  });

  it("blocks replacement and reports cleanup failure when a faulted delegate cannot stop", async () => {
    const first = new FakeAdapter(undefined, () =>
      Promise.reject(new Error("process tree survived; Authorization: Bearer fixture-secret")),
    );
    let firstOnFault: (() => void) | undefined;
    const createModernAdapter = vi.fn((options) => {
      firstOnFault = () =>
        options.onFault?.({
          code: "unavailable",
          message: "DeepSeek Harness Remote stream closed unexpectedly",
          retryable: true,
        });
      return first;
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const adapter = new DeepSeekHarnessAdapter(
        {},
        {
          probeExecutable: () => Promise.resolve(modernExecutable),
          createModernAdapter,
        },
      );
      await expect(adapter.inspect()).resolves.toBe(readyInspection);

      firstOnFault?.();
      const openFailure = await adapter.open({ kind: "create", cwd: "fixture" });
      expect(openFailure).toMatchObject({
        ok: false,
        error: { code: "internalError", retryable: true, stage: "cleanup" },
      });
      if (openFailure.ok) throw new Error("expected cleanup failure");
      expect(openFailure.error.message).toContain("process tree survived");
      expect(openFailure.error.diagnostic).toContain("process tree survived");
      expect(openFailure.error.diagnostic).not.toContain("fixture-secret");
      expect(first.closeCalls).toBe(1);
      await expect(adapter.inspect({ refresh: true })).resolves.toMatchObject({
        status: "unavailable",
        error: { code: "internalError", retryable: true, stage: "cleanup" },
      });
      expect(createModernAdapter).toHaveBeenCalledOnce();
      expect(first.closeCalls).toBe(2);
      await expect(adapter.close()).rejects.toThrow(
        "DeepSeek Harness Adapter cleanup did not complete",
      );
      expect(first.closeCalls).toBe(3);
      await waitImmediate();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("answers availability inspection from CLI probe without starting managed Modern Web", async () => {
    const modern = new FakeAdapter();
    const probeExecutable = vi.fn(() => Promise.resolve(modernExecutable));
    const createModernAdapter = vi.fn(() => modern);
    const adapter = new DeepSeekHarnessAdapter(
      { openWebUi: () => Promise.resolve() },
      { probeExecutable, createModernAdapter },
    );

    const availability = await adapter.inspect({ purpose: "availability" });
    expect(availability).toMatchObject({
      status: "ready",
      catalog: { models: [], thinkingOptions: [] },
      webUi: { open: true },
    });
    expect(probeExecutable).toHaveBeenCalledTimes(1);
    expect(createModernAdapter).not.toHaveBeenCalled();

    // Repeated non-refresh availability checks reuse the cached CLI answer without spawning dsh web.
    await expect(adapter.inspect({ purpose: "availability" })).resolves.toBe(availability);
    expect(probeExecutable).toHaveBeenCalledTimes(1);
    expect(createModernAdapter).not.toHaveBeenCalled();

    // Full inspection still starts the managed Modern Adapter on demand.
    await expect(adapter.inspect()).resolves.toBe(readyInspection);
    expect(createModernAdapter).toHaveBeenCalledTimes(1);

    // Availability checks after delegate exists do not invoke delegate.inspect() again.
    const inspectCallsBefore = modern.inspectCalls;
    await expect(adapter.inspect({ purpose: "availability" })).resolves.toBe(readyInspection);
    expect(modern.inspectCalls).toBe(inspectCallsBefore);

    await adapter.close();
  });

  it("keeps unresolved managed startup failures across availability refreshes until full inspect refresh recovers", async () => {
    let failStartup = true;
    const modern = new FakeAdapter();
    modern.inspect = () => {
      modern.inspectCalls += 1;
      if (failStartup) {
        return Promise.resolve({
          status: "unavailable",
          error: { code: "unavailable", message: "dsh web startup failed", retryable: true },
        });
      }
      return Promise.resolve(readyInspection);
    };
    const createModernAdapter = vi.fn(() => modern);
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () => Promise.resolve(modernExecutable),
        createModernAdapter,
      },
    );

    await expect(adapter.inspect({ purpose: "availability" })).resolves.toMatchObject({
      status: "ready",
    });
    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "unavailable",
      error: { message: "dsh web startup failed" },
    });
    expect(createModernAdapter).toHaveBeenCalledTimes(1);

    // Non-refresh availability check must report the known startup failure instead of stale ready.
    await expect(adapter.inspect({ purpose: "availability" })).resolves.toMatchObject({
      status: "unavailable",
      error: { message: "dsh web startup failed" },
    });

    // Lightweight availability refresh must NOT erase an unresolved managed startup failure or
    // falsely report ready, nor spawn dsh web.
    failStartup = false;
    await expect(
      adapter.inspect({ purpose: "availability", refresh: true }),
    ).resolves.toMatchObject({
      status: "unavailable",
      error: { message: "dsh web startup failed" },
    });
    expect(createModernAdapter).toHaveBeenCalledTimes(1);

    // Full inspect({ refresh: true }) retries managed startup, clears the startup failure, and recovers.
    await expect(adapter.inspect({ refresh: true })).resolves.toBe(readyInspection);
    expect(createModernAdapter).toHaveBeenCalledTimes(2);
    await expect(adapter.inspect({ purpose: "availability" })).resolves.toBe(readyInspection);
    await adapter.close();
  });

  it("recovers from a CLI availability probe failure on availability refresh without starting managed Web", async () => {
    let installed = false;
    const createModernAdapter = vi.fn(() => new FakeAdapter());
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: () =>
          installed
            ? Promise.resolve(modernExecutable)
            : Promise.reject(
                new DeepSeekGenerationProbeError(
                  "notInstalled",
                  "No local DeepSeek Harness executable was found",
                  false,
                ),
              ),
        createModernAdapter,
      },
    );

    await expect(adapter.inspect({ purpose: "availability" })).resolves.toMatchObject({
      status: "notInstalled",
    });
    installed = true;
    await expect(
      adapter.inspect({ purpose: "availability", refresh: true }),
    ).resolves.toMatchObject({
      status: "ready",
    });
    expect(createModernAdapter).not.toHaveBeenCalled();
    await adapter.close();
  });
});
