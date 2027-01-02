import { afterEach, describe, expect, it, vi } from "vitest";
import type { IntegrationInfo, OpenCodeClient } from "@opencode/client";
import { harnessIdSchema } from "@codexhost/shared-contracts";
import { detectOpenCode } from "../src/version.js";
import { OpenCodeAdapter } from "../src/versioned-adapter.js";
import { createOpenCodeV2Auth, type V2AuthConnection } from "../src/v2/auth.js";

vi.mock("../src/version.js", () => ({ detectOpenCode: vi.fn() }));

const harnessId = harnessIdSchema.parse("opencode");

function makePluginList(statuses: Record<string, "active" | "pending" | "failed"> = {}) {
  return {
    data: [
      { id: "opencode.config.provider", state: { status: statuses.provider ?? "active" } },
      { id: "opencode.config.agent", state: { status: statuses.agent ?? "active" } },
      { id: "opencode.config.policy", state: { status: statuses.policy ?? "active" } },
    ],
  };
}

function makeMockSdk(initialIntegrations: IntegrationInfo[]) {
  const integrations = structuredClone(initialIntegrations);
  let pluginCalls = 0;
  let oauthStatus: "pending" | "complete" | "failed" | "expired" = "pending";
  const createdConnections: Array<{ close: ReturnType<typeof vi.fn>; id: number }> = [];

  const client = {
    plugin: {
      list: vi.fn(async () => {
        pluginCalls += 1;
        if (pluginCalls === 1) {
          return makePluginList({ policy: "pending" });
        }
        return makePluginList();
      }),
    },
    integration: {
      list: vi.fn(async () => ({
        location: { directory: "/workspace" },
        data: structuredClone(integrations),
      })),
      connect: {
        key: vi.fn(
          async (input: {
            integrationID: string;
            key: string;
            label?: string;
            answer?: Record<string, unknown>;
          }) => {
            const target = integrations.find((item) => item.id === input.integrationID);
            if (!target) throw new Error(`Unknown integration ${input.integrationID}`);
            target.connections.push({
              type: "credential",
              id: `cred-${input.integrationID}-${target.connections.length + 1}`,
              label: input.label ?? `${target.name} key`,
              method: "key",
            });
          },
        ),
      },
      oauth: {
        connect: vi.fn(
          async (input: { integrationID: string; methodID: string; label?: string }) => ({
            location: { directory: "/workspace" },
            data: {
              attemptID: `attempt-${input.integrationID}-1`,
              url: `https://auth.example.com/oauth/${input.integrationID}`,
              instructions:
                input.methodID === "code-flow"
                  ? "Paste the authorization code returned by your browser."
                  : "Open the URL and enter code: ABCD-EFGH",
              mode: input.methodID === "code-flow" ? ("code" as const) : ("auto" as const),
              time: { created: Date.now(), expires: Date.now() + 120_000 },
            },
          }),
        ),
        status: vi.fn(async (input: { integrationID: string; attemptID: string }) => {
          if (oauthStatus === "complete") {
            const target = integrations.find((item) => item.id === input.integrationID);
            if (
              target &&
              !target.connections.some((c) => c.type === "credential" && c.id === "cred-oauth-1")
            ) {
              target.connections.push({
                type: "credential",
                id: "cred-oauth-1",
                label: "OAuth Account",
                method: "oauth",
              });
            }
          }
          if (oauthStatus === "failed") {
            return {
              location: { directory: "/workspace" },
              data: {
                status: "failed" as const,
                message: "Access denied",
                time: { created: 1, expires: 2 },
              },
            };
          }
          return {
            location: { directory: "/workspace" },
            data: { status: oauthStatus, time: { created: 1, expires: 2 } },
          };
        }),
        complete: vi.fn(async (input: { integrationID: string; code?: string }) => {
          if (input.code !== "valid-code") {
            throw new Error("Invalid authorization code");
          }
          const target = integrations.find((item) => item.id === input.integrationID);
          target?.connections.push({
            type: "credential",
            id: "cred-code-1",
            label: "Code OAuth Account",
            method: "oauth",
          });
        }),
        cancel: vi.fn(async () => undefined),
      },
    },
    credential: {
      remove: vi.fn(async (input: { credentialID: string }) => {
        for (const integration of integrations) {
          integration.connections = integration.connections.filter(
            (conn) => !(conn.type === "credential" && conn.id === input.credentialID),
          );
        }
      }),
      activate: vi.fn(async () => undefined),
    },
  };

  const createConnection = vi.fn((): V2AuthConnection => {
    const close = vi.fn(async () => undefined);
    const entry = { close, id: createdConnections.length + 1 };
    createdConnections.push(entry);
    return {
      client: async () => client as unknown as OpenCodeClient,
      close,
    };
  });

  return {
    client,
    createConnection,
    createdConnections,
    setOAuthStatus(next: "pending" | "complete" | "failed" | "expired") {
      oauthStatus = next;
    },
  };
}

