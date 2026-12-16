import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { it, type TestContext } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SubjectAlternativeNameExtension, X509CertificateGenerator } from "@peculiar/x509";
import { PeerHostClient, peerFetch } from "../src/peer-host-client.ts";
import { PeerHostPolicyError, type PeerRecord } from "../src/peer-host-store.ts";
import {
  createPinnedLookup,
  openPeerHttpRequest,
  peerOutboundFetch,
  PeerProxyConfigError,
  resolvePeerProxyUrl,
} from "../src/peer-outbound-proxy.ts";
import { peerRequestError } from "../src/peer-request-error.ts";
import { RemotePeerAttachments } from "../src/remote-peer-attachments.ts";
import { RemotePeerWorkspaceFiles } from "../src/remote-peer-workspace-files.ts";
import { RpcError } from "../src/transport.ts";
import { certPath, credentials } from "./support/relay.ts";

const execFileAsync = promisify(execFile);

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

async function createSelfSignedIpCredentials(ip: string): Promise<{ cert: Buffer; key: Buffer }> {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const now = Date.now();
  const cert = await X509CertificateGenerator.createSelfSigned(
    {
      name: [{ CN: [ip] }],
      keys,
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
      notBefore: new Date(now - 60 * 60_000),
      notAfter: new Date(now + 7 * 24 * 60 * 60_000),
      extensions: [new SubjectAlternativeNameExtension([{ type: "ip", value: ip }])],
    },
    crypto,
  );
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey));
  const keyPem =
    "-----BEGIN PRIVATE KEY-----\n" +
    pkcs8.toString("base64").replace(/.{1,64}/gu, "$&\n") +
    "-----END PRIVATE KEY-----\n";
  return {
    cert: Buffer.from(cert.toString("pem")),
    key: Buffer.from(keyPem),
  };
}

function createCaseInsensitiveEnv(initial: Record<string, string>): NodeJS.ProcessEnv {
  const store = new Map<string, { key: string; value: string }>();
  for (const [key, value] of Object.entries(initial)) {
    store.set(key.toLowerCase(), { key, value });
  }
  return new Proxy({} as NodeJS.ProcessEnv, {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      return store.get(prop.toLowerCase())?.value;
    },
    has(_target, prop) {
      if (typeof prop !== "string") return false;
      return store.has(prop.toLowerCase());
    },
    ownKeys() {
      return [...store.values()].map((entry) => entry.key);
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop !== "string") return undefined;
      const entry = store.get(prop.toLowerCase());
      if (!entry) return undefined;
      return { configurable: true, enumerable: true, value: entry.value };
    },
  });
}

