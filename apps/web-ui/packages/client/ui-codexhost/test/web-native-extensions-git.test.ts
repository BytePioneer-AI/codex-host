// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import {
  WEB_GIT_ERROR_CODES,
  WEB_GIT_METHODS,
  WEB_GIT_READONLY_METHODS,
  type HostExtensionRuntimeEntry,
  type WebGitReadonlyMethod,
} from "@codexhost/shared-contracts";
import { createWebExtensionApi } from "../src/client/native-extensions/api.ts";
import {
  callWebExtensionGitRpc,
  createWebExtensionGitApi,
  WebExtensionGitError,
} from "../src/client/native-extensions/git-readonly.ts";
import type { WebNativeExtensionRpcClient } from "../src/client/native-extensions/rpc.ts";

function createEntry(): HostExtensionRuntimeEntry {
  return {
    id: "git-workbench-ext",
    activationId: "00000000-0000-4000-8000-000000000002",
    digest: "b".repeat(64),
    installedAt: "2026-12-24T00:00:00.000Z",
    settingsRevision: 1,
    manifest: {
      manifestVersion: 2,
      id: "git-workbench-ext",
      name: { en: "Git Workbench", "zh-CN": "Git 工作台" },
      version: "1.0.0",
      description: { en: "Read-only Git panel", "zh-CN": "只读 Git 面板" },
      web: { apiVersion: 1, entry: "web/index.mjs" },
    },
  };
}

function createMockCtx(): ClientContext {
  return {
    get: () => undefined,
  } as unknown as ClientContext;
}

