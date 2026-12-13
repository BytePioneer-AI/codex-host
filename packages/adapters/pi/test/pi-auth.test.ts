import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessCredentialImports } from "@codexhost/harness-adapter";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import { resolvePiAgentDir } from "../src/pi-agent-dir.js";
import {
  createPiAuthCapability,
  type PiAuthInteraction,
  type PiAuthStorageBackend,
  type PiModelRuntimeLike,
  type PiProviderDescriptor,
} from "../src/pi-auth.js";
import { PiAdapter, type PiTurnTransport } from "../src/pi-adapter.js";

const harnessId = harnessIdSchema.parse("pi");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-auth-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeFileBackend(authPath: string): PiAuthStorageBackend {
  return {
    async withLockAsync(fn) {
      let current: string | undefined;
      try {
        current = readFileSync(authPath, "utf8");
      } catch {
        current = undefined;
      }
      const outcome = await fn(current);
      if (outcome.next !== undefined) {
        writeFileSync(authPath, outcome.next, { mode: 0o600 });
      }
      return outcome.result;
    },
  };
}

const sampleProviders: PiProviderDescriptor[] = [
  {
    id: "anthropic",
    name: "Anthropic",
    auth: {
      oauth: { name: "Anthropic (Claude Pro/Max)", loginLabel: "Sign in with Claude" },
      apiKey: { name: "Anthropic API key", login: vi.fn() },
    },
  },
  {
    id: "openai-codex",
    name: "OpenAI Codex",
    auth: {
      oauth: { name: "OpenAI Codex", loginLabel: "Sign in with ChatGPT" },
    },
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    auth: {
      apiKey: { name: "DeepSeek API key" },
    },
  },
];

describe("resolvePiAgentDir", () => {
  it("trims PI_CODING_AGENT_DIR, supports USERPROFILE fallback, expands ~, and never caches", () => {
    expect(resolvePiAgentDir({ PI_CODING_AGENT_DIR: "  /custom/pi-agent  " })).toBe(
      path.resolve("/custom/pi-agent"),
    );
    expect(
      resolvePiAgentDir({
        HOME: "",
        USERPROFILE: "/Users/win-user",
        PI_CODING_AGENT_DIR: " ~/.my-pi ",
      }),
    ).toBe(path.resolve("/Users/win-user", ".my-pi"));
    expect(
      resolvePiAgentDir({
        HOME: "",
        USERPROFILE: "/Users/win-user",
      }),
    ).toBe(path.join("/Users/win-user", ".pi", "agent"));
  });
});

