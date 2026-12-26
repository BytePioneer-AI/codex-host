import { execFile } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { registerAccessTokenRpc } from "../../packages/web-server/src/access-token-rpc.ts";
import { AccessTokenStore } from "../../packages/web-server/src/access-tokens.ts";
import { AccessAuth, CredentialConnections } from "../../packages/web-server/src/auth.ts";
import { registerBackgroundControls } from "../../packages/web-server/src/background-controls.ts";
import {
  publicAccessUrl,
  readServiceOptions,
  SETTINGS_CHANGED_EXIT_CODE,
} from "../../packages/web-server/src/background-service.ts";
import type { connectRelay } from "../../packages/web-server/src/remote-relay/client.ts";
import {
  RELAY_PAIR_METHOD,
  registerRelayPairRpc,
  registerRelayRpc,
} from "../../packages/web-server/src/remote-relay/rpc.ts";
import { OFFICIAL_RELAY_HOST } from "../../packages/web-server/src/remote-relay/settings.ts";
import {
  formatRelayV2AccessUrl,
  OFFICIAL_RELAY_V2_URL,
  OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
} from "../../packages/web-server/src/remote-relay-v2/links.ts";
import { RemoteRelay } from "../../packages/web-server/src/remote-relay/state.ts";
import { RequestTrust } from "../../packages/web-server/src/request-trust.ts";
import { DataDir } from "../../packages/web-server/src/store.ts";
import type {
  TerminalIO,
  TerminalInput,
  TerminalOutput,
} from "../../packages/web-server/src/terminal-ui.ts";
import { RpcRegistry } from "../../packages/web-server/src/transport.ts";
import {
  formatPairingOutput,
  PairingCancelledError,
  pairWeb,
  runWebPair,
} from "../../packages/web-server/src/web-pair.ts";