describe("WebExtensionApi.git read-only interface", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("declares frozen read-only capabilities with separate SSH and Remote Peer transports", () => {
    const rpc: WebNativeExtensionRpcClient = {
      snapshot: vi.fn(),
      settingsGet: vi.fn(),
      settingsSet: vi.fn(),
      backendInvoke: vi.fn(),
      gitReadonly: vi.fn(),
    };
    const managed = createWebExtensionApi({
      ctx: createMockCtx(),
      document,
      entry: createEntry(),
      rpc,
      gitCapabilities: {
        ssh: { supported: false, readOnly: true },
        remotePeer: { supported: true, readOnly: true },
      },
      onSettingsRevisionObserved: () => undefined,
    });

    const git = managed.api.git;
    if (!git) throw new Error("expected api.git to be defined");
    expect(Object.isFrozen(git)).toBe(true);
    expect(Object.isFrozen(git.capabilities)).toBe(true);
    expect(Object.isFrozen(git.capabilities.transports)).toBe(true);
    expect(Object.isFrozen(git.capabilities.operations)).toBe(true);
    expect(git.capabilities.readOnly).toBe(true);
    expect(git.capabilities.transports).toEqual({
      ssh: { supported: false, readOnly: true },
      remotePeer: { supported: true, readOnly: true },
    });
    expect(git.capabilities.operations).toEqual([...WEB_GIT_READONLY_METHODS]);
    expect("stage" in git).toBe(false);
    expect("commit" in git).toBe(false);
    expect("checkout" in git).toBe(false);
    managed.reclaim();
  });

  it("validates inputs, sanitizes read-only flags, and clones snapshots across all 6 read-only methods", async () => {
    const sourceRepos = {
      workspaceRoot: "/remote/app",
      repos: [
        {
          repoRoot: "/remote/app",
          name: "app",
          displayPath: "/remote/app",
          kind: "current" as const,
          branch: "feat/remote",
          canWrite: true,
          removable: true,
        },
      ],
      defaultRepoRoot: "/remote/app",
      transport: "remote-peer" as const,
    };
    const sourceStatus = {
      isGitRepo: true,
      repoRoot: "/remote/app",
      branch: "feat/remote",
      detached: false,
      headSha: "abcdef1",
      ahead: 1,
      behind: 0,
      staged: [{ path: "src/a.ts", status: "modified" as const, additions: 3, deletions: 1 }],
      unstaged: [{ path: "src/b.ts", status: "untracked" as const }],
      conflicted: [],
      stagedTotals: { additions: 3, deletions: 1 },
      unstagedTotals: { additions: 0, deletions: 0 },
      canWrite: true,
      transport: "remote-peer" as const,
    };

    const gitReadonly = vi.fn(async (method: WebGitReadonlyMethod) => {
      switch (method) {
        case WEB_GIT_METHODS.repos:
          return sourceRepos;
        case WEB_GIT_METHODS.status:
          return sourceStatus;
        case WEB_GIT_METHODS.branches:
          return {
            current: "feat/remote",
            detached: false,
            local: [{ name: "feat/remote", current: true }],
            remote: [{ name: "origin/main", current: false }],
          };
        case WEB_GIT_METHODS.log:
          return {
            commits: [
              {
                sha: "0123456789abcdef",
                shortSha: "0123456",
                parents: [],
                subject: "feat: remote git",
                authorName: "Author",
                authoredAt: "2026-12-24T00:00:00Z",
                refs: [{ kind: "head" as const, name: "HEAD" }],
              },
            ],
            hasMore: true,
          };
        case WEB_GIT_METHODS.commitFiles:
          return {
            sha: "0123456789abcdef",
            shortSha: "0123456",
            subject: "feat: remote git",
            authorName: "Author",
            authoredAt: "2026-12-24T00:00:00Z",
            files: [{ path: "src/a.ts", status: "modified" as const }],
          };
        case WEB_GIT_METHODS.diff:
          return {
            path: "src/a.ts",
            status: "modified" as const,
            scope: "staged" as const,
            binary: false,
            tooLarge: false,
            totalLines: 4,
            additions: 1,
            deletions: 0,
            patch: "@@ -1 +1,2 @@\n+added\n",
          };
      }
    });

    const managed = createWebExtensionApi({
      ctx: createMockCtx(),
      document,
      entry: createEntry(),
      rpc: {
        snapshot: vi.fn(),
        settingsGet: vi.fn(),
        settingsSet: vi.fn(),
        backendInvoke: vi.fn(),
        gitReadonly: gitReadonly as WebNativeExtensionRpcClient["gitReadonly"],
      },
      onSettingsRevisionObserved: () => undefined,
    });

    const git = managed.api.git;
    if (!git) throw new Error("expected api.git to be defined");
    const sessionId = "web-remote:remote-peer:peer-1:thread-1";

    const repos = await git.repos({ sessionId });
    const firstRepo = repos.repos[0];
    if (!firstRepo) throw new Error("expected repo entry");
    expect(firstRepo.canWrite).toBe(false);
    expect(firstRepo.removable).toBe(false);
    firstRepo.name = "mutated";
    expect(sourceRepos.repos[0]?.name).toBe("app");

    const status = await git.status({ sessionId, repoPath: "/remote/app" });
    expect(status.canWrite).toBe(false);
    expect(status.branch).toBe("feat/remote");
    expect(status.staged[0]?.path).toBe("src/a.ts");

    const branches = await git.branches({ sessionId, repoPath: "/remote/app" });
    expect(branches.current).toBe("feat/remote");

    const log = await git.log({ sessionId, limit: 20, skip: 0 });
    expect(log.commits).toHaveLength(1);
    expect(log.hasMore).toBe(true);

    const commitFiles = await git.commitFiles({ sessionId, sha: "0123456789abcdef" });
    expect(commitFiles.files[0]?.path).toBe("src/a.ts");

    const diff = await git.diff({ sessionId, path: "src/a.ts", scope: "staged" });
    expect(diff.patch).toContain("+added");
    expect(gitReadonly).toHaveBeenCalledTimes(6);

    managed.reclaim();
  });

  it("rejects invalid paths, SHAs, pagination bounds, write methods, and unloaded activations", async () => {
    const gitReadonly = vi.fn();
    const managed = createWebExtensionApi({
      ctx: createMockCtx(),
      document,
      entry: createEntry(),
      rpc: {
        snapshot: vi.fn(),
        settingsGet: vi.fn(),
        settingsSet: vi.fn(),
        backendInvoke: vi.fn(),
        gitReadonly,
      },
      onSettingsRevisionObserved: () => undefined,
    });
    const git = managed.api.git;
    if (!git) throw new Error("expected api.git to be defined");

    await expect(git.repos({ sessionId: "" })).rejects.toMatchObject({
      code: WEB_GIT_ERROR_CODES.invalidRequest,
    });
    await expect(git.repos({ sessionId: "bad\nid" })).rejects.toMatchObject({
      code: WEB_GIT_ERROR_CODES.invalidRequest,
    });
    await expect(
      git.diff({ sessionId: "s1", path: "../secret.txt", scope: "unstaged" }),
    ).rejects.toMatchObject({ code: WEB_GIT_ERROR_CODES.invalidPath });
    await expect(
      git.diff({ sessionId: "s1", path: ".git/config", scope: "unstaged" }),
    ).rejects.toMatchObject({ code: WEB_GIT_ERROR_CODES.invalidPath });
    await expect(
      git.diff({ sessionId: "s1", path: ".git./config", scope: "unstaged" }),
    ).rejects.toMatchObject({ code: WEB_GIT_ERROR_CODES.invalidPath });
    await expect(
      git.diff({ sessionId: "s1", path: ".git:$INDEX_ALLOCATION/config", scope: "unstaged" }),
    ).rejects.toMatchObject({ code: WEB_GIT_ERROR_CODES.invalidPath });
    await expect(
      git.diff({ sessionId: "s1", path: "GIT~1/config", scope: "unstaged" }),
    ).rejects.toMatchObject({ code: WEB_GIT_ERROR_CODES.invalidPath });
    await expect(
      git.diff({ sessionId: "s1", path: "src/a.ts", scope: "commit" }),
    ).rejects.toMatchObject({ code: WEB_GIT_ERROR_CODES.invalidRequest });
    await expect(git.commitFiles({ sessionId: "s1", sha: "--all" })).rejects.toMatchObject({
      code: WEB_GIT_ERROR_CODES.invalidRequest,
    });
    await expect(git.log({ sessionId: "s1", limit: 250 })).rejects.toMatchObject({
      code: WEB_GIT_ERROR_CODES.invalidRequest,
    });
    await expect(git.log({ sessionId: "s1", skip: 200_000 })).rejects.toMatchObject({
      code: WEB_GIT_ERROR_CODES.invalidRequest,
    });
    expect(gitReadonly).not.toHaveBeenCalled();

    // Runtime allowlist blocks non-readonly methods even if called directly via transport
    await expect(
      callWebExtensionGitRpc(
        WEB_GIT_METHODS.commit as unknown as WebGitReadonlyMethod,
        { sessionId: "s1" } as never,
      ),
    ).rejects.toMatchObject({
      code: WEB_GIT_ERROR_CODES.remoteUnsupported,
    });

    // Unloading extension aborts in-flight calls and blocks subsequent calls
    let observedSignal: AbortSignal | undefined;
    gitReadonly.mockImplementationOnce(
      (_method: string, _params: unknown, signal?: AbortSignal) => {
        observedSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        });
      },
    );
    const inFlight = git.repos({ sessionId: "s1" });
    expect(observedSignal?.aborted).toBe(false);
    managed.reclaim();
    expect(observedSignal?.aborted).toBe(true);
    await expect(inFlight).rejects.toThrow(/Aborted|unloading/iu);
    await expect(git.repos({ sessionId: "s1" })).rejects.toThrow(/unloading|aborted/iu);
  });

  it("preserves structured offline, permission-denied, unsupported, and not-repo errors from HTTP RPC", async () => {
    const cases = [
      {
        code: WEB_GIT_ERROR_CODES.remoteOffline,
        reason: "remote-offline",
        transport: "ssh" as const,
        message: "Remote SSH host is offline.",
      },
      {
        code: WEB_GIT_ERROR_CODES.permissionDenied,
        reason: "permission-denied",
        transport: "remote-peer" as const,
        message: "Remote peer rejected access.",
      },
      {
        code: WEB_GIT_ERROR_CODES.remoteUnsupported,
        reason: "upgrade-required",
        transport: "remote-peer" as const,
        message: "Upgrade required.",
      },
      {
        code: WEB_GIT_ERROR_CODES.notRepo,
        reason: "not-repo",
        transport: "ssh" as const,
        message: "Not a Git repository.",
      },
    ];

    for (const item of cases) {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: "server-response",
            rpcId: "r1",
            result: {
              ok: false,
              error: {
                code: item.code,
                message: item.message,
                details: { reason: item.reason, transport: item.transport },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      let caught: unknown;
      try {
        await callWebExtensionGitRpc(WEB_GIT_METHODS.branches, {
          sessionId: "web-remote:remote-peer:peer-1:t1",
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(WebExtensionGitError);
      const err = caught as WebExtensionGitError;
      expect(err.code).toBe(item.code);
      expect(err.reason).toBe(item.reason);
      expect(err.transport).toBe(item.transport);
      expect(err.message).toBe(item.message);
    }

    // HTTP 403 maps cleanly to git/permission-denied
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
    await expect(
      callWebExtensionGitRpc(WEB_GIT_METHODS.repos, { sessionId: "s1" }),
    ).rejects.toMatchObject({
      code: WEB_GIT_ERROR_CODES.permissionDenied,
      reason: "permission-denied",
    });

    // Mid-body AbortError during response.json() is preserved instead of mapped to git/command-failed
    const abortController = new AbortController();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        abortController.abort();
        throw new DOMException("Aborted", "AbortError");
      },
    } as unknown as Response);
    await expect(
      callWebExtensionGitRpc(WEB_GIT_METHODS.repos, { sessionId: "s1" }, abortController.signal),
    ).rejects.toMatchObject({ name: "AbortError" });

    // Without a transport and without explicit capabilities, api.git defaults remote transports to unsupported
    const noTransportApi = createWebExtensionGitApi({
      extensionId: "ext-no-transport",
      signal: new AbortController().signal,
      guard: () => {},
    });
    expect(noTransportApi.capabilities.transports).toEqual({
      ssh: { supported: false, readOnly: true },
      remotePeer: { supported: false, readOnly: true },
    });
  });
});
