import {
  GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
  GROUPS_RPC_METHODS,
  GROUPS_UPLOAD_ATTACHMENT_METHOD,
  HARNESS_INSTALLATION_START_METHOD,
  HARNESS_LAUNCH_SETTINGS_GET_METHOD,
  HARNESS_LAUNCH_SETTINGS_SET_METHOD,
  HOST_EXTENSIONS_RPC,
  WEB_CONNECT_DEVICES_METHOD,
  WORKSPACE_FILES_LIST_METHOD,
  WORKSPACE_FILES_READ_METHOD,
  WORKSPACE_FILES_STAT_METHOD,
  isUnsupportedWorkspaceFilesRpcError,
  harnessIdSchema,
  type HarnessAccountsChanged,
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  type HarnessInstallationParams,
  type ThreadUsageInspection,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";

import {
  CODEX_ACCOUNT_CHANGED_METHOD,
  CODEX_ACCOUNT_LIST_METHOD,
  CODEX_ACCOUNT_REFRESH_METHOD,
  HARNESS_ACCOUNT_INSPECT_METHOD,
  HARNESS_ACCOUNT_SOURCES_METHOD,
  HARNESS_ACCOUNTS_CHANGED_METHOD,
  HARNESS_INSPECT_METHOD,
  HARNESS_PLUGIN_LIST_METHOD,
  HARNESS_WEB_UI_OPEN_METHOD,
  THREAD_FORK_METHOD,
  THREAD_HANDOFF_CAPABILITIES_METHOD,
  THREAD_HANDOFF_METHOD,
  THREAD_INSPECT_METHOD,
  THREAD_MODEL_SELECT_METHOD,
  THREAD_PERMISSION_MODE_SELECT_METHOD,
  THREAD_THINKING_SELECT_METHOD,
  THREAD_OWNERSHIP_LIST_METHOD,
  THREAD_TOKEN_USAGE_UPDATED_METHOD,
  THREAD_USAGE_INSPECT_METHOD,
  THREAD_USAGE_UPDATED_METHOD,
  TURN_COMPLETED_METHOD,
  UPDATE_CHECK_METHOD,
  UPDATE_START_METHOD,
  UPDATE_STATUS_METHOD,
  createHarnessAccountsSubscriptionRelay,
  createRendererModelClient,
  createThreadUsageSubscriptionRelay,
} from "../src/renderer-model-client.js";

import { RendererSessionImportUnavailableError } from "../src/renderer-session-import-client.js";

const piHarnessId = harnessIdSchema.parse("pi");
const model = harnessModelRefSchema.parse({ id: "pi-model-v1.synthetic" });
const high = harnessThinkingOptionIdSchema.parse("high");
const permissionModeId = harnessPermissionModeIdSchema.parse("auto");
const thinkingOptions = [
  { id: harnessThinkingOptionIdSchema.parse("off"), label: "Off" },
  { id: high, label: "High" },
];
const inspection = {
  status: "ready" as const,
  catalog: {
    models: [
      {
        ref: model,
        label: "provider / model",
        supportedThinkingOptionIds: thinkingOptions.map(({ id }) => id),
      },
    ],
    defaultModel: model,
    thinkingOptions,
    defaultThinkingOptionId: high,
  },
  capabilities: {
    configuration: {
      selectModel: true,
      selectThinkingOption: true,
      selectPermissionMode: false,
      permissionModeScope: "live" as const,
    },
    history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
  },
};

describe("Renderer fixed Model request client", () => {
  it("lists Host extensions and reports a stale selection revision without treating it as a save", async () => {
    const listing = {
      revision: 7,
      configuration: { revision: 7, enabled: ["layout"] },
      diagnostics: [],
      extensions: [],
    };
    const conflict = { state: "revision-conflict", revision: 8 };
    const sendRequest = vi.fn().mockResolvedValueOnce(listing).mockResolvedValueOnce(conflict);
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client?.listHostExtensions || !client.enableHostExtension)
      throw new Error("Missing extension client");
    await expect(client.listHostExtensions()).resolves.toEqual(listing);
    await expect(client.enableHostExtension({ id: "badge", expectedRevision: 7 })).resolves.toEqual(
      conflict,
    );
    expect(sendRequest.mock.calls).toEqual([
      [HOST_EXTENSIONS_RPC.list, { includeOperations: true }],
      [HOST_EXTENSIONS_RPC.enable, { id: "badge", expectedRevision: 7 }],
    ]);
  });

  it("falls back to legacy v0.34.0 params on -32602 for listHostExtensions and updateHostExtension", async () => {
    const listing = {
      revision: 1,
      configuration: { revision: 1, enabled: [] },
      diagnostics: [],
      extensions: [],
    };
    const updated = {
      id: "badge",
      activationId: "00000000-0000-4000-8000-000000000000",
      digest: "b".repeat(64),
      installedAt: "2026-12-04T00:00:00.000Z",
      replaced: true,
      manifest: {
        manifestVersion: 2,
        id: "badge",
        name: { en: "Badge", "zh-CN": "徽标" },
        description: { en: "Badge", "zh-CN": "徽标" },
        version: "2.0.0",
        desktop: { apiVersion: 1, script: "desktop.js" },
      },
    };
    const invalidParams = Object.assign(new Error("Invalid Host extension parameters"), {
      code: -32602,
    });
    const sendRequest = vi
      .fn()
      .mockRejectedValueOnce(invalidParams)
      .mockResolvedValueOnce(listing)
      .mockRejectedValueOnce(invalidParams)
      .mockResolvedValueOnce(updated);
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client?.listHostExtensions || !client.updateHostExtension)
      throw new Error("Missing extension client");

    await expect(client.listHostExtensions()).resolves.toEqual(listing);
    await expect(
      client.updateHostExtension({
        id: "badge",
        expectedDigest: "a".repeat(64),
        expectedVersion: "2.0.0",
      }),
    ).resolves.toEqual(updated);
    expect(sendRequest.mock.calls).toEqual([
      [HOST_EXTENSIONS_RPC.list, { includeOperations: true }],
      [HOST_EXTENSIONS_RPC.list, {}],
      [
        HOST_EXTENSIONS_RPC.update,
        { id: "badge", expectedDigest: "a".repeat(64), expectedVersion: "2.0.0" },
      ],
      [HOST_EXTENSIONS_RPC.update, { id: "badge", expectedDigest: "a".repeat(64) }],
    ]);
  });

  it("validates Host extension catalog, install, and uninstall requests and responses", async () => {
    const id = "sidebar-thread-tree";
    const catalog = {
      schemaVersion: 2,
      generatedAt: "2026-01-01T00:00:00.000Z",
      catalogUrl: "https://example.com/catalog.v2.json",
      fetchedAt: "2026-01-01T00:00:00.000Z",
      cached: false,
      extensions: [],
    };
    const text = { en: "Thread tree", "zh-CN": "委派树" };
    const installResult = {
      id,
      manifest: {
        manifestVersion: 2,
        id,
        name: text,
        description: text,
        version: "0.2.0",
        desktop: { apiVersion: 1, script: "desktop.js" },
      },
      activationId: "00000000-0000-4000-8000-000000000000",
      digest: "a".repeat(64),
      installedAt: "2026-01-01T00:00:00.000Z",
      replaced: false,
    };
    const uninstallResult = { id, removed: true };
    const likeResult = { id, likes: 7, myLikes: 1, maxLikes: 5 };
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce(catalog)
      .mockResolvedValueOnce(installResult)
      .mockResolvedValueOnce(uninstallResult)
      .mockResolvedValueOnce(likeResult)
      .mockResolvedValueOnce(likeResult);
    const client = createRendererModelClient([{ sendRequest }]);
    if (
      !client?.listHostExtensionCatalog ||
      !client.installHostExtension ||
      !client.uninstallHostExtension ||
      !client.likeHostExtension
    ) {
      throw new Error("Missing marketplace extension client methods");
    }
    await expect(client.listHostExtensionCatalog({ forceRefresh: true })).resolves.toEqual(catalog);
    const install = { source: { type: "catalog" as const, id } };
    await expect(client.installHostExtension(install)).resolves.toEqual(installResult);
    await expect(client.uninstallHostExtension({ id })).resolves.toEqual(uninstallResult);
    await expect(client.likeHostExtension({ id })).resolves.toEqual(likeResult);
    await expect(client.likeHostExtension(id)).resolves.toEqual(likeResult);
    await expect(client.likeHostExtension("Invalid_ID")).rejects.toThrow();
    expect(sendRequest.mock.calls).toEqual([
      [HOST_EXTENSIONS_RPC.catalog, { forceRefresh: true }],
      [HOST_EXTENSIONS_RPC.install, install],
      [HOST_EXTENSIONS_RPC.uninstall, { id }],
      [HOST_EXTENSIONS_RPC.like, { id }],
      [HOST_EXTENSIONS_RPC.like, { id }],
    ]);
  });

  it.each(["check", "update", "install"] as const)(
    "routes Harness installation %s through the fixed Host method",
    async (action) => {
      const params = { harnessId: piHarnessId, action };
      const result = {
        currentVersion: "1.0.0",
        latestVersion: "1.1.0",
        updateAvailable: true,
        canUpdate: true,
      };
      const task = { taskId: "00000000-0000-4000-8000-000000000001", status: "succeeded", result };
      const sendRequest = vi.fn().mockResolvedValue(task);
      const client = createRendererModelClient([{ sendRequest }]);
      if (!client?.installation) throw new Error("Missing installation client");
      await expect(client.installation(params)).resolves.toEqual(result);
      expect(sendRequest).toHaveBeenCalledExactlyOnceWith(
        HARNESS_INSTALLATION_START_METHOD,
        params,
        {
          priority: "background",
          timeoutMs: 15_000,
        },
      );
      sendRequest.mockResolvedValueOnce({ ...task, result: { ...result, currentVersion: 42 } });
      await expect(client.installation(params)).rejects.toThrow();
      sendRequest.mockResolvedValueOnce({
        ...task,
        result: { ...result, command: "private-command" },
      });
      await expect(client.installation(params)).rejects.toThrow();
    },
  );

  it.each([
    { harnessId: "pi", action: "uninstall" },
    { harnessId: "", action: "check" },
    { harnessId: "pi", action: "update", command: "evil" },
  ])("rejects invalid Harness installation params before sending: %j", async (params) => {
    const sendRequest = vi.fn();
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client?.installation) throw new Error("Missing installation client");
    await expect(client.installation(params as HarnessInstallationParams)).rejects.toThrow();
    expect(sendRequest).not.toHaveBeenCalled();
  });

  it("asks an outdated remote for its runtime status again after it was updated", async () => {
    const status = {
      runningVersion: "0.12.0",
      installedVersion: "0.12.0",
      restartRequired: false,
      remote: true,
      updateSupported: true,
      update: { phase: "idle", targetVersion: null, error: null },
    };
    const sendRequest = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("Method not found"), { code: -32601 }))
      .mockResolvedValueOnce(status);
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client?.runtimeStatus) throw new Error("Missing runtime status client");
    await expect(client.runtimeStatus()).rejects.toMatchObject({ code: -32601 });
    await expect(client.runtimeStatus()).resolves.toEqual(status);
    expect(sendRequest).toHaveBeenCalledTimes(2);
  });

  it("validates launch setting requests and responses on the selected request client", async () => {
    const harnessId = harnessIdSchema.parse("workbuddy");
    const result = { path: "D:\\Apps\\WorkBuddy", restartRequired: true };
    const sendRequest = vi.fn().mockResolvedValue(result);
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Expected a model client");
    expect(await client.getHarnessLaunchSettings?.({ harnessId })).toEqual(result);
    expect(sendRequest).toHaveBeenLastCalledWith(HARNESS_LAUNCH_SETTINGS_GET_METHOD, { harnessId });
    expect(await client.setHarnessLaunchSettings?.({ harnessId, path: result.path })).toEqual(
      result,
    );
    expect(sendRequest).toHaveBeenLastCalledWith(HARNESS_LAUNCH_SETTINGS_SET_METHOD, {
      harnessId,
      path: result.path,
    });
    await client.setHarnessLaunchSettings?.({ harnessId, path: null });
    expect(sendRequest).toHaveBeenLastCalledWith(HARNESS_LAUNCH_SETTINGS_SET_METHOD, {
      harnessId,
      path: null,
    });
    await expect(
      client.setHarnessLaunchSettings?.({ harnessId, path: "bad\npath" }),
    ).rejects.toThrow();
    sendRequest.mockResolvedValueOnce({ path: 42 });
    await expect(client.getHarnessLaunchSettings?.({ harnessId })).rejects.toThrow();
  });
  it("reads draft quota for the selected Account without activating it", async () => {
    const result = {
      accountId: "account-b",
      usage: { planFiveHourUsedPercent: 83 },
      accountCredits: { usedPercent: 83, periodType: "five_hour" },
      freshness: "cached" as const,
      observedAt: "2026-09-11T00:00:00.000Z",
    };
    const sendRequest = vi.fn().mockResolvedValue(result);
    const client = createRendererModelClient([{ sendRequest }]);
    await expect(client?.inspectCodexAccountUsage?.({ accountId: "account-b" })).resolves.toEqual(
      result,
    );
    expect(sendRequest).toHaveBeenCalledExactlyOnceWith("codexhost/account/usage/inspect", {
      accountId: "account-b",
    });
  });

  it("validates Account controls and relays device-login completion", async () => {
    const notifications = new Map<string, (notification: unknown) => void>();
    const remove = vi.fn();
    const addNotificationCallback = vi.fn(
      (method: string | readonly string[], callback: (notification: unknown) => void) => {
        if (typeof method === "string") notifications.set(method, callback);
        return remove;
      },
    );
    const account = {
      accountId: "work",
      label: "Work",
    };
    const snapshot = {
      version: 2 as const,
      currentAccountId: "work",
      phase: "ready" as const,
      revision: 4,
      instanceId: "host-a",
      accounts: [account],
    };
    const sendRequest = vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(snapshot);
    const client = createRendererModelClient([{ addNotificationCallback, sendRequest }]);
    if (!client) throw new Error("Synthetic Account client was not created");

    await expect(client.listCodexAccounts()).resolves.toEqual(snapshot);
    await expect(client.refreshCodexAccounts?.()).resolves.toEqual(snapshot);
    expect(sendRequest.mock.calls).toEqual([
      [CODEX_ACCOUNT_LIST_METHOD, {}],
      [CODEX_ACCOUNT_REFRESH_METHOD, {}],
    ]);

    const listener = vi.fn();
    if (!client.subscribeCodexAccounts) throw new Error("Missing Account subscription");
    const unsubscribe = client.subscribeCodexAccounts(listener);
    expect(addNotificationCallback).toHaveBeenCalledWith(
      CODEX_ACCOUNT_CHANGED_METHOD,
      expect.any(Function),
    );
    notifications.get(CODEX_ACCOUNT_CHANGED_METHOD)?.({
      method: CODEX_ACCOUNT_CHANGED_METHOD,
      params: snapshot,
    });
    expect(listener).toHaveBeenCalledWith(snapshot);
    const stateListener = vi.fn();
    const unsubscribeState = client.subscribeCodexAccounts?.(stateListener);
    notifications.get(CODEX_ACCOUNT_CHANGED_METHOD)?.({
      method: CODEX_ACCOUNT_CHANGED_METHOD,
      params: snapshot,
    });
    expect(stateListener).toHaveBeenCalledWith(snapshot);
    unsubscribeState?.();
    unsubscribe();
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it("relays Harness Account cache changes with validated params until unsubscribed", () => {
    expect(() =>
      createRendererModelClient([{ sendRequest: vi.fn() }])?.subscribeHarnessAccounts?.(vi.fn()),
    ).toThrow("Renderer Harness Account notification callback is unavailable");

    const callbacks: { method: string; callback: (notification: unknown) => void }[] = [];
    const client = createRendererModelClient([
      {
        sendRequest: vi.fn(),
        addNotificationCallback(method: string, callback: (notification: unknown) => void) {
          const entry = { method, callback };
          callbacks.push(entry);
          return () => {
            const index = callbacks.indexOf(entry);
            if (index >= 0) callbacks.splice(index, 1);
          };
        },
      },
    ]);
    if (!client?.subscribeHarnessAccounts) throw new Error("Missing Harness Account subscription");
    const changed = vi.fn();
    const otherPage = vi.fn();
    const unsubscribe = client.subscribeHarnessAccounts(changed);
    client.subscribeHarnessAccounts(otherPage);
    expect(callbacks.map(({ method }) => method)).toEqual([
      HARNESS_ACCOUNTS_CHANGED_METHOD,
      HARNESS_ACCOUNTS_CHANGED_METHOD,
    ]);
    // The channel hands every notification to every callback; the page callback filters itself.
    const notify = (notification: unknown) => {
      for (const { callback } of callbacks) callback(notification);
    };
    const changedNotification = (params: unknown) => ({
      method: HARNESS_ACCOUNTS_CHANGED_METHOD,
      params,
    });

    notify(changedNotification({}));
    notify(changedNotification({ harnessId: "sample-agent", refreshToken: "private" }));
    expect(changed.mock.calls).toEqual([[{}], [{ harnessId: "sample-agent" }]]);

    changed.mockClear();
    for (const params of [undefined, null, "sample-agent", { harnessId: "" }, { harnessId: 7 }]) {
      notify(changedNotification(params));
    }
    notify({ method: HARNESS_ACCOUNT_INSPECT_METHOD, params: { harnessId: "sample-agent" } });
    notify("not a notification");
    expect(changed).not.toHaveBeenCalled();

    unsubscribe();
    expect(callbacks.map(({ method }) => method)).toEqual([HARNESS_ACCOUNTS_CHANGED_METHOD]);
    notify(changedNotification({ harnessId: "sample-agent" }));
    expect(changed).not.toHaveBeenCalled();
    expect(otherPage).toHaveBeenLastCalledWith({ harnessId: "sample-agent" });
  });

  it("negotiates Pi source IDs on list reads but never widens an unsupported targeted request", async () => {
    const oldHost = Object.assign(new Error("Invalid params"), { code: -32602 });
    const harnessId = harnessIdSchema.parse("pi");
    const sendRequest = vi
      .fn()
      .mockRejectedValueOnce(oldHost)
      .mockResolvedValueOnce({ harnessId, harnessName: "Pi", account: null })
      .mockRejectedValueOnce(oldHost);
    const client = createRendererModelClient([{ sendRequest }])!;
    await client.inspectHarnessAccount!({ harnessId });
    const target = { harnessId, refresh: true, billingSourceId: "provider:A" };
    await expect(client.inspectHarnessAccount!(target)).rejects.toBe(oldHost);
    expect(sendRequest.mock.calls.map(([, params]) => params)).toEqual([
      { harnessId, includeSnapshotMetadata: true },
      { harnessId },
      target,
    ]);
  });

  it("reads and validates progressive read-only accounts from the bound Host", async () => {
    const account = {
      harnessId: "sample-agent",
      harnessName: "Sample Agent",
      credits: { usedPercent: 0, periodType: "weekly" },
    };
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({
        sources: [{ harnessId: "sample-agent", harnessName: "Sample Agent" }],
      })
      .mockResolvedValueOnce({
        harnessId: "sample-agent",
        harnessName: "Sample Agent",
        account: { credits: account.credits },
      })
      .mockResolvedValueOnce({ accounts: [account] });
    const client = createRendererModelClient([{ sendRequest }]);
    await expect(client?.listHarnessAccountSources?.()).resolves.toEqual({
      sources: [{ harnessId: "sample-agent", harnessName: "Sample Agent" }],
    });
    await expect(
      client?.inspectHarnessAccount?.({
        harnessId: harnessIdSchema.parse("sample-agent"),
        refresh: true,
      }),
    ).resolves.toEqual({
      harnessId: "sample-agent",
      harnessName: "Sample Agent",
      account: { credits: account.credits },
    });
    await expect(client?.listHarnessAccounts?.({ refresh: true })).resolves.toEqual({
      accounts: [account],
    });
    expect(sendRequest.mock.calls).toEqual([
      [HARNESS_ACCOUNT_SOURCES_METHOD, {}],
      [
        HARNESS_ACCOUNT_INSPECT_METHOD,
        { harnessId: "sample-agent", refresh: true, includeSnapshotMetadata: true },
      ],
      ["codexhost/harness/accounts/list", { refresh: true }],
    ]);
    sendRequest.mockResolvedValueOnce({
      harnessId: "sample-agent",
      harnessName: "Sample Agent",
      account: { credits: account.credits, token: "private" },
    });
    await expect(
      client?.inspectHarnessAccount?.({ harnessId: harnessIdSchema.parse("sample-agent") }),
    ).rejects.toThrow();
  });

  it("reads plugin descriptors from its own target and rejects backend or executable metadata", async () => {
    const sendLocal = vi
      .fn()
      .mockResolvedValue({ plugins: [{ id: "local-agent", name: "Local Agent", version: "1" }] });
    const sendRemote = vi
      .fn()
      .mockResolvedValue({ plugins: [{ id: "remote-agent", name: "Remote Agent", version: "2" }] });
    const local = createRendererModelClient([{ sendRequest: sendLocal }]);
    const remote = createRendererModelClient([{ sendRequest: sendRemote }]);
    expect(await local?.listHarnessPlugins?.()).toMatchObject({ plugins: [{ id: "local-agent" }] });
    expect(await remote?.listHarnessPlugins?.()).toMatchObject({
      plugins: [{ id: "remote-agent" }],
    });
    expect(sendLocal).toHaveBeenCalledExactlyOnceWith(HARNESS_PLUGIN_LIST_METHOD, {});
    expect(sendRemote).toHaveBeenCalledExactlyOnceWith(HARNESS_PLUGIN_LIST_METHOD, {});
    sendRemote.mockResolvedValue({
      plugins: [{ id: "remote-agent", name: "Remote", version: "1", icon: "javascript:alert(1)" }],
    });
    await expect(remote?.listHarnessPlugins?.()).rejects.toThrow();
    sendRemote.mockResolvedValue({
      plugins: [{ id: "remote-agent", name: "Remote", version: "1", entry: "/private/plugin.js" }],
    });
    await expect(remote?.listHarnessPlugins?.()).rejects.toThrow();
  });

  it("opens Web through its fixed Host method and validates the result", async () => {
    const invalidParams = Object.assign(new Error("Web params must be empty"), { code: -32602 });
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(invalidParams)
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ url: "https://example.com/" })
      .mockRejectedValueOnce(new Error("Host unavailable"));
    const client = createRendererModelClient([{ addNotificationCallback: vi.fn(), sendRequest }]);
    if (!client?.openWeb) throw new Error("Synthetic Model client cannot open Web");
    await expect(client.openWeb()).resolves.toEqual({});
    expect(sendRequest).toHaveBeenLastCalledWith("codexhost/web/open", {});
    await expect(client.openWeb({ backgroundOnly: true })).resolves.toEqual({});
    expect(sendRequest).toHaveBeenLastCalledWith("codexhost/web/open", { backgroundOnly: true });
    await expect(client.openWeb({ backgroundOnly: true })).resolves.toEqual({});
    expect(sendRequest).toHaveBeenLastCalledWith("codexhost/web/open", {});
    await expect(client.openWeb()).rejects.toThrow();
    await expect(client.openWeb()).rejects.toThrow("Host unavailable");
  });

  it("forwards only allowlisted Connect Devices requests and validates the response", async () => {
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({ status: "ok", value: { secret: "tok" } })
      .mockResolvedValueOnce({ status: "webNotRunning", reason: "not-running" })
      .mockResolvedValueOnce({ status: "unknown" });
    const client = createRendererModelClient([{ addNotificationCallback: vi.fn(), sendRequest }]);
    if (!client?.requestWebConnectDevices) {
      throw new Error("Synthetic Model client cannot forward Connect Devices requests");
    }
    await expect(
      client.requestWebConnectDevices({ method: "codexhost/accessTokenGet", args: {} }),
    ).resolves.toEqual({ status: "ok", value: { secret: "tok" } });
    expect(sendRequest).toHaveBeenLastCalledWith(WEB_CONNECT_DEVICES_METHOD, {
      method: "codexhost/accessTokenGet",
      args: {},
    });
    await expect(
      client.requestWebConnectDevices({ method: "codexhost/remote-peers/list" }),
    ).resolves.toEqual({ status: "webNotRunning", reason: "not-running" });
    expect(sendRequest).toHaveBeenLastCalledWith(WEB_CONNECT_DEVICES_METHOD, {
      method: "codexhost/remote-peers/list",
      args: {},
    });
    await expect(
      client.requestWebConnectDevices({
        method: "codexhost/import" as never,
        args: {},
      }),
    ).rejects.toThrow();
    expect(sendRequest).toHaveBeenCalledTimes(2);
    await expect(
      client.requestWebConnectDevices({ method: "codexhost/accessTokenGet" }),
    ).rejects.toThrow();
  });

  it("opens the CodexHost window through its fixed Host method and validates the result", async () => {
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ url: "https://example.com/" })
      .mockRejectedValueOnce(
        new Error("The CodexHost window can be opened on the local Host only"),
      );
    const client = createRendererModelClient([{ addNotificationCallback: vi.fn(), sendRequest }]);
    if (!client?.openDesktopShell) {
      throw new Error("Synthetic Model client cannot open the CodexHost window");
    }
    await expect(client.openDesktopShell()).resolves.toEqual({});
    expect(sendRequest).toHaveBeenCalledWith("codexhost/desktop-shell/open", {});
    await expect(client.openDesktopShell()).rejects.toThrow();
    await expect(client.openDesktopShell()).rejects.toThrow(
      "The CodexHost window can be opened on the local Host only",
    );
  });

  it("opens the console through its fixed Host method and validates the address", async () => {
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({ url: "http://127.0.0.1:4399/" })
      .mockResolvedValueOnce({ url: "https://example.com/" });
    const client = createRendererModelClient([{ addNotificationCallback: vi.fn(), sendRequest }]);
    if (!client?.openConsole) throw new Error("Synthetic Model client cannot open the console");
    await expect(client.openConsole()).resolves.toEqual({ url: "http://127.0.0.1:4399/" });
    expect(sendRequest).toHaveBeenCalledWith("codexhost/console/open", {});
    await expect(client.openConsole()).rejects.toThrow();
  });

  it("calls only the fixed inspect and select methods with validated params", async () => {
    let usageNotification: ((notification: unknown) => void) | undefined;
    const removeUsageNotification = vi.fn();
    const addNotificationCallback = vi.fn(
      (_method: string | readonly string[], callback: (notification: unknown) => void) => {
        usageNotification = callback;
        return removeUsageNotification;
      },
    );
    const sendRequest = vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce(inspection)
      .mockResolvedValueOnce({
        owner: "external",
        harnessId: "pi",
        transportModelId: "codexhost/pi-native",
        effectiveModel: model,
        effectiveThinkingOptionId: high,
        availableThinkingOptions: thinkingOptions,
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
        locked: true,
      })
      .mockResolvedValueOnce({ threadId: "forked-thread" })
      .mockResolvedValueOnce({
        threads: [
          { threadId: "thread-1", owner: "external", harnessId: "pi" },
          { threadId: "official-thread", owner: "codex" },
        ],
      })
      .mockResolvedValueOnce({
        effectiveModel: model,
        effectiveThinkingOptionId: high,
        availableThinkingOptions: thinkingOptions,
      })
      .mockResolvedValueOnce({
        effectiveModel: model,
        effectiveThinkingOptionId: high,
        availableThinkingOptions: thinkingOptions,
      })
      .mockResolvedValueOnce({
        effectiveModel: model,
        effectivePermissionModeId: permissionModeId,
      })
      .mockResolvedValueOnce({
        threadId: "thread-1",
        usage: { cacheHitRatePercent: 99.9, totalCostUsd: 0.168 },
      })
      .mockResolvedValueOnce({
        threadId: "thread-1",
        usage: { cacheHitRatePercent: 97.9, totalCostUsd: 5.913 },
      })
      .mockResolvedValueOnce({
        currentVersion: "1.2.2",
        installation: "npm",
        latestVersion: "1.2.3",
        updateAvailable: true,
        installationAvailable: true,
        releaseNotes: "Safer updates",
        releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
        status: null,
        error: null,
      })
      .mockResolvedValueOnce({
        status: {
          version: "1.2.3",
          installation: "npm",
          phase: "prepared",
          updatedAt: 10,
          error: null,
        },
      })
      .mockResolvedValueOnce({ status: null });
    const client = createRendererModelClient([{ addNotificationCallback, sendRequest }]);
    if (!client) throw new Error("Synthetic Model client was not created");
    expect(Object.keys(client).sort()).toEqual([
      "acknowledgeReleaseAnnouncement",
      "cancelRestartWhenIdle",
      "checkUpdate",
      "cleanManagedWorktrees",
      "cleanStorageCache",
      "codexInstallation",
      "consumeCodexResetCredit",
      "credentialImports",
      "disableHostExtension",
      "dismissUpdateRecovery",
      "enableHostExtension",
      "executeThreadCommand",
      "forkThread",
      "getExtensionAutoStar",
      "getExtensionStarBackfill",
      "getGitHubStarPrompt",
      "getGitHubStarStatus",
      "getHarnessDisplayCapabilities",
      "getHarnessDisplaySettings",
      "getHarnessEnablement",
      "getHarnessLaunchSettings",
      "getHarnessPreferences",
      "getHostExtensionSettings",
      "getNetworkProxy",
      "getReleaseAnnouncement",
      "getStorageSummary",
      "getWorktreeStorageSettings",
      "handoffCapabilities",
      "handoffThread",
      "harnessAuth",
      "hasDesktopThread",
      "importHarnessSession",
      "inspectCodexAccountUsage",
      "inspectCodexStatus",
      "inspectHarness",
      "inspectHarnessAccount",
      "inspectHarnessCommands",
      "inspectThread",
      "inspectThreadCommands",
      "inspectThreadUsage",
      "installHostExtension",
      "installation",
      "invokeHostExtensionBackend",
      "likeHostExtension",
      "listCodexAccounts",
      "listHarnessAccountSources",
      "listHarnessAccounts",
      "listHarnessPlugins",
      "listHarnessSessions",
      "listHostExtensionCatalog",
      "listHostExtensions",
      "listLoadedSessions",
      "listManagedWorktrees",
      "listReleaseHistory",
      "listSessionImportSources",
      "listSkills",
      "listThreadOwnership",
      "openConsole",
      "openDesktopShell",
      "openHarnessWebUi",
      "openStorageFolder",
      "openWeb",
      "patchHarnessPreferences",
      "readDelegationThread",
      "readDesktopThreadRoute",
      "readHostExtensionAsset",
      "readHostExtensionCatalogIcon",
      "readHostExtensionCatalogScreenshot",
      "readThreadCwd",
      "readUpdatePreferences",
      "readUpdateRecovery",
      "readUpdateStatus",
      "recoverHostExtensions",
      "refreshCodexAccounts",
      "requestWebConnectDevices",
      "restartWhenIdle",
      "runtimeStatus",
      "selectThreadModel",
      "selectThreadPermissionMode",
      "selectThreadThinking",
      "sendDesktopSurfaceRequest",
      "sendGitHubStarPromptAction",
      "setExtensionAutoStar",
      "setExtensionStarBackfill",
      "setHarnessDisplaySettings",
      "setHarnessEnablement",
      "setHarnessLaunchSettings",
      "setHostExtensionSettings",
      "setIdleReleaseSettings",
      "setNetworkProxy",
      "setUpdatePreferences",
      "setWorktreeStorageSettings",
      "setupSsh",
      "snapshotHostExtensions",
      "starGitHubRepository",
      "startUpdate",
      "subscribeCodexAccounts",
      "subscribeDesktopProjectSyncChanged",
      "subscribeGroupsChanged",
      "subscribeHarnessAccounts",
      "subscribeHarnessDisplaySettings",
      "subscribeHarnessInspectionChanged",
      "subscribeHarnessPreferences",
      "subscribeHostExtensionsChanged",
      "subscribeInteractionsChanged",
      "subscribeRolesChanged",
      "subscribeSkillsChanged",
      "subscribeThreadTreeChanged",
      "subscribeThreadUsage",
      "syncDesktopProjects",
      "uninstallHostExtension",
      "updateHostExtension",
      "updateRemote",
      "usesIndependentNativeInference",
      "watchThreadTree",
    ]);

    await expect(client.inspectHarness({ harnessId: piHarnessId, refresh: true })).resolves.toEqual(
      inspection,
    );
    await expect(
      client.inspectThread({ threadId: hostThreadIdSchema.parse("thread-1") }),
    ).resolves.toMatchObject({
      owner: "external",
      harnessId: "pi",
      history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
      locked: true,
    });
    await expect(
      client.forkThread({
        threadId: hostThreadIdSchema.parse("thread-1"),
        lastTurnId: hostTurnIdSchema.parse("turn-1"),
      }),
    ).resolves.toEqual({ threadId: "forked-thread" });
    await expect(
      client.listThreadOwnership({
        threadIds: [
          hostThreadIdSchema.parse("thread-1"),
          hostThreadIdSchema.parse("official-thread"),
        ],
      }),
    ).resolves.toEqual({
      threads: [
        { threadId: "thread-1", owner: "external", harnessId: "pi" },
        { threadId: "official-thread", owner: "codex" },
      ],
    });
    await expect(
      client.selectThreadModel({
        threadId: hostThreadIdSchema.parse("thread-1"),
        model,
      }),
    ).resolves.toMatchObject({ effectiveModel: model, effectiveThinkingOptionId: high });
    await expect(
      client.selectThreadThinking({
        threadId: hostThreadIdSchema.parse("thread-1"),
        thinkingOptionId: high,
      }),
    ).resolves.toMatchObject({ effectiveModel: model, effectiveThinkingOptionId: high });
    expect(sendRequest).toHaveBeenNthCalledWith(1, HARNESS_INSPECT_METHOD, {
      harnessId: "pi",
      refresh: true,
    });
    expect(sendRequest).toHaveBeenNthCalledWith(2, THREAD_INSPECT_METHOD, {
      threadId: "thread-1",
    });
    expect(sendRequest).toHaveBeenNthCalledWith(3, THREAD_FORK_METHOD, {
      threadId: "thread-1",
      lastTurnId: "turn-1",
    });
    expect(sendRequest).toHaveBeenNthCalledWith(4, THREAD_OWNERSHIP_LIST_METHOD, {
      threadIds: ["thread-1", "official-thread"],
    });
    expect(sendRequest).toHaveBeenNthCalledWith(5, THREAD_MODEL_SELECT_METHOD, {
      threadId: "thread-1",
      model,
    });
    expect(sendRequest).toHaveBeenNthCalledWith(6, THREAD_THINKING_SELECT_METHOD, {
      threadId: "thread-1",
      thinkingOptionId: high,
    });
    await expect(
      client.selectThreadPermissionMode({
        threadId: hostThreadIdSchema.parse("thread-1"),
        permissionModeId,
      }),
    ).resolves.toMatchObject({ effectivePermissionModeId: permissionModeId });
    expect(sendRequest).toHaveBeenNthCalledWith(7, THREAD_PERMISSION_MODE_SELECT_METHOD, {
      threadId: "thread-1",
      permissionModeId,
    });
    await expect(
      client.inspectThreadUsage({
        threadId: hostThreadIdSchema.parse("thread-1"),
        refresh: "exact",
      }),
    ).resolves.toEqual({
      threadId: "thread-1",
      usage: { cacheHitRatePercent: 99.9, totalCostUsd: 0.168 },
    });
    expect(sendRequest).toHaveBeenNthCalledWith(8, THREAD_USAGE_INSPECT_METHOD, {
      threadId: "thread-1",
      refresh: "exact",
    });
    const onUsage = vi.fn();
    const unsubscribe = client.subscribeThreadUsage?.(onUsage);
    expect(addNotificationCallback).toHaveBeenCalledWith(
      [THREAD_TOKEN_USAGE_UPDATED_METHOD, THREAD_USAGE_UPDATED_METHOD, TURN_COMPLETED_METHOD],
      expect.any(Function),
    );
    usageNotification?.({
      method: THREAD_USAGE_UPDATED_METHOD,
      params: { threadId: "thread-1" },
    });
    usageNotification?.({
      method: THREAD_TOKEN_USAGE_UPDATED_METHOD,
      params: { threadId: "", turnId: "turn-1", tokenUsage: {} },
    });
    await vi.waitFor(() => expect(onUsage).toHaveBeenCalledOnce());
    expect(onUsage).toHaveBeenCalledWith({
      threadId: "thread-1",
      usage: { cacheHitRatePercent: 97.9, totalCostUsd: 5.913 },
    });
    unsubscribe?.();
    expect(removeUsageNotification).toHaveBeenCalledOnce();
    await expect(client.checkUpdate()).resolves.toMatchObject({ latestVersion: "1.2.3" });
    await expect(client.startUpdate()).resolves.toMatchObject({ status: { phase: "prepared" } });
    await expect(client.readUpdateStatus()).resolves.toEqual({ status: null });
    sendRequest
      .mockResolvedValueOnce({ backgroundStagingEnabled: true })
      .mockResolvedValueOnce({ backgroundStagingEnabled: false });
    await expect(client.readUpdatePreferences?.()).resolves.toEqual({
      backgroundStagingEnabled: true,
    });
    await expect(
      client.setUpdatePreferences?.({ backgroundStagingEnabled: false }),
    ).resolves.toEqual({ backgroundStagingEnabled: false });
    expect(sendRequest).toHaveBeenNthCalledWith(9, THREAD_USAGE_INSPECT_METHOD, {
      threadId: "thread-1",
    });
    expect(sendRequest).toHaveBeenNthCalledWith(10, UPDATE_CHECK_METHOD, {});
    expect(sendRequest).toHaveBeenNthCalledWith(11, UPDATE_START_METHOD, {});
    expect(sendRequest).toHaveBeenNthCalledWith(12, UPDATE_STATUS_METHOD, {});
    expect(sendRequest).toHaveBeenNthCalledWith(13, "codexhost/update/preferences/get", {});
    expect(sendRequest).toHaveBeenNthCalledWith(14, "codexhost/update/preferences/set", {
      backgroundStagingEnabled: false,
    });
  });

  it("uses fixed generic Session import methods and never accepts a browser-supplied locator", async () => {
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({ harnesses: [{ harnessId: "pi", name: "Pi" }] })
      .mockResolvedValueOnce({
        total: 1,
        candidates: [
          {
            nativeSessionId: "native-1",
            title: null,
            updatedAt: 1_000,
            cwd: "C:\\work",
            running: null,
          },
        ],
      })
      .mockResolvedValueOnce({ threadId: "thread-1" });
    const client = createRendererModelClient([{ sendRequest }]);
    if (
      !client?.listSessionImportSources ||
      !client.listHarnessSessions ||
      !client.importHarnessSession
    )
      throw new Error("Session import client missing");
    expect(await client.listSessionImportSources()).toEqual({
      harnesses: [{ harnessId: "pi", name: "Pi" }],
    });
    expect(await client.listHarnessSessions({ harnessId: piHarnessId })).toMatchObject({
      candidates: [{ nativeSessionId: "native-1", running: null }],
    });
    expect(
      await client.importHarnessSession({ harnessId: piHarnessId, nativeSessionId: "native-1" }),
    ).toEqual({ threadId: "thread-1" });
    expect(sendRequest.mock.calls).toEqual([
      ["codexhost/harness/session-import/sources", {}],
      ["codexhost/harness/session-import/list", { harnessId: "pi" }],
      ["codexhost/harness/session-import/import", { harnessId: "pi", nativeSessionId: "native-1" }],
    ]);
    for (const extra of [{ cwd: "C:\\injected" }, { locator: { sessionFile: "/injected" } }]) {
      await expect(
        client.importHarnessSession({
          harnessId: piHarnessId,
          nativeSessionId: "native-2",
          ...extra,
        }),
      ).rejects.toThrow();
    }
    expect(sendRequest).toHaveBeenCalledTimes(3);
  });

  it("coalesces per Harness and native ID across remounts without colliding with other Harnesses", async () => {
    const response = Promise.withResolvers<unknown>();
    const sendRequest = vi.fn(() => response.promise);
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client?.importHarnessSession) throw new Error("Session import client missing");
    const first = client.importHarnessSession({
      harnessId: piHarnessId,
      nativeSessionId: "native-1",
    });
    const remounted = client.importHarnessSession({
      harnessId: piHarnessId,
      nativeSessionId: "native-1",
    });
    const other = client.importHarnessSession({
      harnessId: harnessIdSchema.parse("deepseek-harness"),
      nativeSessionId: "native-1",
    });
    expect(sendRequest).toHaveBeenCalledTimes(2);
    response.resolve({ threadId: "thread-1" });
    await expect(Promise.all([first, remounted, other])).resolves.toEqual(
      Array(3).fill({ threadId: "thread-1" }),
    );
  });

  it.each([-32601, -32076])("normalizes unavailable code %s, including old Hosts", async (code) => {
    const sendRequest = vi.fn(async () => {
      throw Object.assign(new Error("private detail"), { code });
    });
    const client = createRendererModelClient([{ sendRequest }]);
    if (
      !client?.listSessionImportSources ||
      !client.listHarnessSessions ||
      !client.importHarnessSession
    )
      throw new Error("Session import client missing");
    await expect(client.listSessionImportSources()).rejects.toBeInstanceOf(
      RendererSessionImportUnavailableError,
    );
    await expect(client.listHarnessSessions({ harnessId: piHarnessId })).rejects.toBeInstanceOf(
      RendererSessionImportUnavailableError,
    );
    await expect(
      client.importHarnessSession({ harnessId: piHarnessId, nativeSessionId: "native-1" }),
    ).rejects.toBeInstanceOf(RendererSessionImportUnavailableError);
  });

  it("keeps storage failures distinct from unsupported import and validates paging/search requests", async () => {
    const failure = Object.assign(new Error("private storage detail"), { code: -32077 });
    const sendRequest = vi.fn(async () => {
      throw failure;
    });
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client?.listHarnessSessions) throw new Error("Import client missing");
    await expect(
      client.listHarnessSessions({
        harnessId: piHarnessId,
        query: "needle",
        offset: 40,
        limit: 20,
      }),
    ).rejects.toBe(failure);
    expect(sendRequest).toHaveBeenCalledWith("codexhost/harness/session-import/list", {
      harnessId: "pi",
      query: "needle",
      offset: 40,
      limit: 20,
    });
    await expect(
      client.listHarnessSessions({ harnessId: piHarnessId, offset: -1 }),
    ).rejects.toThrow();
    await expect(
      client.listHarnessSessions({ harnessId: piHarnessId, limit: 0 }),
    ).rejects.toThrow();
    expect(sendRequest).toHaveBeenCalledOnce();
  });

  it("opens Harness Web through the pathless Host action", async () => {
    const sendRequest = vi.fn(() => Promise.resolve({}));
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client?.openHarnessWebUi) throw new Error("Harness Web UI client was not created");
    const harnessId = harnessIdSchema.parse("deepseek-harness");

    await expect(client.openHarnessWebUi({ harnessId })).resolves.toBeUndefined();
    expect(sendRequest).toHaveBeenCalledWith(HARNESS_WEB_UI_OPEN_METHOD, { harnessId });
    await expect(
      client.openHarnessWebUi({ harnessId, url: "http://127.0.0.1/?token=secret" } as never),
    ).rejects.toThrow();
    expect(sendRequest).toHaveBeenCalledOnce();
  });

  it("re-reads account quota when a Turn completes without a dispatched Usage notification", async () => {
    // Codex Desktop drops `codexhost/thread/usage/updated` before renderer
    // callbacks, and `thread/tokenUsage/updated` needs Context usage, so a
    // completed reply must still refresh the quota pill on its own.
    let notify: ((notification: unknown) => void) | undefined;
    const addNotificationCallback = vi.fn(
      (_method: string | readonly string[], callback: (notification: unknown) => void) => {
        notify = callback;
        return () => undefined;
      },
    );
    const accountCredits = { usedPercent: 81, periodType: "five_hour" as const };
    const sendRequest = vi.fn().mockResolvedValue({
      threadId: "thread-1",
      usage: null,
      accountCredits,
    });
    const client = createRendererModelClient([{ addNotificationCallback, sendRequest }]);
    const onUsage = vi.fn();
    const unsubscribe = client?.subscribeThreadUsage?.(onUsage);

    notify?.({ method: TURN_COMPLETED_METHOD, params: { threadId: "", turn: {} } });
    notify?.({
      method: TURN_COMPLETED_METHOD,
      params: { threadId: "thread-1", turn: { id: "turn-1" } },
    });

    await vi.waitFor(() => expect(onUsage).toHaveBeenCalledOnce());
    expect(sendRequest).toHaveBeenCalledOnce();
    expect(sendRequest).toHaveBeenCalledWith(THREAD_USAGE_INSPECT_METHOD, {
      threadId: "thread-1",
    });
    expect(onUsage).toHaveBeenCalledWith({ threadId: "thread-1", usage: null, accountCredits });
    unsubscribe?.();
  });

  it("coalesces concurrent Thread Usage notifications per Thread into one in-flight inspect plus one trailing follow-up", async () => {
    let notify: ((notification: unknown) => void) | undefined;
    const addNotificationCallback = vi.fn(
      (_methods: string | readonly string[], callback: (notification: unknown) => void) => {
        notify = callback;
        return vi.fn();
      },
    );
    const resolvers: Array<(value: unknown) => void> = [];
    const sendRequest = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const client = createRendererModelClient([{ addNotificationCallback, sendRequest }]);
    const onUsage = vi.fn();
    const unsubscribe = client?.subscribeThreadUsage?.(onUsage);

    for (let i = 0; i < 6; i += 1) {
      notify?.({
        method: i % 2 === 0 ? THREAD_USAGE_UPDATED_METHOD : THREAD_TOKEN_USAGE_UPDATED_METHOD,
        params: { threadId: "thread-1" },
      });
    }
    expect(sendRequest).toHaveBeenCalledTimes(1);

    resolvers.shift()?.({ threadId: "thread-1", usage: { totalCostUsd: 0.01 } });
    await vi.waitFor(() => expect(sendRequest).toHaveBeenCalledTimes(2));
    expect(onUsage).toHaveBeenCalledTimes(1);

    resolvers.shift()?.({ threadId: "thread-1", usage: { totalCostUsd: 0.02 } });
    await vi.waitFor(() => expect(onUsage).toHaveBeenCalledTimes(2));
    expect(sendRequest).toHaveBeenCalledTimes(2);
    unsubscribe?.();
  });

  it("defers Usage notification registration until a request manager is available", () => {
    const relay = createThreadUsageSubscriptionRelay();
    const listener = vi.fn();
    const unsubscribe = relay.subscribe(listener);
    const unavailable = vi.fn(() => {
      throw new Error("Request manager is unavailable");
    });
    let notify: ((update: ThreadUsageInspection) => void) | undefined;
    const removeNotification = vi.fn();
    const subscribeThreadUsage = vi.fn((callback: typeof notify) => {
      notify = callback;
      return removeNotification;
    });

    expect(unavailable).not.toHaveBeenCalled();
    relay.connect({ subscribeThreadUsage: unavailable });
    relay.connect({ subscribeThreadUsage });
    expect(unavailable).toHaveBeenCalledOnce();
    expect(subscribeThreadUsage).toHaveBeenCalledOnce();
    notify?.({ threadId: hostThreadIdSchema.parse("thread-1"), usage: null });
    expect(listener).toHaveBeenCalledWith({ threadId: "thread-1", usage: null });

    unsubscribe();
    expect(removeNotification).toHaveBeenCalledOnce();
    relay.dispose();
  });

  it("rebinds Usage to the current connection and ignores retired callbacks", () => {
    const relay = createThreadUsageSubscriptionRelay();
    const listener = vi.fn();
    const unsubscribe = relay.subscribe(listener);
    const connection = () => {
      let notify: ((update: ThreadUsageInspection) => void) | undefined;
      const remove = vi.fn();
      return {
        remove,
        subscribeThreadUsage: vi.fn((callback: (update: ThreadUsageInspection) => void) => {
          notify = callback;
          return remove;
        }),
        push(usedPercent: number) {
          notify?.({
            threadId: hostThreadIdSchema.parse("thread-1"),
            usage: null,
            accountCredits: { usedPercent, periodType: "five_hour" },
          });
        },
      };
    };
    const previous = connection();
    const current = connection();
    relay.connect(previous);
    previous.push(16);
    relay.connect(current);
    relay.connect(current);
    current.push(20);
    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({
        accountCredits: { usedPercent: 20, periodType: "five_hour" },
      }),
    );
    expect(previous.remove).toHaveBeenCalledOnce();
    expect(current.subscribeThreadUsage).toHaveBeenCalledOnce();
    previous.push(17);
    expect(listener).toHaveBeenCalledTimes(2);

    relay.connect(null);
    current.push(21);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(current.remove).toHaveBeenCalledOnce();
    relay.connect(current);
    current.push(22);
    expect(listener).toHaveBeenCalledTimes(3);
    expect(current.subscribeThreadUsage).toHaveBeenCalledTimes(2);
    unsubscribe();
    current.push(23);
    expect(listener).toHaveBeenCalledTimes(3);
    relay.dispose();
    expect(current.remove).toHaveBeenCalledTimes(2);
  });

  it("rebinds Harness Account notifications to the replaced connection", () => {
    const relay = createHarnessAccountsSubscriptionRelay();
    const listener = vi.fn();
    const unsubscribe = relay.subscribe(listener);
    const connection = () => {
      let notify: ((event: HarnessAccountsChanged) => void) | undefined;
      const remove = vi.fn();
      return {
        remove,
        subscribeHarnessAccounts: vi.fn((callback: (event: HarnessAccountsChanged) => void) => {
          notify = callback;
          return remove;
        }),
        push() {
          notify?.({ harnessId: piHarnessId });
        },
      };
    };
    const previous = connection();
    const current = connection();
    relay.connect(previous);
    previous.push();
    relay.connect(current);
    current.push();
    // The retired connection no longer reaches the page, and its callback was released.
    previous.push();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(previous.remove).toHaveBeenCalledOnce();
    expect(current.subscribeHarnessAccounts).toHaveBeenCalledOnce();

    // A second listener shares the one callback, and it attaches without a later request.
    const second = relay.subscribe(vi.fn());
    expect(current.subscribeHarnessAccounts).toHaveBeenCalledOnce();
    relay.connect(null);
    current.push();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(current.remove).toHaveBeenCalledOnce();
    unsubscribe();
    second();
    relay.dispose();
  });

  it("attaches a listener to the already connected client without a later request", () => {
    const relay = createThreadUsageSubscriptionRelay();
    const subscribeThreadUsage = vi.fn(() => () => undefined);
    relay.connect({ subscribeThreadUsage });
    expect(subscribeThreadUsage).not.toHaveBeenCalled();
    relay.subscribe(() => undefined);
    expect(subscribeThreadUsage).toHaveBeenCalledOnce();
    relay.dispose();
  });

  it("fails closed when request manager ownership is absent or ambiguous", () => {
    expect(createRendererModelClient([])).toBeNull();
    expect(
      createRendererModelClient([{ sendRequest: vi.fn() }, { sendRequest: vi.fn() }]),
    ).toBeNull();
    expect(createRendererModelClient([{}])).toBeNull();
  });

  it("fails closed when Usage notifications cannot be attached", () => {
    const client = createRendererModelClient([{ sendRequest: vi.fn() }]);
    expect(client).not.toBeNull();
    expect(() => client?.subscribeThreadUsage?.(() => undefined)).toThrow(
      "Renderer Usage notification callback is unavailable",
    );
  });

  it("rejects a Thread inspection that leaks Native identity", async () => {
    const sendRequest = vi.fn(async () => ({
      owner: "external",
      harnessId: "pi",
      transportModelId: "codexhost/pi-native",
      locked: true,
      nativeSessionRef: { nativeSessionId: "private" },
    }));
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Synthetic Model client was not created");

    await expect(
      client.inspectThread({ threadId: hostThreadIdSchema.parse("thread-1") }),
    ).rejects.toThrow();
  });

  it("rejects ownership results that do not exactly match requested IDs", async () => {
    const sendRequest = vi.fn(async () => ({
      threads: [
        { threadId: "thread-2", owner: "codex" },
        { threadId: "thread-1", owner: "external", harnessId: "pi" },
      ],
    }));
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Synthetic Model client was not created");

    await expect(
      client.listThreadOwnership({
        threadIds: [hostThreadIdSchema.parse("thread-1"), hostThreadIdSchema.parse("thread-2")],
      }),
    ).rejects.toThrow("does not match");
  });

  it("accepts a null update check when the Host has no update capability", async () => {
    const client = createRendererModelClient([{ sendRequest: vi.fn(async () => null) }]);
    if (!client) throw new Error("Synthetic update client was not created");

    await expect(client.checkUpdate()).resolves.toBeNull();
  });

  it("strips undeclared privileged artifact fields from update results", async () => {
    const sendRequest = vi.fn(async () => ({
      currentVersion: "1.2.2",
      installation: "npm",
      latestVersion: "1.2.3",
      updateAvailable: true,
      installationAvailable: true,
      releaseNotes: "Safer updates",
      releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
      status: null,
      error: null,
      artifactUrl: "https://example.com/update.exe",
    }));
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Synthetic update client was not created");

    const result = await client.checkUpdate();
    expect(result).not.toBeNull();
    expect(result).not.toHaveProperty("artifactUrl");
  });

  it("rejects a response that leaks undeclared native Model fields", async () => {
    const sendRequest = vi.fn(async () => ({
      ...inspection,
      catalog: {
        ...inspection.catalog,
        models: [
          {
            ref: model,
            label: "provider / model",
            provider: { baseUrl: "https://private.invalid", apiKey: "secret" },
          },
        ],
      },
    }));
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Synthetic Model client was not created");

    await expect(client.inspectHarness({ harnessId: piHarnessId })).rejects.toThrow();
  });

  it("retries an availability inspection without `purpose` on a Host that rejects it", async () => {
    const sendRequest = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("Invalid Harness inspection params"), { code: -32602 }),
      )
      .mockResolvedValueOnce(inspection);
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Synthetic Model client was not created");

    await expect(
      client.inspectHarness({ harnessId: piHarnessId, purpose: "availability" }),
    ).resolves.toEqual(inspection);
    expect(sendRequest.mock.calls.map(([, params]) => params)).toEqual([
      { harnessId: piHarnessId, purpose: "availability" },
      { harnessId: piHarnessId },
    ]);
  });

  it("does not retry a full inspection rejected for its params", async () => {
    const sendRequest = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("Invalid params"), { code: -32602 }));
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Synthetic Model client was not created");

    await expect(client.inspectHarness({ harnessId: piHarnessId })).rejects.toThrow(
      "Invalid params",
    );
    expect(sendRequest).toHaveBeenCalledOnce();
  });

  it("drops awaitHistoryCapabilities only when a Host rejects it as invalid params", async () => {
    const threadId = hostThreadIdSchema.parse("thread-1");
    const invalid = Object.assign(new Error("Invalid params"), { code: -32602 });
    const sendRequest = vi
      .fn()
      .mockRejectedValueOnce(invalid)
      .mockResolvedValueOnce({ owner: "codex", locked: true })
      .mockRejectedValueOnce(new Error("Host connection lost"));
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Synthetic Model client was not created");

    await expect(
      client.inspectThread({ threadId, awaitHistoryCapabilities: true }),
    ).resolves.toEqual({ owner: "codex", locked: true });
    await expect(
      client.inspectThread({ threadId, awaitHistoryCapabilities: true }),
    ).rejects.toThrow("Host connection lost");
    expect(sendRequest.mock.calls.map(([, params]) => params)).toEqual([
      { threadId, awaitHistoryCapabilities: true },
      { threadId },
      { threadId, awaitHistoryCapabilities: true },
    ]);
  });

  it("validates and sends Thread handoff requests through THREAD_HANDOFF_METHOD", async () => {
    const handoff = {
      sourceThreadId: hostThreadIdSchema.parse("thread-src"),
      sourceHarnessId: harnessIdSchema.parse("codex"),
      targetHarnessId: piHarnessId,
      totalTurns: 3,
      boundaryTurnNumber: 3,
      includedTurnNumbers: [1, 2, 3],
      omittedTurns: 0,
      preview: "Turn 1..3 summary",
      createdAtMs: 1_764_000_000_000,
    };
    const response = {
      threadId: hostThreadIdSchema.parse("thread-dst"),
      handoff,
    };
    const sendRequest = vi.fn().mockResolvedValueOnce(response);
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Synthetic Model client was not created");

    const params = {
      sourceThreadId: hostThreadIdSchema.parse("thread-src"),
      targetHarnessId: piHarnessId,
      targetModel: "pi-model-v1.synthetic",
    };
    await expect(client.handoffThread(params)).resolves.toEqual(response);
    expect(sendRequest).toHaveBeenCalledExactlyOnceWith(THREAD_HANDOFF_METHOD, params);

    await expect(
      client.handoffThread({
        sourceThreadId: "" as unknown as ReturnType<typeof hostThreadIdSchema.parse>,
        targetHarnessId: piHarnessId,
      }),
    ).rejects.toThrow();
    expect(sendRequest).toHaveBeenCalledOnce();
  });

  it("probes handoff capabilities without sticking unsupported responses across Threads or upgrades", async () => {
    const sendRequest = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("Method not found"), { code: -32601 }))
      .mockRejectedValueOnce(
        Object.assign(
          new Error(`Invalid request: unknown variant \`${THREAD_HANDOFF_CAPABILITIES_METHOD}\``),
          { code: -32600 },
        ),
      )
      .mockResolvedValueOnce({ watchRebindV1: true })
      .mockResolvedValueOnce({ watchRebindV1: false })
      .mockRejectedValueOnce(new Error("Connection lost"));
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client?.handoffCapabilities) throw new Error("Expected handoffCapabilities");

    const sharedThread = hostThreadIdSchema.parse("thread-shared");
    const localThread = hostThreadIdSchema.parse("thread-local");
    await expect(client.handoffCapabilities({ sourceThreadId: sharedThread })).resolves.toEqual({
      watchRebindV1: false,
    });
    await expect(client.handoffCapabilities({ sourceThreadId: sharedThread })).resolves.toEqual({
      watchRebindV1: false,
    });
    await expect(client.handoffCapabilities({ sourceThreadId: localThread })).resolves.toEqual({
      watchRebindV1: true,
    });
    await expect(client.handoffCapabilities({ sourceThreadId: localThread })).resolves.toEqual({
      watchRebindV1: false,
    });
    await expect(client.handoffCapabilities({ sourceThreadId: localThread })).rejects.toThrow(
      "Connection lost",
    );
    expect(sendRequest).toHaveBeenCalledTimes(5);
    expect(sendRequest).toHaveBeenNthCalledWith(1, THREAD_HANDOFF_CAPABILITIES_METHOD, {
      sourceThreadId: sharedThread,
    });
    expect(sendRequest).toHaveBeenNthCalledWith(3, THREAD_HANDOFF_CAPABILITIES_METHOD, {
      sourceThreadId: localThread,
    });
  });

  it("validates and sends Host extension asset, settings, and backend invoke RPCs", async () => {
    const asset = { mimeType: "image/png", base64: "AAAA", digest: "a".repeat(64) };
    const settings = { settingsRevision: 2, values: { opacity: 0.85, theme: "aurora" } };
    const values = { opacity: 0.6, darkBlur: true };
    const saved = { settingsRevision: 3, values };
    const result = { result: { ok: true } };
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce(asset)
      .mockResolvedValueOnce(settings)
      .mockResolvedValueOnce(saved)
      .mockResolvedValueOnce(result);
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Synthetic Host extension client was not created");

    const id = "aurora-theme";
    const path = "assets/wallpaper.png";
    const write = { id, expectedSettingsRevision: settings.settingsRevision, values };
    const invoke = { id, method: "stats.summary", params: { range: "7d" } };
    await expect(client.readHostExtensionAsset?.({ id, path })).resolves.toEqual(asset);
    await expect(client.readHostExtensionAsset?.({ id, path: "../secret.png" })).rejects.toThrow();
    await expect(client.getHostExtensionSettings?.({ id })).resolves.toEqual(settings);
    await expect(client.setHostExtensionSettings?.(write)).resolves.toEqual(saved);
    await expect(client.invokeHostExtensionBackend?.(invoke)).resolves.toEqual(result);
    await expect(client.invokeHostExtensionBackend?.({ id, method: "   " })).rejects.toThrow();

    expect(sendRequest.mock.calls).toEqual([
      [HOST_EXTENSIONS_RPC.asset, { id, path }],
      [HOST_EXTENSIONS_RPC.settingsGet, { id }],
      [HOST_EXTENSIONS_RPC.settingsSet, write],
      [HOST_EXTENSIONS_RPC.backendInvoke, invoke],
    ]);
  });

  it.each(["code", "jsonRpcCode"])(
    "retries groups/list without includeThreads only for invalid params in %s",
    async (key) => {
      const invalid = Object.assign(new Error("Invalid params"), { [key]: -32602 });
      const unavailable = Object.assign(new Error("Host unavailable"), { [key]: -32000 });
      const sendRequest = vi
        .fn()
        .mockRejectedValueOnce(invalid)
        .mockResolvedValueOnce({ rooms: [] })
        .mockRejectedValueOnce(unavailable)
        .mockRejectedValueOnce(invalid);
      const client = createRendererModelClient([{ sendRequest }]);
      if (!client) throw new Error("Synthetic Desktop surface client was not created");

      const method = "codexhost/groups/list";
      const params = { includeThreads: true };
      await expect(client.sendDesktopSurfaceRequest?.(method, params)).resolves.toEqual({
        rooms: [],
      });
      await expect(client.sendDesktopSurfaceRequest?.(method, params)).rejects.toBe(unavailable);
      await expect(client.sendDesktopSurfaceRequest?.(method, {})).rejects.toBe(invalid);
      expect(sendRequest.mock.calls).toEqual([
        [method, params],
        [method, {}],
        [method, params],
        [method, {}],
      ]);
    },
  );

  it("enforces the Desktop surface method allowlist, starts Role threads, and forwards groups changed events", async () => {
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({ rooms: [] })
      .mockResolvedValueOnce({ roomId: "11111111-1111-4111-8111-111111111111", members: [] })
      .mockResolvedValueOnce({
        roomId: "11111111-1111-4111-8111-111111111111",
        memberId: "22222222-2222-4222-8222-222222222222",
        threadId: "thread-1",
        configuration: { effectivePermissionModeId: ":workspace" },
      })
      .mockResolvedValueOnce({ parents: { "t-2": "t-1" } });
    let capturedHandler: ((notification: unknown) => void) | undefined;
    const addNotificationCallback = vi.fn(
      (_method: string, handler: (notification: unknown) => void) => {
        capturedHandler = handler;
        return () => {
          capturedHandler = undefined;
        };
      },
    );
    const client = createRendererModelClient([{ sendRequest, addNotificationCallback }]);
    if (!client) throw new Error("Synthetic Desktop surface client was not created");

    await expect(client.sendDesktopSurfaceRequest?.("codexhost/groups/list", {})).resolves.toEqual({
      rooms: [],
    });
    await expect(
      client.sendDesktopSurfaceRequest?.("codexhost/groups/member/config/inspect", {
        roomId: "11111111-1111-4111-8111-111111111111",
      }),
    ).resolves.toBeDefined();
    await expect(
      client.sendDesktopSurfaceRequest?.("codexhost/groups/member/config/update", {
        roomId: "11111111-1111-4111-8111-111111111111",
        memberId: "22222222-2222-4222-8222-222222222222",
        permissionModeId: ":workspace",
      }),
    ).resolves.toBeDefined();
    await expect(
      client.sendDesktopSurfaceRequest?.("codexhost/thread/tree/read", {}),
    ).resolves.toEqual({
      parents: { "t-2": "t-1" },
    });
    await expect(
      client.sendDesktopSurfaceRequest?.("codexhost/groups/interactions/list", {
        roomId: "11111111-1111-4111-8111-111111111111",
      }),
    ).resolves.toBeUndefined();
    await expect(
      client.sendDesktopSurfaceRequest?.("codexhost/groups/interactions/respond", {
        roomId: "11111111-1111-4111-8111-111111111111",
        memberId: "22222222-2222-4222-8222-222222222222",
        requestId: "req-1",
        epoch: "epoch-1",
        result: { answers: {} },
      }),
    ).resolves.toBeUndefined();
    await expect(
      client.sendDesktopSurfaceRequest?.("codexhost/groups/interactions/record-answer", {}),
    ).rejects.toThrow(/Unsupported Desktop surface method/u);
    await expect(client.sendDesktopSurfaceRequest?.("arbitrary/evil/method", {})).rejects.toThrow(
      /Unsupported Desktop surface method/u,
    );
    expect(sendRequest.mock.calls).toEqual([
      ["codexhost/groups/list", {}],
      [
        "codexhost/groups/member/config/inspect",
        { roomId: "11111111-1111-4111-8111-111111111111" },
      ],
      [
        "codexhost/groups/member/config/update",
        {
          roomId: "11111111-1111-4111-8111-111111111111",
          memberId: "22222222-2222-4222-8222-222222222222",
          permissionModeId: ":workspace",
        },
      ],
      ["codexhost/thread/tree/read", {}],
      ["codexhost/groups/interactions/list", { roomId: "11111111-1111-4111-8111-111111111111" }],
      [
        "codexhost/groups/interactions/respond",
        {
          roomId: "11111111-1111-4111-8111-111111111111",
          memberId: "22222222-2222-4222-8222-222222222222",
          requestId: "req-1",
          epoch: "epoch-1",
          result: { answers: {} },
        },
      ],
    ]);

    const received: { roomId?: string }[] = [];
    const unsubscribe = client.subscribeGroupsChanged?.((event) => received.push(event));
    capturedHandler?.({ method: "codexhost/groups/changed", params: { roomId: "room-7" } });
    capturedHandler?.({ method: "codexhost/groups/changed", params: {} });
    expect(received).toEqual([{ roomId: "room-7" }, {}]);
    unsubscribe?.();

    const interactionEvents: { threadId?: string }[] = [];
    const handlersByMethod = new Map<string, (notification: unknown) => void>();
    const multiAddNotification = vi.fn(
      (method: string, handler: (notification: unknown) => void) => {
        handlersByMethod.set(method, handler);
        return () => {
          handlersByMethod.delete(method);
        };
      },
    );
    const interactionClient = createRendererModelClient([
      { sendRequest, addNotificationCallback: multiAddNotification },
    ]);
    const unsubInteractions = interactionClient?.subscribeInteractionsChanged?.((event) =>
      interactionEvents.push(event),
    );
    handlersByMethod.get("codexhost/thread/questions/updated")?.({
      method: "codexhost/thread/questions/updated",
      params: { threadId: "t-q1" },
    });
    handlersByMethod.get("item/tool/requestUserInput")?.({
      method: "item/tool/requestUserInput",
      params: { threadId: "t-q2" },
    });
    handlersByMethod.get("serverRequest/resolved")?.({
      method: "serverRequest/resolved",
      params: { threadId: "t-q1" },
    });
    expect(interactionEvents).toEqual([
      { threadId: "t-q1" },
      { threadId: "t-q2" },
      { threadId: "t-q1" },
    ]);
    unsubInteractions?.();
    expect(handlersByMethod.size).toBe(0);

    let treeChanged = 0;
    const unsubscribeTree = client.subscribeThreadTreeChanged?.(() => {
      treeChanged += 1;
    });
    capturedHandler?.({ method: "codexhost/thread/tree/changed", params: {} });
    capturedHandler?.({ method: "codexhost/groups/changed", params: {} });
    expect(treeChanged).toBe(1);
    unsubscribeTree?.();
  });

  it("reads Desktop thread route presence and attached Side Chat source without conflating plain forks", async () => {
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({ thread: { id: "plain-thread", cwd: "/repo" } })
      .mockResolvedValueOnce({
        thread: { id: "ext-side-chat", attachedToThreadId: "ext-main", forkedFromId: "ext-main" },
      })
      .mockResolvedValueOnce({
        thread: {
          id: "codex-side-chat",
          attachedToThreadId: "codex-main",
          forkedFromId: "codex-main",
        },
      })
      .mockResolvedValueOnce({
        thread: { id: "normal-fork", forkedFromId: "codex-main" },
      })
      .mockResolvedValueOnce({ thread: null });
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Synthetic route client was not created");

    await expect(client.readDesktopThreadRoute?.("plain-thread")).resolves.toEqual({
      exists: true,
    });
    await expect(client.readDesktopThreadRoute?.("ext-side-chat")).resolves.toEqual({
      exists: true,
      attachedToThreadId: "ext-main",
    });
    await expect(client.readDesktopThreadRoute?.("codex-side-chat")).resolves.toEqual({
      exists: true,
      attachedToThreadId: "codex-main",
    });
    await expect(client.readDesktopThreadRoute?.("normal-fork")).resolves.toEqual({
      exists: true,
    });
    await expect(client.readDesktopThreadRoute?.("missing-thread")).resolves.toEqual({
      exists: false,
    });
    expect(sendRequest).toHaveBeenCalledWith("thread/read", {
      threadId: "ext-side-chat",
      includeTurns: false,
    });
  });

  it("falls back once on -32602 when an older Host rejects includeRoleSnapshots in ownership/list", async () => {
    const sendRequest = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("Invalid params"), { code: -32602 }))
      .mockResolvedValueOnce({
        threads: [{ threadId: "thread-1", owner: "external", harnessId: "pi" }],
      })
      .mockResolvedValueOnce({
        threads: [{ threadId: "thread-2", owner: "codex" }],
      });
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Client was not created");

    await expect(
      client.listThreadOwnership({
        threadIds: [hostThreadIdSchema.parse("thread-1")],
        includeRoleSnapshots: true,
      }),
    ).resolves.toEqual({
      threads: [{ threadId: "thread-1", owner: "external", harnessId: "pi" }],
    });
    await expect(
      client.listThreadOwnership({
        threadIds: [hostThreadIdSchema.parse("thread-2")],
        includeRoleSnapshots: true,
      }),
    ).resolves.toEqual({
      threads: [{ threadId: "thread-2", owner: "codex" }],
    });

    expect(sendRequest).toHaveBeenNthCalledWith(1, THREAD_OWNERSHIP_LIST_METHOD, {
      threadIds: ["thread-1"],
      includeRoleSnapshots: true,
    });
    expect(sendRequest).toHaveBeenNthCalledWith(2, THREAD_OWNERSHIP_LIST_METHOD, {
      threadIds: ["thread-1"],
    });
    expect(sendRequest).toHaveBeenNthCalledWith(3, THREAD_OWNERSHIP_LIST_METHOD, {
      threadIds: ["thread-2"],
    });
  });

  it("allows every method in GROUPS_RPC_METHODS and turn interruption helpers on Desktop surfaces", async () => {
    const sendRequest = vi.fn(async () => ({ ok: true }));
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Synthetic Desktop surface client was not created");

    for (const method of GROUPS_RPC_METHODS) {
      await expect(
        client.sendDesktopSurfaceRequest?.(method, {}),
        `ALLOWED_DESKTOP_SURFACE_METHODS missing ${method}`,
      ).resolves.toEqual({ ok: true });
    }
    for (const method of ["thread/read", "thread/turns/list", "turn/interrupt"]) {
      await expect(client.sendDesktopSurfaceRequest?.(method, {})).resolves.toEqual({ ok: true });
    }
  });

  it("allows Desktop group attachment/file RPCs up to 10 MiB base64 and guards oversized uploads", async () => {
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({
        attachment: {
          kind: "file",
          attachmentId: "web-file:abc/demo.bin",
          name: "demo.bin",
          path: "/tmp/demo.bin",
          bytes: 10 * 1024 * 1024,
        },
      })
      .mockResolvedValueOnce({
        mediaType: "image/png",
        dataBase64: "AAAA",
        bytes: 3,
      })
      .mockResolvedValueOnce({ opened: true })
      .mockRejectedValueOnce(Object.assign(new Error("Method not found"), { code: -32601 }));
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Synthetic Desktop surface client was not created");

    const maxBase64 = "A".repeat(GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH);
    await expect(
      client.sendDesktopSurfaceRequest?.(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
        roomId: "11111111-1111-4111-8111-111111111111",
        name: "demo.bin",
        dataBase64: maxBase64,
      }),
    ).resolves.toMatchObject({ attachment: { name: "demo.bin" } });

    await expect(
      client.sendDesktopSurfaceRequest?.(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
        roomId: "11111111-1111-4111-8111-111111111111",
        name: "too-big.bin",
        dataBase64: `${maxBase64}AAAA`,
      }),
    ).rejects.toThrow(/10 MiB/u);
    expect(sendRequest).toHaveBeenCalledTimes(1);

    await expect(
      client.sendDesktopSurfaceRequest?.(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, {
        roomId: "11111111-1111-4111-8111-111111111111",
        attachmentId: "web-image:deadbeef.png",
      }),
    ).resolves.toMatchObject({ mediaType: "image/png" });

    await expect(
      client.sendDesktopSurfaceRequest?.(GROUPS_OPEN_LOCAL_FILE_METHOD, {
        roomId: "11111111-1111-4111-8111-111111111111",
        path: "/workspace/demo.txt",
        mode: "reveal",
      }),
    ).resolves.toEqual({ opened: true });

    await expect(
      client.sendDesktopSurfaceRequest?.(GROUPS_OPEN_LOCAL_FILE_METHOD, {
        roomId: "11111111-1111-4111-8111-111111111111",
        path: "/workspace/demo.txt",
        mode: "open",
      }),
    ).rejects.toMatchObject({
      name: "RendererMethodUnavailableError",
      code: -32601,
    });
  });

  it("allowlists read-only workspace file RPCs and surfaces legacy Host -32601 clearly", async () => {
    const scope = { kind: "groupRoom", roomId: "11111111-1111-4111-8111-111111111111" };
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({ contractVersion: 1, path: "", entries: [], truncated: false })
      .mockResolvedValueOnce({
        contractVersion: 1,
        path: "README.md",
        name: "README.md",
        type: "file",
        version: "1:1:5:1:1",
        size: 5,
        mtimeMs: 1_700_000_000_000,
      })
      .mockResolvedValueOnce({
        contractVersion: 1,
        path: "README.md",
        size: 5,
        version: "1:1:5:1:1",
        mtimeMs: 1_700_000_000_000,
        kind: "text",
        offset: 1,
        text: "hello",
        lines: 1,
        eof: true,
      })
      .mockRejectedValueOnce(Object.assign(new Error("Method not found"), { code: -32601 }));
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Synthetic Desktop surface client was not created");

    await expect(
      client.sendDesktopSurfaceRequest?.(WORKSPACE_FILES_LIST_METHOD, { scope }),
    ).resolves.toMatchObject({ contractVersion: 1, entries: [] });
    await expect(
      client.sendDesktopSurfaceRequest?.(WORKSPACE_FILES_STAT_METHOD, { scope, path: "README.md" }),
    ).resolves.toMatchObject({ type: "file", size: 5 });
    await expect(
      client.sendDesktopSurfaceRequest?.(WORKSPACE_FILES_READ_METHOD, { scope, path: "README.md" }),
    ).resolves.toMatchObject({ kind: "text", text: "hello" });

    // Mutation/unlisted workspace file methods remain blocked by the Desktop surface allowlist
    await expect(
      client.sendDesktopSurfaceRequest?.("codexhost/workspace/files/write", {
        scope,
        path: "a.txt",
      }),
    ).rejects.toThrow(/Unsupported Desktop surface method/u);

    // Older Host returning -32601 is surfaced as RendererMethodUnavailableError
    let unsupportedError: unknown;
    try {
      await client.sendDesktopSurfaceRequest?.(WORKSPACE_FILES_LIST_METHOD, { scope });
    } catch (error) {
      unsupportedError = error;
    }
    expect(unsupportedError).toMatchObject({
      name: "RendererMethodUnavailableError",
      code: -32601,
    });
    expect(isUnsupportedWorkspaceFilesRpcError(unsupportedError)).toBe(true);
  });

  it("reads an existing thread's cwd via metadata-only thread/read", async () => {
    const threadId = hostThreadIdSchema.parse("thread-cwd-1");
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({ thread: { id: threadId, cwd: "/repo/project-a" } })
      .mockResolvedValueOnce({ thread: { id: "other-thread", cwd: "/repo/wrong" } })
      .mockResolvedValueOnce({ thread: { id: threadId, cwd: "   " } });
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client?.readThreadCwd) throw new Error("Missing readThreadCwd");

    await expect(client.readThreadCwd(threadId)).resolves.toBe("/repo/project-a");
    await expect(client.readThreadCwd(threadId)).resolves.toBeNull();
    await expect(client.readThreadCwd(threadId)).resolves.toBeNull();
    expect(sendRequest.mock.calls).toEqual([
      ["thread/read", { threadId, includeTurns: false }],
      ["thread/read", { threadId, includeTurns: false }],
      ["thread/read", { threadId, includeTurns: false }],
    ]);
  });
});
