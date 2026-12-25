import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_DELETE_METHOD,
  ACCOUNT_DEVICES_LIST_METHOD,
  ACCOUNT_DEVICE_REVOKE_METHOD,
  ACCOUNT_DEVICE_PAIR_APPROVE_METHOD,
  ACCOUNT_DEVICE_PAIR_CANCEL_METHOD,
  ACCOUNT_DEVICE_PAIR_CHANGED_EVENT,
  ACCOUNT_DEVICE_PAIR_REJECT_METHOD,
  ACCOUNT_DEVICE_PAIR_START_METHOD,
  ACCOUNT_DEVICE_PAIR_STATUS_METHOD,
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
  applySyncedBrowserPreferences,
  collectLocalBrowserPreferences,
  dispatchDevicePairChangedEvent,
  formatSyncBytes,
  formatSyncUsage,
  isAccountRpcUnsupportedError,
  normalizeAccountDevicesList,
  normalizeAccountStatus,
  normalizeDevicePairStatus,
  normalizeLoginStartResult,
  normalizeSyncStatus,
  providerDisplayName,
  setAccountRpcTransport,
  subscribeDevicePairChangedEvent,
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

  describe("same-account devices & pairing", () => {
    it("normalizes devices list and respects explicit supported: false", () => {
      const unsupported = normalizeAccountDevicesList({
        supported: false,
        selfDeviceId: "dev_self",
        devices: [{ deviceId: "dev_1", name: "MacBook" }],
      });
      expect(unsupported).toEqual({
        supported: false,
        selfDeviceId: "dev_self",
        devices: [],
      });

      const list = normalizeAccountDevicesList({
        supported: true,
        selfDeviceId: "dev_self",
        devices: [
          {
            deviceId: "dev_self",
            name: "Work Mac",
            platform: "darwin",
            appVersion: "0.9.0",
            online: true,
            shareable: true,
            reachability: "global",
            shareFingerprint: "fp_self_123",
            lastSeenAt: 1_766_600_000,
            paired: false,
            isSelf: true,
          },
          {
            deviceId: "dev_other",
            name: "Home Linux",
            platform: "linux",
            online: true,
            shareable: false,
            reachability: "lan",
            shareFingerprint: null,
            lastSeenAt: 1_766_600_120_000,
            paired: true,
            pairedPeerId: "peer_home",
            isSelf: false,
          },
          {
            deviceId: "dev_offline",
            name: "Travel Laptop",
            platform: "win32",
            online: false,
            shareable: true,
            reachability: "invalid-value",
            lastSeenAt: 1_766_500_000_000,
            paired: false,
            isSelf: false,
          },
          { name: "Missing ID" },
        ],
      });

      expect(list).toEqual({
        supported: true,
        selfDeviceId: "dev_self",
        devices: [
          {
            deviceId: "dev_self",
            name: "Work Mac",
            platform: "darwin",
            appVersion: "0.9.0",
            online: true,
            shareable: true,
            reachability: "global",
            shareFingerprint: "fp_self_123",
            lastSeenAt: 1_766_600_000_000,
            paired: false,
            isSelf: true,
          },
          {
            deviceId: "dev_other",
            name: "Home Linux",
            platform: "linux",
            online: true,
            shareable: false,
            reachability: "lan",
            shareFingerprint: null,
            lastSeenAt: 1_766_600_120_000,
            paired: true,
            pairedPeerId: "peer_home",
            isSelf: false,
          },
          {
            deviceId: "dev_offline",
            name: "Travel Laptop",
            platform: "win32",
            online: false,
            shareable: true,
            lastSeenAt: 1_766_500_000_000,
            paired: false,
            isSelf: false,
          },
        ],
      });
    });

    it("normalizes outgoing and incoming device pairing payloads", () => {
      const pairStatus = normalizeDevicePairStatus({
        outgoing: {
          requestId: "req_out",
          targetDeviceId: "dev_b",
          targetName: "Studio Mac",
          targetPlatform: "darwin",
          status: "verifying",
          sasCode: "482-917",
          bidirectional: true,
          expiresAt: 1_766_600_180,
        },
        incoming: [
          {
            requestId: "req_in",
            fromDeviceId: "dev_c",
            fromName: "Windows Desktop",
            fromPlatform: "win32",
            status: "verifying",
            sasCode: "193847",
            expiresAt: 1_766_600_180_000,
          },
        ],
      });

      expect(pairStatus).toEqual({
        outgoing: {
          requestId: "req_out",
          targetDeviceId: "dev_b",
          targetName: "Studio Mac",
          targetPlatform: "darwin",
          status: "verifying",
          sasCode: "482-917",
          bidirectional: true,
          expiresAt: 1_766_600_180_000,
        },
        incoming: [
          {
            requestId: "req_in",
            fromDeviceId: "dev_c",
            fromName: "Windows Desktop",
            fromPlatform: "win32",
            status: "verifying",
            sasCode: "193847",
            expiresAt: 1_766_600_180_000,
          },
        ],
      });
    });

    it("degrades listDevices, devicePairStatus, devicePairCancel, and devicePairReject on older servers", async () => {
      for (const error of [
        new AccountApiError("No handler", "gateway/not-found"),
        new AccountApiError("Method not found", "method_not_found", undefined, -32601),
        new AccountApiError("Not found", "http", 404),
        new AccountApiError("Not implemented", "http", 501),
      ]) {
        setAccountRpcTransport(async () => {
          throw error;
        });

        await expect(accountApi.listDevices()).resolves.toEqual({
          supported: false,
          selfDeviceId: "",
          devices: [],
        });
        await expect(accountApi.devicePairStatus()).resolves.toEqual({
          outgoing: null,
          incoming: [],
        });
        await expect(accountApi.devicePairCancel("req_1")).resolves.toEqual({ ok: true });
        await expect(accountApi.devicePairReject("req_1")).resolves.toEqual({ ok: true });
      }
    });

    it("dispatches all 6 device discovery & pairing RPC methods with expected payloads", async () => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      setAccountRpcTransport(
        async <T>(method: string, args: Record<string, unknown>): Promise<T> => {
          calls.push({ method, args });
          if (method === ACCOUNT_DEVICES_LIST_METHOD) {
            return { supported: true, selfDeviceId: "dev_self", devices: [] } as T;
          }
          if (method === ACCOUNT_DEVICE_PAIR_STATUS_METHOD) {
            return { outgoing: null, incoming: [] } as T;
          }
          if (method === ACCOUNT_DEVICE_PAIR_START_METHOD) {
            return {
              requestId: "req_start",
              targetDeviceId: "dev_target",
              targetName: "Target Mac",
              targetPlatform: "darwin",
              status: "pending",
              sasCode: null,
              expiresAt: 1_766_600_180_000,
            } as T;
          }
          if (method === ACCOUNT_DEVICE_PAIR_APPROVE_METHOD) {
            return { ok: true, status: "completed", bidirectional: true } as T;
          }
          return { ok: true } as T;
        },
      );

      const list = await accountApi.listDevices();
      expect(list).toEqual({ supported: true, selfDeviceId: "dev_self", devices: [] });

      const pairStatus = await accountApi.devicePairStatus();
      expect(pairStatus).toEqual({ outgoing: null, incoming: [] });

      const started = await accountApi.devicePairStart("dev_target");
      expect(started.requestId).toBe("req_start");
      expect(started.status).toBe("pending");

      await expect(accountApi.devicePairCancel("req_start")).resolves.toEqual({ ok: true });

      const approved = await accountApi.devicePairApprove("req_in");
      expect(approved).toEqual({ ok: true, status: "completed", bidirectional: true });

      await expect(accountApi.devicePairReject("req_in")).resolves.toEqual({ ok: true });

      expect(calls).toEqual([
        { method: ACCOUNT_DEVICES_LIST_METHOD, args: {} },
        { method: ACCOUNT_DEVICE_PAIR_STATUS_METHOD, args: {} },
        { method: ACCOUNT_DEVICE_PAIR_START_METHOD, args: { targetDeviceId: "dev_target" } },
        { method: ACCOUNT_DEVICE_PAIR_CANCEL_METHOD, args: { requestId: "req_start" } },
        { method: ACCOUNT_DEVICE_PAIR_APPROVE_METHOD, args: { requestId: "req_in" } },
        { method: ACCOUNT_DEVICE_PAIR_REJECT_METHOD, args: { requestId: "req_in" } },
      ]);
      expect(ACCOUNT_DEVICE_PAIR_CHANGED_EVENT).toBe("codexhost/account/device-pair-changed");
    });

    it("dispatches deviceRevoke RPC and raises a clear unsupported error on older servers", async () => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      setAccountRpcTransport(
        async <T>(method: string, args: Record<string, unknown>): Promise<T> => {
          calls.push({ method, args });
          return { ok: true } as T;
        },
      );

      await expect(accountApi.deviceRevoke("dev_remote")).resolves.toEqual({ ok: true });
      expect(calls).toEqual([
        { method: ACCOUNT_DEVICE_REVOKE_METHOD, args: { deviceId: "dev_remote" } },
      ]);

      setAccountRpcTransport(async () => {
        throw new AccountApiError("codexhost: no handler", "gateway/not-found", 404);
      });
      await expect(accountApi.deviceRevoke("dev_remote")).rejects.toMatchObject({
        name: "AccountApiError",
        code: "account/unsupported",
        httpStatus: 404,
      });

      setAccountRpcTransport(async () => {
        throw new AccountApiError("Internal error", "gateway/internal", 500);
      });
      await expect(accountApi.deviceRevoke("dev_remote")).rejects.toThrow("Internal error");
    });

    it("bridges device-pair-changed updates through browser CustomEvent listeners", () => {
      const target = new EventTarget();
      const origWindow = globalThis.window;
      vi.stubGlobal("window", target);
      try {
        const received: unknown[] = [];
        const unsubscribe = subscribeDevicePairChangedEvent((status) => {
          received.push(status);
        });
        const payload = normalizeDevicePairStatus({
          outgoing: null,
          incoming: [
            {
              requestId: "req_evt",
              fromDeviceId: "dev_from",
              fromName: "From Mac",
              fromPlatform: "darwin",
              status: "verifying",
              sasCode: "654321",
              expiresAt: 1_766_600_180_000,
            },
          ],
        });
        dispatchDevicePairChangedEvent(payload);
        unsubscribe();
        dispatchDevicePairChangedEvent({ outgoing: null, incoming: [] });
        expect(received).toEqual([payload]);
      } finally {
        vi.stubGlobal("window", origWindow);
      }
    });

    it("uploads only changed browserPreferences namespaces and skips writeback when revision changed concurrently", async () => {
      const backing = new Map<string, string>();
      const fakeStorage: Storage = {
        get length() {
          return backing.size;
        },
        clear() {
          backing.clear();
        },
        getItem(key) {
          return backing.get(key) ?? null;
        },
        key(index) {
          return [...backing.keys()][index] ?? null;
        },
        removeItem(key) {
          backing.delete(key);
        },
        setItem(key, value) {
          backing.set(key, value);
        },
      };
      vi.stubGlobal("localStorage", fakeStorage);
      try {
        // Default revision=0 values must NOT be uploaded on first sync.
        fakeStorage.setItem(
          "codexhost.web.preferences.v1:ui-theme",
          JSON.stringify({ user: { preference: "light" }, revision: 0 }),
        );
        expect(collectLocalBrowserPreferences(true)).toEqual({});

        const calls: Array<Record<string, unknown>> = [];
        setAccountRpcTransport(async <T>(_method: string, args: Record<string, unknown>) => {
          calls.push(args);
          return {
            enabled: true,
            backend: "official",
            domains: { roles: true, preferences: true, skills: false },
            syncing: false,
            appliedBrowserPreferences: {
              "ui-theme": { preference: "dark" },
              locale: { preference: "en" },
            },
          } as T;
        });

        await accountApi.syncRunNow();
        expect(calls[0]).toEqual({});
        // Cloud preferences written back and snapshot recorded.
        expect(JSON.parse(fakeStorage.getItem("codexhost.web.preferences.v1:ui-theme")!)).toEqual({
          user: { preference: "dark" },
          revision: 1,
        });

        // Second sync with no local edits uploads nothing.
        await accountApi.syncRunNow();
        expect(calls[1]).toEqual({});

        // Edit only locale -> only locale is uploaded.
        fakeStorage.setItem(
          "codexhost.web.preferences.v1:locale",
          JSON.stringify({ user: { preference: "zh-CN" }, revision: 2 }),
        );
        expect(collectLocalBrowserPreferences(true)).toEqual({
          locale: { preference: "zh-CN" },
        });

        // Concurrent edit increments revision while sync is in flight -> apply must skip overwriting ui-theme.
        setAccountRpcTransport(async <T>() => {
          fakeStorage.setItem(
            "codexhost.web.preferences.v1:ui-theme",
            JSON.stringify({ user: { preference: "system" }, revision: 5 }),
          );
          return {
            enabled: true,
            backend: "official",
            domains: { roles: true, preferences: true, skills: false },
            syncing: false,
            appliedBrowserPreferences: {
              "ui-theme": { preference: "dark" },
            },
          } as T;
        });
        await accountApi.syncRunNow();
        expect(JSON.parse(fakeStorage.getItem("codexhost.web.preferences.v1:ui-theme")!)).toEqual({
          user: { preference: "system" },
          revision: 5,
        });

        // Direct guard check: mismatched expected revision skips overwrite.
        const applied = applySyncedBrowserPreferences(
          { "ui-theme": { preference: "light" } },
          { "ui-theme": 4 },
        );
        expect(applied).toBe(false);
        expect(JSON.parse(fakeStorage.getItem("codexhost.web.preferences.v1:ui-theme")!)).toEqual({
          user: { preference: "system" },
          revision: 5,
        });
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});