it("resolves user proxy settings while honoring CIDR NO_PROXY, Tailscale CGNAT, loopback, and opt-out", () => {
  const env: NodeJS.ProcessEnv = {
    HTTP_PROXY: "http://127.0.0.1:7897",
    HTTPS_PROXY: "http://127.0.0.1:7897",
    NO_PROXY:
      "127.0.0.1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,192.0.2.0/24,2001:db8::/32,fd00::/8,localhost,.local",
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
  // Non-loopback IP outside configured CIDR still uses proxy.
  assert.equal(
    resolvePeerProxyUrl(new URL("http://198.51.100.10:4400/api/peer/v1/manifest"), { env })?.href,
    "http://127.0.0.1:7897/",
  );

  for (const directUrl of [
    "http://192.168.1.50:4400/api/peer/v1/manifest",
    "http://10.11.26.5:4400/api/peer/v1/manifest",
    "http://172.20.0.8:4400/api/peer/v1/manifest",
    "http://192.0.2.10:4400/api/peer/v1/manifest",
    "http://[2001:db8::1]:4400/api/peer/v1/manifest",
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

  // Malformed empty/non-numeric CIDR prefixes must be ignored rather than parsed as /0.
  for (const malformedNoProxy of [
    "192.168.0.0/",
    "192.168.0.0/ ",
    "192.168.0.0/+16",
    "192.168.0.0/0x10",
    "2001:db8::/",
  ]) {
    assert.equal(
      resolvePeerProxyUrl(new URL("https://mehost.r.chost.dev/api/peer/v1/manifest"), {
        env: { HTTPS_PROXY: "http://127.0.0.1:7897", NO_PROXY: malformedNoProxy },
      })?.href,
      "http://127.0.0.1:7897/",
      `malformed CIDR ${malformedNoProxy} must not bypass all hosts`,
    );
    assert.equal(
      resolvePeerProxyUrl(new URL("http://192.0.2.10:4400/api/peer/v1/manifest"), {
        env: { HTTP_PROXY: "http://127.0.0.1:7897", NO_PROXY: malformedNoProxy },
      })?.href,
      "http://127.0.0.1:7897/",
      `malformed CIDR ${malformedNoProxy} must not bypass IPv4 hosts`,
    );
    assert.equal(
      resolvePeerProxyUrl(new URL("http://[2001:db8::1]:4400/api/peer/v1/manifest"), {
        env: { HTTP_PROXY: "http://127.0.0.1:7897", NO_PROXY: malformedNoProxy },
      })?.href,
      "http://127.0.0.1:7897/",
      `malformed CIDR ${malformedNoProxy} must not bypass IPv6 hosts`,
    );
  }

  // Split-horizon hostname resolving to a CIDR-bypassed non-loopback IP stays direct.
  assert.equal(
    resolvePeerProxyUrl(new URL("https://nas.corp.example:4400/api/peer/v1/manifest"), {
      env,
      resolvedAddresses: [{ address: "192.0.2.20", family: 4 }],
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

it("resolves uppercase-only proxy env on Windows-style case-insensitive maps without mutating process.env", () => {
  const beforeSnapshot = { ...process.env };
  const winEnv = createCaseInsensitiveEnv({
    HTTPS_PROXY: "http://win-proxy.example:8080",
    NO_PROXY: "192.0.2.0/24,.corp.internal",
  });

  assert.equal(
    resolvePeerProxyUrl(new URL("https://mehost.r.chost.dev/api/peer/v1/manifest"), {
      env: winEnv,
    })?.href,
    "http://win-proxy.example:8080/",
  );
  assert.equal(
    resolvePeerProxyUrl(new URL("https://api.corp.internal/api/peer/v1/manifest"), {
      env: winEnv,
    }),
    undefined,
  );
  assert.equal(
    resolvePeerProxyUrl(new URL("https://192.0.2.55/api/peer/v1/manifest"), {
      env: winEnv,
    }),
    undefined,
  );
  assert.deepEqual({ ...process.env }, beforeSnapshot);
});

it("validates IP-literal HTTPS peers against target IP SAN over CONNECT without degrading to localhost", async (t) => {
  const targetIp = "192.0.2.42";
  const ipCredentials = await createSelfSignedIpCredentials(targetIp);
  const previousCAs = getCACertificates("default");
  setDefaultCACertificates([...previousCAs, ipCredentials.cert.toString()]);
  t.after(() => setDefaultCACertificates(previousCAs));

  const sniSeenOnIpServer: Array<string | false | undefined> = [];
  const ipPeerServer = createHttpsServer(ipCredentials, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  ipPeerServer.on("secureConnection", (tlsSocket) => {
    sniSeenOnIpServer.push((tlsSocket as unknown as { servername?: string | false }).servername);
  });
  ipPeerServer.listen(0, "127.0.0.1");
  await once(ipPeerServer, "listening");
  t.after(() => {
    ipPeerServer.closeAllConnections();
    ipPeerServer.close();
  });
  const ipPeerPort = (ipPeerServer.address() as { port: number }).port;

  // Server presenting a localhost + *.relay.test cert (no IP SAN for 192.0.2.42).
  const localhostPeerServer = createHttpsServer(credentials, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  localhostPeerServer.listen(0, "127.0.0.1");
  await once(localhostPeerServer, "listening");
  t.after(() => {
    localhostPeerServer.closeAllConnections();
    localhostPeerServer.close();
  });
  const localhostPeerPort = (localhostPeerServer.address() as { port: number }).port;

  const connectTargets: string[] = [];
  const proxyServer = createHttpServer((_req, res) => res.writeHead(405).end());
  proxyServer.on("connect", (req, clientSocket, head) => {
    connectTargets.push(req.url ?? "");
    const targetPort = Number((req.url ?? "").split(":").at(-1));
    const upstream = netConnect(targetPort, "127.0.0.1", () => {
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
    proxyServer.closeAllConnections();
    proxyServer.close();
  });
  const proxyPort = (proxyServer.address() as { port: number }).port;

  withProxyEnvironment(t, {
    HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
    NO_PROXY: "",
  });

  // 1. Certificate valid only for localhost must be rejected for IP target 192.0.2.42.
  await assert.rejects(
    () => peerOutboundFetch(`https://${targetIp}:${localhostPeerPort}/api/peer/v1/manifest`),
    (err: unknown) =>
      err instanceof Error &&
      "code" in err &&
      (err as { code?: string }).code === "ERR_TLS_CERT_ALTNAME_INVALID",
  );

  // 2. Certificate with IP SAN 192.0.2.42 must succeed with no SNI (RFC 6066).
  const okRes = await peerOutboundFetch(`https://${targetIp}:${ipPeerPort}/api/peer/v1/manifest`);
  assert.deepEqual(await okRes.json(), { ok: true });
  assert.deepEqual(sniSeenOnIpServer, [false]);
  assert.deepEqual(connectTargets, [
    `${targetIp}:${localhostPeerPort}`,
    `${targetIp}:${ipPeerPort}`,
  ]);
});

it("does not let NODE_USE_ENV_PROXY=1 hijack outer CONNECT to HTTP_PROXY or leak Proxy-Authorization", async (t) => {
  const peerServer = createHttpsServer(credentials, (_req, res) => {
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ proxiedDirectly: true }));
  });
  peerServer.listen(0, "127.0.0.1");
  await once(peerServer, "listening");
  t.after(() => {
    peerServer.closeAllConnections();
    peerServer.close();
  });
  const peerPort = (peerServer.address() as { port: number }).port;

  const expectedHttpsAuth = `Basic ${Buffer.from("https-user:https-secret", "utf8").toString("base64")}`;
  const httpsProxyConnects: string[] = [];
  const httpsProxyServer = createHttpServer((_req, res) => res.writeHead(405).end());
  httpsProxyServer.on("connect", (req, clientSocket, head) => {
    if (req.headers["proxy-authorization"] !== expectedHttpsAuth) {
      clientSocket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    httpsProxyConnects.push(req.url ?? "");
    const upstream = netConnect(peerPort, "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  httpsProxyServer.listen(0, "127.0.0.1");
  await once(httpsProxyServer, "listening");
  t.after(() => {
    httpsProxyServer.closeAllConnections();
    httpsProxyServer.close();
  });
  const httpsProxyPort = (httpsProxyServer.address() as { port: number }).port;

  let decoyHttpProxyHits = 0;
  const decoyHttpProxy = createHttpServer((_req, res) => {
    decoyHttpProxyHits += 1;
    res.writeHead(502).end();
  });
  decoyHttpProxy.on("connect", (_req, socket) => {
    decoyHttpProxyHits += 1;
    socket.destroy();
  });
  decoyHttpProxy.listen(0, "127.0.0.1");
  await once(decoyHttpProxy, "listening");
  t.after(() => {
    decoyHttpProxy.closeAllConnections();
    decoyHttpProxy.close();
  });
  const decoyHttpProxyPort = (decoyHttpProxy.address() as { port: number }).port;

  const proxyModuleUrl = new URL("../src/peer-outbound-proxy.ts", import.meta.url).href;
  const childScript = `
    import { readFileSync } from "node:fs";
    import { getCACertificates, setDefaultCACertificates } from "node:tls";
    import { peerOutboundFetch } from ${JSON.stringify(proxyModuleUrl)};
    setDefaultCACertificates([...getCACertificates("default"), readFileSync(${JSON.stringify(certPath)}, "utf8")]);
    const res = await peerOutboundFetch(${JSON.stringify(`https://mehost.relay.test:${peerPort}/api/peer/v1/manifest`)});
    process.stdout.write(JSON.stringify({ status: res.status, body: await res.json() }));
    process.exit(0);
  `;

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of PROXY_ENV_KEYS) delete childEnv[key];
  childEnv.NODE_USE_ENV_PROXY = "1";
  childEnv.HTTP_PROXY = `http://127.0.0.1:${decoyHttpProxyPort}`;
  childEnv.http_proxy = `http://127.0.0.1:${decoyHttpProxyPort}`;
  childEnv.HTTPS_PROXY = `http://https-user:https-secret@127.0.0.1:${httpsProxyPort}`;
  childEnv.https_proxy = `http://https-user:https-secret@127.0.0.1:${httpsProxyPort}`;
  childEnv.NO_PROXY = "";
  childEnv.no_proxy = "";

  const { stdout } = await execFileAsync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", childScript],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: childEnv,
      timeout: 15_000,
    },
  );
  assert.deepEqual(JSON.parse(stdout), { status: 200, body: { proxiedDirectly: true } });
  assert.equal(decoyHttpProxyHits, 0, "outer CONNECT must never be hijacked by HTTP_PROXY");
  assert.deepEqual(httpsProxyConnects, [`mehost.relay.test:${peerPort}`]);
});

it("rejects out-of-range upstream HTTP status codes cleanly without uncaughtException", async (t) => {
  const rawServer = createNetServer((socket) => {
    socket.once("data", () => {
      socket.end("HTTP/1.1 600 Nonstandard Status\r\nContent-Length: 0\r\n\r\n");
    });
  });
  rawServer.listen(0, "127.0.0.1");
  await once(rawServer, "listening");
  t.after(() => rawServer.close());
  const port = (rawServer.address() as { port: number }).port;

  withProxyEnvironment(t, {});

  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => {
    uncaught.push(err);
  };
  process.on("uncaughtException", onUncaught);
  t.after(() => process.off("uncaughtException", onUncaught));

  await assert.rejects(
    () => peerOutboundFetch(`http://127.0.0.1:${port}/api/peer/v1/manifest`),
    RangeError,
  );
  assert.deepEqual(uncaught, []);
});

it("rejects instead of crashing when every verified peer address fails to connect synchronously", async (t) => {
  withProxyEnvironment(t, {});

  const dnsLookup = async () => [
    { address: "ff02::1", family: 6 as const },
    { address: "224.0.0.1", family: 4 as const },
  ];
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => {
    uncaught.push(err);
  };
  process.on("uncaughtException", onUncaught);
  t.after(() => process.off("uncaughtException", onUncaught));

  await assert.rejects(
    () =>
      peerOutboundFetch("https://peer.relay.test:443/api/peer/v1/manifest", {
        dnsLookup,
        signal: AbortSignal.timeout(2_000),
      }),
    (err: unknown) =>
      err instanceof Error &&
      !(err instanceof TypeError) &&
      "code" in err &&
      typeof err.code === "string",
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(uncaught, []);
});

it("falls back to the next verified address when the first one refuses the connection", async (t) => {
  withProxyEnvironment(t, {});

  const peerServer = createHttpsServer(credentials, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  peerServer.listen(0, "127.0.0.1");
  await once(peerServer, "listening");
  t.after(() => {
    peerServer.closeAllConnections();
    peerServer.close();
  });
  const port = (peerServer.address() as { port: number }).port;
  const dnsLookup = async () => [
    { address: "::1", family: 6 as const },
    { address: "127.0.0.1", family: 4 as const },
  ];
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => {
    uncaught.push(err);
  };
  process.on("uncaughtException", onUncaught);
  t.after(() => process.off("uncaughtException", onUncaught));

  const response = await peerOutboundFetch(`https://peer.relay.test:${port}/api/peer/v1/manifest`, {
    dnsLookup,
    allowLoopback: true,
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(uncaught, []);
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
    proxyServer.closeAllConnections();
    proxyServer.close();
  });
  const proxyPort = (proxyServer.address() as { port: number }).port;
  const proxyUrl = `http://clash:s3cret@127.0.0.1:${proxyPort}`;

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

  // keepAlive: false over CONNECT must open a non-pooled connection and close cleanly.
  const oneShotReq = openPeerHttpRequest(
    new URL(`https://mehost.relay.test:${peerPort}/api/peer/v1/manifest`),
    {
      method: "GET",
      headers: { authorization: "Bearer peer-secret-token" },
      proxy: new URL(proxyUrl),
      keepAlive: false,
    },
  );
  const oneShotStatus = await new Promise<number>((resolve, reject) => {
    oneShotReq.once("error", reject);
    oneShotReq.once("response", (res) => {
      res.resume();
      res.once("end", () => resolve(res.statusCode ?? 0));
    });
    oneShotReq.end();
  });
  assert.equal(oneShotStatus, 200);
  assert.equal(connectTargets.length, 2);
});

it("keeps CIDR NO_PROXY decisions consistent across probe, PeerHostClient RPCs, and peerOutboundFetch", async (t) => {
  const peerServer = createHttpServer((req, res) => {
    if (req.url === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: "0.30.0",
          epoch: "epoch-cidr-1",
          platform: "linux",
          hostname: "split-peer",
          homeDir: "/home/me",
          nodeId: "node-split-1",
          projects: [],
        }),
      );
      return;
    }
    if (req.url === "/api/ch/v1/rpc") {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ result: { host: req.headers.host } }));
      return;
    }
    res.writeHead(404).end();
  });
  peerServer.listen(0, "127.0.0.1");
  await once(peerServer, "listening");
  t.after(() => {
    peerServer.closeAllConnections();
    peerServer.close();
  });
  const peerPort = (peerServer.address() as { port: number }).port;

  let proxyHits = 0;
  const proxyServer = createHttpServer((req, res) => {
    proxyHits += 1;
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
  const proxyUrl = `http://127.0.0.1:${(proxyServer.address() as { port: number }).port}`;

  // 1. Non-loopback IP (192.0.2.10) matched by NO_PROXY CIDR bypasses proxy for BOTH probe & business requests.
  withProxyEnvironment(t, {
    HTTP_PROXY: proxyUrl,
    NO_PROXY: "192.0.2.0/24",
  });
  const nonLoopbackDns = async () => [{ address: "192.0.2.10", family: 4 as const }];
  const cidrRecord = makePeerRecord(`http://split-cidr.corp.example:${peerPort}`);
  const cidrClient = new PeerHostClient(cidrRecord, () => {}, { dnsLookup: nonLoopbackDns });
  t.after(() => cidrClient.close());
  await assert.rejects(() =>
    peerFetch(cidrRecord, "/api/ch/v1/rpc", {
      method: "POST",
      body: { method: "ping" },
      dnsLookup: nonLoopbackDns,
      timeoutMs: 150,
    }),
  );
  await assert.rejects(() =>
    peerOutboundFetch(`${cidrRecord.origin}/api/peer/v1/workspace-files/search?threadId=t&q=a`, {
      dnsLookup: nonLoopbackDns,
      signal: AbortSignal.timeout(150),
    }),
  );
  assert.equal(proxyHits, 0, "CIDR-bypassed non-loopback hostname must never hit the proxy");

  // 2. Same non-loopback IP with malformed empty CIDR prefix (192.0.2.0/) is NOT bypassed: both probe & RPC use proxy.
  process.env.NO_PROXY = "192.0.2.0/";
  await cidrClient.probe();
  assert.equal(cidrClient.manifest?.nodeId, "node-split-1");
  const proxiedRpc = await cidrClient.post<{ host: string }>("rpc", { method: "ping" });
  assert.equal(proxiedRpc.host, `split-cidr.corp.example:${peerPort}`);
  assert.equal(proxyHits, 2, "probe and RPC must both route through proxy when CIDR is malformed");

  // 3. Local-resolving hostname (allowLoopback: true) stays direct across probe AND subsequent PeerHostClient RPCs.
  proxyHits = 0;
  process.env.NO_PROXY = "";
  const loopbackDns = async () => [{ address: "127.0.0.1", family: 4 as const }];
  const directClient = new PeerHostClient(
    makePeerRecord(`http://lan-peer.corp.example:${peerPort}`),
    () => {},
    { allowLoopback: true, dnsLookup: loopbackDns },
  );
  t.after(() => directClient.close());
  await directClient.probe();
  const directRpc = await directClient.post<{ host: string }>("rpc", { method: "ping" });
  assert.equal(directRpc.host, `lan-peer.corp.example:${peerPort}`);
  assert.equal(proxyHits, 0, "probe and subsequent RPC must both stay direct");
});

it("aborts an in-flight CONNECT immediately on AbortSignal, supports FormData, cancels upload streams, and fails closed on invalid proxy URLs", async (t) => {
  // 1. Hanging CONNECT proxy is aborted immediately by outer AbortSignal.
  let connectSocketEnded = false;
  let connectSeen = Promise.withResolvers<void>();
  const hangingProxy = createHttpServer((_req, res) => res.writeHead(405).end());
  hangingProxy.on("connect", (_req, socket) => {
    connectSeen.resolve();
    const markEnded = () => {
      connectSocketEnded = true;
      socket.destroy();
    };
    socket.once("end", markEnded);
    socket.once("close", markEnded);
    // Intentionally never respond to CONNECT.
  });
  hangingProxy.listen(0, "127.0.0.1");
  await once(hangingProxy, "listening");
  t.after(() => {
    hangingProxy.closeAllConnections();
    hangingProxy.close();
  });
  const hangingProxyPort = (hangingProxy.address() as { port: number }).port;

  withProxyEnvironment(t, {
    HTTPS_PROXY: `http://127.0.0.1:${hangingProxyPort}`,
    NO_PROXY: "",
  });

  const abortController = new AbortController();
  const startedAt = Date.now();
  const pendingFetch = peerOutboundFetch("https://hanging.relay.test:443/api/peer/v1/manifest", {
    signal: abortController.signal,
    // Keep the CONNECT cancellation budget independent of the system DNS resolver.
    dnsLookup: async () => [{ address: "192.0.2.10", family: 4 }],
  });
  await connectSeen.promise;
  abortController.abort(new DOMException("aborted by caller", "AbortError"));
  await assert.rejects(() => pendingFetch, /aborted/iu);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 2_000, `CONNECT abort should return immediately, took ${elapsedMs}ms`);
  // Wait briefly for TCP FIN propagation to the proxy socket.
  for (let i = 0; i < 40 && !connectSocketEnded; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(connectSocketEnded, true, "aborted CONNECT must destroy the underlying socket");

  // 2. FormData upload delivers proper multipart/form-data header and body without ERR_INVALID_ARG_TYPE.
  let receivedContentType = "";
  let receivedBody = "";
  let directHits = 0;
  const uploadServer = createHttpServer(async (req, res) => {
    directHits += 1;
    receivedContentType = String(req.headers["content-type"] ?? "");
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    } catch {
      return;
    }
    receivedBody = Buffer.concat(chunks).toString("utf8");
    if (!res.destroyed) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    }
  });
  uploadServer.listen(0, "127.0.0.1");
  await once(uploadServer, "listening");
  t.after(() => {
    uploadServer.closeAllConnections();
    uploadServer.close();
  });
  const uploadPort = (uploadServer.address() as { port: number }).port;

  withProxyEnvironment(t, {});
  const form = new FormData();
  form.append("field", "hello-peer");
  form.append("file", new Blob(["file-bytes"], { type: "text/plain" }), "note.txt");
  const formRes = await peerOutboundFetch(`http://127.0.0.1:${uploadPort}/upload`, {
    method: "POST",
    body: form,
  });
  assert.equal(formRes.status, 200);
  assert.match(receivedContentType, /^multipart\/form-data; boundary=/u);
  assert.ok(receivedBody.includes("hello-peer"));
  assert.ok(receivedBody.includes("file-bytes"));
  assert.ok(receivedBody.includes('filename="note.txt"'));

  // 3. Aborting a streaming upload cancels the upstream ReadableStream.
  let upstreamCancelled = false;
  const uploadAbort = new AbortController();
  const slowStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("chunk-1"));
    },
    cancel() {
      upstreamCancelled = true;
    },
  });
  const slowUpload = peerOutboundFetch(`http://127.0.0.1:${uploadPort}/upload`, {
    method: "POST",
    body: slowStream,
    duplex: "half",
    signal: uploadAbort.signal,
  });
  await new Promise((r) => setTimeout(r, 30));
  uploadAbort.abort(new DOMException("upload cancelled", "AbortError"));
  await assert.rejects(() => slowUpload);
  for (let i = 0; i < 40 && !upstreamCancelled; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(upstreamCancelled, true, "aborted upload must cancel upstream ReadableStream");

  // 4. Invalid or unsupported explicit proxy URLs fail closed without falling back to direct.
  directHits = 0;
  for (const badProxy of [
    "not-a-valid-proxy",
    "socks5://secret-user:secret-pass@127.0.0.1:1080",
    "ftp://127.0.0.1:21",
    "http://:8080",
  ]) {
    assert.throws(
      () =>
        resolvePeerProxyUrl(new URL("https://mehost.r.chost.dev/api/peer/v1/manifest"), {
          env: { HTTPS_PROXY: badProxy },
        }),
      (err: unknown) =>
        err instanceof PeerProxyConfigError &&
        !err.message.includes("secret-user") &&
        !err.message.includes("secret-pass"),
    );

    withProxyEnvironment(t, { HTTP_PROXY: badProxy, HTTPS_PROXY: badProxy, NO_PROXY: "" });
    await assert.rejects(
      () => peerOutboundFetch(`http://192.0.2.99:${uploadPort}/api/peer/v1/manifest`),
      PeerProxyConfigError,
    );
    const badClient = new PeerHostClient(
      makePeerRecord(`http://192.0.2.99:${uploadPort}`),
      () => {},
    );
    t.after(() => badClient.close());
    await assert.rejects(() => badClient.probe(), PeerProxyConfigError);
  }
  assert.equal(directHits, 0, "invalid proxy URL must fail closed without direct fallback");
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

it("validates IP-literal HTTPS proxy outer TLS against the proxy IP rather than the target Host header", async (t) => {
  const proxyIpCreds = await createSelfSignedIpCredentials("127.0.0.1");
  const previousCAs = getCACertificates("default");
  setDefaultCACertificates([...previousCAs, proxyIpCreds.cert.toString()]);
  t.after(() => setDefaultCACertificates(previousCAs));

  const peerServer = createHttpsServer(credentials, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  peerServer.listen(0, "127.0.0.1");
  await once(peerServer, "listening");
  t.after(() => {
    peerServer.closeAllConnections();
    peerServer.close();
  });
  const peerPort = (peerServer.address() as { port: number }).port;

  const attachConnect = (server: ReturnType<typeof createHttpsServer>) => {
    server.on("connect", (_req, clientSocket, head) => {
      const upstream = netConnect(peerPort, "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
  };

  // Proxy A wrongly presents the target domain cert (*.relay.test / localhost) instead of 127.0.0.1 IP SAN.
  const wrongCertProxy = createHttpsServer(credentials, (_req, res) => res.writeHead(405).end());
  attachConnect(wrongCertProxy);
  wrongCertProxy.listen(0, "127.0.0.1");
  await once(wrongCertProxy, "listening");
  t.after(() => {
    wrongCertProxy.closeAllConnections();
    wrongCertProxy.close();
  });
  const wrongProxyPort = (wrongCertProxy.address() as { port: number }).port;

  // Proxy B presents a valid 127.0.0.1 IP SAN cert.
  const proxySniSeen: Array<string | false | undefined> = [];
  const ipCertProxy = createHttpsServer(proxyIpCreds, (_req, res) => res.writeHead(405).end());
  ipCertProxy.on("secureConnection", (tlsSocket) => {
    proxySniSeen.push((tlsSocket as unknown as { servername?: string | false }).servername);
  });
  attachConnect(ipCertProxy);
  ipCertProxy.listen(0, "127.0.0.1");
  await once(ipCertProxy, "listening");
  t.after(() => {
    ipCertProxy.closeAllConnections();
    ipCertProxy.close();
  });
  const ipProxyPort = (ipCertProxy.address() as { port: number }).port;

  // 1. Proxy presenting *.relay.test cert must be rejected when HTTPS_PROXY is https://127.0.0.1:<port>.
  withProxyEnvironment(t, {
    HTTPS_PROXY: `https://127.0.0.1:${wrongProxyPort}`,
    NO_PROXY: "",
  });
  await assert.rejects(
    () => peerOutboundFetch(`https://mehost.relay.test:${peerPort}/api/peer/v1/manifest`),
    (err: unknown) =>
      err instanceof Error &&
      "code" in err &&
      (err as { code?: string }).code === "ERR_TLS_CERT_ALTNAME_INVALID",
  );

  // 2. Proxy presenting 127.0.0.1 IP SAN cert succeeds with no outer SNI (RFC 6066).
  withProxyEnvironment(t, {
    HTTPS_PROXY: `https://127.0.0.1:${ipProxyPort}`,
    NO_PROXY: "",
  });
  const res = await peerOutboundFetch(`https://mehost.relay.test:${peerPort}/api/peer/v1/manifest`);
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(proxySniSeen, [false]);
});

it("normalizes scheme-less host:port proxies and eagerly rejects malformed proxy credentials", () => {
  const target = new URL("https://mehost.r.chost.dev/api/peer/v1/manifest");

  assert.equal(
    resolvePeerProxyUrl(target, { env: { HTTPS_PROXY: "127.0.0.1:7897" } })?.href,
    "http://127.0.0.1:7897/",
  );
  assert.equal(
    resolvePeerProxyUrl(target, { env: { HTTPS_PROXY: "[::1]:7897" } })?.href,
    "http://[::1]:7897/",
  );
  assert.equal(
    resolvePeerProxyUrl(target, { env: { HTTPS_PROXY: "user:p%40ss@proxy.corp.example:8080" } })
      ?.href,
    "http://user:p%40ss@proxy.corp.example:8080/",
  );

  for (const invalidProxy of [
    "not-a-valid-proxy",
    "http:broken",
    "127.0.0.1:0",
    "127.0.0.1:99999",
    "http://user%ZZ:pass@127.0.0.1:7897",
    "user%ZZ:pass@127.0.0.1:7897",
    "http://user:pass%2@127.0.0.1:7897",
  ]) {
    assert.throws(
      () => resolvePeerProxyUrl(target, { env: { HTTPS_PROXY: invalidProxy } }),
      PeerProxyConfigError,
      `expected PeerProxyConfigError for ${invalidProxy}`,
    );
  }
});

it("enforces an absolute deadline timeout on slow-trickling CONNECT handshakes", async (t) => {
  const timers: ReturnType<typeof setInterval>[] = [];
  const trickleProxy = createNetServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      const response = Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n");
      let offset = 0;
      const interval = setInterval(() => {
        if (socket.destroyed || offset >= response.length) {
          clearInterval(interval);
          return;
        }
        // Dribble 1 byte every 25ms so an idle timeout would keep resetting.
        socket.write(response.subarray(offset, offset + 1));
        offset += 1;
      }, 25);
      timers.push(interval);
      socket.once("close", () => clearInterval(interval));
    });
  });
  trickleProxy.listen(0, "127.0.0.1");
  await once(trickleProxy, "listening");
  t.after(() => {
    for (const timer of timers) clearInterval(timer);
    trickleProxy.close();
  });
  const proxyPort = (trickleProxy.address() as { port: number }).port;

  const startedAt = Date.now();
  const req = openPeerHttpRequest(new URL("https://mehost.relay.test:443/api/peer/v1/manifest"), {
    method: "GET",
    headers: {},
    proxy: new URL(`http://127.0.0.1:${proxyPort}`),
    keepAlive: false,
    connectTimeoutMs: 120,
  });
  req.end();

  await assert.rejects(
    () =>
      new Promise<void>((resolve, reject) => {
        req.once("error", reject);
        req.once("response", () => resolve());
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Proxy CONNECT timed out/u);
      assert.equal((err as NodeJS.ErrnoException).code, "ETIMEDOUT");
      assert.equal(peerRequestError(err).code, "remote/timeout");
      return true;
    },
  );
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 1_000, `absolute CONNECT deadline took too long: ${elapsedMs}ms`);

  // Also verify Proxy TLS handshake timeouts carry ETIMEDOUT and map to remote/timeout.
  const stalledTlsProxy = createNetServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      // Stall after CONNECT 200 without answering the inner TLS ClientHello.
    });
  });
  stalledTlsProxy.listen(0, "127.0.0.1");
  await once(stalledTlsProxy, "listening");
  t.after(() => stalledTlsProxy.close());
  const stalledTlsProxyPort = (stalledTlsProxy.address() as { port: number }).port;

  const tlsReq = openPeerHttpRequest(
    new URL("https://mehost.relay.test:443/api/peer/v1/manifest"),
    {
      method: "GET",
      headers: {},
      proxy: new URL(`http://127.0.0.1:${stalledTlsProxyPort}`),
      keepAlive: false,
      connectTimeoutMs: 120,
    },
  );
  tlsReq.end();
  await assert.rejects(
    () =>
      new Promise<void>((resolve, reject) => {
        tlsReq.once("error", reject);
        tlsReq.once("response", () => resolve());
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Proxy TLS handshake timed out/u);
      assert.equal((err as NodeJS.ErrnoException).code, "ETIMEDOUT");
      assert.equal(peerRequestError(err).code, "remote/timeout");
      return true;
    },
  );
});

it("reuses keep-alive HTTPS connections for pinned DNS lookups and isolates pools when resolved IPs change", async (t) => {
  withProxyEnvironment(t, {});

  let v4Handshakes = 0;
  const v4Connections: Array<string | undefined> = [];
  const serverV4 = createHttpsServer(credentials, (req, res) => {
    v4Connections.push(req.headers.connection);
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ server: "v4" }));
  });
  serverV4.on("secureConnection", () => {
    v4Handshakes += 1;
  });
  serverV4.listen(0, "127.0.0.1");
  await once(serverV4, "listening");
  t.after(() => {
    serverV4.closeAllConnections();
    serverV4.close();
  });
  const sharedPort = (serverV4.address() as { port: number }).port;

  let v6Handshakes = 0;
  const v6Connections: Array<string | undefined> = [];
  const serverV6 = createHttpsServer(credentials, (req, res) => {
    v6Connections.push(req.headers.connection);
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ server: "v6" }));
  });
  serverV6.on("secureConnection", () => {
    v6Handshakes += 1;
  });
  serverV6.listen(sharedPort, "::1");
  await once(serverV6, "listening");
  t.after(() => {
    serverV6.closeAllConnections();
    serverV6.close();
  });

  const url = `https://pinned.relay.test:${sharedPort}/api/ch/v1/snapshot`;
  const v4Lookup = async () => [{ address: "127.0.0.1", family: 4 as const }];
  const v6Lookup = async () => [{ address: "::1", family: 6 as const }];

  const first = await peerOutboundFetch(url, { allowLoopback: true, dnsLookup: v4Lookup });
  assert.deepEqual(await first.json(), { server: "v4" });
  const second = await peerOutboundFetch(url, { allowLoopback: true, dnsLookup: v4Lookup });
  assert.deepEqual(await second.json(), { server: "v4" });

  assert.equal(
    v4Handshakes,
    1,
    "consecutive pinned-DNS requests should reuse the keep-alive TLS socket",
  );
  assert.deepEqual(v4Connections, ["keep-alive", "keep-alive"]);

  // Changing the resolved IP for the exact same hostname + port must use an isolated agent pool.
  const third = await peerOutboundFetch(url, { allowLoopback: true, dnsLookup: v6Lookup });
  assert.deepEqual(await third.json(), { server: "v6" });
  assert.equal(v6Handshakes, 1);
  assert.deepEqual(v6Connections, ["keep-alive"]);

  // Explicit keepAlive: false still opens a fresh non-pooled connection with Connection: close.
  const oneShot = openPeerHttpRequest(new URL(url), {
    method: "GET",
    headers: {},
    lookup: createPinnedLookup([{ address: "127.0.0.1", family: 4 }]),
    keepAlive: false,
  });
  await new Promise<void>((resolve, reject) => {
    oneShot.once("error", reject);
    oneShot.once("response", (res) => {
      res.resume();
      res.once("end", () => resolve());
    });
    oneShot.end();
  });
  assert.equal(v4Handshakes, 2);
  assert.equal(v4Connections.at(-1), "close");
});

