import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import type { ChildProcess } from "node:child_process";
import * as c from "@codexhost/shared-contracts";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { AccessAuth, CredentialConnections } from "../src/auth.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerHostPolicyError, PeerHostStore } from "../src/peer-host-store.ts";
import { peerOutboundFetch } from "../src/peer-outbound-proxy.ts";
import {
  classifySshExecFailure,
  parseSshHandshakeOutput,
  runSshHandshake,
  SSH_HANDSHAKE_MARKER,
  type SshSpawnFn,
} from "../src/peer-ssh-tunnel.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";

function createFakeChild(
  behavior: (
    child: EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      stdin: PassThrough;
      kill: (sig?: string) => boolean;
      exitCode: number | null;
      signalCode: string | null;
    },
  ) => void,
): ChildProcess {
  const emitter = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: PassThrough;
    kill: (sig?: string) => boolean;
    exitCode: number | null;
    signalCode: string | null;
    killed: boolean;
  };
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.stdin = new PassThrough();
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.killed = false;
  emitter.kill = (sig?: string) => {
    if (emitter.exitCode !== null || emitter.signalCode !== null) return false;
    emitter.killed = true;
    emitter.signalCode = sig ?? "SIGTERM";
    queueMicrotask(() => emitter.emit("close", null, emitter.signalCode));
    return true;
  };
  queueMicrotask(() => behavior(emitter));
  return emitter as unknown as ChildProcess;
}

async function startFakePeerHttpServer(
  t: TestContext,
  options: { token: string; nodeId: string; hostname: string },
): Promise<{ port: number; origin: string }> {
  const epoch = "ssh-peer-epoch-1";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${options.token}`) {
      res
        .writeHead(401, { "content-type": "application/json" })
        .end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: "0.33.0",
          platform: "linux",
          hostname: options.hostname,
          homeDir: "/home/remote",
          epoch,
          nodeId: options.nodeId,
          projects: [{ id: "p1", name: "demo", path: "/home/remote/demo", threadIds: [] }],
          capabilities: { attachments: 1, workspaceFiles: 1, peerPairing: 1 },
        }),
      );
      return;
    }
    if (pathname === "/api/ch/v1/events") {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(
        `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: false })}\n`,
      );
      req.once("close", () => res.end());
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  return { port, origin: `http://127.0.0.1:${String(port)}` };
}

it("parses SSH handshake JSON through .bashrc banner noise and classifies missing/outdated codexhost", async () => {
  const noisyStdout = [
    "Welcome to Ubuntu 24.04 LTS!",
    "Last login: Thu Dec 3 18:00:00 2026 from 10.0.0.1",
    `${SSH_HANDSHAKE_MARKER}{"port":4400,"token":"remote-tok-1","nodeId":"node-remote-1","version":"0.33.0","platform":"linux","hostname":"gpu-01"}`,
    "bye",
  ].join("\n");

  const parsed = parseSshHandshakeOutput(noisyStdout);
  assert.deepEqual(parsed, {
    port: 4400,
    token: "remote-tok-1",
    nodeId: "node-remote-1",
    version: "0.33.0",
    platform: "linux",
    hostname: "gpu-01",
  });

  const missingSpawn: SshSpawnFn = () =>
    createFakeChild((child) => {
      child.stdout.end("__CODEXHOST_SSH_MISSING__\n");
      child.stderr.end();
      child.exitCode = 127;
      child.emit("close", 127, null);
    });
  const missingResult = await runSshHandshake(
    { host: "gpu.internal", authMode: "auto" },
    { interactive: false, spawnImpl: missingSpawn },
  );
  assert.equal(missingResult.ok, false);
  if (!missingResult.ok) {
    assert.equal(missingResult.codexhostInstalled, false);
    assert.equal(missingResult.errorCode, "remote/ssh-codexhost-missing");
  }

  const outdated = classifySshExecFailure({
    stdout: "",
    stderr: "error: unrecognized subcommand 'ssh-handshake'\nUsage: codexhost web [OPTIONS]",
    code: 2,
    signal: null,
    timedOut: false,
  });
  assert.equal(outdated.codexhostInstalled, true);
  assert.equal(outdated.errorCode, "remote/ssh-codexhost-outdated");
});

