import { describe, expect, it, vi } from "vitest";

import {
  createRendererCdpControlSession,
  selectPrimaryRendererTarget,
} from "../src/renderer-cdp-control-session.js";
import { CdpConnectionClosedError, type CdpTarget } from "../src/cdp-client.js";

function target(id: string, url = "app://-/index.html"): CdpTarget {
  return {
    id,
    type: "page",
    title: "Codex",
    url,
    webSocketDebuggerUrl: `ws://127.0.0.1:43123/devtools/page/${id}`,
  };
}

function readyBinding() {
  return {
    version: 2,
    enabledAgents: ["codex", "pi"],
    adapter: { state: "ready", reason: "ready" },
  };
}

function rendererClient(binding = readyBinding()) {
  const commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const evaluateSpy = vi.fn(async (expression: string, timeoutMs?: number) => {
    void expression;
    void timeoutMs;
    return binding as unknown;
  });
  return {
    commands,
    evaluateSpy,
    on: vi.fn(() => () => {}),
    command: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      commands.push({ method, ...(params ? { params } : {}) });
      if (method === "Runtime.evaluate") return { result: { type: "undefined" } };
      return {};
    }),
    async evaluate<T>(expression: string, timeoutMs?: number): Promise<T> {
      return (await evaluateSpy(expression, timeoutMs)) as T;
    },
    close: vi.fn(),
  };
}

