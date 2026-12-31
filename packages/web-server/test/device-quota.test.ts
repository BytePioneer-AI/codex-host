import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { it } from "node:test";
import { deviceQuotaResultSchema } from "@codexhost/shared-contracts";
import { DEVICE_QUOTA_RPC } from "@codexhost/shared-contracts/constants";
import { registerDeviceQuota } from "../src/device-quota.ts";
import { PeerHostClient } from "../src/peer-host-client.ts";
import { RpcRegistry } from "../src/transport.ts";

function identity() {
  const pair = generateKeyPairSync("ed25519");
  return { ...pair, publicKeyBase64Url: pair.publicKey.export({ format: "jwk" }).x! };
}

it("reads paired device quotas without forwarding identities, credentials or account mutations", async (t) => {
  const hub = identity();
  const target = identity();
  let user = "owner";
  let codexId = "subscription";
  let reset: number | undefined;
  let plan = "plus";
  let omitFirstSource = false;
  const devices = ["hub", "remote", "offline", "unpaired"].map((deviceId) => ({
    deviceId,
    name: deviceId,
    platform: "win32",
    lastSeenAt: 1,
    hostPublicKey: deviceId === "hub" ? hub.publicKeyBase64Url : target.publicKeyBase64Url,
  }));
  const account = (isHub: boolean) => ({
    connectIdentity: isHub ? hub : target,
    accountClient: {
      status: () => ({
        configured: true,
        state: "signed-in" as const,
        user: { id: isHub ? "owner" : user, displayName: "Demo", tier: "free" },
        serviceUrl: "https://example.test",
      }),
      fetchAuthorized: async (path: string) => {
        assert.equal(path, "/v1/devices");
        return Response.json({ devices });
      },
    },
  });
  const chHost = {
    realtime: {
      request: async (method: string, params: unknown) => {
        if (method === "codexhost/account/refresh" || method === "codexhost/account/list")
          return {
            version: 2,
            phase: "ready",
            revision: 1,
            currentAccountId: codexId,
            accounts: [
              {
                accountId: codexId,
                email: "private@example.org",
                label: "private",
                planType: plan,
              },
            ],
          };
        if (method === "codexhost/account/usage/inspect")
          return {
            accountId: codexId,
            usage: {
              planFiveHourUsedPercent: 34,
              planSevenDayUsedPercent: 60,
              planSevenDayResetsAtUnix: reset,
              totalTokens: 123456,
            },
            freshness: "live",
            observedAt: null,
          };
        assert.equal(method, "codexhost/harness/accounts/list");
        const listParams = params as { refresh: boolean; allowCredentialRefresh: boolean };
        assert.equal(listParams.allowCredentialRefresh, false);
        assert.equal(typeof listParams.refresh, "boolean");
        return {
          accounts: [
            {
              harnessId: "antigravity",
              harnessName: "Antigravity",
              email: "private@example.org",
              label: "sensitive",
              credits: { usedPercent: 10, periodType: "weekly", resetsAt: "2027-01-01T00:00:00Z" },
            },
            ...(!omitFirstSource
              ? [
                  {
                    harnessId: "pi",
                    harnessName: "Pi",
                    label: "private",
                    balance: { amount: 17, currency: "USD", label: "private" },
                  },
                ]
              : []),
            {
              harnessId: "pi",
              harnessName: "Pi",
              label: "sensitive",
              balance: { amount: 9, currency: "USD", label: "sensitive" },
            },
          ],
        };
      },
    },
  };
  const serve = registerDeviceQuota(
    new RpcRegistry(),
    { chHost, peerManager: { allPeerClients: () => [] } },
    account(false),
    "remote",
  );
  let proof: unknown;
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/api/peer/v1/account/quota");
    assert.equal(req.headers.authorization, "Bearer peer-token");
    let body = "";
    for await (const chunk of req) body += String(chunk);
    proof = JSON.parse(body);
    const result = await serve(proof);
    res
      .writeHead(result ? 200 : 403, { "content-type": "application/json" })
      .end(JSON.stringify(result ?? {}));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const peer = (nodeId: string, enabled: boolean) => {
    const client = new PeerHostClient(
      {
        peerId: nodeId,
        nodeId,
        name: nodeId,
        origin: `http://127.0.0.1:${address.port}`,
        token: "peer-token",
        enabled,
        createdAt: "",
        updatedAt: "",
      },
      () => {},
      {
        allowLoopback: true,
        initialManifest: {
          nodeId,
          hostname: nodeId,
          projects: [],
          version: "1",
          epoch: "demo",
          platform: "win32",
        },
      },
    );
    if (enabled) client.state = "connected";
    t.after(() => client.close());
    return client;
  };
  const peers = [peer("remote", true), peer("offline", false), peer("foreign", true)];
  const rpc = new RpcRegistry();
  registerDeviceQuota(
    rpc,
    { chHost, peerManager: { allPeerClients: () => peers } },
    account(true),
    "hub",
  );
  async function query(
    local: boolean,
    matchLocalCodex = false,
    hiddenCodexIds?: string[],
    expectedLocalCodex?: { accountId: string; email: string; planType: string },
    expectedLocalHarnesses?: {
      key: string;
      harnessId: string;
      email?: string;
      label?: string;
      plan?: string;
      balanceLabel?: string;
    }[],
  ) {
    const result = await rpc.dispatch(
      DEVICE_QUOTA_RPC,
      {
        args: {
          local,
          refresh: true,
          matchLocalCodex,
          hiddenCodexIds,
          ...(expectedLocalCodex ? { expectedLocalCodex } : {}),
          ...(expectedLocalHarnesses ? { expectedLocalHarnesses } : {}),
        },
      },
      { local: true, credential: "local", release() {} },
    );
    assert.ok(result.ok);
    return deviceQuotaResultSchema.parse(result.value);
  }
  const denied = await rpc.dispatch(DEVICE_QUOTA_RPC, {
    args: { local: true, refresh: true },
  });
  assert.equal(denied.ok, false);
  const [local] = await query(true);
  const remote = await query(false);
  assert.deepEqual(
    remote.map((d) => [d.name, d.state]),
    [
      ["remote", "ready"],
      ["offline", "offline"],
    ],
  );
  const rows = remote[0]!.rows;
  assert.equal(rows[0]?.credits?.productUsage?.[0]?.usagePercent, 60);
  assert.ok(rows[0]?.subscriptionKey);
  assert.equal(rows[0]?.subscriptionKey, local?.rows[0]?.subscriptionKey);
  assert.ok(rows[1]?.subscriptionKey);
  assert.equal(rows[1]?.subscriptionKey, local?.rows[1]?.subscriptionKey);
  assert.equal(rows[2]?.subscriptionKey, undefined);
  assert.equal(rows[3]?.subscriptionKey, undefined);
  assert.equal(rows[1]?.credits?.resetsAt, "2027-01-01T00:00:00Z");
  const matchedHarness = (
    await query(false, false, undefined, undefined, [
      {
        key: "harness:antigravity:private@example.org",
        harnessId: "antigravity",
        email: "PRIVATE@example.org",
        label: "sensitive",
      },
    ])
  )[0]!;
  assert.deepEqual(matchedHarness.localHarnessMatches, {
    [rows[1]!.subscriptionKey!]: "harness:antigravity:private@example.org",
  });
  const unmatchedHarness = (
    await query(false, false, undefined, undefined, [
      {
        key: "harness:antigravity:other@example.org",
        harnessId: "antigravity",
        email: "other@example.org",
        label: "sensitive",
      },
      {
        key: "harness:antigravity:pool-b",
        harnessId: "antigravity",
        email: "private@example.org",
        label: "pool-b",
      },
      {
        key: "harness:antigravity:no-pool",
        harnessId: "antigravity",
        email: "private@example.org",
      },
    ])
  )[0]!;
  assert.equal(unmatchedHarness.localHarnessMatches, undefined);
  assert.deepEqual(rows[3]?.balance, { amount: 9, currency: "USD" });
  assert.ok(rows[3]?.preferenceKey);
  assert.notEqual(rows[2]?.preferenceKey, rows[3]?.preferenceKey);
  omitFirstSource = true;
  assert.equal((await query(false))[0]?.rows[2]?.preferenceKey, rows[3]?.preferenceKey);
  assert.doesNotMatch(
    JSON.stringify(remote),
    /private|sensitive|123456|peer-token|"subscription"/u,
  );
  assert.equal(await serve(proof), undefined);
  codexId = "current";
  const [placeholder] = await query(true);
  assert.equal(placeholder?.rows[0]?.harnessName, "Codex");
  assert.equal(placeholder?.rows[0]?.subscriptionKey, undefined);
  reset = 1800000000;
  const personal = (await query(true))[0]?.rows[0]?.subscriptionKey;
  assert.ok(personal);
  assert.equal((await query(false))[0]?.rows[0]?.subscriptionKey, personal);
  assert.equal((await query(false, true))[0]?.localCodexMatch, personal);
  const expected = { accountId: "current", email: "private@example.org", planType: "plus" };
  assert.equal((await query(false, true, [], expected))[0]?.localCodexMatch, personal);
  assert.doesNotMatch(JSON.stringify(proof), /private|current|example.org/u);
  const stale = { ...expected, email: "old@example.org" };
  const unmatched = (await query(false, true, [], stale))[0]!;
  assert.equal(unmatched.localCodexMatch, undefined);
  assert.equal(unmatched.rows[0]?.subscriptionKey, personal);
  const hidden = (await query(false, true, ["current"]))[0]!;
  assert.equal(hidden.state, "ready");
  assert.ok(hidden.rows.length > 0 && hidden.rows.every((row) => row.harnessId !== "codex"));
  reset += 3600;
  assert.notEqual((await query(true))[0]?.rows[0]?.subscriptionKey, personal);
  plan = "team";
  assert.equal((await query(true))[0]?.rows[0]?.subscriptionKey, undefined);
  user = "other";
  assert.equal((await query(false))[0]?.state, "unavailable");
});
