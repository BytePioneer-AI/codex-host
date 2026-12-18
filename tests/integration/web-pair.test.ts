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
  RemoteRelay,
  type RemoteRelayV2Options,
} from "../../packages/web-server/src/remote-relay/state.ts";
import { parseRelayV2PeerLink } from "../../packages/web-server/src/remote-relay-v2/links.ts";
import { RequestTrust } from "../../packages/web-server/src/request-trust.ts";
import { DataDir } from "../../packages/web-server/src/store.ts";
import type {
  TerminalIO,
  TerminalInput,
  TerminalOutput,
} from "../../packages/web-server/src/terminal-ui.ts";
import { RpcRegistry } from "../../packages/web-server/src/transport.ts";
import {
  PairingCancelledError,
  pairWeb,
  runWebPair,
} from "../../packages/web-server/src/web-pair.ts";

async function fixture(
  enablePairing = true,
  options: {
    lan?: boolean;
    lanUrls?: Array<{ kind: "lan" | "tailscale" | "virtual"; url: string }>;
    connectV2?: RemoteRelayV2Options["connectV2"];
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
  const relay = new RemoteRelay(
    data,
    true,
    server,
    trust,
    (relayOptions) => {
      connection = relayOptions;
      relayOptions.connecting();
      return () => {
        connection = undefined;
      };
    },
    options.connectV2 ? { accessTokens: tokens, connectV2: options.connectV2 } : undefined,
  );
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

it("pairs through an existing self-hosted Relay v2 without asking for a v1 control hostname", async () => {
  const hostId = "abcdefghijklmnopqrstuvwxyz";
  const f = await fixture(true, {
    connectV2: (relayOptions) => {
      relayOptions.connecting();
      queueMicrotask(() => relayOptions.registered({ hostId, heartbeatIntervalMs: 25_000 }));
      return { close() {}, revokeInvalidSessions() {} };
    },
  });
  f.data.writeJson("service.json", {
    relayKind: "self-hosted",
    relayProtocol: "v2",
    relayV2Url: "https://relay.example.test",
    relayV2AccessKey: "chrv2_test-access-key",
  });

  // Relay v2 access links carry the pairing data in the URL fragment.
  const pair = await pairWeb(f.loginUrl);
  expect(pair.url.startsWith("https://relay.example.test/#")).toBe(true);
  expect(parseRelayV2PeerLink(pair.url)).toMatchObject({
    relayUrl: "https://relay.example.test",
    hostId,
    key: pair.token,
  });
  expect(readServiceOptions(f.data)).toMatchObject({ relayEnabled: true, relayProtocol: "v2" });

  // The wizard reuses the active Relay v2 instead of prompting for a Relay v1 hostname.
  const tty = createMockTty({ LANG: "en_US.UTF-8" });
  const pending = runWebPair(f.loginUrl, { lang: "en", io: tty.io });
  await vi.waitFor(() => expect(tty.written()).toContain("Self-hosted Relay"));
  tty.input.write("2\r");
  await pending;
  expect(tty.written()).not.toContain("Enter self-hosted relay control hostname");
  expect(tty.written()).toContain(pair.url);
  expect(readServiceOptions(f.data)).toMatchObject({
    relayProtocol: "v2",
    relayV2Url: "https://relay.example.test",
  });
  expect(readServiceOptions(f.data).relayHost).toBeUndefined();
}, 20_000);