it("enforces DNS host policy on peerOutboundFetch, reuses probed addresses in workspace files, and cancels upload streams on DNS abort", async (t) => {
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
  t.after(() => {
    proxyServer.closeAllConnections();
    proxyServer.close();
  });
  const proxyUrl = `http://127.0.0.1:${(proxyServer.address() as { port: number }).port}`;

  withProxyEnvironment(t, { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: "" });

  // 1. Non-DNS errors must not silently fall back to the proxy.
  await assert.rejects(
    () =>
      peerOutboundFetch("http://bad-resolver.corp.example:4400/api/ch/v1/rpc", {
        dnsLookup: async () => {
          throw new Error("unexpected resolver failure");
        },
      }),
    /unexpected resolver failure/u,
  );

  // 2. DNS rebinding to metadata or disallowed loopback is rejected with PeerHostPolicyError.
  for (const blockedIp of ["169.254.169.254", "127.0.0.1"]) {
    await assert.rejects(
      () =>
        peerOutboundFetch("http://rebind.attacker.example:4400/api/ch/v1/rpc", {
          dnsLookup: async () => [{ address: blockedIp, family: 4 }],
        }),
      PeerHostPolicyError,
    );
  }
  assert.equal(proxyHits, 0, "policy-rejected or non-DNS-error requests must never hit the proxy");

  // 3. Aborting during DNS resolution cancels the ReadableStream upload body before rejecting.
  let dnsStarted = Promise.withResolvers<void>();
  let streamCancelled = false;
  const uploadBody = new ReadableStream<Uint8Array>({
    pull() {},
    cancel() {
      streamCancelled = true;
    },
  });
  const abortController = new AbortController();
  const pendingUpload = peerOutboundFetch("http://slow-dns.corp.example:4400/upload", {
    method: "POST",
    body: uploadBody,
    duplex: "half",
    signal: abortController.signal,
    dnsLookup: () => {
      dnsStarted.resolve();
      return new Promise(() => {});
    },
  });
  await dnsStarted.promise;
  abortController.abort(new DOMException("dns wait aborted", "AbortError"));
  await assert.rejects(() => pendingUpload, /aborted/iu);
  assert.equal(streamCancelled, true, "ReadableStream body must be cancelled on DNS abort");

  // 4. RemotePeerWorkspaceFiles reuses PeerHostClient probed addresses without extra DNS lookups or proxy hits.
  const peerServer = createHttpServer((req, res) => {
    if (req.url === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: "0.30.0",
          epoch: "epoch-ws-1",
          platform: "linux",
          hostname: "ws-peer",
          homeDir: "/home/me",
          nodeId: "node-ws-1",
          projects: [],
          capabilities: { workspaceFiles: 1 },
        }),
      );
      return;
    }
    if (req.url?.startsWith("/api/peer/v1/workspace-files/search")) {
      res
        .writeHead(200, {
          "content-type": "application/json",
          "x-codexhost-workspace-files": "1",
        })
        .end(JSON.stringify({ items: [{ path: "README.md", kind: "file" }] }));
      return;
    }
    res.writeHead(404).end();
  });
  peerServer.listen(0, "127.0.0.1");
  await once(peerServer, "listening");
  t.after(() => {
    peerServer.closeAllConnections();
    peerServer.close();
  });
  const peerPort = (peerServer.address() as { port: number }).port;

  let dnsCalls = 0;
  const client = new PeerHostClient(
    makePeerRecord(`http://ws-direct.corp.example:${peerPort}`),
    () => {},
    {
      allowLoopback: true,
      dnsLookup: async () => {
        dnsCalls += 1;
        return [{ address: "127.0.0.1", family: 4 }];
      },
    },
  );
  t.after(() => client.close());
  await client.probe();
  client.state = "connected";
  assert.equal(dnsCalls, 1);

  const wsFiles = new RemotePeerWorkspaceFiles({
    resolveDraftCanonicalId: () => ({ isDraft: false }),
    peerClient: (hostId) => (hostId === client.hostId ? client : undefined),
  });
  const encodedScope = `web-remote:${Buffer.from(JSON.stringify([client.hostId, "thread-1"])).toString("base64url")}`;
  const items = await wsFiles.searchFiles(encodedScope, "README");
  assert.deepEqual(items, [{ path: "README.md", kind: "file" }]);
  assert.equal(dnsCalls, 1, "workspace file search should reuse PeerHostClient probed addresses");
  assert.equal(proxyHits, 0, "workspace file search should stay direct consistent with probe");
});

