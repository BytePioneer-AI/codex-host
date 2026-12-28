import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { registerBackgroundControls } from "../src/background-controls.ts";
import { readServiceOptions, SETTINGS_CHANGED_EXIT_CODE } from "../src/background-service.ts";
import { HotSwapListener } from "../src/hot-swap-listener.ts";
import { createWebServer } from "../src/http-server.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry } from "../src/transport.ts";

function httpGet(
  port: number,
  agent: http.Agent | false,
): Promise<{ body: string; reusedSocket: boolean }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/ping", agent }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolve({ body, reusedSocket: req.reusedSocket }));
    });
    req.on("error", reject);
  });
}

describe("HotSwapListener", () => {
  it("switches 127.0.0.1 <-> 0.0.0.0 in-process while keeping active HTTP and upgraded sockets alive", async (t) => {
    const httpServer = createWebServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" }).end("pong");
    });
    httpServer.on("upgrade", (_req, socket) => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n",
      );
      socket.on("data", (chunk) => socket.write(`echo:${chunk.toString("utf8")}`));
    });

    const listener = new HotSwapListener(httpServer, { retryDelaysMs: [10, 20] });
    t.after(() => listener.close());

    const bound = await listener.listen(0, "127.0.0.1");
    assert.equal(bound.host, "127.0.0.1");
    assert.ok(bound.port > 0);

    // Open an upgraded persistent socket (simulating WebSocket) and a keep-alive HTTP connection.
    const ws = net.connect(bound.port, "127.0.0.1");
    t.after(() => ws.destroy());
    await new Promise<void>((resolve, reject) => {
      ws.once("connect", resolve);
      ws.once("error", reject);
    });
    ws.write("GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n");
    const handshake = await new Promise<string>((resolve) =>
      ws.once("data", (chunk) => resolve(chunk.toString("utf8"))),
    );
    assert.ok(handshake.startsWith("HTTP/1.1 101 "));

    const keepAliveAgent = new http.Agent({ keepAlive: true });
    t.after(() => keepAliveAgent.destroy());
    const initialHttp = await httpGet(bound.port, keepAliveAgent);
    assert.equal(initialHttp.body, "pong");
    assert.equal(initialHttp.reusedSocket, false);

    // Hot-swap 127.0.0.1 -> 0.0.0.0
    const toWildcard = await listener.switchHost("0.0.0.0");
    assert.deepEqual(toWildcard, {
      status: "switched",
      host: "0.0.0.0",
      previousHost: "127.0.0.1",
      port: bound.port,
    });
    assert.equal(listener.host, "0.0.0.0");

    // Existing upgraded socket, keep-alive socket, and fresh connection all stay usable.
    ws.write("after-lan-on");
    const echo1 = await new Promise<string>((resolve) =>
      ws.once("data", (chunk) => resolve(chunk.toString("utf8"))),
    );
    assert.equal(echo1, "echo:after-lan-on");
    const reusedHttp = await httpGet(bound.port, keepAliveAgent);
    assert.equal(reusedHttp.body, "pong");
    assert.equal(reusedHttp.reusedSocket, true);
    assert.equal((await httpGet(bound.port, false)).body, "pong");

    // Idempotent switch to the same host is a no-op.
    assert.deepEqual(await listener.switchHost("0.0.0.0"), {
      status: "unchanged",
      host: "0.0.0.0",
      port: bound.port,
    });

    // Hot-swap back 0.0.0.0 -> 127.0.0.1
    const toLoopback = await listener.switchHost("127.0.0.1");
    assert.deepEqual(toLoopback, {
      status: "switched",
      host: "127.0.0.1",
      previousHost: "0.0.0.0",
      port: bound.port,
    });
    assert.equal(listener.host, "127.0.0.1");

    ws.write("after-lan-off");
    const echo2 = await new Promise<string>((resolve) =>
      ws.once("data", (chunk) => resolve(chunk.toString("utf8"))),
    );
    assert.equal(echo2, "echo:after-lan-off");
    assert.equal((await httpGet(bound.port, false)).body, "pong");
  });

  it("closes idle connections while preserving active HTTP requests and upgraded sockets during bind-conflict retry", async (t) => {
    let releaseInFlight!: () => void;
    const inFlightStarted = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    let finishInFlight!: () => void;
    const httpServer = createWebServer((req, res) => {
      if (req.url === "/slow") {
        releaseInFlight();
        void new Promise<void>((resolve) => {
          finishInFlight = resolve;
        }).then(() => {
          res.writeHead(200).end("slow-ok");
        });
        return;
      }
      res.writeHead(200).end("ok");
    });
    httpServer.on("upgrade", (_req, socket) => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n",
      );
      socket.on("data", (chunk) => socket.write(`echo:${chunk.toString("utf8")}`));
    });

    let wildcardAttempts = 0;
    const listener = new HotSwapListener(httpServer, {
      retryDelaysMs: [20, 20],
      createListener: (onConnection) => {
        const real = net.createServer({ noDelay: true }, onConnection);
        const origListen = real.listen.bind(real);
        real.listen = ((...args: unknown[]) => {
          const host = typeof args[1] === "string" ? args[1] : undefined;
          if (host === "0.0.0.0") {
            wildcardAttempts += 1;
            if (wildcardAttempts === 1) {
              const err = Object.assign(new Error("address in use"), { code: "EADDRINUSE" });
              queueMicrotask(() => real.emit("error", err));
              return real;
            }
          }
          return (origListen as (...a: unknown[]) => net.Server)(...args);
        }) as typeof real.listen;
        return real;
      },
    });
    t.after(() => listener.close());

    const bound = await listener.listen(0, "127.0.0.1");

    // 1. Idle keep-alive connection.
    const idleAgent = new http.Agent({ keepAlive: true });
    t.after(() => idleAgent.destroy());
    let idleSocketClosed = false;
    await new Promise<void>((resolve, reject) => {
      const req = http.get(
        { host: "127.0.0.1", port: bound.port, path: "/ping", agent: idleAgent },
        (res) => {
          res.socket.once("close", () => {
            idleSocketClosed = true;
          });
          res.resume();
          res.on("end", () => setImmediate(resolve));
        },
      );
      req.on("error", reject);
    });
    assert.equal(idleSocketClosed, false);

    // 2. Upgraded persistent socket.
    const ws = net.connect(bound.port, "127.0.0.1");
    t.after(() => ws.destroy());
    await new Promise<void>((resolve, reject) => {
      ws.once("connect", resolve);
      ws.once("error", reject);
    });
    ws.write("GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n");
    await new Promise<void>((resolve) => ws.once("data", () => resolve()));

    // 3. In-flight HTTP request that stays open across the retry.
    const inFlightPromise = httpGet(bound.port, false);
    const reqInFlight = new Promise<string>((resolve, reject) => {
      const req = http.get(
        { host: "127.0.0.1", port: bound.port, path: "/slow", agent: false },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => resolve(body));
        },
      );
      req.on("error", reject);
    });
    await inFlightPromise;
    await inFlightStarted;

    const result = await listener.switchHost("0.0.0.0");
    assert.equal(result.status, "switched");
    assert.equal(result.host, "0.0.0.0");
    assert.equal(wildcardAttempts, 2);
    assert.equal(idleSocketClosed, true);

    finishInFlight();
    assert.equal(await reqInFlight, "slow-ok");

    ws.write("still-alive");
    const echo = await new Promise<string>((resolve) =>
      ws.once("data", (chunk) => resolve(chunk.toString("utf8"))),
    );
    assert.equal(echo, "echo:still-alive");
    assert.equal((await httpGet(bound.port, false)).body, "ok");
  });

  it("rejects empty or whitespace-only hosts in listen and switchHost", async (t) => {
    const httpServer = createWebServer((_req, res) => res.writeHead(200).end("ok"));
    const listener = new HotSwapListener(httpServer);
    t.after(() => listener.close());
    await assert.rejects(listener.listen(0, "   "), /host must not be empty/);
    await listener.listen(0, "127.0.0.1");
    await assert.rejects(listener.switchHost("  "), /host must not be empty/);
  });

  it("rolls back to the previous host and stays reachable when target bind fails permanently", async (t) => {
    const httpServer = createWebServer((_req, res) => {
      res.writeHead(200).end("still-up");
    });
    const listener = new HotSwapListener(httpServer, {
      retryDelaysMs: [5],
      createListener: (onConnection) => {
        const real = net.createServer({ noDelay: true }, onConnection);
        const origListen = real.listen.bind(real);
        real.listen = ((...args: unknown[]) => {
          const host = typeof args[1] === "string" ? args[1] : undefined;
          if (host === "0.0.0.0") {
            const err = Object.assign(new Error("port occupied on wildcard"), {
              code: "EADDRINUSE",
            });
            queueMicrotask(() => real.emit("error", err));
            return real;
          }
          return (origListen as (...a: unknown[]) => net.Server)(...args);
        }) as typeof real.listen;
        return real;
      },
    });
    t.after(() => listener.close());

    const bound = await listener.listen(0, "127.0.0.1");
    const result = await listener.switchHost("0.0.0.0");
    assert.equal(result.status, "rolled-back");
    assert.equal(result.host, "127.0.0.1");
    assert.equal(result.error.code, "EADDRINUSE");
    assert.equal(listener.host, "127.0.0.1");
    assert.equal((await httpGet(bound.port, false)).body, "still-up");
  });
});