it("keeps AccessAuth local=false when a remote Access Token arrives over 127.0.0.1 loopback", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-auth-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const data = new DataDir(root);
  const tokens = new AccessTokenStore(data, { token: "local-secret-token" });
  const remoteSecret = tokens.current().secret;
  const auth = new AccessAuth(tokens, new RequestTrust(undefined), new CredentialConnections());

  const server = createServer((req, res) => {
    void (async () => {
      const pathname = (req.url ?? "/").split("?")[0] ?? "/";
      const admission = await auth.gate(req, res, pathname);
      if (admission.handled) return;
      res.writeHead(200).end("ok");
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;

  const remoteRes = await fetch(`http://127.0.0.1:${String(port)}/api/auth/status`, {
    headers: { authorization: `Bearer ${remoteSecret}` },
  });
  assert.equal(remoteRes.status, 200);
  assert.deepEqual(await remoteRes.json(), { authenticated: true, local: false });

  const localRes = await fetch(`http://127.0.0.1:${String(port)}/api/auth/status`, {
    headers: { authorization: "Bearer local-secret-token" },
  });
  assert.equal(localRes.status, 200);
  assert.deepEqual(await localRes.json(), { authenticated: true, local: true });
});

it("allows managed SSH loopback port directly while still blocking all other loopback targets and ordinary peers", async (t) => {
  const remotePeer = await startFakePeerHttpServer(t, {
    token: "ssh-peer-secret",
    nodeId: "node-ssh-1",
    hostname: "gpu-remote",
  });

  // 1. peerOutboundFetch with managedLoopbackPort allows ONLY http://127.0.0.1:<livePort>.
  const allowed = await peerOutboundFetch(
    `http://127.0.0.1:${String(remotePeer.port)}/api/peer/v1/manifest`,
    {
      headers: { authorization: "Bearer ssh-peer-secret" },
      allowLoopback: false,
      managedLoopbackPort: () => remotePeer.port,
    },
  );
  assert.equal(allowed.status, 200);

  // Different loopback port or hostname must still be rejected by SSRF policy.
  const otherPort = remotePeer.port === 65534 ? 65533 : remotePeer.port + 1;
  await assert.rejects(
    () =>
      peerOutboundFetch(`http://127.0.0.1:${String(otherPort)}/api/peer/v1/manifest`, {
        allowLoopback: false,
        managedLoopbackPort: () => remotePeer.port,
      }),
    PeerHostPolicyError,
  );
  await assert.rejects(
    () =>
      peerOutboundFetch(`http://localhost:${String(remotePeer.port)}/api/peer/v1/manifest`, {
        allowLoopback: false,
        managedLoopbackPort: () => remotePeer.port,
      }),
    PeerHostPolicyError,
  );

  // 2. Full PeerHostManager with allowLoopback: false (production default).
  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-mgr-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const data = new DataDir(root);
  const store = new PeerHostStore(data);
  const events = new EventHub(root);
  const rpc = new RpcRegistry();

  const spawnedTunnelChildren: ChildProcess[] = [];
  const fakeSpawn: SshSpawnFn = (_cmd, _args) => {
    const child = createFakeChild(() => {
      // Stays alive until terminated on remove/close.
    });
    spawnedTunnelChildren.push(child);
    return child;
  };

  let createdKeyPath: string | undefined;
  const manager = new PeerHostManager(store, async () => [], events, {
    allowLoopback: false,
    localNodeId: "local-hub-node",
    sshRuntime: {
      spawnImpl: fakeSpawn,
      allocatePortImpl: async () => remotePeer.port,
      waitForReadyImpl: async () => true,
      handshakeImpl: async () => ({
        ok: true,
        latencyMs: 12,
        handshake: {
          port: 4400,
          token: "ssh-peer-secret",
          nodeId: "node-ssh-1",
          version: "0.33.0",
          platform: "linux",
          hostname: "gpu-remote",
        },
      }),
      installKeyImpl: async (_config, opts) => {
        mkdirSync(opts.keysDir, { recursive: true, mode: 0o700 });
        const keyPath = join(opts.keysDir, opts.peerId);
        writeFileSync(keyPath, "FAKE-PRIVATE-KEY", { mode: 0o600 });
        writeFileSync(`${keyPath}.pub`, "ssh-ed25519 AAAA fake-key\n");
        createdKeyPath = keyPath;
        return { keyPath };
      },
    },
  });
  t.after(() => manager.close());
  manager.register(rpc);

  const localAuth = { local: true, credential: "local", release() {} };
  const remoteAuth = { local: false, credential: "remote-token-id", release() {} };

  // Remote sessions cannot invoke any of the 5 SSH management RPCs.
  for (const method of [
    c.REMOTE_PEERS_METHODS.listSshConfigHosts,
    c.REMOTE_PEERS_METHODS.testSsh,
    c.REMOTE_PEERS_METHODS.addSsh,
    c.REMOTE_PEERS_METHODS.installSsh,
    c.REMOTE_PEERS_METHODS.respondSshAuth,
  ]) {
    const denied = await rpc.dispatch(method, { args: {} }, remoteAuth);
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.error.code, "auth/local-required");
  }

  // Ordinary HTTP add and introducePeer MUST still reject loopback addresses!
  const httpLoopbackAdd = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { origin: remotePeer.origin, token: "ssh-peer-secret" } },
    localAuth,
  );
  assert.equal(httpLoopbackAdd.ok, false);
  await assert.rejects(
    () => manager.introducePeer({ origin: remotePeer.origin, token: "ssh-peer-secret" }),
    /Loopback peer addresses are not allowed/u,
  );

  // addSsh succeeds over the managed tunnel with allowLoopback: false and NEVER persists password!
  const secretPassword = "super-secret-ssh-password-never-persist";
  const added = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.addSsh,
    {
      args: {
        host: "gpu.internal",
        user: "mlops",
        port: 2222,
        authMode: "password",
        password: secretPassword,
        installAuthorizedKey: true,
      },
    },
    localAuth,
  );
  assert.equal(added.ok, true, JSON.stringify(added));
  const peer = (added.ok ? (added.value as { peer: c.RemotePeerSummary }).peer : undefined)!;
  assert.equal(peer.transportKind, "ssh");
  assert.equal(peer.encrypted, true);
  assert.equal(peer.origin, "ssh://mlops@gpu.internal:2222");
  assert.deepEqual(peer.ssh, {
    host: "gpu.internal",
    port: 2222,
    user: "mlops",
    authMode: "auto",
    keyInstalled: true,
  });

  // Verify zero password persistence and logical origin on disk (never 127.0.0.1).
  const persistedRaw = readFileSync(data.path("remote-peers-v1.json"), "utf8");
  assert.equal(persistedRaw.includes(secretPassword), false);
  assert.equal(persistedRaw.includes("127.0.0.1"), false);
  assert.equal(persistedRaw.includes("ssh://mlops@gpu.internal:2222"), true);
  assert.ok(createdKeyPath && existsSync(createdKeyPath));

  // syncMesh skips SSH peers.
  const mesh = await rpc.dispatch(c.REMOTE_PEERS_METHODS.syncMesh, { args: {} }, localAuth);
  assert.equal(mesh.ok, true);
  if (mesh.ok) {
    assert.deepEqual(mesh.value, { results: [] });
  }

  // Removing the SSH peer terminates the tunnel process and removes dedicated key files.
  const removed = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.remove,
    { args: { peerId: peer.peerId } },
    localAuth,
  );
  assert.equal(removed.ok, true);
  assert.equal(spawnedTunnelChildren.length, 1);
  assert.equal(spawnedTunnelChildren[0]?.killed, true);
  assert.equal(existsSync(createdKeyPath!), false);
  assert.equal(existsSync(`${createdKeyPath!}.pub`), false);
});

