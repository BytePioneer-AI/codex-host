import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  WEB_GIT_ERROR_CODES,
  WEB_GIT_METHODS,
  webGitBranchesResultSchema,
  webGitCommitFilesResultSchema,
  webGitDiffResultSchema,
  webGitLogResultSchema,
  webGitReposResultSchema,
  webGitStatusResultSchema,
} from "@codexhost/shared-contracts";
import { peerEndpoint } from "../src/peer-manifest.ts";
import { PEER_GIT_READONLY_HEADER, servePeerGitReadonly } from "../src/peer-git-readonly-http.ts";
import {
  RemoteGitReadonly,
  type RemoteGitReadonlySessionResolver,
} from "../src/remote-git-readonly.ts";
import type { PeerWorkspaceFileEndpoint } from "../src/remote-peer-workspace-files.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import { DataDir } from "../src/store.ts";
import { RpcError, RpcRegistry } from "../src/transport.ts";
import { WebGit } from "../src/web-git.ts";
import { Workspaces } from "../src/workspaces.ts";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  return stdout.trim();
}

async function initTempRepo(dir: string, branch: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await runGit(dir, ["init", "-b", branch]);
  await runGit(dir, ["config", "user.name", "Test Author"]);
  await runGit(dir, ["config", "user.email", "test@example.com"]);
  await runGit(dir, ["config", "core.autocrlf", "false"]);
}

