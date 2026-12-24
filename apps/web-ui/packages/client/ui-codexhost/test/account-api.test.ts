import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_DELETE_METHOD,
  ACCOUNT_LOGIN_CANCEL_METHOD,
  ACCOUNT_LOGIN_START_METHOD,
  ACCOUNT_LOGOUT_METHOD,
  ACCOUNT_STATUS_METHOD,
  AccountApiError,
  SYNC_RUN_NOW_METHOD,
  SYNC_SET_CONFIG_METHOD,
  SYNC_STATUS_METHOD,
  accountApi,
  accountInitials,
  formatSyncBytes,
  formatSyncUsage,
  isAccountRpcUnsupportedError,
  normalizeAccountStatus,
  normalizeLoginStartResult,
  normalizeSyncStatus,
  providerDisplayName,
  setAccountRpcTransport,
  syncUsagePercent,
} from "../src/client/account-api.ts";

describe("account-api", () => {
  afterEach(() => {
    setAccountRpcTransport(undefined);
    vi.restoreAllMocks();
  });

  describe("normalizeAccountStatus & normalizeLoginStartResult", () => {
    it("normalizes a signed-in account status with deduplicated providers", () => {
      const status = normalizeAccountStatus({
        configured: true,
        serviceUrl: "https://account.chost.dev",
        state: "signed-in",
        user: {
          id: "usr_123",
          displayName: "Ada Lovelace",
          avatarUrl: "https://example.com/ada.png",
          email: "ada@example.com",
          tier: "free",
          providers: ["GitHub", "google", "github", "  "],
        },
        lastError: null,
      });

      expect(status).toEqual({
        supported: true,
        configured: true,
        serviceUrl: "https://account.chost.dev",
        state: "signed-in",
        user: {
          id: "usr_123",
          displayName: "Ada Lovelace",
          avatarUrl: "https://example.com/ada.png",
          email: "ada@example.com",
          tier: "free",
          providers: ["github", "google"],
        },
        pendingDeviceCode: null,
        lastError: null,
      });
    });

    it("normalizes signing-in status and epoch-second expiresAt", () => {
      const status = normalizeAccountStatus(
        {
          configured: true,
          serviceUrl: "https://account.chost.dev",
          state: "signing-in",
          pendingDeviceCode: {
            userCode: "ABCD-EFGH",
            verificationUri: "https://account.chost.dev/device",
            verificationUriComplete: "https://account.chost.dev/device?user_code=ABCD-EFGH",
            expiresAt: 1_766_600_600,
            interval: 2,
          },
        },
        1_766_600_000_000,
      );

      expect(status.state).toBe("signing-in");
      expect(status.user).toBeNull();
      expect(status.pendingDeviceCode).toEqual({
        userCode: "ABCD-EFGH",
        verificationUri: "https://account.chost.dev/device",
        verificationUriComplete: "https://account.chost.dev/device?user_code=ABCD-EFGH",
        expiresAt: 1_766_600_600_000,
        intervalSec: 2,
      });
    });

    it("supports loginStart responses using expiresIn or nested pendingDeviceCode", () => {
      const now = 1_766_600_000_000;
      const direct = normalizeLoginStartResult(
        {
          userCode: "WXYZ-1234",
          verificationUri: "https://account.chost.dev/device",
          verificationUriComplete: "https://account.chost.dev/device?user_code=WXYZ-1234",
          expiresIn: 600,
        },
        now,
      );
      expect(direct.expiresAt).toBe(now + 600_000);
      expect(direct.userCode).toBe("WXYZ-1234");

      const nested = normalizeLoginStartResult(
        {
          pendingDeviceCode: {
            userCode: "NEST-5678",
            verificationUri: "https://account.chost.dev/device",
            expiresAt: "2026-12-25T00:10:00.000Z",
          },
        },
        now,
      );
      expect(nested.userCode).toBe("NEST-5678");
      expect(nested.verificationUriComplete).toBe("https://account.chost.dev/device");
      expect(nested.expiresAt).toBe(Date.parse("2026-12-25T00:10:00.000Z"));
    });

    it("throws on invalid loginStart payload missing required fields", () => {
      expect(() => normalizeLoginStartResult({})).toThrow(AccountApiError);
    });
  });

  describe("normalizeSyncStatus", () => {
    it("applies safe defaults and normalizes valid usage and timestamps", () => {
      const defaults = normalizeSyncStatus({});
      expect(defaults).toEqual({
        supported: true,
        enabled: false,
        backend: "official",
        domains: { roles: true, preferences: true, skills: false },
        syncing: false,
        lastSyncedAt: null,
        lastError: null,
        usage: null,
      });

      const populated = normalizeSyncStatus({
        enabled: true,
        backend: "official",
        domains: { roles: true, preferences: false, skills: true },
        syncing: false,
        lastSyncedAt: 1_766_600_000,
        lastError: null,
        usage: { usedBytes: 419_430, quotaBytes: 20 * 1024 * 1024 },
      });
      expect(populated).toEqual({
        supported: true,
        enabled: true,
        backend: "official",
        domains: { roles: true, preferences: false, skills: true },
        syncing: false,
        lastSyncedAt: 1_766_600_000_000,
        lastError: null,
        usage: { usedBytes: 419_430, quotaBytes: 20 * 1024 * 1024 },
      });
    });

    it("drops invalid or zero-quota usage entries", () => {
      expect(normalizeSyncStatus({ usage: { usedBytes: 100, quotaBytes: 0 } }).usage).toBeNull();
      expect(normalizeSyncStatus({ usage: { usedBytes: -5, quotaBytes: 100 } }).usage).toBeNull();
    });
  });

  describe("graceful degradation for older servers", () => {
    it.each([
      new AccountApiError(
        "codexhost: no handler for codexhost/account/status",
        "gateway/not-found",
      ),
      new AccountApiError("Method not found", "method_not_found", undefined, -32601),
      new AccountApiError("Not found", "http", 404),
      new AccountApiError("Not implemented", "http", 501),
      { code: "host/method-unavailable", message: "unavailable" },
      { code: -32601, message: "JSON-RPC method not found" },
    ])("identifies unsupported RPC errors: %o", (error) => {
      expect(isAccountRpcUnsupportedError(error)).toBe(true);
    });

    it("does not misclassify ordinary server or network failures as unsupported", () => {
      expect(
        isAccountRpcUnsupportedError(
          new AccountApiError("Network timeout", "gateway/internal", 500),
        ),
      ).toBe(false);
      expect(isAccountRpcUnsupportedError(new Error("Failed to fetch"))).toBe(false);
    });

    it("degrades accountApi.status and accountApi.syncStatus without throwing on method-not-found", async () => {
      setAccountRpcTransport(async (method) => {
        throw new AccountApiError(`codexhost: no handler for ${method}`, "gateway/not-found");
      });

      const acc = await accountApi.status();
      expect(acc.supported).toBe(false);
      expect(acc.state).toBe("signed-out");
      expect(acc.user).toBeNull();

      const sync = await accountApi.syncStatus();
      expect(sync.supported).toBe(false);
      expect(sync.enabled).toBe(false);
      expect(sync.domains).toEqual({ roles: true, preferences: true, skills: false });

      await expect(accountApi.loginCancel()).resolves.toBeUndefined();
      await expect(accountApi.logout()).resolves.toBeUndefined();
    });

    it("propagates non-unsupported errors from status calls", async () => {
      setAccountRpcTransport(async () => {
        throw new AccountApiError("Internal error", "gateway/internal", 500);
      });
      await expect(accountApi.status()).rejects.toThrow("Internal error");
      await expect(accountApi.syncStatus()).rejects.toThrow("Internal error");
    });

    it("dispatches all 8 RPC method names with expected payloads", async () => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      setAccountRpcTransport(
        async <T>(method: string, args: Record<string, unknown>): Promise<T> => {
          calls.push({ method, args });
          if (method === ACCOUNT_LOGIN_START_METHOD) {
            return {
              userCode: "CODE-1234",
              verificationUri: "https://account.chost.dev/device",
              verificationUriComplete: "https://account.chost.dev/device?user_code=CODE-1234",
              expiresAt: 1_766_600_600_000,
            } as T;
          }
          return {} as T;
        },
      );

      await accountApi.status();
      await accountApi.loginStart();
      await accountApi.loginCancel();
      await accountApi.logout();
      await accountApi.deleteAccount();
      await accountApi.syncStatus();
      await accountApi.syncSetConfig({ enabled: true, domains: { skills: true } });
      await accountApi.syncRunNow();

      expect(calls).toEqual([
        { method: ACCOUNT_STATUS_METHOD, args: {} },
        { method: ACCOUNT_LOGIN_START_METHOD, args: {} },
        { method: ACCOUNT_LOGIN_CANCEL_METHOD, args: {} },
        { method: ACCOUNT_LOGOUT_METHOD, args: {} },
        { method: ACCOUNT_DELETE_METHOD, args: {} },
        { method: SYNC_STATUS_METHOD, args: {} },
        { method: SYNC_SET_CONFIG_METHOD, args: { enabled: true, domains: { skills: true } } },
        { method: SYNC_RUN_NOW_METHOD, args: {} },
      ]);
    });
  });

  describe("formatting helpers", () => {
    it("formats sync storage byte counts and usage pairs cleanly", () => {
      expect(formatSyncBytes(0)).toBe("0 B");
      expect(formatSyncBytes(-12)).toBe("0 B");
      expect(formatSyncBytes(512)).toBe("512 B");
      expect(formatSyncBytes(1536)).toBe("1.5 KB");
      expect(formatSyncBytes(419_430)).toBe("0.4 MB");
      expect(formatSyncBytes(20 * 1024 * 1024)).toBe("20 MB");
      expect(formatSyncBytes(1.5 * 1024 * 1024 * 1024)).toBe("1.5 GB");

      expect(formatSyncUsage({ usedBytes: 419_430, quotaBytes: 20 * 1024 * 1024 })).toBe(
        "0.4 MB / 20 MB",
      );
      expect(syncUsagePercent({ usedBytes: 419_430, quotaBytes: 20 * 1024 * 1024 })).toBe(2);
      expect(syncUsagePercent({ usedBytes: 25 * 1024 * 1024, quotaBytes: 20 * 1024 * 1024 })).toBe(
        100,
      );
    });

    it("computes avatar initials and provider labels", () => {
      expect(accountInitials("Ada Lovelace")).toBe("AL");
      expect(accountInitials("zhangsan")).toBe("ZH");
      expect(accountInitials("张崇文")).toBe("张");
      expect(accountInitials("", "alice@example.com")).toBe("AL");
      expect(accountInitials("")).toBe("U");

      expect(providerDisplayName("github")).toBe("GitHub");
      expect(providerDisplayName("apple")).toBe("Apple");
      expect(providerDisplayName("google")).toBe("Google");
      expect(providerDisplayName("custom")).toBe("Custom");
    });
  });
});