it("RemotePeerAttachments.prompt forwards outboundFetchOptions for DNS pinning and allowLoopback policy", async (t) => {
  withProxyEnvironment(t, {});
  let promptHits = 0;
  const peerServer = createHttpServer((req, res) => {
    if (req.url === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: "0.32.1",
          epoch: "epoch-att-1",
          platform: "linux",
          hostname: "att-peer",
          homeDir: "/home/me",
          nodeId: "node-att-1",
          projects: [],
          capabilities: { attachments: 1 },
        }),
      );
      return;
    }
    if (req.url === "/api/peer/v1/prompt" && req.method === "POST") {
      promptHits += 1;
      req.resume();
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ok: true, value: { accepted: true } }));
      return;
    }
    res.writeHead(404).end();
  });
  peerServer.listen(0, "127.0.0.1");
  await once(peerServer, "listening");
  t.after(() => {
    peerServer.closeAllConnections();
    peerServer.close();
  });
  const peerPort = (peerServer.address() as { port: number }).port;

  let dnsCalls = 0;
  const client = new PeerHostClient(
    makePeerRecord(`http://prompt-direct.corp.example:${peerPort}`),
    () => {},
    {
      allowLoopback: true,
      dnsLookup: async () => {
        dnsCalls += 1;
        return [{ address: "127.0.0.1", family: 4 }];
      },
    },
  );
  t.after(() => client.close());
  await client.probe();
  client.state = "connected";
  assert.equal(dnsCalls, 1);

  const hub = new RemotePeerAttachments({ requestTimeoutMs: 5_000 });
  const result = await hub.prompt(client, {
    threadId: "thread-1",
    content: [{ type: "text", text: "hello" }],
  });
  assert.deepEqual(result, { accepted: true });
  assert.equal(promptHits, 1);
  assert.equal(
    dnsCalls,
    1,
    "prompt should reuse PeerHostClient probed addresses without extra DNS",
  );

  // Explicit allowLoopback: false from outboundFetchOptions must be enforced for loopback literals.
  const deniedLoopbackPeer = {
    record: makePeerRecord(`http://127.0.0.1:${peerPort}`),
    state: "connected" as const,
    manifest: client.manifest,
    outboundFetchOptions: () => ({ allowLoopback: false }),
  };
  await assert.rejects(
    () =>
      hub.prompt(deniedLoopbackPeer, {
        threadId: "thread-1",
        content: [{ type: "text", text: "blocked" }],
      }),
    (err: unknown) => err instanceof RpcError && err.code === "remote/request-failed",
  );
  assert.equal(promptHits, 1, "policy-rejected loopback prompt must never reach the server");
});

it("PeerHostClient.probe fails fast on unexpected HTTP 101 Switching Protocols response", async (t) => {
  withProxyEnvironment(t, {});
  const upgradeServer = createNetServer((socket) => {
    socket.once("data", () => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      );
    });
  });
  upgradeServer.listen(0, "127.0.0.1");
  await once(upgradeServer, "listening");
  t.after(() => {
    upgradeServer.close();
  });
  const port = (upgradeServer.address() as { port: number }).port;

  const client = new PeerHostClient(makePeerRecord(`http://127.0.0.1:${port}`), () => {}, {
    allowLoopback: true,
  });
  t.after(() => client.close());

  const startedAt = Date.now();
  await assert.rejects(() => client.probe(), /Remote peer manifest unavailable/u);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 3_000, `probe should fail fast on HTTP 101, took ${elapsedMs}ms`);
});
