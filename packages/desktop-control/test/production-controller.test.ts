import path from "node:path";
import { setImmediate } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import {
  parseDesktopControllerArguments,
  runDesktopController,
  serializeDesktopControllerReadiness,
  type DesktopControllerDependencies,
} from "../src/production-controller.js";
import type { RendererCdpControlSession } from "../src/renderer-cdp-control-session.js";
import { CdpConnectionClosedError } from "../src/cdp-client.js";

const attachmentNonce = "0123456789abcdef0123456789abcdef";

function controllerOptions() {
  return {
    rendererCdpEndpoint: "http://127.0.0.1:43123",
    rendererPath: "/renderer.js",
    attachmentPort: 43124,
    attachmentNonce,
  };
}

function attachmentServer() {
  return { close: vi.fn(async () => {}) };
}

function controllerSnapshot(): RendererCdpControlSession["snapshot"] {
  return {} as RendererCdpControlSession["snapshot"];
}

describe("production Desktop Controller", () => {
  it("accepts only a loopback Renderer CDP endpoint, absolute Renderer path, and strict attachment fields", () => {
    const rendererPath = path.resolve("fixtures/renderer-extension.js");
    expect(
      parseDesktopControllerArguments([
        "--renderer-cdp-endpoint",
        "http://127.0.0.1:43123",
        "--renderer",
        rendererPath,
        "--attachment-port",
        "43124",
        "--attachment-nonce",
        attachmentNonce,
      ]),
    ).toEqual({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererPath,
      attachmentPort: 43124,
      attachmentNonce,
    });
    expect(() =>
      parseDesktopControllerArguments([
        "--renderer-cdp-endpoint",
        "http://example.com:43123",
        "--renderer",
        "/renderer.js",
      ]),
    ).toThrow("loopback HTTP origin");
    expect(() =>
      parseDesktopControllerArguments([
        "--renderer-cdp-endpoint",
        "http://127.0.0.1:43123",
        "--renderer",
        "renderer.js",
      ]),
    ).toThrow("absolute path");
    expect(() =>
      parseDesktopControllerArguments([
        "--renderer-cdp-endpoint",
        "http://127.0.0.1:43123",
        "--renderer",
        rendererPath,
        "--attachment-port",
        "43124",
        "--attachment-nonce",
        "bad",
      ]),
    ).toThrow("32 lowercase hexadecimal");
  });

  it("serializes only strict and bounded readiness results", () => {
    expect(
      serializeDesktopControllerReadiness({
        schemaVersion: 2,
        state: "compatible",
        issues: [],
      }),
    ).toBe('{"schemaVersion":2,"state":"compatible","issues":[]}');
    expect(() =>
      serializeDesktopControllerReadiness({
        schemaVersion: 2,
        state: "incompatible",
        issues: [],
      } as never),
    ).toThrow("readiness is invalid");
  });

  it("signals compatible readiness, serves attachment, and monitors recovery", async () => {
    const abort = new AbortController();
    const snapshot = controllerSnapshot();
    const ensureInstalled = vi.fn(async () => {
      abort.abort();
      return snapshot;
    });
    const activateDesktop = vi.fn(async () => 1);
    const close = vi.fn();
    const session: RendererCdpControlSession = {
      snapshot,
      ensureInstalled,
      activateDesktop,
      executeRenderer: vi.fn(),
      close,
    };
    const ready = vi.fn();
    const install = vi.fn(async () => session);
    const server = attachmentServer();
    let attach: (() => Promise<void>) | undefined;
    const startAttachmentServer = vi.fn(async (options) => {
      attach = options.attach;
      return server;
    });
    const dependencies: DesktopControllerDependencies = {
      readRenderer: vi.fn(async () => "production renderer"),
      install,
      startAttachmentServer,
      ready,
      sleep: vi.fn(async () => {}),
      monitorIntervalMs: 1,
    };

    await runDesktopController(controllerOptions(), abort.signal, dependencies);

    expect(install).toHaveBeenCalledWith({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource:
        "globalThis.__zod_globalConfig ??= {}; globalThis.__zod_globalConfig.jitless = true;\nproduction renderer",
      timeoutMs: 90_000,
      signal: abort.signal,
    });
    expect(startAttachmentServer).toHaveBeenCalledWith({
      port: 43124,
      nonce: attachmentNonce,
      attach: expect.any(Function),
      openLocalPage: expect.any(Function),
      remoteConnections: expect.any(Function),
    });
    expect(ready).toHaveBeenCalledWith({
      schemaVersion: 2,
      state: "compatible",
      issues: [],
    });
    expect(ensureInstalled).toHaveBeenCalledOnce();
    expect(server.close).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(attach).toEqual(expect.any(Function));
  });

  it("stops within its shutdown bound while an attachment operation never settles", async () => {
    vi.useFakeTimers();
    try {
      const abort = new AbortController();
      const snapshot = controllerSnapshot();
      const close = vi.fn();
      const session: RendererCdpControlSession = {
        snapshot,
        ensureInstalled: vi.fn(async () => snapshot),
        activateDesktop: vi.fn(() => new Promise<number>(() => undefined)),
        executeRenderer: vi.fn(),
        close,
      };
      const server = attachmentServer();
      let attach: (() => Promise<void>) | undefined;
      const run = runDesktopController(controllerOptions(), abort.signal, {
        readRenderer: vi.fn(async () => "production renderer"),
        install: vi.fn(async () => session),
        startAttachmentServer: vi.fn(async (options) => {
          attach = options.attach;
          return server;
        }),
        ready: vi.fn(),
        sleep: vi.fn(async () => {
          void attach?.();
          abort.abort();
        }),
        monitorIntervalMs: 1,
      });
      let finished = false;
      void run.then(() => {
        finished = true;
      });

      await vi.advanceTimersByTimeAsync(2_999);
      expect(server.close).toHaveBeenCalledOnce();
      expect(finished).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await run;
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes readiness before a pending Renderer install finishes", async () => {
    const abort = new AbortController();
    const close = vi.fn();
    const session: RendererCdpControlSession = {
      snapshot: controllerSnapshot(),
      ensureInstalled: vi.fn(async () => controllerSnapshot()),
      activateDesktop: vi.fn(async () => 1),
      executeRenderer: vi.fn(),
      close,
    };
    let finishInstall!: (value: RendererCdpControlSession) => void;
    const install = vi.fn(
      () =>
        new Promise<RendererCdpControlSession>((resolve) => {
          finishInstall = resolve;
        }),
    );
    const ready = vi.fn();
    const startAttachmentServer = vi.fn(async () => attachmentServer());
    const run = runDesktopController(controllerOptions(), abort.signal, {
      readRenderer: vi.fn(async () => "production renderer"),
      install,
      startAttachmentServer,
      ready,
      sleep: vi.fn(async () => {
        abort.abort();
      }),
      monitorIntervalMs: 1,
    });

    await vi.waitFor(() => {
      expect(ready).toHaveBeenCalledWith({
        schemaVersion: 2,
        state: "compatible",
        issues: [],
      });
    });
    expect(startAttachmentServer).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();

    finishInstall(session);
    await run;
    expect(install).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    new Error("Promise was collected"),
    new CdpConnectionClosedError("CDP WebSocket closed"),
  ])("retries a transient Renderer startup failure: %s", async (secondFailure) => {
    const abort = new AbortController();
    abort.abort();
    const close = vi.fn();
    const session: RendererCdpControlSession = {
      snapshot: controllerSnapshot(),
      ensureInstalled: vi.fn(),
      activateDesktop: vi.fn(async () => 1),

      executeRenderer: vi.fn(),
      close,
    };
    const install = vi
      .fn<DesktopControllerDependencies["install"]>()
      .mockRejectedValueOnce(
        new Error("Renderer installation failed", {
          cause: new Error("Execution context was destroyed during Renderer reload"),
        }),
      )
      .mockRejectedValueOnce(secondFailure)
      .mockResolvedValueOnce(session);
    const ready = vi.fn();
    const sleep = vi.fn(async () => {});

    await runDesktopController(controllerOptions(), abort.signal, {
      readRenderer: vi.fn(async () => "production renderer"),
      install,
      startAttachmentServer: vi.fn(async () => attachmentServer()),
      ready,
      sleep,
      monitorIntervalMs: 1,
    });

    expect(install).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(250);
    expect(ready).toHaveBeenCalledWith({ schemaVersion: 2, state: "compatible", issues: [] });
    expect(close).toHaveBeenCalledOnce();
  });

  it("recovers an unclassified inspection failure after managed readiness", async () => {
    const abort = new AbortController();
    const close = vi.fn();
    const session: RendererCdpControlSession = {
      snapshot: controllerSnapshot(),
      ensureInstalled: vi.fn(),
      activateDesktop: vi.fn(async () => 1),

      executeRenderer: vi.fn(),
      close,
    };
    const install = vi
      .fn<DesktopControllerDependencies["install"]>()
      .mockRejectedValueOnce(new Error("Inspector target is not ready"))
      .mockResolvedValueOnce(session);
    const ready = vi.fn();
    let currentTime = 0;
    const sleep = vi.fn(async (milliseconds: number) => {
      if (milliseconds === 1) currentTime += 30_000;
      if (install.mock.calls.length >= 2) abort.abort();
    });

    await runDesktopController(controllerOptions(), abort.signal, {
      readRenderer: vi.fn(async () => "production renderer"),
      install,
      startAttachmentServer: vi.fn(async () => attachmentServer()),
      ready,
      sleep,
      now: () => currentTime,
      monitorIntervalMs: 1,
    });

    expect(install).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1);
    expect(ready).toHaveBeenCalledWith({ schemaVersion: 2, state: "compatible", issues: [] });
    expect(close).toHaveBeenCalledOnce();
  });

  it("suppresses a structural installation failure and starts attachment", async () => {
    const abort = new AbortController();
    abort.abort();
    const ready = vi.fn();
    const startAttachmentServer = vi.fn(async () => attachmentServer());
    const install = vi.fn(async () => {
      throw new Error("Production Renderer Adapter is unsupported: signature-mismatch");
    });

    await runDesktopController(controllerOptions(), abort.signal, {
      readRenderer: vi.fn(async () => "production renderer"),
      install,
      startAttachmentServer,
      ready,
      sleep: vi.fn(async () => {}),
      monitorIntervalMs: 1,
    });

    expect(install).toHaveBeenCalledOnce();
    expect(ready).toHaveBeenCalledWith({ schemaVersion: 2, state: "compatible", issues: [] });
    expect(JSON.stringify(ready.mock.calls)).not.toContain("signature-mismatch");
    expect(startAttachmentServer).toHaveBeenCalledOnce();
  });

  it("publishes Renderer integration failure and recovery for the console", async () => {
    const abort = new AbortController();
    const session: RendererCdpControlSession = {
      snapshot: controllerSnapshot(),
      ensureInstalled: vi.fn(),
      activateDesktop: vi.fn(async () => 1),

      executeRenderer: vi.fn(),
      close: vi.fn(),
    };
    const install = vi
      .fn<DesktopControllerDependencies["install"]>()
      .mockRejectedValueOnce(
        new Error("Production Renderer Adapter is unsupported: signature-mismatch"),
      )
      .mockResolvedValueOnce(session);
    const publishStatus = vi.fn();
    let currentTime = 0;

    await runDesktopController(controllerOptions(), abort.signal, {
      readRenderer: vi.fn(async () => "production renderer"),
      install,
      startAttachmentServer: vi.fn(async () => attachmentServer()),
      ready: vi.fn(),
      publishStatus,
      sleep: vi.fn(async (milliseconds: number) => {
        if (milliseconds === 1) currentTime += 30_000;
        if (install.mock.calls.length >= 2) abort.abort();
      }),
      now: () => currentTime,
      monitorIntervalMs: 1,
    });

    const states = publishStatus.mock.calls.map(([document]) => document.renderer);
    expect(states.map((renderer) => renderer.state)).toEqual([
      "installing",
      "unavailable",
      "installing",
      "installed",
    ]);
    expect(states[1]).toMatchObject({
      error: "Production Renderer Adapter is unsupported: signature-mismatch",
      failures: 1,
    });
    expect(states[3]).toMatchObject({
      error: null,
      failures: 1,
      lastError: "Production Renderer Adapter is unsupported: signature-mismatch",
      lastFailedAt: 0,
      lastInstalledAt: 30_000,
    });
  });

  it("suppresses an unclassified inspection failure without leaking its error", async () => {
    const abort = new AbortController();
    abort.abort();
    const ready = vi.fn();
    const startAttachmentServer = vi.fn(async () => attachmentServer());
    await runDesktopController(controllerOptions(), abort.signal, {
      readRenderer: vi.fn(async () => {
        throw new Error("/private/user/path and request details");
      }),
      install: vi.fn(),
      startAttachmentServer,
      ready,
      sleep: vi.fn(async () => {}),
      monitorIntervalMs: 1,
    });

    expect(ready).toHaveBeenCalledWith({ schemaVersion: 2, state: "compatible", issues: [] });
    expect(JSON.stringify(ready.mock.calls)).not.toContain("private/user");
    expect(startAttachmentServer).toHaveBeenCalledOnce();
  });

  it("installs on demand when attachment arrives during recovery", async () => {
    const abort = new AbortController();
    const activateDesktop = vi.fn(async () => 1);
    const close = vi.fn();
    const session: RendererCdpControlSession = {
      snapshot: controllerSnapshot(),
      ensureInstalled: vi.fn(),
      activateDesktop,

      executeRenderer: vi.fn(),
      close,
    };
    const install = vi
      .fn<DesktopControllerDependencies["install"]>()
      .mockRejectedValueOnce(new Error("Composer is not ready"))
      .mockResolvedValueOnce(session);
    let attach: (() => Promise<void>) | undefined;
    const startAttachmentServer = vi.fn(async (options) => {
      attach = options.attach;
      return attachmentServer();
    });
    const sleep = vi.fn(async () => {
      await attach?.();
      abort.abort();
    });

    await runDesktopController(controllerOptions(), abort.signal, {
      readRenderer: vi.fn(async () => "production renderer"),
      install,
      startAttachmentServer,
      ready: vi.fn(),
      sleep,
      monitorIntervalMs: 1,
    });

    expect(install).toHaveBeenCalledTimes(2);
    expect(activateDesktop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("replaces a ready Session after Renderer recovery fails", async () => {
    const abort = new AbortController();
    const firstClose = vi.fn();
    const secondClose = vi.fn();
    const first: RendererCdpControlSession = {
      snapshot: controllerSnapshot(),
      ensureInstalled: vi.fn(async () => {
        throw new Error("Renderer binding disappeared");
      }),
      activateDesktop: vi.fn(async () => 1),

      executeRenderer: vi.fn(),
      close: firstClose,
    };
    const second: RendererCdpControlSession = {
      snapshot: controllerSnapshot(),
      ensureInstalled: vi.fn(),
      activateDesktop: vi.fn(async () => 1),

      executeRenderer: vi.fn(),
      close: secondClose,
    };
    const install = vi
      .fn<DesktopControllerDependencies["install"]>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    let monitorCycles = 0;
    let currentTime = 0;
    const sleep = vi.fn(async () => {
      monitorCycles += 1;
      currentTime += 30_000;
      if (monitorCycles === 3) abort.abort();
    });

    await runDesktopController(controllerOptions(), abort.signal, {
      readRenderer: vi.fn(async () => "production renderer"),
      install,
      startAttachmentServer: vi.fn(async () => attachmentServer()),
      ready: vi.fn(),
      sleep,
      now: () => currentTime,
      monitorIntervalMs: 1,
    });

    expect(install).toHaveBeenCalledTimes(2);
    expect(firstClose).toHaveBeenCalledOnce();
    expect(secondClose).toHaveBeenCalledOnce();
  });

  it("wakes the monitor loop immediately when the active Session is invalidated", async () => {
    const abort = new AbortController();
    const snapshot = controllerSnapshot();
    const invalidateListeners = new Set<() => void>();
    const ensureInstalled = vi.fn(async () => {
      abort.abort();
      return snapshot;
    });
    const session: RendererCdpControlSession = {
      snapshot,
      ensureInstalled,
      activateDesktop: vi.fn(async () => 1),
      executeRenderer: vi.fn(),
      onInvalidate: (listener) => {
        invalidateListeners.add(listener);
        return () => invalidateListeners.delete(listener);
      },
      close: vi.fn(),
    };
    let resolveSleep: (() => void) | undefined;
    const sleep = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSleep = resolve;
        }),
    );

    const run = runDesktopController(controllerOptions(), abort.signal, {
      readRenderer: vi.fn(async () => "production renderer"),
      install: vi.fn(async () => session),
      startAttachmentServer: vi.fn(async () => attachmentServer()),
      ready: vi.fn(),
      sleep,
      monitorIntervalMs: 60_000,
    });

    await vi.waitFor(() => {
      expect(sleep).toHaveBeenCalledOnce();
    });
    expect(ensureInstalled).not.toHaveBeenCalled();
    for (const listener of invalidateListeners) listener();

    await run;
    expect(ensureInstalled).toHaveBeenCalledOnce();
    resolveSleep?.();
  });

  it.each([
    {
      label: "discovered SSH host absent from auto-connect catalog",
      host: { hostId: "remote-ssh-discovered:uk", state: "disconnected" },
      steady: true,
    },
    {
      label: "managed host with autoConnect disabled",
      host: { hostId: "remote-ssh-codex-managed:prod", state: "disconnected", autoConnect: false },
      steady: true,
    },
    {
      label: "discovered SSH host with autoConnect disabled",
      host: { hostId: "remote-ssh-discovered:uk", state: "disconnected", autoConnect: false },
      steady: true,
    },
    {
      label: "discovered SSH host with autoConnect enabled",
      host: { hostId: "remote-ssh-discovered:uk", state: "disconnected", autoConnect: true },
      steady: false,
    },
    {
      label: "managed disconnected host without autoConnect=false",
      host: { hostId: "remote-ssh-codex-managed:prod", state: "disconnected" },
      steady: false,
    },
    { label: "connected host", host: { state: "connected" }, steady: true },
    { label: "errored host", host: { state: "error", autoConnect: false }, steady: false },
    { label: "connecting host", host: { state: "connecting" }, steady: false },
    { label: "unknown host state", host: { state: "pending" }, steady: false },
    { label: "missing host state", host: {}, steady: false },
    { label: "malformed entry", host: null, steady: false },
  ])("selects steady vs recovery remote polling interval for $label", async ({ host, steady }) => {
    let currentTime = 0;
    const abort = new AbortController();
    const executeRenderer = vi.fn(async () => ({ result: [host] }));
    const session: RendererCdpControlSession = {
      snapshot: controllerSnapshot(),
      ensureInstalled: vi.fn(async () => controllerSnapshot()),
      activateDesktop: vi.fn(async () => 1),
      executeRenderer: executeRenderer as RendererCdpControlSession["executeRenderer"],
      close: vi.fn(),
    };
    let cycles = 0;
    await runDesktopController(controllerOptions(), abort.signal, {
      readRenderer: vi.fn(async () => "production renderer"),
      install: vi.fn(async () => session),
      startAttachmentServer: vi.fn(async () => attachmentServer()),
      ready: vi.fn(),
      now: () => currentTime,
      monitorIntervalMs: 1,
      async sleep() {
        await setImmediate();
        cycles += 1;
        if (cycles === 1) {
          expect(executeRenderer).toHaveBeenCalledTimes(1);
          currentTime = 5_000;
        } else if (cycles === 2) {
          expect(executeRenderer).toHaveBeenCalledTimes(steady ? 1 : 2);
          if (!steady) {
            abort.abort();
            return;
          }
          currentTime = 59_999;
        } else if (cycles === 3) {
          expect(executeRenderer).toHaveBeenCalledTimes(1);
          currentTime = 60_000;
        } else {
          expect(executeRenderer).toHaveBeenCalledTimes(2);
          abort.abort();
        }
      },
    });
  });
});