it("transitions persisted password-only SSH peer to auth-error on background reconnect without spamming prompts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-bg-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const data = new DataDir(root);
  const store = new PeerHostStore(data);
  const now = new Date().toISOString();
  store.save([
    {
      peerId: "ssh-peer-bg",
      name: "gpu-bg",
      origin: "ssh://alice@gpu.internal:22",
      token: "stale-token",
      enabled: true,
      transportKind: "ssh",
      ssh: { host: "gpu.internal", user: "alice", port: 22, authMode: "password" },
      createdAt: now,
      updatedAt: now,
    },
  ]);

  let handshakeCalls = 0;
  let interactiveCalls = 0;
  const events = new EventHub(root);
  const manager = new PeerHostManager(store, async () => [], events, {
    allowLoopback: false,
    sshRuntime: {
      handshakeImpl: async (_config, opts) => {
        handshakeCalls += 1;
        if (opts?.interactive) interactiveCalls += 1;
        return {
          ok: false,
          codexhostInstalled: false,
          errorCode: "remote/auth-error",
          error: "SSH authentication required; reconnect manually",
          latencyMs: 5,
        };
      },
    },
  });
  t.after(() => manager.close());

  await manager.waitForInitialConnection("remote-peer:ssh-peer-bg");
  await new Promise((r) => setTimeout(r, 150));

  const client = manager.client("remote-peer:ssh-peer-bg");
  assert.equal(client?.state, "auth-error");
  assert.equal(interactiveCalls, 0);
  assert.equal(handshakeCalls, 1);
});