async function startHttpServer(
  handler: RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

function makeEndpoint(
  origin: string,
  overrides: {
    peerId?: string;
    transportKind?: PeerWorkspaceFileEndpoint["record"]["transportKind"];
    enabled?: boolean;
    state?: PeerWorkspaceFileEndpoint["state"];
    token?: string;
    gitReadonly?: 1 | undefined;
    manifest?: PeerWorkspaceFileEndpoint["manifest"];
  } = {},
): PeerWorkspaceFileEndpoint {
  const hasGitCap = "gitReadonly" in overrides ? overrides.gitReadonly : 1;
  return {
    record: {
      peerId: overrides.peerId ?? "peer-1",
      name: "Remote Host",
      origin,
      transportKind: overrides.transportKind ?? "lan",
      token: overrides.token ?? "super-secret-peer-token",
      enabled: overrides.enabled ?? true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    state: overrides.state ?? "connected",
    manifest:
      "manifest" in overrides
        ? overrides.manifest
        : {
            version: "0.59.0",
            platform: process.platform,
            hostname: "remote-box",
            epoch: "epoch-1",
            projects: [],
            capabilities: {
              attachments: 1,
              workspaceFiles: 1,
              ...(hasGitCap === 1 ? { gitReadonly: 1 } : {}),
            },
          },
  };
}

test("Routes local vs Remote Peer vs Desktop SSH sessions cleanly without ever falling back locally", async () => {
  const outer = await mkdtemp(join(tmpdir(), "ch-remote-git-e2e-"));
  const localRepo = join(outer, "local", "same-app");
  const peerRepo = join(outer, "peer", "same-app");
  const sshRepo = join(outer, "ssh", "same-app");
  const peerNonGit = join(outer, "peer", "plain-folder");

  try {
    // Local repo on Hub
    await initTempRepo(localRepo, "local-main");
    await writeFile(join(localRepo, "index.ts"), "export const host = 'local-v1';\n", "utf8");
    await runGit(localRepo, ["add", "index.ts"]);
    await runGit(localRepo, ["commit", "-m", "local init"]);
    await writeFile(join(localRepo, "index.ts"), "export const host = 'local-dirty';\n", "utf8");

    // Remote Peer repo with identical folder/file names but distinct branch/content
    await initTempRepo(peerRepo, "peer-feature");
    await writeFile(join(peerRepo, "index.ts"), "export const host = 'peer-v1';\n", "utf8");
    await runGit(peerRepo, ["add", "index.ts"]);
    await runGit(peerRepo, ["commit", "-m", "peer init"]);
    const peerCommitSha = await runGit(peerRepo, ["rev-parse", "HEAD"]);
    await writeFile(join(peerRepo, "index.ts"), "export const host = 'peer-dirty';\n", "utf8");
    await mkdir(peerNonGit, { recursive: true });

    // Desktop SSH repo with identical folder/file names but distinct branch/content
    await initTempRepo(sshRepo, "ssh-hotfix");
    await writeFile(join(sshRepo, "index.ts"), "export const host = 'ssh-v1';\n", "utf8");
    await runGit(sshRepo, ["add", "index.ts"]);
    await runGit(sshRepo, ["commit", "-m", "ssh init"]);
    await writeFile(join(sshRepo, "index.ts"), "export const host = 'ssh-dirty';\n", "utf8");

    const peerRoots: Record<string, string> = {
      "peer-t1": peerRepo,
      "peer-nongit": peerNonGit,
    };
    const peerWebGit = new WebGit({
      fileWorkspaceRoot: (id) => peerRoots[id],
      ensureLocalWorkspaceRoot: async (id) => peerRoots[id],
    });
    const peerToken = "peer-bearer-secret-123";
    let peerAuthSeen = "";
    const peerServer = await startHttpServer((req, res) => {
      peerAuthSeen = req.headers.authorization ?? "";
      if (req.headers.authorization !== `Bearer ${peerToken}`) {
        res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}');
        return;
      }
      if ((req.url ?? "").split("?")[0] === "/api/peer/v1/git/rpc") {
        void servePeerGitReadonly(req, res, {
          enabled: true,
          webGit: peerWebGit,
          resolveWorkspaceRoot: (id) => peerRoots[id],
        });
        return;
      }
      res.writeHead(404).end();
    });

    const sshWebGit = new WebGit({
      fileWorkspaceRoot: (id) => (id === "ssh-t1" ? sshRepo : undefined),
      ensureLocalWorkspaceRoot: async (id) => (id === "ssh-t1" ? sshRepo : undefined),
    });
    const sshToken = "ssh-bearer-secret-456";
    const sshServer = await startHttpServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${sshToken}`) {
        res.writeHead(401).end();
        return;
      }
      if ((req.url ?? "").split("?")[0] === "/api/peer/v1/git/rpc") {
        void servePeerGitReadonly(req, res, {
          enabled: true,
          webGit: sshWebGit,
          resolveWorkspaceRoot: (id) => (id === "ssh-t1" ? sshRepo : undefined),
        });
        return;
      }
      res.writeHead(404).end();
    });

    try {
      let peerEndpointObj: PeerWorkspaceFileEndpoint | undefined = makeEndpoint(peerServer.url, {
        peerId: "peer-1",
        transportKind: "lan",
        token: peerToken,
      });
      const sshEndpointObj = makeEndpoint(sshServer.url, {
        peerId: "remote-ssh:devbox",
        transportKind: "ssh",
        token: sshToken,
      });
      const canonicalPeerSession = remoteSessionId("remote-peer:peer-1", "peer-t1");
      const boundDraftSession = "web-remote:draft-bound-1";
      const sshSession = remoteSessionId("remote-ssh:devbox", "ssh-t1");

      const resolver: RemoteGitReadonlySessionResolver = {
        resolveDraftCanonicalId: (sessionId) =>
          sessionId === boundDraftSession
            ? { isDraft: true, canonicalId: canonicalPeerSession, hostId: "remote-peer:peer-1" }
            : { isDraft: false },
        peerClient: (hostId) => (hostId === "remote-peer:peer-1" ? peerEndpointObj : undefined),
        fileEndpoint: async (hostId, threadId) => {
          if (hostId === "remote-ssh:devbox" && threadId === "ssh-t1") return sshEndpointObj;
          throw new RpcError("remote/not-found", "Unknown SSH Thread");
        },
      };

      const localWebGit = new WebGit({
        fileWorkspaceRoot: (id) => (id === "local-1" ? localRepo : undefined),
        ensureLocalWorkspaceRoot: async (id) => (id === "local-1" ? localRepo : undefined),
      });
      const rpc = new RpcRegistry();
      localWebGit.register(rpc);
      const remoteGit = new RemoteGitReadonly(resolver, localWebGit);
      remoteGit.register(rpc);

      // 1. Local session reads local machine's repo and stays writable
      const localStatus = webGitStatusResultSchema.parse(
        (await rpc.dispatch(WEB_GIT_METHODS.status, { args: { sessionId: "local-1" } })).value,
      );
      assert.equal(localStatus.branch, "local-main");
      assert.equal(localStatus.canWrite, true);
      assert.equal(localStatus.transport, "local");

      // 2. Remote Peer session reads peer machine's repo (read-only) with identical filenames
      const peerReposRes = await rpc.dispatch(WEB_GIT_METHODS.repos, {
        args: { sessionId: canonicalPeerSession },
      });
      assert.equal(peerReposRes.ok, true);
      const peerRepos = webGitReposResultSchema.parse(peerReposRes.value);
      assert.equal(peerRepos.transport, "remote-peer");
      assert.deepEqual(peerRepos.remoteCapabilities, {
        ssh: { supported: true, readOnly: true },
        remotePeer: { supported: true, readOnly: true },
      });
      assert.equal(peerRepos.repos.length, 1);
      assert.equal(peerRepos.repos[0]?.canWrite, false);
      assert.equal(peerRepos.repos[0]?.removable, false);
      assert.equal(peerAuthSeen, `Bearer ${peerToken}`);

      const peerStatus = webGitStatusResultSchema.parse(
        (await rpc.dispatch(WEB_GIT_METHODS.status, { args: { sessionId: canonicalPeerSession } }))
          .value,
      );
      assert.equal(peerStatus.branch, "peer-feature");
      assert.equal(peerStatus.canWrite, false);
      assert.equal(peerStatus.transport, "remote-peer");

      const peerDiff = webGitDiffResultSchema.parse(
        (
          await rpc.dispatch(WEB_GIT_METHODS.diff, {
            args: { sessionId: canonicalPeerSession, path: "index.ts", scope: "unstaged" },
          })
        ).value,
      );
      assert.match(peerDiff.patch, /peer-dirty/);
      assert.doesNotMatch(peerDiff.patch, /local-dirty/);

      // Bound draft transparently resolves to canonical remote session
      const draftBranches = webGitBranchesResultSchema.parse(
        (await rpc.dispatch(WEB_GIT_METHODS.branches, { args: { sessionId: boundDraftSession } }))
          .value,
      );
      assert.equal(draftBranches.current, "peer-feature");

      const peerLog = webGitLogResultSchema.parse(
        (await rpc.dispatch(WEB_GIT_METHODS.log, { args: { sessionId: canonicalPeerSession } }))
          .value,
      );
      assert.equal(peerLog.commits[0]?.sha, peerCommitSha);

      const peerCommitFiles = webGitCommitFilesResultSchema.parse(
        (
          await rpc.dispatch(WEB_GIT_METHODS.commitFiles, {
            args: { sessionId: canonicalPeerSession, sha: peerCommitSha },
          })
        ).value,
      );
      assert.equal(peerCommitFiles.files[0]?.path, "index.ts");

      // 3. Desktop SSH session reads SSH machine's repo with transport === "ssh"
      const sshRepos = webGitReposResultSchema.parse(
        (await rpc.dispatch(WEB_GIT_METHODS.repos, { args: { sessionId: sshSession } })).value,
      );
      assert.equal(sshRepos.transport, "ssh");
      assert.equal(sshRepos.repos[0]?.canWrite, false);
      assert.equal(sshRepos.repos[0]?.branch, "ssh-hotfix");

      const sshDiff = webGitDiffResultSchema.parse(
        (
          await rpc.dispatch(WEB_GIT_METHODS.diff, {
            args: { sessionId: sshSession, path: "index.ts", scope: "unstaged" },
          })
        ).value,
      );
      assert.match(sshDiff.patch, /ssh-dirty/);
      assert.doesNotMatch(sshDiff.patch, /local-dirty/);

      // 4. Write methods on remote sessions remain blocked with git/remote-unsupported
      for (const writeMethod of [
        WEB_GIT_METHODS.stage,
        WEB_GIT_METHODS.commit,
        WEB_GIT_METHODS.checkout,
        WEB_GIT_METHODS.push,
        WEB_GIT_METHODS.pull,
        WEB_GIT_METHODS.addRepo,
      ]) {
        const writeRes = await rpc.dispatch(writeMethod, {
          args: {
            sessionId: canonicalPeerSession,
            all: true,
            message: "blocked",
            branch: "main",
            path: await realpath(localRepo),
          },
        });
        assert.equal(writeRes.ok, false);
        assert.equal(writeRes.error.code, WEB_GIT_ERROR_CODES.remoteUnsupported);
      }

      // 5. Remote non-git directory distinguishes not-repo cleanly
      const nonGitSession = remoteSessionId("remote-peer:peer-1", "peer-nongit");
      const nonGitRepos = webGitReposResultSchema.parse(
        (await rpc.dispatch(WEB_GIT_METHODS.repos, { args: { sessionId: nonGitSession } })).value,
      );
      assert.equal(nonGitRepos.repos.length, 0);
      assert.equal(nonGitRepos.reason, "not-repo");
      assert.equal(nonGitRepos.transport, "remote-peer");

      // 6. When remote peer goes offline, query fails with git/remote-offline and NEVER falls back to local repo
      peerEndpointObj = makeEndpoint(peerServer.url, {
        peerId: "peer-1",
        transportKind: "lan",
        token: peerToken,
        state: "offline",
      });
      const offlineRes = await rpc.dispatch(WEB_GIT_METHODS.status, {
        args: { sessionId: canonicalPeerSession, repoPath: await realpath(localRepo) },
      });
      assert.equal(offlineRes.ok, false);
      assert.equal(offlineRes.error.code, WEB_GIT_ERROR_CODES.remoteOffline);
      assert.equal((offlineRes.error.details as { transport?: string }).transport, "remote-peer");
    } finally {
      await peerServer.close();
      await sshServer.close();
    }
  } finally {
    await rm(outer, { recursive: true, force: true });
  }
});

test("Separates SSH vs Remote Peer capability gates, error states, timeouts, response caps, and credential scrubbing", async () => {
  let delayMs = 0;
  let responseMode:
    "ok" | "401" | "404-legacy" | "503-unavailable" | "oversized" | "error-with-creds" = "ok";
  const server = await startHttpServer((req, res) => {
    const respond = () => {
      if (responseMode === "401") {
        res.writeHead(401).end();
        return;
      }
      if (responseMode === "404-legacy") {
        res.writeHead(404).end("not found");
        return;
      }
      if (responseMode === "503-unavailable") {
        res
          .writeHead(503, {
            "content-type": "application/json",
            [PEER_GIT_READONLY_HEADER]: "1",
          })
          .end(
            JSON.stringify({
              type: "server-response",
              rpcId: "unavailable",
              result: {
                ok: false,
                error: {
                  code: WEB_GIT_ERROR_CODES.remoteUnsupported,
                  message: "Read-only remote Git inspection is unavailable on this peer.",
                  details: { reason: "remote-unsupported" },
                },
              },
            }),
          );
        return;
      }
      if (responseMode === "oversized") {
        const body = JSON.stringify({
          type: "server-response",
          rpcId: "ignored",
          result: { ok: true, value: { repos: [], padding: "a".repeat(4096) } },
        });
        res
          .writeHead(200, {
            "content-type": "application/json",
            [PEER_GIT_READONLY_HEADER]: "1",
          })
          .end(body);
        return;
      }
      if (responseMode === "error-with-creds") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { rpcId: string };
          res
            .writeHead(200, {
              "content-type": "application/json",
              [PEER_GIT_READONLY_HEADER]: "1",
            })
            .end(
              JSON.stringify({
                type: "server-response",
                rpcId: parsed.rpcId,
                result: {
                  ok: false,
                  error: {
                    code: WEB_GIT_ERROR_CODES.commandFailed,
                    message:
                      "fatal: failed https://alice:supersecret@git.example.com/repo.git with Bearer tok_live_999",
                  },
                },
              }),
            );
        });
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { rpcId: string };
        res
          .writeHead(200, {
            "content-type": "application/json",
            [PEER_GIT_READONLY_HEADER]: "1",
          })
          .end(
            JSON.stringify({
              type: "server-response",
              rpcId: parsed.rpcId,
              result: { ok: true, value: { repos: [], reason: "not-repo" } },
            }),
          );
      });
    };
    if (delayMs > 0) setTimeout(respond, delayMs);
    else respond();
  });

  try {
    const lanPeer = makeEndpoint(server.url, { peerId: "lan-1", transportKind: "lan" });
    const sshPeer = makeEndpoint(server.url, { peerId: "ssh-1", transportKind: "ssh" });
    const legacyPeer = makeEndpoint(server.url, {
      peerId: "legacy-1",
      transportKind: "lan",
      gitReadonly: undefined,
    });
    const authErrPeer = makeEndpoint(server.url, {
      peerId: "autherr-1",
      transportKind: "lan",
      state: "auth-error",
    });
    const desktopSsh = makeEndpoint(server.url, {
      peerId: "remote-ssh:box",
      transportKind: "ssh",
    });

    const peers: Record<string, PeerWorkspaceFileEndpoint> = {
      "remote-peer:lan-1": lanPeer,
      "remote-peer:ssh-1": sshPeer,
      "remote-peer:legacy-1": legacyPeer,
      "remote-peer:autherr-1": authErrPeer,
    };
    const resolver: RemoteGitReadonlySessionResolver = {
      resolveDraftCanonicalId: (id) =>
        id === "web-remote:draft-unsubmitted"
          ? { isDraft: true, hostId: "remote-peer:lan-1" }
          : { isDraft: false },
      peerClient: (hostId) => peers[hostId],
      fileEndpoint: async (hostId, threadId) => {
        if (hostId === "remote-ssh:box" && threadId === "t1") return desktopSsh;
        if (hostId === "remote-ssh:offline-box") {
          throw new RpcError("remote/not-found", "Unknown or offline SSH Thread");
        }
        throw new RpcError("remote/not-found", "Unknown SSH Thread");
      },
      isRemoteHostOffline: (hostId) => hostId === "remote-ssh:offline-box",
    };

    const localWebGit = new WebGit({
      fileWorkspaceRoot: () => undefined,
      ensureLocalWorkspaceRoot: async () => undefined,
    });

    // 1. Separate capabilities: ssh disabled, remotePeer enabled
    const peerOnly = new RemoteGitReadonly(resolver, localWebGit, {
      capabilities: { ssh: false, remotePeer: true },
    });
    assert.deepEqual(peerOnly.getCapabilities(), {
      ssh: { supported: false, readOnly: true },
      remotePeer: { supported: true, readOnly: true },
    });
    await assert.rejects(
      () =>
        peerOnly.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-ssh:box", "t1"),
        }),
      (err: unknown) =>
        err instanceof RpcError &&
        err.code === WEB_GIT_ERROR_CODES.remoteUnsupported &&
        (err.details as { transport?: string }).transport === "ssh",
    );
    await assert.rejects(
      () =>
        peerOnly.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-peer:ssh-1", "t1"),
        }),
      (err: unknown) =>
        err instanceof RpcError &&
        err.code === WEB_GIT_ERROR_CODES.remoteUnsupported &&
        (err.details as { transport?: string }).transport === "ssh",
    );
    const lanAllowed = await peerOnly.callRemote(WEB_GIT_METHODS.repos, {
      sessionId: remoteSessionId("remote-peer:lan-1", "t1"),
    });
    assert.equal(lanAllowed.transport, "remote-peer");

    // 2. Separate capabilities: ssh enabled, remotePeer disabled
    const sshOnly = new RemoteGitReadonly(resolver, localWebGit, {
      capabilities: { ssh: true, remotePeer: false },
    });
    assert.deepEqual(sshOnly.getCapabilities(), {
      ssh: { supported: true, readOnly: true },
      remotePeer: { supported: false, readOnly: true },
    });
    await assert.rejects(
      () =>
        sshOnly.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-peer:lan-1", "t1"),
        }),
      (err: unknown) =>
        err instanceof RpcError &&
        err.code === WEB_GIT_ERROR_CODES.remoteUnsupported &&
        (err.details as { transport?: string }).transport === "remote-peer",
    );
    const sshAllowed = await sshOnly.callRemote(WEB_GIT_METHODS.repos, {
      sessionId: remoteSessionId("remote-ssh:box", "t1"),
    });
    assert.equal(sshAllowed.transport, "ssh");

    // 3. Distinction of remote-control, unsubmitted/expired draft, legacy peer, auth-error, offline SSH
    const both = new RemoteGitReadonly(resolver, localWebGit, {
      rpcTimeoutMs: 120,
      maxResponseBytes: 1024,
      maxConcurrentPerPeer: 1,
    });
    await assert.rejects(
      () => both.callRemote(WEB_GIT_METHODS.repos, { sessionId: "remote-control:t1" }),
      (err: unknown) =>
        err instanceof RpcError &&
        err.code === WEB_GIT_ERROR_CODES.remoteUnsupported &&
        (err.details as { transport?: string }).transport === "remote-control",
    );
    await assert.rejects(
      () => both.callRemote(WEB_GIT_METHODS.repos, { sessionId: "web-remote:draft-unsubmitted" }),
      (err: unknown) =>
        err instanceof RpcError &&
        err.code === WEB_GIT_ERROR_CODES.remoteUnsupported &&
        (err.details as { reason?: string }).reason === "unsubmitted-draft",
    );
    await assert.rejects(
      () => both.callRemote(WEB_GIT_METHODS.repos, { sessionId: "web-remote:draft-expired" }),
      (err: unknown) =>
        err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.permissionDenied,
    );
    await assert.rejects(
      () =>
        both.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-peer:legacy-1", "t1"),
        }),
      (err: unknown) =>
        err instanceof RpcError &&
        err.code === WEB_GIT_ERROR_CODES.remoteUnsupported &&
        (err.details as { reason?: string }).reason === "upgrade-required",
    );
    await assert.rejects(
      () =>
        both.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-peer:autherr-1", "t1"),
        }),
      (err: unknown) =>
        err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.permissionDenied,
    );
    await assert.rejects(
      () =>
        both.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-ssh:offline-box", "t1"),
        }),
      (err: unknown) => err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.remoteOffline,
    );
    await assert.rejects(
      () =>
        both.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-ssh:box", "unknown-thread"),
        }),
      (err: unknown) =>
        err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.permissionDenied,
    );

    // 4. Upstream HTTP 401 -> git/permission-denied
    responseMode = "401";
    await assert.rejects(
      () =>
        both.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-peer:lan-1", "t1"),
        }),
      (err: unknown) =>
        err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.permissionDenied,
    );

    // 5. Upstream legacy 404 without header -> git/remote-unsupported
    responseMode = "404-legacy";
    await assert.rejects(
      () =>
        both.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-peer:lan-1", "t1"),
        }),
      (err: unknown) =>
        err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.remoteUnsupported,
    );

    // 5b. Upstream 503 pre-parse envelope (rpcId: "unavailable") preserves git/remote-unsupported
    responseMode = "503-unavailable";
    await assert.rejects(
      () =>
        both.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-peer:lan-1", "t1"),
        }),
      (err: unknown) =>
        err instanceof RpcError &&
        err.code === WEB_GIT_ERROR_CODES.remoteUnsupported &&
        (err.details as { reason?: string }).reason === "remote-unsupported",
    );

    // 6. Oversized upstream body rejected cleanly
    responseMode = "oversized";
    await assert.rejects(
      () =>
        both.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-peer:lan-1", "t1"),
        }),
      (err: unknown) =>
        err instanceof RpcError &&
        err.code === WEB_GIT_ERROR_CODES.commandFailed &&
        (err.details as { reason?: string }).reason === "response-too-large",
    );

    // 7. Credential scrubbing in upstream error messages
    responseMode = "error-with-creds";
    await assert.rejects(
      () =>
        both.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-peer:lan-1", "t1"),
        }),
      (err: unknown) =>
        err instanceof RpcError &&
        !err.message.includes("supersecret") &&
        !err.message.includes("tok_live_999") &&
        err.message.includes("https://***@git.example.com/repo.git") &&
        err.message.includes("Bearer [redacted]"),
    );

    // 8. Timeout and concurrency cap
    responseMode = "ok";
    delayMs = 250;
    const firstSlow = both.callRemote(WEB_GIT_METHODS.repos, {
      sessionId: remoteSessionId("remote-peer:lan-1", "t1"),
    });
    await assert.rejects(
      () =>
        both.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-peer:lan-1", "t1"),
        }),
      (err: unknown) =>
        err instanceof RpcError && (err.details as { reason?: string }).reason === "remote-busy",
    );
    await assert.rejects(
      () => firstSlow,
      (err: unknown) => err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.timeout,
    );

    // 8b. Request deadline & caller abort apply during slow SSH endpoint preparation
    const hangingSsh = new RemoteGitReadonly(
      {
        resolveDraftCanonicalId: () => ({ isDraft: false }),
        peerClient: () => undefined,
        fileEndpoint: () => new Promise(() => {}),
      },
      {} as never,
      { rpcTimeoutMs: 60 },
    );
    await assert.rejects(
      () =>
        hangingSsh.callRemote(WEB_GIT_METHODS.repos, {
          sessionId: remoteSessionId("remote-ssh:slow", "t1"),
        }),
      (err: unknown) => err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.timeout,
    );
    const sshAbort = new AbortController();
    setTimeout(() => sshAbort.abort(), 15);
    await assert.rejects(
      () =>
        hangingSsh.callRemote(
          WEB_GIT_METHODS.repos,
          { sessionId: remoteSessionId("remote-ssh:slow", "t1") },
          sshAbort.signal,
        ),
      (err: unknown) => err instanceof RpcError && err.code === "gateway/cancelled",
    );

    // 9. Manifest capability advertisement via peerEndpoint
    const manifestDataDir = await mkdtemp(join(tmpdir(), "ch-remote-git-manifest-"));
    try {
      const manifestWithGit = await peerEndpoint(
        "GET",
        new URL("http://localhost/api/peer/v1/manifest"),
        {},
        new Workspaces(new DataDir(manifestDataDir)),
        new RpcRegistry(),
        "epoch-1",
        "0.59.0",
        { gitReadonly: true },
      );
      assert.equal(
        (manifestWithGit as { capabilities?: { gitReadonly?: number } }).capabilities?.gitReadonly,
        1,
      );
    } finally {
      await rm(manifestDataDir, { recursive: true, force: true });
    }
  } finally {
    await server.close();
  }
});