describe("Pi unified auth capability", () => {
  it("lists sanitized accounts without secrets and supports API key + logout (native & imported)", async () => {
    const dir = createTempDir();
    const authPath = path.join(dir, "auth.json");
    const jwtAccess = `hdr.${Buffer.from(
      JSON.stringify({ "https://api.openai.com/profile": { email: "dev@example.com" } }),
    ).toString("base64url")}.sig-secret`;

    writeFileSync(
      authPath,
      JSON.stringify({
        anthropic: { type: "api_key", key: "sk-ant-top-secret" },
        "openai-codex": {
          type: "oauth",
          access: jwtAccess,
          refresh: "ref-secret",
          expires: 9999999999,
        },
        codex2: {
          type: "oauth",
          access: "imp-access-secret",
          refresh: "imp-ref",
          expires: 9999999999,
          codexhostImportId: "owner-1",
        },
      }),
    );

    const backend = makeFileBackend(authPath);
    const login = vi.fn(
      async (providerId: string, type: "api_key" | "oauth", interaction: PiAuthInteraction) => {
        if (type === "api_key") {
          const enteredKey = await interaction.prompt({
            type: "secret",
            message: "Enter API key",
          });
          await backend.withLockAsync!(async (current) => {
            const data = JSON.parse(current ?? "{}");
            data[providerId] = { type: "api_key", key: enteredKey };
            return { result: undefined, next: JSON.stringify(data) };
          });
        }
      },
    );
    const logout = vi.fn(async (providerId: string) => {
      await backend.withLockAsync!(async (current) => {
        const data = JSON.parse(current ?? "{}");
        delete data[providerId];
        return { result: undefined, next: JSON.stringify(data) };
      });
    });
    const runtime: PiModelRuntimeLike = {
      getProviders: () => sampleProviders,
      login,
      logout,
    };
    const removeImport = vi.fn(async (name: string) => {
      await backend.withLockAsync!(async (current) => {
        const data = JSON.parse(current ?? "{}");
        delete data[name];
        return { result: undefined, next: JSON.stringify(data) };
      });
    });
    const credentialImports: HarnessCredentialImports = {
      providers: ["openai-codex", "xai"],
      list: async () => [
        {
          name: "codex2",
          source: {
            id: "s1",
            harnessId: "codex",
            provider: "openai-codex",
            label: "Imported Codex",
          },
          importedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      add: async () => undefined,
      reimport: async () => undefined,
      remove: removeImport,
    };
    const onMutated = vi.fn();

    const auth = createPiAuthCapability({
      environment: { PI_CODING_AGENT_DIR: dir },
      credentialImports,
      onMutated,
      loadRuntime: async () => ({ backend, runtime }),
    });

    const status = await auth.handle({ harnessId, action: "status" });
    expect(status.mode).toBe("coexistence");
    expect(status.authenticated).toBe(true);
    expect(status.accounts).toEqual([
      expect.objectContaining({
        id: "anthropic",
        provider: "anthropic",
        authKind: "api_key",
        removable: true,
      }),
      expect.objectContaining({
        id: "codexhost-account-codex2",
        label: "Imported Codex",
        provider: "codex2",
        authKind: "oauth",
        removable: true,
      }),
      expect.objectContaining({
        id: "openai-codex",
        email: "dev@example.com",
        provider: "openai-codex",
        authKind: "oauth",
        removable: true,
      }),
    ]);
    expect(JSON.stringify(status.accounts)).not.toContain("secret");
    expect(JSON.stringify(status)).not.toContain("sk-ant-top-secret");
    expect(JSON.stringify(status)).not.toContain("ref-secret");
    expect(JSON.stringify(status)).not.toContain("imp-access-secret");
    expect(status.methods.map((m) => m.id)).toEqual([
      "oauth:anthropic",
      "oauth:openai-codex",
      "api-key",
    ]);

    // API key via runtime.login (provider has apiKey.login)
    await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "api-key",
      options: { provider: "anthropic" },
      secrets: { apiKey: "sk-ant-updated" },
    });
    expect(login).toHaveBeenCalledWith(
      "anthropic",
      "api_key",
      expect.anything(),
      expect.anything(),
    );
    expect(JSON.parse(readFileSync(authPath, "utf8")).anthropic).toEqual({
      type: "api_key",
      key: "sk-ant-updated",
    });

    // API key via FileAuthStorageBackend.withLockAsync (provider without apiKey.login)
    const afterDeepseek = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "api-key",
      options: { provider: "deepseek" },
      secrets: { apiKey: "sk-deepseek-key" },
    });
    expect(afterDeepseek.accounts.some((a) => a.provider === "deepseek")).toBe(true);
    expect(JSON.parse(readFileSync(authPath, "utf8")).deepseek).toEqual({
      type: "api_key",
      key: "sk-deepseek-key",
    });

    // Logout native entry calls runtime.logout
    await auth.handle({ harnessId, action: "logout", accountId: "anthropic" });
    expect(logout).toHaveBeenCalledWith(
      "anthropic",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // Logout codexhost-account-* delegates to credentialImports.remove
    await auth.handle({ harnessId, action: "logout", accountId: "codexhost-account-codex2" });
    expect(removeImport).toHaveBeenCalledWith("codex2");
    expect(onMutated).toHaveBeenCalledTimes(4);
  });

  it("bridges AuthInteraction notify/prompt for OAuth login, submit, and cancel", async () => {
    const dir = createTempDir();
    const authPath = path.join(dir, "auth.json");
    writeFileSync(authPath, "{}");
    const backend = makeFileBackend(authPath);
    const onMutated = vi.fn();

    let capturedSignal: AbortSignal | undefined;
    const runtime: PiModelRuntimeLike = {
      getProviders: () => sampleProviders,
      login: vi.fn(async (providerId, _type, interaction, opts) => {
        capturedSignal = opts?.signal;
        if (providerId === "anthropic") {
          interaction.notify({
            type: "auth_url",
            url: "https://claude.ai/oauth/authorize?client_id=pi",
            instructions: "Authorize and paste the code below.",
          });
          const code = await interaction.prompt({
            type: "manual_code",
            message: "Paste the code or callback URL",
          });
          if (code !== "my-auth-code") throw new Error("Wrong code");
          await backend.withLockAsync!(async (current) => {
            const data = JSON.parse(current ?? "{}");
            data[providerId] = { type: "oauth", access: "ok", refresh: "r", expires: 9999999999 };
            return { result: undefined, next: JSON.stringify(data) };
          });
          return;
        }
        // Device code flow that stays pending until aborted
        interaction.notify({
          type: "device_code",
          verificationUri: "https://auth.openai.com/device",
          userCode: "PI-9999",
          expiresInSeconds: 300,
        });
        await new Promise<void>((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new Error("Aborted")), {
            once: true,
          });
        });
      }),
      logout: vi.fn(async () => undefined),
    };

    const auth = createPiAuthCapability({
      environment: { PI_CODING_AGENT_DIR: dir },
      onMutated,
      loadRuntime: async () => ({ backend, runtime }),
      loginReadyWaitMs: 500,
      submitSettleWaitMs: 500,
    });

    // Browser OAuth + manual_code prompt
    const started = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "oauth:anthropic",
    });
    expect(started.activeLogin).toMatchObject({
      methodId: "oauth:anthropic",
      primitive: "browser-oauth",
      state: "waiting",
      verificationUri: "https://claude.ai/oauth/authorize?client_id=pi",
      canSubmitCode: true,
      canSubmitCallback: true,
    });

    const completed = await auth.handle({
      harnessId,
      action: "loginSubmit",
      loginId: started.activeLogin!.loginId,
      input: "my-auth-code",
    });
    expect(completed.activeLogin?.state).toBe("succeeded");
    expect(completed.accounts.some((a) => a.provider === "anthropic")).toBe(true);
    expect(onMutated).toHaveBeenCalledTimes(1);

    // Device code + cancel aborts AbortController
    const deviceStarted = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "oauth:openai-codex",
    });
    expect(deviceStarted.activeLogin).toMatchObject({
      primitive: "device-code",
      verificationUri: "https://auth.openai.com/device",
      userCode: "PI-9999",
      state: "waiting",
    });
    expect(capturedSignal?.aborted).toBe(false);

    await auth.handle({
      harnessId,
      action: "loginCancel",
      loginId: deviceStarted.activeLogin!.loginId,
    });
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("returns a clear non-crashing error when Pi is not an npm installation", async () => {
    const dir = createTempDir();
    const auth = createPiAuthCapability({
      command: path.join(dir, "nonexistent-pi-binary"),
      environment: { PI_CODING_AGENT_DIR: dir },
    });
    const status = await auth.handle({ harnessId, action: "status" });
    expect(status.mode).toBe("coexistence");
    expect(status.authenticated).toBe(false);
    expect(status.accounts).toEqual([]);
    expect(status.error).toContain("npm");
  });

  it("starts a fresh inspect when refresh: true is called during an in-flight inspection", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;

    const createTransport = vi.fn((): PiTurnTransport => {
      const currentCall = ++callCount;
      return {
        state: {
          sessionId: `s-${currentCall}`,
          sessionFile: `/synthetic/pi-session-${currentCall}.jsonl`,
          provider: "openai",
          modelId: `model-${currentCall}`,
        },
        setAutonomousTurnHandler: () => undefined,
        start: async () => {
          if (currentCall === 1) await firstGate;
        },
        getAvailableModels: async () => [
          {
            provider: "openai",
            id: `model-${currentCall}`,
            reasoning: false,
          },
        ],
        getAvailableThinkingLevels: async () => null,
        getEntries: async () => ({ entries: [] }),
        getSessionUsage: async () => null,
        fork: async () => {
          throw new Error("unused");
        },
        clone: async () => {
          throw new Error("unused");
        },
        verifySessionCwd: async () => undefined,
        selectModel: async () => {
          throw new Error("unused");
        },
        selectThinkingOption: async () => {
          throw new Error("unused");
        },
        compact: async () => {
          throw new Error("unused");
        },
        runTurn: async () => {
          throw new Error("unused");
        },
        steer: async () => undefined,
        respondToInteraction: async () => undefined,
        abort: async () => undefined,
        close: async () => undefined,
      };
    });

    const cwd = createTempDir();
    const adapter = new PiAdapter({}, { createTransport });
    expect(adapter.auth).toBeDefined();

    const firstInspect = adapter.inspect({ cwd });
    const refreshedInspect = adapter.inspect({ cwd, refresh: true });

    const refreshedResult = await refreshedInspect;
    expect(refreshedResult.status).toBe("ready");
    if (refreshedResult.status === "ready") {
      expect(refreshedResult.catalog.models[0]?.label).toContain("model-2");
    }

    releaseFirst();
    await firstInspect;

    // Subsequent cached inspect should keep the refreshed model-2 result, not stale model-1.
    const cached = await adapter.inspect({ cwd });
    expect(cached.status).toBe("ready");
    if (cached.status === "ready") {
      expect(cached.catalog.models[0]?.label).toContain("model-2");
    }
    expect(createTransport).toHaveBeenCalledTimes(2);
    await adapter.close();
  });

  it("allows removing orphaned codexhostImportId entries via runtime.logout() and guards dispose() across loadRuntime()", async () => {
    const dir = createTempDir();
    const authPath = path.join(dir, "auth.json");
    writeFileSync(
      authPath,
      JSON.stringify({
        orphaned: {
          type: "oauth",
          access: "old-token",
          refresh: "old-ref",
          expires: 9999999999,
          codexhostImportId: "dropped-owner-id",
        },
      }),
    );

    const backend = makeFileBackend(authPath);
    const logout = vi.fn(async (providerId: string) => {
      await backend.withLockAsync!(async (current) => {
        const data = JSON.parse(current ?? "{}");
        delete data[providerId];
        return { result: undefined, next: JSON.stringify(data) };
      });
    });
    const login = vi.fn(async () => undefined);
    const runtime: PiModelRuntimeLike = {
      getProviders: () => sampleProviders,
      login,
      logout,
    };
    const removeImport = vi.fn(async () => {
      throw new Error("not owned");
    });
    const credentialImports: HarnessCredentialImports = {
      providers: ["openai-codex"],
      // Ownership was dropped (list() does NOT include "orphaned").
      list: async () => [],
      add: async () => undefined,
      reimport: async () => undefined,
      remove: removeImport,
    };

    const auth = createPiAuthCapability({
      environment: { PI_CODING_AGENT_DIR: dir },
      credentialImports,
      loadRuntime: async () => ({ backend, runtime }),
    });

    // Status exposes plain providerId ("orphaned"), not the owned-import prefix.
    const status = await auth.handle({ harnessId, action: "status" });
    expect(status.accounts).toEqual([
      expect.objectContaining({
        id: "orphaned",
        provider: "orphaned",
      }),
    ]);

    // Removing with a stale `codexhost-account-orphaned` ID also falls back to runtime.logout("orphaned").
    const afterLogout = await auth.handle({
      harnessId,
      action: "logout",
      accountId: "codexhost-account-orphaned",
    });
    expect(removeImport).not.toHaveBeenCalled();
    expect(logout).toHaveBeenCalledWith(
      "orphaned",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(afterLogout.accounts).toEqual([]);

    // Disposing while loadRuntime() is pending in loginStart must NOT call runtime.login().
    let resolveLoad!: (value: {
      backend: PiAuthStorageBackend;
      runtime: PiModelRuntimeLike;
    }) => void;
    const auth2 = createPiAuthCapability({
      environment: { PI_CODING_AGENT_DIR: dir },
      loadRuntime: () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    });
    const pendingLogin = auth2.handle({
      harnessId,
      action: "loginStart",
      methodId: "oauth:anthropic",
    });
    auth2.dispose?.();
    resolveLoad({ backend, runtime });
    const disposedStatus = await pendingLogin;
    expect(disposedStatus.error).toContain("closed");
    expect(login).not.toHaveBeenCalled();
  });
});