it("reuses the interactively confirmed password across addSsh handshake and tunnel open without prompting twice", async (t) => {
  const remotePeer = await startFakePeerHttpServer(t, {
    token: "ssh-peer-reused-pw-token",
    nodeId: "node-ssh-reused-pw",
    hostname: "gpu-pw-reuse",
  });

  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-pw-reuse-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const data = new DataDir(root);
  const store = new PeerHostStore(data);
  const events = new EventHub(root);
  const rpc = new RpcRegistry();

  const prompts: c.RemotePeerSshAuthPrompt[] = [];
  const originalEmit = events.emit.bind(events);
  events.emit = ((method: string, payload?: unknown) => {
    if (method === c.REMOTE_PEERS_SSH_AUTH_PROMPT_EVENT) {
      const prompt = c.remotePeerSshAuthPromptSchema.parse(payload);
      prompts.push(prompt);
      queueMicrotask(() => {
        void rpc.dispatch(
          c.REMOTE_PEERS_METHODS.respondSshAuth,
          { args: { promptId: prompt.promptId, response: "correct-secret-pw" } },
          localAuth,
        );
      });
    }
    return originalEmit(method, payload);
  }) as EventHub["emit"];

  const askpassPost = async (env: NodeJS.ProcessEnv | undefined, promptText: string) => {
    const res = await fetch(env!.CODEXHOST_SSH_ASKPASS_URL!, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env!.CODEXHOST_SSH_ASKPASS_TOKEN!}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: promptText }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; response: string };
    assert.equal(body.ok, true);
    return body.response;
  };

  let tunnelPasswordReceived: string | undefined;
  const fakeSpawn: SshSpawnFn = (_cmd, args, options) => {
    const isTunnel = args.includes("-N");
    return createFakeChild((child) => {
      void (async () => {
        if (!isTunnel) {
          // 1st attempt consumes wrong initial password; 2nd prompts UI and gets corrected password.
          const first = await askpassPost(options.env, "root@gpu-pw-reuse's password:");
          assert.equal(first, "wrong-initial-pw");
          const second = await askpassPost(options.env, "root@gpu-pw-reuse's password:");
          assert.equal(second, "correct-secret-pw");
          child.stdout.end(
            `${SSH_HANDSHAKE_MARKER}${JSON.stringify({
              port: remotePeer.port,
              token: "ssh-peer-reused-pw-token",
              nodeId: "node-ssh-reused-pw",
              version: "0.33.0",
              platform: "linux",
              hostname: "gpu-pw-reuse",
            })}\n`,
          );
          child.stderr.end();
          child.exitCode = 0;
          child.emit("close", 0, null);
        } else {
          // Tunnel open must immediately receive the corrected password without emitting a second UI prompt.
          tunnelPasswordReceived = await askpassPost(options.env, "root@gpu-pw-reuse's password:");
        }
      })();
    });
  };

  const manager = new PeerHostManager(store, async () => [], events, {
    allowLoopback: false,
    localNodeId: "local-hub-pw-reuse",
    sshRuntime: {
      spawnImpl: fakeSpawn,
      allocatePortImpl: async () => remotePeer.port,
      waitForReadyImpl: async () => {
        for (let i = 0; i < 50 && tunnelPasswordReceived === undefined; i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        return tunnelPasswordReceived === "correct-secret-pw";
      },
    },
  });
  t.after(() => manager.close());
  manager.register(rpc);

  const localAuth = { local: true, credential: "local", release() {} };
  const added = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.addSsh,
    {
      args: {
        host: "gpu-pw-reuse.internal",
        user: "root",
        authMode: "password",
        password: "wrong-initial-pw",
        installAuthorizedKey: false,
        sessionId: "sess-pw-reuse",
      },
    },
    localAuth,
  );
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(prompts.length, 1);
  assert.equal(tunnelPasswordReceived, "correct-secret-pw");
  const persisted = readFileSync(data.path("remote-peers-v1.json"), "utf8");
  assert.equal(persisted.includes("wrong-initial-pw"), false);
  assert.equal(persisted.includes("correct-secret-pw"), false);
});