async function fixture(
  enablePairing = true,
  options: {
    lan?: boolean;
    lanUrls?: Array<{ kind: "lan" | "tailscale" | "virtual"; url: string }>;
  } = {},
) {
  const data = new DataDir(mkdtempSync(join(tmpdir(), "web-pair-")));
  const tokens = new AccessTokenStore(data);
  const trust = new RequestTrust(undefined);
  const auth = new AccessAuth(tokens, trust, new CredentialConnections());
  const rpc = new RpcRegistry();
  let lanEnabled = options.lan ?? false;
  let activePublicUrl: string | undefined;
  let restarting = false;
  let relayPairStarted = 0;
  const restartExits: number[] = [];
  const lanCandidates = options.lanUrls ?? [
    { kind: "lan" as const, url: "http://192.168.1.42:4400/" },
    { kind: "lan" as const, url: "http://10.0.0.9:4400/" },
  ];

  const server = createServer(async (req, res) => {
    if (restarting) {
      res.writeHead(503).end("restarting");
      return;
    }
    const admission = await auth.gate(req, res, req.url ?? "/");
    if (admission.handled) return;
    if (!trust.sameOrigin(req)) {
      res.writeHead(403).end();
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    const afterCallbacks: Array<() => void> = [];
    let rpcMethod: string | undefined;
    try {
      rpcMethod = (JSON.parse(body) as { method?: string }).method;
    } catch {
      rpcMethod = undefined;
    }
    const replyPromise = rpc.handleHttp(
      body,
      admission.auth,
      (cb) => afterCallbacks.push(cb),
      false,
      undefined,
      abort.signal,
    );
    if (rpcMethod === RELAY_PAIR_METHOD) relayPairStarted += 1;
    const reply = await replyPromise;
    res.end(reply, () => {
      for (const cb of afterCallbacks) cb();
    });
  });
  let connection: Parameters<typeof connectRelay>[0] | undefined;
  const relay = new RemoteRelay(data, true, server, trust, (relayOptions) => {
    connection = relayOptions;
    relayOptions.connecting();
    return () => {
      connection = undefined;
    };
  });
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    relay.close();
    tokens.close();
    rmSync(data.root, { recursive: true, force: true });
  });
  const port = () => (server.address() as AddressInfo).port;
  registerAccessTokenRpc(rpc, tokens, {
    port,
    access: async () => ({
      tailscale: { status: "not-installed" },
      relay: relay.access,
      networkUrls: [
        ...(activePublicUrl ? [{ kind: "public" as const, url: activePublicUrl }] : []),
        ...(relay.state.status === "connected"
          ? [{ kind: "relay" as const, url: relay.state.url }]
          : []),
        ...(lanEnabled ? lanCandidates : []),
      ],
      directCandidates: lanCandidates,
      background: { lan: lanEnabled, autostart: { status: "off" } },
    }),
  });
  registerBackgroundControls(rpc, tokens, {
    background: true,
    data,
    launcher: "/bin/true",
    npmEntrypoint: {},
    shutdown: async (exitCode) => {
      restartExits.push(exitCode);
      if (exitCode === SETTINGS_CHANGED_EXIT_CODE) {
        restarting = true;
        setTimeout(() => {
          const saved = readServiceOptions(data);
          lanEnabled = saved.host === "0.0.0.0" || saved.host === "::";
          activePublicUrl = saved.publicUrl ? publicAccessUrl(saved.publicUrl) : undefined;
          restarting = false;
        }, 40);
      }
    },
  });
  registerRelayRpc(rpc, tokens, relay);
  if (enablePairing) registerRelayPairRpc(rpc, tokens, relay);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${port()}`;
  const loginUrl = `${origin}/?token=${tokens.localToken}`;
  return {
    data,
    origin,
    loginUrl,
    tokens,
    restartExits,
    connection: () => connection,
    relayPairStarted: () => relayPairStarted,
    installFixtureCert: (host: string) => {
      const endpoint = data.path("remote-relay", "endpoints", encodeURIComponent(host));
      mkdirSync(endpoint, { recursive: true });
      const certificates = new URL(
        "../../packages/web-server/test/fixtures/relay/",
        import.meta.url,
      );
      copyFileSync(new URL("cert.pem", certificates), join(endpoint, "certificate.pem"));
      copyFileSync(
        new URL("key.pem", certificates),
        data.path("remote-relay", "certificate-key.pem"),
      );
    },
  };
}

function createMockTty(env: NodeJS.ProcessEnv = { NO_COLOR: "1" }, columns = 80) {
  const input = new PassThrough() as PassThrough & TerminalInput;
  const output = new PassThrough() as PassThrough & TerminalOutput;
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (mode: boolean) => {
    input.isRaw = mode;
    return input;
  };
  output.isTTY = true;
  output.columns = columns;
  let written = "";
  output.on("data", (chunk: Buffer | string) => {
    written += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });
  const io: TerminalIO = { input, output, env: { NO_COLOR: "1", ...env } };
  return { io, input, output, written: () => written };
}

it("waits for TLS and returns the same managed token on repeated pairing", async () => {
  const f = await fixture();
  const registration = { name: "saved", invite: "saved-invite" };
  f.data.writeJson("service.json", { relayRegistrations: { [OFFICIAL_RELAY_HOST]: registration } });
  await expect(pairWeb(f.loginUrl, "other.example")).rejects.toThrow(
    "A different relay is configured",
  );
  const endpoint = f.data.path("remote-relay", "endpoints", OFFICIAL_RELAY_HOST);
  mkdirSync(endpoint, { recursive: true });
  const certificates = new URL("../../packages/web-server/test/fixtures/relay/", import.meta.url);
  copyFileSync(new URL("cert.pem", certificates), join(endpoint, "certificate.pem"));
  copyFileSync(
    new URL("key.pem", certificates),
    f.data.path("remote-relay", "certificate-key.pem"),
  );

  const pending = pairWeb(f.loginUrl);
  await vi.waitFor(() =>
    expect(f.connection()).toMatchObject({ host: OFFICIAL_RELAY_HOST, ...registration }),
  );
  expect(existsSync(f.data.path("access-token.json"))).toBe(false);
  f.connection()?.registered({ hostname: "saved.relay.test" });
  const pair = await pending;
  expect(pair.url).toBe("https://saved.relay.test/");
  expect(pair.token).not.toBe(f.tokens.localToken);
  expect(f.tokens.resolve(pair.token)).toBeDefined();
  expect(readServiceOptions(f.data).relayRegistrations[OFFICIAL_RELAY_HOST]).toEqual({
    ...registration,
    hostname: "saved.relay.test",
  });

  const entry = fileURLToPath(new URL("../../packages/web-server/src/main.ts", import.meta.url));
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ["--import", "tsx", entry, "--pair", "--json"],
      { timeout: 25_000 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin?.end(f.loginUrl);
  });
  expect(JSON.parse(stdout)).toEqual(pair);
}, 30_000);

it("keeps a custom control address and creates no token when registration fails", async () => {
  const f = await fixture();
  const failed = expect(pairWeb(f.loginUrl, "Relay.Example")).rejects.toThrow(
    "unsupported-version",
  );
  await vi.waitFor(() => expect(f.connection()?.host).toBe("relay.example"));
  f.connection()?.stopped("unsupported-version");
  await failed;
  expect(existsSync(f.data.path("access-token.json"))).toBe(false);
  const previousConnection = f.connection();
  const retry = expect(pairWeb(f.loginUrl)).rejects.toThrow("(rejected)");
  await vi.waitFor(() => expect(f.connection()).not.toBe(previousConnection));
  f.connection()?.stopped("rejected");
  await retry;
  const saved = { ...readServiceOptions(f.data), relayEnabled: false };
  f.data.writeJson("service.json", saved);
  await expect(pairWeb(f.loginUrl, "other.example")).rejects.toThrow(
    "A different relay is configured",
  );
  expect(readServiceOptions(f.data)).toEqual(saved);
});

it("reports how to proceed when the running Web does not support pairing", async () => {
  const f = await fixture(false);
  await expect(pairWeb(f.loginUrl)).rejects.toThrow("codexhost web --background");
  expect(existsSync(f.data.path("access-token.json"))).toBe(false);
});

it("rejects a remote token and preserves the loopback token forwarding restriction", async () => {
  const f = await fixture();
  const call = (token: string, headers = {}) =>
    fetch(`${f.origin}/api/${RELAY_PAIR_METHOD}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify({ method: RELAY_PAIR_METHOD, payload: { args: {} } }),
    });
  const remote = await call(f.tokens.current().secret);
  expect((await remote.json()).result.error.code).toBe("auth/local-required");
  const forwarded = await call(f.tokens.localToken, { "x-forwarded-host": "example.test" });
  expect(forwarded.status).toBe(401);
  await forwarded.text();
  expect(readServiceOptions(f.data).relayEnabled).toBe(false);
});