const sampleIntegrations: IntegrationInfo[] = [
  {
    id: "anthropic",
    name: "Anthropic",
    methods: [
      { id: "browser", type: "oauth", label: "Claude Pro/Max" },
      { id: "code-flow", type: "oauth", label: "Manual Code" },
      { type: "key", label: "API Key" },
    ],
    connections: [
      { type: "credential", id: "cred-anth-1", label: "Work Key", method: "key" },
      { type: "credential", id: "cred-anth-2", label: "Personal Key", method: "key" },
    ],
  },
  {
    id: "openai",
    name: "OpenAI",
    methods: [{ type: "key", label: "API Key" }],
    connections: [{ type: "env", name: "OPENAI_API_KEY" }],
  },
];

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(detectOpenCode).mockReset();
});

describe("OpenCode v2 auth capability", () => {
  it("waits for config plugins, lists coexistence accounts/methods, and handles API key + remove + activate", async () => {
    const mock = makeMockSdk(sampleIntegrations);
    const onMutated = vi.fn();
    const auth = createOpenCodeV2Auth({
      serverOptions: {},
      cwd: "/workspace",
      onMutated,
      createConnection: mock.createConnection,
    });

    const initial = await auth.handle({ harnessId, action: "status" });
    expect(mock.client.plugin.list).toHaveBeenCalledTimes(2);
    expect(initial.mode).toBe("coexistence");
    expect(initial.authenticated).toBe(true);
    expect(initial.accounts).toEqual([
      expect.objectContaining({
        id: "cred-anth-1",
        provider: "anthropic",
        authKind: "api_key",
        active: true,
        removable: true,
        switchable: true,
      }),
      expect.objectContaining({
        id: "cred-anth-2",
        provider: "anthropic",
        authKind: "api_key",
        active: false,
        removable: true,
        switchable: true,
      }),
      expect.objectContaining({
        id: "env:openai:OPENAI_API_KEY",
        provider: "openai",
        authKind: "env",
        removable: false,
        switchable: false,
      }),
    ]);
    expect(initial.methods.map((m) => m.id)).toEqual([
      "oauth:anthropic:browser",
      "oauth:anthropic:code-flow",
      "key:anthropic",
      "key:openai",
    ]);
    // Transient connection closed after status check.
    expect(mock.createdConnections[0]?.close).toHaveBeenCalledTimes(1);

    // Connect an API key
    const afterKey = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "key:openai",
      options: { label: "Team OpenAI" },
      secrets: { key: "sk-test-123" },
    });
    expect(mock.client.integration.connect.key).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationID: "openai",
        key: "sk-test-123",
        label: "Team OpenAI",
      }),
    );
    expect(afterKey.accounts.some((a) => a.label === "Team OpenAI")).toBe(true);
    expect(onMutated).toHaveBeenCalledTimes(1);

    // Activate second anthropic credential
    const afterSwitch = await auth.handle({
      harnessId,
      action: "switchAccount",
      accountId: "cred-anth-2",
    });
    expect(mock.client.credential.activate).toHaveBeenCalledWith({ credentialID: "cred-anth-2" });
    expect(afterSwitch.accounts.find((a) => a.id === "cred-anth-2")?.active).toBe(true);
    expect(afterSwitch.accounts.find((a) => a.id === "cred-anth-1")?.active).toBe(false);
    expect(onMutated).toHaveBeenCalledTimes(2);

    // Remove credential
    const afterRemove = await auth.handle({
      harnessId,
      action: "logout",
      accountId: "cred-anth-1",
    });
    expect(mock.client.credential.remove).toHaveBeenCalledWith({ credentialID: "cred-anth-1" });
    expect(afterRemove.accounts.some((a) => a.id === "cred-anth-1")).toBe(false);
    expect(onMutated).toHaveBeenCalledTimes(3);

    await auth.dispose?.();
  });

  it("keeps the same V2Connection alive across OAuth loginStart and loginStatus polls until completion", async () => {
    const mock = makeMockSdk(sampleIntegrations);
    const onMutated = vi.fn();
    const auth = createOpenCodeV2Auth({
      serverOptions: {},
      cwd: "/workspace",
      onMutated,
      createConnection: mock.createConnection,
    });

    const started = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "oauth:anthropic:browser",
      options: { label: "OAuth Account" },
    });
    expect(started.activeLogin).toMatchObject({
      loginId: "attempt-anthropic-1",
      methodId: "oauth:anthropic:browser",
      primitive: "device-code",
      state: "waiting",
      verificationUri: "https://auth.example.com/oauth/anthropic",
      userCode: "ABCD-EFGH",
    });
    expect(mock.createConnection).toHaveBeenCalledTimes(1);
    const keepAliveConn = mock.createdConnections[0]!;
    expect(keepAliveConn.close).not.toHaveBeenCalled();

    // Pending poll reuses the exact same connection without spawning a new server.
    const pending = await auth.handle({
      harnessId,
      action: "loginStatus",
      loginId: "attempt-anthropic-1",
    });
    expect(pending.activeLogin?.state).toBe("waiting");
    expect(mock.createConnection).toHaveBeenCalledTimes(1);
    expect(keepAliveConn.close).not.toHaveBeenCalled();

    // Completion fires onMutated, reports succeeded, and releases the keep-alive connection.
    mock.setOAuthStatus("complete");
    const completed = await auth.handle({
      harnessId,
      action: "loginStatus",
      loginId: "attempt-anthropic-1",
    });
    expect(completed.activeLogin?.state).toBe("succeeded");
    expect(completed.accounts.some((a) => a.id === "cred-oauth-1")).toBe(true);
    expect(onMutated).toHaveBeenCalledTimes(1);
    expect(mock.createConnection).toHaveBeenCalledTimes(1);
    expect(keepAliveConn.close).toHaveBeenCalledTimes(1);
  });

  it("preserves SDK network causes and redacts previous OAuth inputs on status", async () => {
    const mock = makeMockSdk(sampleIntegrations);
    const auth = createOpenCodeV2Auth({
      serverOptions: {},
      cwd: "/workspace",
      createConnection: mock.createConnection,
    });
    const started = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "oauth:anthropic:code-flow",
      secrets: { tenant: "sentinel-form" },
    });
    const waiting = await auth.handle({
      harnessId,
      action: "loginSubmit",
      loginId: started.activeLogin!.loginId,
      input: "sentinel-code",
    });
    expect(waiting.activeLogin?.state).toBe("waiting");
    mock.client.integration.oauth.status.mockRejectedValueOnce(
      new TypeError("fetch failed", { cause: new Error("ECONNRESET sentinel-form sentinel-code") }),
    );
    const status = await auth.handle({
      harnessId,
      action: "loginStatus",
      loginId: started.activeLogin!.loginId,
    });
    expect(status.activeLogin?.error).toMatch(/ECONNRESET.*Network Proxy/u);
    expect(status.error).toBe(status.activeLogin?.error);
    expect(JSON.stringify(status)).not.toContain("sentinel");
  });

  it("supports OAuth code submission, cancel, and dispose cleanup on kept-alive connections", async () => {
    const mock = makeMockSdk(sampleIntegrations);
    const onMutated = vi.fn();
    const auth = createOpenCodeV2Auth({
      serverOptions: {},
      cwd: "/workspace",
      onMutated,
      createConnection: mock.createConnection,
    });

    const started = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "oauth:anthropic:code-flow",
    });
    expect(started.activeLogin?.canSubmitCode).toBe(true);
    const firstConn = mock.createdConnections[0]!;

    const submitted = await auth.handle({
      harnessId,
      action: "loginSubmit",
      loginId: "attempt-anthropic-1",
      input: "valid-code",
    });
    expect(mock.client.integration.oauth.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationID: "anthropic",
        attemptID: "attempt-anthropic-1",
        code: "valid-code",
      }),
    );
    expect(submitted.activeLogin?.state).toBe("succeeded");
    expect(submitted.accounts.some((a) => a.id === "cred-code-1")).toBe(true);
    expect(firstConn.close).toHaveBeenCalledTimes(1);
    expect(onMutated).toHaveBeenCalledTimes(1);

    // Start another OAuth flow and verify dispose cancels and closes the keep-alive connection.
    await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "oauth:anthropic:browser",
    });
    const secondConn = mock.createdConnections[1]!;
    expect(secondConn.close).not.toHaveBeenCalled();

    await auth.dispose?.();
    expect(mock.client.integration.oauth.cancel).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationID: "anthropic",
        attemptID: "attempt-anthropic-1",
      }),
    );
    expect(secondConn.close).toHaveBeenCalledTimes(1);
  });

  it("returns a graceful upgrade hint when OpenCode CLI is v1 and clears cache / disposes on close", async () => {
    vi.mocked(detectOpenCode).mockResolvedValue({ major: 1, executable: "/test/opencode-v1" });
    const adapter = new OpenCodeAdapter();
    const v1Status = await adapter.auth.handle({ harnessId, action: "status" });
    expect(v1Status.mode).toBe("coexistence");
    expect(v1Status.authenticated).toBe(false);
    expect(v1Status.error).toContain("OpenCode v2");
    await adapter.close();

    // v2 routing via OpenCodeAdapter releases the kept-alive connection on close()
    const mock = makeMockSdk(sampleIntegrations);
    vi.mocked(detectOpenCode).mockResolvedValue({ major: 2, executable: "/test/opencode-v2" });
    const v2Adapter = new OpenCodeAdapter({}, {
      createV2AuthConnection: mock.createConnection,
    } as never);
    await v2Adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "oauth:anthropic:browser",
    });
    expect(mock.createdConnections[0]?.close).not.toHaveBeenCalled();
    await v2Adapter.close();
    expect(mock.createdConnections[0]?.close).toHaveBeenCalledTimes(1);
  });

  it("closes V2Connection servers without leaking on dispose() or overlapping OAuth loginStart calls", async () => {
    // 1. dispose() during client.integration.oauth.connect() closes the foreground server immediately and cancels the attempt.
    const mock1 = makeMockSdk(sampleIntegrations);
    let resolveConnect!: (value: unknown) => void;
    let markConnectEntered!: () => void;
    const connectEntered = new Promise<void>((resolve) => {
      markConnectEntered = resolve;
    });
    mock1.client.integration.oauth.connect.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveConnect = resolve;
          markConnectEntered();
        }) as never,
    );
    const auth1 = createOpenCodeV2Auth({
      serverOptions: {},
      cwd: "/workspace",
      createConnection: mock1.createConnection,
    });
    const pending1 = auth1.handle({
      harnessId,
      action: "loginStart",
      methodId: "oauth:anthropic:browser",
    });
    await connectEntered;
    expect(mock1.createdConnections).toHaveLength(1);
    const disposePromise = auth1.dispose?.();
    resolveConnect({
      location: { directory: "/workspace" },
      data: {
        attemptID: "attempt-disposed",
        url: "https://auth.example.com/oauth/anthropic",
        instructions: "Open URL",
        mode: "auto",
        time: { created: Date.now(), expires: Date.now() + 60_000 },
      },
    });
    await Promise.all([pending1, disposePromise]);
    expect(mock1.createdConnections[0]?.close).toHaveBeenCalled();

    // 2. Overlapping OAuth loginStart calls supersede the earlier one and close its connection.
    const mock2 = makeMockSdk(sampleIntegrations);
    let resolveFirstConnect!: (value: unknown) => void;
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      markFirstEntered = resolve;
    });
    let callIdx = 0;
    mock2.client.integration.oauth.connect.mockImplementation((input) => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise((resolve) => {
          resolveFirstConnect = resolve;
          markFirstEntered();
        }) as never;
      }
      return Promise.resolve({
        location: { directory: "/workspace" },
        data: {
          attemptID: `attempt-second-${input.integrationID}`,
          url: "https://auth.example.com/oauth/second",
          instructions: "Second attempt",
          mode: "auto" as const,
          time: { created: Date.now(), expires: Date.now() + 60_000 },
        },
      });
    });

    const auth2 = createOpenCodeV2Auth({
      serverOptions: {},
      cwd: "/workspace",
      createConnection: mock2.createConnection,
    });
    const firstStart = auth2.handle({
      harnessId,
      action: "loginStart",
      methodId: "oauth:anthropic:browser",
    });
    await firstEntered;
    const secondStart = await auth2.handle({
      harnessId,
      action: "loginStart",
      methodId: "oauth:anthropic:code-flow",
    });
    expect(secondStart.activeLogin?.loginId).toBe("attempt-second-anthropic");

    resolveFirstConnect({
      location: { directory: "/workspace" },
      data: {
        attemptID: "attempt-first-stale",
        url: "https://auth.example.com/oauth/first",
        instructions: "First stale attempt",
        mode: "auto",
        time: { created: Date.now(), expires: Date.now() + 60_000 },
      },
    });
    await firstStart;

    expect(mock2.createdConnections).toHaveLength(2);
    expect(mock2.createdConnections[0]?.close).toHaveBeenCalledTimes(1);
    expect(mock2.createdConnections[1]?.close).not.toHaveBeenCalled();

    await auth2.dispose?.();
    expect(mock2.createdConnections[1]?.close).toHaveBeenCalledTimes(1);
  });
});