describe("RequestTrust.isDirectRemoteSocket", () => {
  it("distinguishes loopback, trusted proxy, and relay sockets from direct remote sockets", () => {
    const trust = new RequestTrust("198.51.100.10");
    const socket = (remoteAddress: string) => ({ remoteAddress }) as unknown as net.Socket;
    assert.equal(trust.isDirectRemoteSocket(socket("127.0.0.1")), false);
    assert.equal(trust.isDirectRemoteSocket(socket("::ffff:127.0.0.1")), false);
    assert.equal(trust.isDirectRemoteSocket(socket("::1")), false);
    assert.equal(trust.isDirectRemoteSocket(socket("198.51.100.10")), false);
    assert.equal(trust.isDirectRemoteSocket(socket("192.168.1.50")), true);

    const relaySock = socket("203.0.113.5");
    trust.relaySockets.set(relaySock, { address: "203.0.113.5", origin: "https://relay.test" });
    assert.equal(trust.isDirectRemoteSocket(relaySock), false);
  });
});

describe("registerBackgroundControls codexhost/lanSet hot-swap contract", () => {
  async function callLan(
    rpc: RpcRegistry,
    enabled: boolean,
  ): Promise<{
    reply: { ok: boolean; value?: unknown; error?: { code: string; message: string } };
    afterCallbacks: Array<() => void>;
  }> {
    const afterCallbacks: Array<() => void> = [];
    const raw = await rpc.handleHttp(
      JSON.stringify({
        type: "client-request",
        rpcId: "lan-test",
        method: "codexhost/lanSet",
        payload: { args: { enabled } },
      }),
      undefined,
      (cb) => afterCallbacks.push(cb),
    );
    return { reply: JSON.parse(raw).result, afterCallbacks };
  }

  it("hot-swaps without shutdown, reverts service.json on rollback, and falls back to exit 42 when restart is required", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "web-lan-rpc-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const data = new DataDir(root);
    const tokens = new AccessTokenStore(data);
    t.after(() => tokens.close());

    let mode: "applied" | "rolled-back" | "failed" | "restart-required" = "applied";
    let liveHost = "127.0.0.1";
    const switchedHosts: string[] = [];
    const exits: number[] = [];

    const rpc = new RpcRegistry();
    registerBackgroundControls(rpc, tokens, {
      background: true,
      data,
      launcher: "/bin/true",
      npmEntrypoint: {},
      shutdown: async (code) => {
        exits.push(code);
      },
      currentLanHost: () => liveHost,
      switchLanHost: async (host) => {
        switchedHosts.push(host);
        if (mode === "applied") {
          liveHost = host;
          return { status: "applied" };
        }
        if (mode === "restart-required") return { status: "restart-required" };
        if (mode === "failed") {
          return {
            status: "failed",
            message: `port busy on ${host}; failed to restore ${liveHost}`,
          };
        }
        return { status: "rolled-back", message: `port busy on ${host}` };
      },
    });

    // 1. Hot-swap applied: persists 0.0.0.0, returns restarting: false, no shutdown.
    const on = await callLan(rpc, true);
    assert.equal(on.reply.ok, true);
    assert.deepEqual(on.reply.value, { changed: true, restarting: false });
    assert.equal(on.afterCallbacks.length, 0);
    assert.equal(readServiceOptions(data).host, "0.0.0.0");
    assert.deepEqual(switchedHosts, ["0.0.0.0"]);
    assert.deepEqual(exits, []);

    // 2. Unchanged request is a no-op when disk and live listener both match.
    const same = await callLan(rpc, true);
    assert.equal(same.reply.ok, true);
    assert.deepEqual(same.reply.value, { changed: false, restarting: false });
    assert.deepEqual(switchedHosts, ["0.0.0.0"]);

    // 3. Rolled-back bind failure reverts service.json back to 0.0.0.0 and returns RPC error.
    mode = "rolled-back";
    const rolledBack = await callLan(rpc, false);
    assert.equal(rolledBack.reply.ok, false);
    assert.equal(rolledBack.reply.error?.code, "web/lan-bind-failed");
    assert.equal(readServiceOptions(data).host, "0.0.0.0");
    assert.equal(rolledBack.afterCallbacks.length, 0);
    assert.deepEqual(exits, []);

    // 4. Double bind failure reverts service.json back to 0.0.0.0, reports error, and schedules exit 42 to recover listener.
    mode = "failed";
    const doubleFailed = await callLan(rpc, false);
    assert.equal(doubleFailed.reply.ok, false);
    assert.equal(doubleFailed.reply.error?.code, "web/lan-bind-failed");
    assert.match(
      doubleFailed.reply.error?.message ?? "",
      /Configuration was reverted to 0\.0\.0\.0/,
    );
    assert.equal(readServiceOptions(data).host, "0.0.0.0");
    assert.equal(doubleFailed.afterCallbacks.length, 1);

    // 5. Restart-required fallback persists 127.0.0.1, reports restarting: true, and schedules exit 42.
    mode = "restart-required";
    const fallback = await callLan(rpc, false);
    assert.equal(fallback.reply.ok, true);
    assert.deepEqual(fallback.reply.value, { changed: true, restarting: true });
    assert.equal(readServiceOptions(data).host, "127.0.0.1");
    assert.equal(fallback.afterCallbacks.length, 1);

    // Repeated request while restart is pending still reports restarting: true.
    const duplicate = await callLan(rpc, false);
    assert.equal(duplicate.reply.ok, true);
    assert.deepEqual(duplicate.reply.value, { changed: false, restarting: true });

    fallback.afterCallbacks[0]!();
    assert.deepEqual(exits, [SETTINGS_CHANGED_EXIT_CODE]);
  });

  it("surfaces service.json revert failure and reconciles live listener mismatch on retry", async (t) => {
    if (process.platform === "win32") return;
    const root = mkdtempSync(join(tmpdir(), "web-lan-revert-"));
    t.after(() => {
      chmodSync(root, 0o700);
      rmSync(root, { recursive: true, force: true });
    });
    const data = new DataDir(root);
    const tokens = new AccessTokenStore(data);
    t.after(() => tokens.close());

    let liveHost = "127.0.0.1";
    let shouldFail = true;
    const rpc = new RpcRegistry();
    registerBackgroundControls(rpc, tokens, {
      background: true,
      data,
      launcher: "/bin/true",
      npmEntrypoint: {},
      shutdown: async () => {},
      currentLanHost: () => liveHost,
      switchLanHost: async (host) => {
        if (shouldFail) {
          chmodSync(root, 0o555);
          return { status: "rolled-back", message: `port busy on ${host}` };
        }
        liveHost = host;
        return { status: "applied" };
      },
    });

    const failed = await callLan(rpc, true);
    chmodSync(root, 0o700);
    assert.equal(failed.reply.ok, false);
    assert.equal(failed.reply.error?.code, "web/lan-bind-failed");
    assert.match(failed.reply.error?.message ?? "", /failed to revert service\.json/);
    // Disk retained 0.0.0.0, while live listener stayed on 127.0.0.1.
    assert.equal(readServiceOptions(data).host, "0.0.0.0");
    assert.equal(liveHost, "127.0.0.1");

    // Retrying lanSet(true) reconciles live listener instead of returning changed: false.
    shouldFail = false;
    const retried = await callLan(rpc, true);
    assert.equal(retried.reply.ok, true);
    assert.deepEqual(retried.reply.value, { changed: true, restarting: false });
    assert.equal(liveHost, "0.0.0.0");
  });
});