describe("Renderer CDP Control Session", () => {
  it("selects only the exact primary app surface and preserves an owned target", () => {
    const first = target("page-1");
    const owned = target("page-2");
    expect(
      selectPrimaryRendererTarget([
        target("overlay", "app://-/avatar-overlay.html"),
        { ...target("worker"), type: "worker" },
        first,
        target("query", "app://-/index.html?window=second"),
        owned,
      ]),
    ).toBe(first);
    expect(selectPrimaryRendererTarget([first, owned], "page-2")).toBe(owned);
    expect(
      selectPrimaryRendererTarget([target("overlay", "app://-/avatar-overlay.html")]),
    ).toBeNull();
  });

  it("prefers exact primary windows over initialRoute conversation windows", () => {
    const primary = target("page-a");
    const conversation = target("page-b", "app://-/index.html?initialRoute=%2Flocal%2Fthread-1");

    expect(selectPrimaryRendererTarget([conversation, primary])).toBe(primary);
    expect(selectPrimaryRendererTarget([conversation, primary], "page-a")).toBe(primary);
    expect(selectPrimaryRendererTarget([conversation, primary], "page-b")).toBe(primary);
  });

  it("selects a sole valid local initialRoute window when no primary window remains", () => {
    const conversation = target(
      "page-b",
      "app://-/index.html?initialRoute=%2Flocal%2F019d9c00-example_1.a",
    );
    const lowercaseEncoded = target(
      "page-b-lower",
      "app://-/index.html?initialRoute=%2flocal%2fabc",
    );

    expect(selectPrimaryRendererTarget([conversation])).toBe(conversation);
    expect(selectPrimaryRendererTarget([conversation], "closed-page-a")).toBe(conversation);
    expect(selectPrimaryRendererTarget([lowercaseEncoded], "closed-page-a")).toBe(lowercaseEncoded);
    expect(
      selectPrimaryRendererTarget([
        target("overlay", "app://-/avatar-overlay.html"),
        target("detached", "app://-/detached.html"),
        {
          ...target("worker", "app://-/index.html?initialRoute=%2Flocal%2Fworker"),
          type: "worker",
        },
        target("extra-param", "app://-/index.html?initialRoute=%2Flocal%2Fother&window=second"),
        conversation,
      ]),
    ).toBe(conversation);
  });

  it("rejects unknown queries, non-local or unsafe initialRoute values, and non-page targets", () => {
    const invalidTargets = [
      target("empty-query", "app://-/index.html?"),
      target("window-param", "app://-/index.html?window=second"),
      target("extra-param", "app://-/index.html?initialRoute=%2Flocal%2Fok&detached=true"),
      target(
        "duplicate-param",
        "app://-/index.html?initialRoute=%2Flocal%2Fa&initialRoute=%2Flocal%2Fb",
      ),
      target("hash", "app://-/index.html?initialRoute=%2Flocal%2Fok#sidechat=1"),
      target("settings", "app://-/index.html?initialRoute=%2Fsettings"),
      target("overlay-route", "app://-/index.html?initialRoute=%2Favatar-overlay"),
      target("empty-id", "app://-/index.html?initialRoute=%2Flocal%2F"),
      target("dot", "app://-/index.html?initialRoute=%2Flocal%2F."),
      target("dotdot", "app://-/index.html?initialRoute=%2Flocal%2F.."),
      target("traversal", "app://-/index.html?initialRoute=%2Flocal%2F..%2Fsettings"),
      target("nested", "app://-/index.html?initialRoute=%2Flocal%2Fa%2Fb"),
      target("double-encoded", "app://-/index.html?initialRoute=%2Flocal%2Fa%252Fb"),
      target("backslash", "app://-/index.html?initialRoute=%2Flocal%2Fa%5Cb"),
      target("route-query", "app://-/index.html?initialRoute=%2Flocal%2Fok%3FhostId%3Dssh%3Aprod"),
      target("external-url", "app://-/index.html?initialRoute=https%3A%2F%2Fevil.example"),
      target("scheme-relative", "app://-/index.html?initialRoute=%2F%2Fevil.example"),
      target("overlay", "app://-/avatar-overlay.html"),
      target("detached", "app://-/detached.html"),
      { ...target("worker", "app://-/index.html?initialRoute=%2Flocal%2Fok"), type: "worker" },
      { ...target("iframe", "app://-/index.html?initialRoute=%2Flocal%2Fok"), type: "iframe" },
    ];

    for (const invalidTarget of invalidTargets) {
      expect(selectPrimaryRendererTarget([invalidTarget])).toBeNull();
    }
  });

  it("refuses to pick arbitrarily between multiple initialRoute candidates without a match", () => {
    const first = target("page-b", "app://-/index.html?initialRoute=%2Flocal%2Fthread-1");
    const second = target("page-c", "app://-/index.html?initialRoute=%2Flocal%2Fthread-2");

    expect(selectPrimaryRendererTarget([first, second])).toBeNull();
    expect(selectPrimaryRendererTarget([first, second], "closed-page-a")).toBeNull();
    expect(selectPrimaryRendererTarget([first, second], "page-c")).toBe(second);
  });

  it("registers future-document injection before evaluating the current document", async () => {
    const client = rendererClient();
    const source = "globalThis.__codexhostInstalled = true";
    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: source,
      pollIntervalMs: 1,
      timeoutMs: 100,
      operations: {
        listTargets: vi.fn(async () => [target("page-1")]),
        connect: vi.fn(async () => client),
        installDraftPrewarmPolicy: vi.fn(async () => ({
          state: "ready" as const,
          reason: "owned-request-bridge" as const,
        })),
      },
    });

    expect(client.commands).toEqual([
      { method: "Runtime.enable" },
      { method: "Debugger.enable", params: { maxScriptsCacheSize: 0 } },
      { method: "Page.enable" },
      { method: "Page.addScriptToEvaluateOnNewDocument", params: { source } },
      {
        method: "Runtime.evaluate",
        params: { expression: source, awaitPromise: true },
      },
    ]);
    expect(session.snapshot.binding).toEqual(readyBinding());
    session.close();
  });

  it("stops waiting for binding when the target connection closes", async () => {
    const client = rendererClient();
    const closed = new CdpConnectionClosedError("CDP WebSocket closed");
    client.evaluateSpy.mockRejectedValueOnce(closed);
    await expect(
      createRendererCdpControlSession({
        rendererCdpEndpoint: "http://127.0.0.1:43123",
        rendererSource: "production renderer",
        pollIntervalMs: 1,
        timeoutMs: 100,
        operations: {
          listTargets: async () => [target("page-1")],
          connect: async () => client,
          installDraftPrewarmPolicy: async () => ({
            state: "ready" as const,
            reason: "owned-request-bridge" as const,
          }),
        },
      }),
    ).rejects.toBe(closed);
    expect(client.evaluateSpy).toHaveBeenCalledOnce();
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("reconciles a changed Host before judging the previous Adapter readiness", async () => {
    const binding = readyBinding();
    const client = rendererClient(binding);
    const connect = vi.fn(async () => client);
    const installDraftPrewarmPolicy = vi.fn(async () => {
      binding.adapter.state = "ready";
      binding.adapter.reason = "ready";
      return { state: "ready" as const, reason: "owned-request-bridge" as const };
    });
    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: "production renderer",
      pollIntervalMs: 1,
      timeoutMs: 100,
      operations: {
        listTargets: async () => [target("page-1")],
        connect,
        installDraftPrewarmPolicy,
      },
    });
    try {
      binding.adapter.state = "installing";
      binding.adapter.reason = "draft-routing-policy-unavailable";
      await expect(session.ensureInstalled()).resolves.toMatchObject({
        binding: { adapter: { state: "ready" } },
      });
      expect(connect).toHaveBeenCalledOnce();
      expect(client.close).not.toHaveBeenCalled();
      expect(installDraftPrewarmPolicy).toHaveBeenCalledTimes(2);
    } finally {
      session.close();
    }
  });

  it("activates the owned page target", async () => {
    const client = rendererClient();
    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: "production renderer",
      pollIntervalMs: 1,
      timeoutMs: 100,
      operations: {
        listTargets: vi.fn(async () => [target("page-1")]),
        connect: vi.fn(async () => client),
        installDraftPrewarmPolicy: vi.fn(async () => ({
          state: "ready" as const,
          reason: "owned-request-bridge" as const,
        })),
      },
    });

    await expect(session.activateDesktop()).resolves.toBe(1);
    expect(client.command).toHaveBeenLastCalledWith("Page.bringToFront");
    session.close();
  });

  it("accepts the Renderer Agent list in its own presentation order", async () => {
    const client = rendererClient({
      version: 2,
      enabledAgents: ["pi", "codex"],
      adapter: { state: "ready", reason: "ready" },
    } as never);
    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: "production renderer",
      enabledAgents: ["codex", "pi"],
      pollIntervalMs: 1,
      timeoutMs: 100,
      operations: {
        listTargets: vi.fn(async () => [target("page-1")]),
        connect: vi.fn(async () => client),
        installDraftPrewarmPolicy: vi.fn(async () => ({
          state: "ready" as const,
          reason: "owned-request-bridge" as const,
        })),
      },
    });

    await expect(session.ensureInstalled()).resolves.toMatchObject({
      binding: { enabledAgents: ["pi", "codex"] },
    });
    // A healthy check must not re-run the Renderer bundle, which remounts every Composer control.
    expect(
      client.commands.filter(
        ({ method, params }) =>
          method === "Runtime.evaluate" && params?.expression === "production renderer",
      ),
    ).toHaveLength(1);
    session.close();
  });

  it("fails closed when CDP target discovery hangs past its timeout", async () => {
    const client = rendererClient();
    await expect(
      createRendererCdpControlSession({
        rendererCdpEndpoint: "http://127.0.0.1:43123",
        rendererSource: "production renderer",
        pollIntervalMs: 10,
        timeoutMs: 40,
        operations: {
          listTargets: vi.fn((_endpoint, signal) => {
            return new Promise<CdpTarget[]>((_resolve, reject) => {
              const fail = (): void => reject(new Error("Renderer CDP target discovery timed out"));
              if (signal?.aborted) {
                fail();
                return;
              }
              signal?.addEventListener("abort", fail, { once: true });
            });
          }),
          connect: vi.fn(async () => client),
          installDraftPrewarmPolicy: vi.fn(async () => ({
            state: "ready" as const,
            reason: "owned-request-bridge" as const,
          })),
        },
      }),
    ).rejects.toThrow("Primary Codex Renderer CDP target did not become ready");
    expect(client.close).not.toHaveBeenCalled();
  });

  it("fails closed when the injected Adapter is unsupported", async () => {
    const client = rendererClient({
      version: 2,
      enabledAgents: ["codex", "pi"],
      adapter: { state: "unsupported", reason: "signature-mismatch" },
    } as never);
    await expect(
      createRendererCdpControlSession({
        rendererCdpEndpoint: "http://127.0.0.1:43123",
        rendererSource: "production renderer",
        pollIntervalMs: 1,
        timeoutMs: 100,
        operations: {
          listTargets: vi.fn(async () => [target("page-1")]),
          connect: vi.fn(async () => client),
          installDraftPrewarmPolicy: vi.fn(async () => ({
            state: "ready" as const,
            reason: "owned-request-bridge" as const,
          })),
        },
      }),
    ).rejects.toThrow("Production Renderer Adapter is unsupported: signature-mismatch");
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("reconnects and installs a replacement primary target", async () => {
    const first = rendererClient();
    const replacement = rendererClient();
    let inventory = [target("page-1")];
    const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(replacement);
    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: "production renderer",
      pollIntervalMs: 1,
      timeoutMs: 100,
      operations: {
        listTargets: vi.fn(async () => inventory),
        connect,
        installDraftPrewarmPolicy: vi.fn(async () => ({
          state: "ready" as const,
          reason: "owned-request-bridge" as const,
        })),
      },
    });

    inventory = [target("page-2")];
    await expect(session.ensureInstalled()).resolves.toMatchObject({
      target: { id: "page-2" },
    });
    expect(first.close).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledTimes(2);
    await session.executeRenderer("42");
    expect(replacement.evaluateSpy).toHaveBeenLastCalledWith("42", undefined);
    await session.executeRenderer("longRemoteOperation()", 40_000);
    expect(replacement.evaluateSpy).toHaveBeenLastCalledWith("longRemoteOperation()", 40_000);
    session.close();
    expect(replacement.close).toHaveBeenCalledOnce();
  });

  it("does not replace the installed snapshot when replacement installation fails", async () => {
    const first = rendererClient();
    const replacement = rendererClient();
    let inventory = [target("page-1")];
    let installs = 0;
    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: "production renderer",
      pollIntervalMs: 1,
      timeoutMs: 100,
      operations: {
        listTargets: vi.fn(async () => inventory),
        connect: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(replacement),
        installDraftPrewarmPolicy: vi.fn(async () => {
          installs += 1;
          if (installs > 1) throw new Error("request manager unavailable");
          return { state: "ready" as const, reason: "owned-request-bridge" as const };
        }),
      },
    });

    inventory = [target("page-2")];
    await expect(session.ensureInstalled()).rejects.toThrow("request manager unavailable");
    expect(session.snapshot.target.id).toBe("page-1");
    expect(first.close).not.toHaveBeenCalled();
    expect(replacement.close).toHaveBeenCalledOnce();
    session.close();
  });

  it("adopts a sole local initialRoute conversation window after the primary window closes", async () => {
    const first = rendererClient();
    const fallback = rendererClient();
    const conversation = target("page-b", "app://-/index.html?initialRoute=%2Flocal%2Fexample");
    const secondConversation = target("page-c", "app://-/index.html?initialRoute=%2Flocal%2Fother");
    let inventory = [target("page-a")];
    const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(fallback);
    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: "production renderer",
      pollIntervalMs: 1,
      timeoutMs: 100,
      operations: {
        listTargets: vi.fn(async () => inventory),
        connect,
        installDraftPrewarmPolicy: vi.fn(async () => ({
          state: "ready" as const,
          reason: "owned-request-bridge" as const,
        })),
      },
    });

    inventory = [conversation];
    await expect(session.ensureInstalled()).resolves.toMatchObject({
      target: { id: "page-b" },
    });
    expect(first.close).toHaveBeenCalledOnce();

    // Opening another initialRoute window keeps the already-adopted target.
    inventory = [secondConversation, conversation];
    await expect(session.ensureInstalled()).resolves.toMatchObject({
      target: { id: "page-b" },
    });
    expect(connect).toHaveBeenCalledTimes(2);
    session.close();
    expect(fallback.close).toHaveBeenCalledOnce();
  });

  it("disposes the old probe only when replacing with a different target", async () => {
    const primary = rendererClient();
    const fallback = rendererClient();
    const restoredPrimary = rendererClient();
    const sameTargetReconnect = rendererClient();
    const disposeExpression = "window.__codexhostRendererBindingProbeV1?.dispose?.()";
    const order: string[] = [];
    const origFallbackClose = fallback.close;
    fallback.close = vi.fn(() => {
      order.push("fallback.close");
      origFallbackClose();
    });
    fallback.evaluateSpy.mockImplementation(async (expression: string) => {
      if (expression === disposeExpression) {
        order.push("fallback.dispose");
        throw new Error("old target closing");
      }
      return readyBinding();
    });

    const conversation = target("page-b", "app://-/index.html?initialRoute=%2Flocal%2Fexample");
    let inventory = [target("page-a")];
    const connect = vi
      .fn()
      .mockResolvedValueOnce(primary)
      .mockResolvedValueOnce(fallback)
      .mockResolvedValueOnce(restoredPrimary)
      .mockResolvedValueOnce(sameTargetReconnect);
    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: "production renderer",
      pollIntervalMs: 1,
      timeoutMs: 100,
      operations: {
        listTargets: vi.fn(async () => inventory),
        connect,
        installDraftPrewarmPolicy: vi.fn(async () => ({
          state: "ready" as const,
          reason: "owned-request-bridge" as const,
        })),
      },
    });

    inventory = [conversation];
    await expect(session.ensureInstalled()).resolves.toMatchObject({
      target: { id: "page-b" },
    });
    expect(primary.evaluateSpy).toHaveBeenCalledWith(disposeExpression, 1_000);

    // Switching back from adopted initialRoute target B to exact primary A disposes B first
    // and still completes replacement even if dispose fails.
    inventory = [target("page-a-new")];
    await expect(session.ensureInstalled()).resolves.toMatchObject({
      target: { id: "page-a-new" },
    });
    expect(fallback.evaluateSpy).toHaveBeenCalledWith(disposeExpression, 1_000);
    expect(order).toEqual(["fallback.dispose", "fallback.close"]);

    // Same-target reconnect must never dispose the live page's probe.
    restoredPrimary.evaluateSpy.mockRejectedValueOnce(new Error("transient read failure"));
    await expect(session.ensureInstalled()).resolves.toMatchObject({
      target: { id: "page-a-new" },
    });
    expect(restoredPrimary.evaluateSpy).not.toHaveBeenCalledWith(
      disposeExpression,
      expect.anything(),
    );
    expect(restoredPrimary.close).toHaveBeenCalledOnce();
    session.close();
  });

  it("keeps the previous snapshot when replacing with an initialRoute window fails", async () => {
    const first = rendererClient();
    const fallback = rendererClient();
    const conversation = target("page-b", "app://-/index.html?initialRoute=%2Flocal%2Fexample");
    let inventory = [target("page-a")];
    let installs = 0;
    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: "production renderer",
      pollIntervalMs: 1,
      timeoutMs: 100,
      operations: {
        listTargets: vi.fn(async () => inventory),
        connect: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(fallback),
        installDraftPrewarmPolicy: vi.fn(async () => {
          installs += 1;
          if (installs > 1) throw new Error("bridge unavailable");
          return { state: "ready" as const, reason: "owned-request-bridge" as const };
        }),
      },
    });

    inventory = [conversation];
    await expect(session.ensureInstalled()).rejects.toThrow("bridge unavailable");
    expect(session.snapshot.target.id).toBe("page-a");
    expect(first.close).not.toHaveBeenCalled();
    expect(fallback.close).toHaveBeenCalledOnce();
    session.close();
  });

  it("times out conservatively when the primary window closes leaving multiple initialRoute windows", async () => {
    const first = rendererClient();
    let inventory = [target("page-a")];
    const connect = vi.fn().mockResolvedValueOnce(first);
    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: "production renderer",
      pollIntervalMs: 5,
      timeoutMs: 40,
      operations: {
        listTargets: vi.fn(async () => inventory),
        connect,
        installDraftPrewarmPolicy: vi.fn(async () => ({
          state: "ready" as const,
          reason: "owned-request-bridge" as const,
        })),
      },
    });

    inventory = [
      target("page-b", "app://-/index.html?initialRoute=%2Flocal%2Fthread-1"),
      target("page-c", "app://-/index.html?initialRoute=%2Flocal%2Fthread-2"),
    ];
    await expect(session.ensureInstalled()).rejects.toThrow(
      "Primary Codex Renderer CDP target did not become ready",
    );
    expect(session.snapshot.target.id).toBe("page-a");
    expect(connect).toHaveBeenCalledOnce();
    session.close();
  });

  it("skips re-running draft prewarm installation when the health check reports healthy", async () => {
    const binding = readyBinding();
    let healthy = true;
    const client = rendererClient(binding);
    client.evaluateSpy.mockImplementation(async (expression: string) => {
      if (expression.includes("healthy")) return { binding, healthy };
      return binding;
    });
    const installDraftPrewarmPolicy = vi.fn(async () => ({
      state: "ready" as const,
      reason: "owned-request-bridge" as const,
    }));
    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: "production renderer",
      pollIntervalMs: 1,
      timeoutMs: 100,
      operations: {
        listTargets: async () => [target("page-1")],
        connect: async () => client,
        installDraftPrewarmPolicy,
      },
    });
    try {
      expect(installDraftPrewarmPolicy).toHaveBeenCalledTimes(1);
      const evalsBefore = client.evaluateSpy.mock.calls.length;

      // Healthy tick: 1 tiny health check, zero installDraftPrewarmPolicy or waitForBinding calls.
      await expect(session.ensureInstalled()).resolves.toMatchObject({ binding });
      expect(installDraftPrewarmPolicy).toHaveBeenCalledTimes(1);
      expect(client.evaluateSpy.mock.calls.length).toBe(evalsBefore + 1);

      // Unhealthy tick (e.g. missing steering/routing): falls back to full reconciliation.
      healthy = false;
      await expect(session.ensureInstalled()).resolves.toMatchObject({ binding });
      expect(installDraftPrewarmPolicy).toHaveBeenCalledTimes(2);
    } finally {
      session.close();
    }
  });

  it("evaluates the real health check expression across modern, legacy, disconnected, steering, and nativeRpc states", async () => {
    const binding = readyBinding();
    let fakeWindow: Record<string, unknown> = {};
    const client = rendererClient(binding);
    let initialDone = false;
    client.evaluateSpy.mockImplementation(async (expression: string) => {
      if (!initialDone) return binding;
      return new Function("window", `return (${expression});`)(fakeWindow);
    });
    const installDraftPrewarmPolicy = vi.fn(async () => ({
      state: "ready" as const,
      reason: "owned-request-bridge" as const,
    }));
    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: "production renderer",
      pollIntervalMs: 1,
      timeoutMs: 100,
      operations: {
        listTargets: async () => [target("page-1")],
        connect: async () => client,
        installDraftPrewarmPolicy,
      },
    });
    initialDone = true;

    const makeSteering = () => {
      const forHost = () => null;
      return { controller: { forHost }, forHost };
    };
    const probe = { status: () => binding };
    const rpcManager = { kind: "main-process-rpc" };
    const legacyManager = { kind: "native" };
    const rpcRouting = (connected: boolean) => ({
      forComposer: () => (connected ? { hostId: "local", manager: rpcManager } : null),
      forHost: () => (connected ? { hostId: "local", manager: rpcManager } : null),
      knownHostIds: () => ["local"],
    });
    const legacyRouting = (connected: boolean) => ({
      forComposer: () => (connected ? { hostId: "local", manager: legacyManager } : null),
      forHost: () => (connected ? { hostId: "local", manager: legacyManager } : null),
      knownHostIds: () => ["local"],
    });
    const catalog = {
      complete: true,
      owner: "app",
      urls: ["app://-/assets/renderer-app-server-managers.js"],
    };
    const catalogKey = JSON.stringify([catalog.owner, catalog.urls]);

    const runCheck = async (nextWindow: Record<string, unknown>): Promise<boolean> => {
      fakeWindow = nextWindow;
      const before = installDraftPrewarmPolicy.mock.calls.length;
      await session.ensureInstalled();
      return installDraftPrewarmPolicy.mock.calls.length === before;
    };

    try {
      // 1. Modern connected with steering + nativeRpc installed -> fast-path without DOM composer discovery.
      const modernForComposer = vi.fn(() => ({ hostId: "local", manager: rpcManager }));
      const modernKnownHostIds = vi.fn(() => ["local"]);
      await expect(
        runCheck({
          __codexhostRendererBindingProbeV1: probe,
          __codexhostHostRoutingV1: {
            forComposer: modernForComposer,
            forHost: () => ({ hostId: "local", manager: rpcManager }),
            knownHostIds: modernKnownHostIds,
          },
          __codexhostRpcSteeringV1: makeSteering(),
          __codexhostNativeRpcRemoteControlV1: {},
        }),
      ).resolves.toBe(true);
      expect(modernForComposer).not.toHaveBeenCalled();
      expect(modernKnownHostIds).not.toHaveBeenCalled();

      // 2. Modern disconnected -> must NOT take fast-path.
      await expect(
        runCheck({
          __codexhostRendererBindingProbeV1: probe,
          __codexhostHostRoutingV1: rpcRouting(false),
          __codexhostRpcSteeringV1: makeSteering(),
          __codexhostNativeRpcRemoteControlV1: {},
        }),
      ).resolves.toBe(false);

      // 3. Legacy connected (non-main-process-rpc) -> fast-path.
      await expect(
        runCheck({
          __codexhostRendererBindingProbeV1: probe,
          __codexhostHostRoutingV1: legacyRouting(true),
        }),
      ).resolves.toBe(true);

      // 4. Legacy disconnected -> must NOT take fast-path.
      await expect(
        runCheck({
          __codexhostRendererBindingProbeV1: probe,
          __codexhostHostRoutingV1: legacyRouting(false),
        }),
      ).resolves.toBe(false);

      // 5. Main-process-rpc missing steering -> must NOT take fast-path.
      await expect(
        runCheck({
          __codexhostRendererBindingProbeV1: probe,
          __codexhostHostRoutingV1: rpcRouting(true),
          __codexhostNativeRpcRemoteControlV1: {},
        }),
      ).resolves.toBe(false);

      // 6. Main-process-rpc nativeRpc in backoff -> fast-path.
      await expect(
        runCheck({
          __codexhostRendererBindingProbeV1: probe,
          __codexhostHostRoutingV1: rpcRouting(true),
          __codexhostRpcSteeringV1: makeSteering(),
          __codexhostLoadedModulesV1: catalog,
          __codexhostNativeRpcDiscoveryV1: {
            key: catalogKey,
            owner: rpcManager,
            state: "unavailable",
            attempts: 1,
            nextRetryAt: Date.now() + 60_000,
          },
        }),
      ).resolves.toBe(true);

      // 7. Main-process-rpc nativeRpc retry due -> must NOT take fast-path.
      await expect(
        runCheck({
          __codexhostRendererBindingProbeV1: probe,
          __codexhostHostRoutingV1: rpcRouting(true),
          __codexhostRpcSteeringV1: makeSteering(),
          __codexhostLoadedModulesV1: catalog,
          __codexhostNativeRpcDiscoveryV1: {
            key: catalogKey,
            owner: rpcManager,
            state: "unavailable",
            attempts: 1,
            nextRetryAt: Date.now() - 1,
          },
        }),
      ).resolves.toBe(false);

      // 8. Legacy routing with a superseded steering wrapper -> must NOT take fast-path so it is released.
      await expect(
        runCheck({
          __codexhostRendererBindingProbeV1: probe,
          __codexhostHostRoutingV1: legacyRouting(true),
          __codexhostRpcSteeringV1: {
            controller: { forHost: () => null },
            forHost: () => null,
          },
        }),
      ).resolves.toBe(false);
    } finally {
      session.close();
    }
  });

  it("reconciles after top-frame navigation, context clear, or client close while ignoring subframes", async () => {
    const eventListeners = new Map<string, Set<(params: unknown) => void>>();
    const closeListeners = new Set<() => void>();
    const base = rendererClient();
    base.evaluateSpy.mockImplementation(async (expression: string) =>
      expression.includes("healthy") ? { healthy: true, binding: readyBinding() } : readyBinding(),
    );
    const client = {
      ...base,
      on: vi.fn((method: string, listener: (params: unknown) => void) => {
        const set = eventListeners.get(method) ?? new Set();
        set.add(listener);
        eventListeners.set(method, set);
        return () => {
          set.delete(listener);
        };
      }),
      onClose: vi.fn((listener: () => void) => {
        closeListeners.add(listener);
        return () => {
          closeListeners.delete(listener);
        };
      }),
    };
    const emit = (method: string, params?: unknown) => {
      for (const listener of eventListeners.get(method) ?? []) listener(params);
    };
    const installDraftPrewarmPolicy = vi.fn(async () => ({
      state: "ready" as const,
      reason: "owned-request-bridge" as const,
    }));
    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: "production renderer",
      pollIntervalMs: 1,
      timeoutMs: 100,
      operations: {
        listTargets: vi.fn(async () => [target("page-1")]),
        connect: vi.fn(async () => client),
        installDraftPrewarmPolicy,
      },
    });
    const onInvalidate = vi.fn();
    session.onInvalidate?.(onInvalidate);

    emit("Page.frameNavigated", { frame: { id: "sub-1", parentId: "main-1" } });
    expect(onInvalidate).not.toHaveBeenCalled();
    await session.ensureInstalled();
    expect(installDraftPrewarmPolicy).toHaveBeenCalledTimes(1);

    emit("Page.frameNavigated", { frame: { id: "main-1" } });
    expect(onInvalidate).toHaveBeenCalledTimes(1);
    await session.ensureInstalled();
    expect(installDraftPrewarmPolicy).toHaveBeenCalledTimes(2);

    await session.ensureInstalled();
    expect(installDraftPrewarmPolicy).toHaveBeenCalledTimes(2);

    emit("Runtime.executionContextsCleared");
    expect(onInvalidate).toHaveBeenCalledTimes(2);
    await session.ensureInstalled();
    expect(installDraftPrewarmPolicy).toHaveBeenCalledTimes(3);

    for (const listener of closeListeners) listener();
    expect(onInvalidate).toHaveBeenCalledTimes(3);
    await session.ensureInstalled();
    expect(installDraftPrewarmPolicy).toHaveBeenCalledTimes(4);

    session.close();
    expect(onInvalidate).toHaveBeenCalledTimes(3);
  });

  it("keeps the bounded Debugger enabled across steady-state checks and reconciliation", async () => {
    const eventListeners = new Map<string, Set<(params: unknown) => void>>();
    const base = rendererClient();
    base.evaluateSpy.mockImplementation(async (expression: string) =>
      expression.includes("healthy") ? { healthy: true, binding: readyBinding() } : readyBinding(),
    );
    const client = {
      ...base,
      on: vi.fn((method: string, listener: (params: unknown) => void) => {
        const set = eventListeners.get(method) ?? new Set();
        set.add(listener);
        eventListeners.set(method, set);
        return () => {
          set.delete(listener);
        };
      }),
    };
    const emit = (method: string, params?: unknown) => {
      for (const listener of eventListeners.get(method) ?? []) listener(params);
    };
    const callOrder: string[] = [];
    const origCommand = client.command;
    client.command = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "Debugger.enable" || method === "Debugger.disable") callOrder.push(method);
      return origCommand(method, params);
    });
    const installDraftPrewarmPolicy = vi.fn(async () => {
      callOrder.push("installDraftPrewarmPolicy");
      return { state: "ready" as const, reason: "owned-request-bridge" as const };
    });

    const session = await createRendererCdpControlSession({
      rendererCdpEndpoint: "http://127.0.0.1:43123",
      rendererSource: "production renderer",
      pollIntervalMs: 1,
      timeoutMs: 100,
      operations: {
        listTargets: vi.fn(async () => [target("page-1")]),
        connect: vi.fn(async () => client),
        installDraftPrewarmPolicy,
      },
    });
    try {
      expect(callOrder).toEqual(["Debugger.enable", "installDraftPrewarmPolicy"]);

      callOrder.length = 0;
      await session.ensureInstalled();
      await session.ensureInstalled();
      expect(callOrder).toEqual([]);

      emit("Runtime.executionContextsCleared");
      await session.ensureInstalled();
      expect(callOrder).toEqual(["installDraftPrewarmPolicy"]);
    } finally {
      session.close();
    }
  });
});
