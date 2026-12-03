import { execFile } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { AccessTokenStore } from "../../packages/web-server/src/access-tokens.ts";
import { AccessAuth, CredentialConnections } from "../../packages/web-server/src/auth.ts";
import { readServiceOptions } from "../../packages/web-server/src/background-service.ts";
import type { connectRelay } from "../../packages/web-server/src/remote-relay/client.ts";
import {
  RELAY_PAIR_METHOD,
  registerRelayPairRpc,
} from "../../packages/web-server/src/remote-relay/rpc.ts";
import { OFFICIAL_RELAY_HOST } from "../../packages/web-server/src/remote-relay/settings.ts";
import { RemoteRelay } from "../../packages/web-server/src/remote-relay/state.ts";
import { RequestTrust } from "../../packages/web-server/src/request-trust.ts";
import { DataDir } from "../../packages/web-server/src/store.ts";
import { RpcRegistry } from "../../packages/web-server/src/transport.ts";
import { pairWeb } from "../../packages/web-server/src/web-pair.ts";

async function fixture(enablePairing = true) {
  const data = new DataDir(mkdtempSync(join(tmpdir(), "web-pair-")));
  const tokens = new AccessTokenStore(data);
  const trust = new RequestTrust(undefined);
  const auth = new AccessAuth(tokens, trust, new CredentialConnections());
  const rpc = new RpcRegistry();
  const server = createServer(async (req, res) => {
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
    res.end(await rpc.handleHttp(body, admission.auth, undefined, false, undefined, abort.signal));
  });
  let connection: Parameters<typeof connectRelay>[0] | undefined;
  const relay = new RemoteRelay(data, true, server, trust, (options) => {
    connection = options;
    options.connecting();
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
  if (enablePairing) registerRelayPairRpc(rpc, tokens, relay);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const loginUrl = `${origin}/?token=${tokens.localToken}`;
  return { data, origin, loginUrl, tokens, connection: () => connection };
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
