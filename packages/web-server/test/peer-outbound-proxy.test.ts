import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect } from "node:net";
import { it, type TestContext } from "node:test";
import { PeerHostClient, peerFetch } from "../src/peer-host-client.ts";
import { PeerHostPolicyError, type PeerRecord } from "../src/peer-host-store.ts";
import { peerOutboundFetch, resolvePeerProxyUrl } from "../src/peer-outbound-proxy.ts";
import { credentials } from "./support/relay.ts";

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
] as const;

function withProxyEnvironment(
  t: TestContext,
  overrides: Partial<Record<(typeof PROXY_ENV_KEYS)[number], string | undefined>>,
): void {
  const previous = new Map<string, string | undefined>();
  for (const key of PROXY_ENV_KEYS) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function makePeerRecord(origin: string, token = "peer-secret-token"): PeerRecord {
  const now = new Date().toISOString();
  return {
    peerId: "mehost",
    name: "MeHost",
    origin,
    token,
    enabled: true,
    createdAt: now,
    updatedAt: now,
  };
}

it("resolves user proxy settings while honoring CIDR NO_PROXY, Tailscale CGNAT, loopback, and opt-out", () => {
  const env: NodeJS.ProcessEnv = {
    HTTP_PROXY: "http://127.0.0.1:7897",
    HTTPS_PROXY: "http://127.0.0.1:7897",
    NO_PROXY: "127.0.0.1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,fd00::/8,localhost,.local",
    NODE_USE_ENV_PROXY: "1",
  };

  assert.equal(
    resolvePeerProxyUrl(new URL("https://mehost.r.chost.dev/api/peer/v1/manifest"), { env })?.href,
    "http://127.0.0.1:7897/",
  );
  // Enterprise internal subnet works via proxy when removed from NO_PROXY.
  assert.equal(
    resolvePeerProxyUrl(new URL("http://10.20.30.40:4400/api/peer/v1/manifest"), {
      env: { HTTP_PROXY: "http://corp-proxy.example:8080", NO_PROXY: "localhost,127.0.0.1" },
    })?.href,
    "http://corp-proxy.example:8080/",
  );

  for (const directUrl of [
    "http://192.168.1.50:4400/api/peer/v1/manifest",
    "http://10.11.26.5:4400/api/peer/v1/manifest",
    "http://172.20.0.8:4400/api/peer/v1/manifest",
    "http://[fd12:3456::1]:4400/api/peer/v1/manifest",
    "http://100.64.0.5:4400/api/peer/v1/manifest",
    "http://[fd7a:115c:a1e0::1]:4400/api/peer/v1/manifest",
    "http://office-mac.local:4400/api/peer/v1/manifest",
    "http://localhost:4400/api/peer/v1/manifest",
    "http://127.0.0.1:4400/api/peer/v1/manifest",
  ]) {
    assert.equal(
      resolvePeerProxyUrl(new URL(directUrl), { env }),
      undefined,
      `${directUrl} should bypass the proxy`,
    );
  }

  // Split-horizon hostname resolving to a CIDR-bypassed LAN IP stays direct.
  assert.equal(
    resolvePeerProxyUrl(new URL("https://nas.corp.example:4400/api/peer/v1/manifest"), {
      env,
      resolvedAddresses: [{ address: "192.168.10.20", family: 4 }],
    }),
    undefined,
  );

  // Explicit NODE_USE_ENV_PROXY=0 disables environment proxy resolution.
  assert.equal(
    resolvePeerProxyUrl(new URL("https://mehost.r.chost.dev/api/peer/v1/manifest"), {
      env: { ...env, NODE_USE_ENV_PROXY: "0" },
    }),
    undefined,
  );
});

it("routes HTTPS Remote Peer probes and RPCs through the user's CONNECT proxy and reuses tunnels", async (t) => {
  const sniSeen: string[] = [];
  const peerServer = createHttpsServer(credentials, (req, res) => {
    if (req.headers.authorization !== "Bearer peer-secret-token") {
      res
        .writeHead(401, { "content-type": "application/json" })
        .end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.url === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: "0.30.0",
          epoch: "epoch-proxy-1",
          platform: "linux",
          hostname: "mehost",
          homeDir: "/home/me",
          nodeId: "node-mehost-1",
          projects: [],
          capabilities: { peerPairing: 1 },
        }),
      );
      return;
    }
    if (req.url === "/api/ch/v1/rpc" && req.method === "POST") {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ result: { echoedHost: req.headers.host } }));
      return;
    }
    res.writeHead(404).end();
  });
  peerServer.on("secureConnection", (tlsSocket) => {
    sniSeen.push((tlsSocket as unknown as { servername?: string }).servername ?? "");
  });
  peerServer.listen(0, "127.0.0.1");
  await once(peerServer, "listening");
  t.after(() => {
    peerServer.closeAllConnections();
    peerServer.close();
  });
  const peerPort = (peerServer.address() as { port: number }).port;

  const expectedProxyAuth = `Basic ${Buffer.from("clash:s3cret", "utf8").toString("base64")}`;
  const connectTargets: string[] = [];
  const proxyServer = createHttpServer((_req, res) => {
    res.writeHead(405).end();
  });
  proxyServer.on("connect", (req, clientSocket, head) => {
    if (req.headers["proxy-authorization"] !== expectedProxyAuth) {
      clientSocket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    connectTargets.push(req.url ?? "");
    const upstream = netConnect(peerPort, "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  proxyServer.listen(0, "127.0.0.1");
  await once(proxyServer, "listening");
  t.after(() => {
    proxyServer.close();
  });
  const proxyPort = (proxyServer.address() as { port: number }).port;
  const proxyUrl = `http://clash:s3cret@127.0.0.1:${proxyPort}`;

  // Test when NODE_USE_ENV_PROXY is unset (standalone CLI) as well as set ("1"):
  // mehost.relay.test is not in OS DNS, proving the proxy resolves/tunnels the hostname.
  withProxyEnvironment(t, {
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
  });

  const record = makePeerRecord(`https://mehost.relay.test:${peerPort}`);
  const client = new PeerHostClient(record, () => {});
  t.after(() => client.close());

  await client.probe();
  await client.probe();
  assert.equal(client.manifest?.nodeId, "node-mehost-1");
  assert.equal(
    connectTargets.length,
    1,
    "consecutive probes should reuse the keep-alive CONNECT tunnel",
  );
  assert.equal(connectTargets[0], `mehost.relay.test:${peerPort}`);
  assert.equal(sniSeen[0], "mehost.relay.test");

  const rpcResponse = await peerFetch(record, "/api/ch/v1/rpc", {
    method: "POST",
    body: { method: "ping", params: {} },
  });
  assert.deepEqual(await rpcResponse.json(), {
    result: { echoedHost: `mehost.relay.test:${peerPort}` },
  });
});

it("forwards HTTP Remote Peers via HTTP proxy and bypasses CIDR NO_PROXY even under NODE_USE_ENV_PROXY=1", async (t) => {
  const peerServer = createHttpServer((req, res) => {
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ host: req.headers.host, path: req.url }));
  });
  peerServer.listen(0, "127.0.0.1");
  await once(peerServer, "listening");
  t.after(() => {
    peerServer.closeAllConnections();
    peerServer.close();
  });
  const peerPort = (peerServer.address() as { port: number }).port;

  const proxiedUrls: string[] = [];
  const proxyServer = createHttpServer((req, res) => {
    proxiedUrls.push(req.url ?? "");
    const parsed = new URL(req.url ?? "/");
    const forward = httpRequest(
      {
        hostname: "127.0.0.1",
        port: Number(parsed.port || peerPort),
        method: req.method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: { ...req.headers, host: parsed.host },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    req.pipe(forward);
  });
  proxyServer.listen(0, "127.0.0.1");
  await once(proxyServer, "listening");
  t.after(() => {
    proxyServer.closeAllConnections();
    proxyServer.close();
  });
  const proxyPort = (proxyServer.address() as { port: number }).port;
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;

  withProxyEnvironment(t, {
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    NO_PROXY: "127.0.0.0/8,10.0.0.0/8,192.168.0.0/16",
    no_proxy: "127.0.0.0/8,10.0.0.0/8,192.168.0.0/16",
  });

  // Public HTTP peer routes through the HTTP proxy.
  const proxied = await peerOutboundFetch(
    `http://peer.relay.test:${peerPort}/api/peer/v1/manifest`,
  );
  assert.deepEqual(await proxied.json(), {
    host: `peer.relay.test:${peerPort}`,
    path: "/api/peer/v1/manifest",
  });
  assert.equal(proxiedUrls.length, 1);

  // CIDR-matched NO_PROXY (127.0.0.0/8 — note only CIDR is in NO_PROXY, not literal 127.0.0.2)
  // bypasses the proxy instead of leaking into EnvHttpProxyAgent.
  const direct = await peerOutboundFetch(`http://127.0.0.1:${peerPort}/api/peer/v1/manifest`);
  assert.equal(direct.status, 200);
  assert.equal(proxiedUrls.length, 1, "CIDR/loopback target must not hit the proxy");
});

it("enforces SSRF host and DNS-rebinding policy before touching any configured proxy", async (t) => {
  let proxyHits = 0;
  const proxyServer = createHttpServer((_req, res) => {
    proxyHits += 1;
    res.writeHead(502).end();
  });
  proxyServer.on("connect", (_req, socket) => {
    proxyHits += 1;
    socket.destroy();
  });
  proxyServer.listen(0, "127.0.0.1");
  await once(proxyServer, "listening");
  t.after(() => proxyServer.close());
  const proxyUrl = `http://127.0.0.1:${(proxyServer.address() as { port: number }).port}`;

  withProxyEnvironment(t, {
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
  });

  for (const [host, resolvedIp, allowLoopback] of [
    ["loop.attacker.example", "127.0.0.1", false],
    ["meta.attacker.example", "169.254.169.254", true],
  ] as const) {
    const client = new PeerHostClient(makePeerRecord(`https://${host}:4400`), () => {}, {
      allowLoopback,
      dnsLookup: async () => [{ address: resolvedIp, family: 4 }],
    });
    t.after(() => client.close());
    await assert.rejects(() => client.probe(), PeerHostPolicyError);
  }
  assert.equal(proxyHits, 0, "blocked SSRF targets must never reach the proxy");
});