it("reads --login-url-file, deletes it immediately, and supports --lan and --public-url JSON modes", async () => {
  const f = await fixture();
  const entry = fileURLToPath(new URL("../../packages/web-server/src/main.ts", import.meta.url));
  const loginFile = join(f.data.root, "one-time.url");
  writeFileSync(loginFile, f.loginUrl, { mode: 0o600 });

  const lanStdout = await new Promise<string>((resolve, reject) => {
    execFile(
      process.execPath,
      ["--import", "tsx", entry, "--pair", "--login-url-file", loginFile, "--lan", "--json"],
      { timeout: 25_000 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
  expect(existsSync(loginFile)).toBe(false);
  expect(JSON.parse(lanStdout)).toEqual({
    url: "http://192.168.1.42:4400/",
    token: f.tokens.current().secret,
  });
  expect(f.restartExits).toEqual([SETTINGS_CHANGED_EXIT_CODE]);
  expect(readServiceOptions(f.data).host).toBe("0.0.0.0");

  const publicFile = join(f.data.root, "one-time-public.url");
  writeFileSync(publicFile, f.loginUrl, { mode: 0o600 });
  const publicStdout = await new Promise<string>((resolve, reject) => {
    execFile(
      process.execPath,
      [
        "--import",
        "tsx",
        entry,
        "--pair",
        "--login-url-file",
        publicFile,
        "--public-url",
        "https://code.example.test",
        "--trusted-proxy",
        "127.0.0.1",
        "--json",
      ],
      { timeout: 25_000 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
  expect(existsSync(publicFile)).toBe(false);
  expect(JSON.parse(publicStdout)).toEqual({
    url: "https://code.example.test/",
    token: f.tokens.current().secret,
  });
  expect(readServiceOptions(f.data)).toMatchObject({
    publicUrl: "https://code.example.test/",
    trustedProxies: "127.0.0.1",
  });
}, 30_000);

it("selects Spanish from the regional locale and preserves the language on cancellation", async () => {
  const f = await fixture();
  const tty = createMockTty({ LANG: "es_NI.UTF-8" });
  const pending = runWebPair(f.loginUrl, { io: tty.io });
  await vi.waitFor(() => expect(tty.written()).toContain("Español"));
  tty.input.write("\r");
  await vi.waitFor(() => expect(tty.written()).toContain("Elige el modo de acceso remoto"));
  tty.input.write("\x1b");
  await expect(pending).rejects.toMatchObject({ locale: "es" });
});

it("supports interactive Screen 1 language selection and official relay invite/name-taken retries", async () => {
  const f = await fixture();
  f.installFixtureCert(OFFICIAL_RELAY_HOST);
  const tty = createMockTty({ LANG: "en_US.UTF-8" });

  const wait = { timeout: 5_000 };
  const pending = runWebPair(f.loginUrl, { io: tty.io });
  // Screen 1 defaults to English; press "1" + Enter to switch to 简体中文.
  await vi.waitFor(() => expect(tty.written()).toContain("简体中文"), wait);
  tty.input.write("1\r");
  // Screen 2 appears in Chinese; press Enter to choose [1] 官方加密中转.
  await vi.waitFor(() => expect(tty.written()).toContain("官方加密中转"), wait);
  tty.input.write("\r");

  // First attempt rejected with "invite".
  await vi.waitFor(() => expect(f.connection()?.host).toBe(OFFICIAL_RELAY_HOST), wait);
  f.connection()?.stopped("invite");
  await vi.waitFor(() => expect(tty.written()).toContain("邀请码"), wait);
  tty.input.write("beta-code\n");
  await vi.waitFor(() => expect(tty.written()).toContain("自定义地址名"), wait);
  tty.input.write("takenname\n");

  // Second attempt connects with invite + name, then gets rejected with "name-taken".
  await vi.waitFor(() => {
    expect(f.relayPairStarted()).toBe(2);
    expect(f.connection()).toMatchObject({
      host: OFFICIAL_RELAY_HOST,
      invite: "beta-code",
      name: "takenname",
    });
  }, wait);
  f.connection()?.stopped("name-taken");
  await vi.waitFor(() => expect(tty.written()).toContain("已被占用"), wait);
  tty.input.write("freshname\n");

  // Third attempt succeeds with the new name.
  await vi.waitFor(() => {
    expect(f.relayPairStarted()).toBe(3);
    expect(f.connection()).toMatchObject({
      host: OFFICIAL_RELAY_HOST,
      name: "freshname",
    });
  }, wait);
  f.connection()?.registered({ hostname: "freshname.relay.test" });

  await pending;
  const output = tty.written();
  expect(output).toContain("https://freshname.relay.test/");
  expect(output).toContain(f.tokens.current().secret);
  expect(output).toContain("添加远程主机");
}, 20_000);

it("supports interactive LAN multi-IP selection and Public URL wizard flows", async () => {
  const f = await fixture();
  const ttyLan = createMockTty({ LANG: "zh_CN.UTF-8" });
  const lanPending = runWebPair(f.loginUrl, {
    lang: "zh",
    io: ttyLan.io,
    restartPollMs: 25,
  });
  // Screen 2 directly (--lang skips Screen 1): choose [3] LAN
  await vi.waitFor(() => expect(ttyLan.written()).toContain("局域网直连"));
  ttyLan.input.write("3\r");
  // Confirm enabling LAN and restarting Web
  await vi.waitFor(() => expect(ttyLan.written()).toContain("0.0.0.0"));
  ttyLan.input.write("y");
  // Multi-IP selector: pick second IP (10.0.0.9)
  await vi.waitFor(() => expect(ttyLan.written()).toContain("10.0.0.9"));
  ttyLan.input.write("2\r");
  await lanPending;
  expect(ttyLan.written()).toContain("http://10.0.0.9:4400/");
  expect(ttyLan.written()).toContain("HTTP 明文");

  // Now test interactive Screen 2 Option 4 (Custom Public URL) in English.
  const ttyPublic = createMockTty({ LANG: "en_US.UTF-8" });
  const pubPending = runWebPair(f.loginUrl, {
    lang: "en",
    io: ttyPublic.io,
    restartPollMs: 25,
  });
  await vi.waitFor(() => expect(ttyPublic.written()).toContain("Custom Public URL"));
  ttyPublic.input.write("4\r");
  await vi.waitFor(() => expect(ttyPublic.written()).toContain("Enter Custom Public URL"));
  ttyPublic.input.write("https://proxy.example.test\n");
  await vi.waitFor(() => expect(ttyPublic.written()).toContain("trusted proxy"));
  ttyPublic.input.write("127.0.0.1\n");
  await vi.waitFor(() => expect(ttyPublic.written()).toContain("restarts Web in place"));
  ttyPublic.input.write("y");
  await pubPending;
  expect(ttyPublic.written()).toContain("https://proxy.example.test/");
  expect(readServiceOptions(f.data)).toMatchObject({
    publicUrl: "https://proxy.example.test/",
    trustedProxies: "127.0.0.1",
  });
}, 20_000);

it("handles interactive --relay conflict menu (switch & cancel) while keeping non-interactive strict", async () => {
  const f = await fixture();
  f.installFixtureCert("new.relay.test");
  f.data.writeJson("service.json", {
    relayEnabled: true,
    relayKind: "self-hosted",
    relayHost: "old.relay.test",
  });
  // Non-interactive conflict must strictly fail without mutating config.
  await expect(pairWeb(f.loginUrl, "new.relay.test")).rejects.toThrow(
    "A different relay is configured",
  );
  expect(readServiceOptions(f.data).relayHost).toBe("old.relay.test");

  // Interactive conflict: choose [3] Cancel
  const ttyCancel = createMockTty({ LANG: "en_US.UTF-8" });
  const cancelPending = runWebPair(f.loginUrl, {
    relay: "new.relay.test",
    lang: "en",
    io: ttyCancel.io,
  });
  await vi.waitFor(() => expect(ttyCancel.written()).toContain("old.relay.test"));
  ttyCancel.input.write("3\r");
  await expect(cancelPending).rejects.toThrow(PairingCancelledError);
  expect(readServiceOptions(f.data).relayHost).toBe("old.relay.test");

  // Interactive conflict: choose [2] Switch to new.relay.test
  const ttySwitch = createMockTty({ LANG: "en_US.UTF-8" });
  const switchPending = runWebPair(f.loginUrl, {
    relay: "new.relay.test",
    lang: "en",
    io: ttySwitch.io,
  });
  await vi.waitFor(() => expect(ttySwitch.written()).toContain("switch to new.relay.test"));
  ttySwitch.input.write("2\r");
  await vi.waitFor(() => expect(f.connection()?.host).toBe("new.relay.test"));
  f.connection()?.registered({ hostname: "switched.relay.test" });
  await switchPending;
  expect(ttySwitch.written()).toContain("https://switched.relay.test/");
  expect(readServiceOptions(f.data).relayHost).toBe("new.relay.test");
}, 20_000);

it("supports Relay v2 compact and legacy pairing links and rejects invalid relay pair URLs", async () => {
  const localToken = "local-loopback-token";
  const remoteSecret = Buffer.alloc(32, 0x42).toString("base64url");
  const otherSecret = Buffer.alloc(32, 0x99).toString("base64url");
  const hostId = "abcdefghijklmnopqrstuvwxya";
  const pin = Buffer.alloc(32, 0x24).toString("base64url");

  const compactUrl = formatRelayV2AccessUrl({
    webEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
    relayUrl: OFFICIAL_RELAY_V2_URL,
    hostId,
    key: remoteSecret,
    compact: true,
  });
  expect(compactUrl).toMatch(/^https:\/\/app\.chost\.dev\/#2\.[A-Za-z0-9_-]{64}$/);

  const selfHostedHttpsUrl = formatRelayV2AccessUrl({
    webEntryUrl: "https://relay.example.test:8443/codex",
    relayUrl: "https://relay.example.test:8443/codex",
    hostId,
    key: remoteSecret,
    pin,
    compact: false,
  });
  const selfHostedHttpUrl = formatRelayV2AccessUrl({
    webEntryUrl: "http://127.0.0.1:8080",
    relayUrl: "http://127.0.0.1:8080",
    hostId,
    key: remoteSecret,
    compact: false,
  });
  const v2WithoutKeyUrl = formatRelayV2AccessUrl({
    webEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
    relayUrl: OFFICIAL_RELAY_V2_URL,
    hostId,
    compact: false,
  });

  let nextPairReply: { url: string; token: string } = { url: compactUrl, token: remoteSecret };
  const server = createServer(async (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as { method?: string };
    let value: unknown;
    if (parsed.method === RELAY_PAIR_METHOD) {
      value = nextPairReply;
    } else if (parsed.method === "codexhost/accessTokenGet") {
      value = {
        secret: remoteSecret,
        lastUsedAt: null,
        networkUrls: [{ kind: "relay", url: v2WithoutKeyUrl }],
        tailscale: { status: "not-installed" },
        relay: {
          state: {
            status: "connected",
            protocol: "v2",
            url: v2WithoutKeyUrl,
            relayUrl: OFFICIAL_RELAY_V2_URL,
            hostId,
          },
          enabled: true,
          kind: "official",
          protocol: "v2",
          officialHost: OFFICIAL_RELAY_HOST,
          v2OfficialUrl: OFFICIAL_RELAY_V2_URL,
          v2OfficialWebEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
        },
      };
    } else if (parsed.method === "codexhost/publicUrlGet") {
      value = {};
    } else {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ result: { ok: true, value } }));
  });
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const loginUrl = `http://127.0.0.1:${port}/?token=${localToken}`;

  // Positive Relay v2 cases: compact official, self-hosted https+path+pin, self-hosted http, v2 fallback without key.
  for (const validUrl of [compactUrl, selfHostedHttpsUrl, selfHostedHttpUrl, v2WithoutKeyUrl]) {
    nextPairReply = { url: validUrl, token: remoteSecret };
    await expect(pairWeb(loginUrl)).resolves.toEqual({ url: validUrl, token: remoteSecret });
  }

  // Negative cases: malformed v2 fragments, userinfo, query, wrong scheme, mismatched/local keys, non-v2 paths/http.
  const invalidReplies: Array<{ url: string; token: string }> = [
    { url: "https://app.chost.dev/#2.not-valid-blob", token: remoteSecret },
    { url: "https://app.chost.dev/#v=2&host=invalid", token: remoteSecret },
    {
      url: compactUrl.replace("https://", "https://user:pass@"),
      token: remoteSecret,
    },
    {
      url: compactUrl.replace("/#", "/?evil=1#"),
      token: remoteSecret,
    },
    {
      url: compactUrl.replace("https://", "ws://"),
      token: remoteSecret,
    },
    { url: compactUrl, token: otherSecret },
    {
      url: formatRelayV2AccessUrl({
        webEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
        relayUrl: OFFICIAL_RELAY_V2_URL,
        hostId,
        key: localToken,
        compact: false,
      }),
      token: localToken,
    },
    { url: "https://saved.relay.test/unexpected", token: remoteSecret },
    { url: "https://saved.relay.test/#token=abc", token: remoteSecret },
    { url: "http://127.0.0.1:4400/", token: remoteSecret },
  ];
  for (const bad of invalidReplies) {
    nextPairReply = bad;
    await expect(pairWeb(loginUrl), JSON.stringify(bad)).rejects.toThrow();
  }

  // formatPairingOutput must preserve Relay v2 fragments instead of replacing them with #token=...
  const nonTty = createMockTty({ NO_COLOR: "1" });
  nonTty.io.output.isTTY = false;
  const compactOut = await formatPairingOutput(
    { url: compactUrl, token: remoteSecret, mode: "official-relay" },
    { json: false, locale: "en", io: nonTty.io },
  );
  expect(compactOut).toContain(`Phone: ${compactUrl}`);
  expect(compactOut).not.toContain("#token=");

  const legacyOut = await formatPairingOutput(
    { url: selfHostedHttpsUrl, token: remoteSecret, mode: "self-hosted-relay" },
    { json: false, locale: "en", io: nonTty.io },
  );
  expect(legacyOut).toContain(`Phone: ${selfHostedHttpsUrl}`);
  expect(legacyOut).not.toContain("#token=");

  const withoutKeyOut = await formatPairingOutput(
    { url: v2WithoutKeyUrl, token: remoteSecret, mode: "official-relay" },
    { json: false, locale: "en", io: nonTty.io },
  );
  const phoneLine = withoutKeyOut.split("\n").find((line) => line.startsWith("  Phone: "));
  expect(phoneLine).toBeDefined();
  const parsedPhone = new URL(phoneLine!.slice("  Phone: ".length));
  const phoneParams = new URLSearchParams(parsedPhone.hash.slice(1));
  expect(phoneParams.get("v")).toBe("2");
  expect(phoneParams.get("host")).toBe(hostId);
  expect(phoneParams.get("key")).toBe(remoteSecret);

  const v1Out = await formatPairingOutput(
    { url: "https://saved.relay.test/", token: remoteSecret, mode: "official-relay" },
    { json: false, locale: "en", io: nonTty.io },
  );
  expect(v1Out).toContain(`Phone: https://saved.relay.test/#token=${remoteSecret}`);

  // End-to-end interactive TTY wizard with Relay v2 connected must succeed and preserve the v2 link.
  nextPairReply = { url: compactUrl, token: remoteSecret };
  const tty = createMockTty({ LANG: "zh_CN.UTF-8" });
  const interactivePending = runWebPair(loginUrl, { lang: "zh", io: tty.io });
  await vi.waitFor(() => expect(tty.written()).toContain("官方加密中转"));
  expect(tty.written()).toContain(OFFICIAL_RELAY_V2_URL);
  tty.input.write("\r");
  await interactivePending;
  expect(tty.written()).toContain(`Phone: ${compactUrl}`);
  expect(tty.written()).not.toContain("#token=");
});
