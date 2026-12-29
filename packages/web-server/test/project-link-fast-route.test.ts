import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { WebAccessState, WebRelayState, WebTailscaleState } from "@codexhost/shared-contracts";

import { registerAccessTokenRpc } from "../src/access-token-rpc.ts";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { createNetworkAccessMonitor } from "../src/network-access.ts";
import { formatRelayV2AccessUrl, parseRelayV2PeerLink } from "../src/remote-relay-v2/links.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry } from "../src/transport.ts";
import type { Workspaces } from "../src/workspaces.ts";

const LOCAL_AUTH = { local: true, release: () => {} };
const TEST_HOST_ID = "abcdefghijklmnopqrstuvwxya";
const SELF_HOSTED_RELAY_URL = "https://relay.example.com";
const SELF_HOSTED_ENTRY_URL = "https://app.chost.dev";

function createFakeWorkspaces(
  items: readonly { workspaceId: string; title: string; path: string; remote?: boolean }[],
): Workspaces {
  return {
    list: () => items as ReturnType<Workspaces["list"]>,
    setProjectSharing: () => {},
  } as unknown as Workspaces;
}

it("codexhost/projectLink resolves self-hosted Relay v2 compact links fast without blocking on version or Tailscale probes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-project-link-fast-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokens = new AccessTokenStore(new DataDir(dir), { token: "local-test-token-123456" });
  t.after(() => tokens.close());
  tokens.setProjectSharing(true);

  let latestVersionCalls = 0;
  let tailscaleCalls = 0;
  let forceRefreshCalls = 0;
  let fullAccessCalls = 0;

  const relayState: WebRelayState = {
    status: "connected",
    protocol: "v2",
    url: `${SELF_HOSTED_ENTRY_URL}/#v=2&relay=${encodeURIComponent(SELF_HOSTED_RELAY_URL)}&host=${TEST_HOST_ID}`,
    relayUrl: SELF_HOSTED_RELAY_URL,
    hostId: TEST_HOST_ID,
  };
  const relayAccess: NonNullable<WebAccessState["relay"]> = {
    enabled: true,
    kind: "self-hosted",
    protocol: "v2",
    officialHost: "relay.chost.dev",
    v2CustomUrl: SELF_HOSTED_RELAY_URL,
    state: relayState,
  };

  let host = "192.168.20.8";
  const monitor = createNetworkAccessMonitor({
    trust: new RequestTrust(),
    relay: () => ({
      access: relayAccess,
      state: relayState,
      isOfficialV2DirectoryAllowed: () => false,
      refreshV2Nodes: async () => [],
      ensureLatestRelayV2Version: () => {
        latestVersionCalls += 1;
        return new Promise<string | undefined>(() => {
          // Simulates a stalled GitHub Releases / R2 check that previously blocked projectLink for 1.5s.
        });
      },
    }),
    publicUrls: [],
    background: false,
    host: () => host,
    port: () => 4400,
    tailscaleStatus: async (_port, _candidates, probeOptions) => {
      tailscaleCalls += 1;
      if (probeOptions?.forceRefresh) forceRefreshCalls += 1;
      return { state: { status: "not-installed" } satisfies WebTailscaleState, addresses: [] };
    },
  });

  const workspaces = createFakeWorkspaces([
    { workspaceId: "ws-demo", title: "codex-host-demo", path: "/tmp/codex-host-demo" },
    { workspaceId: "ws-skill", title: "工作流skill", path: "/tmp/workflow-skill" },
  ]);

  const rpc = new RpcRegistry();
  registerAccessTokenRpc(rpc, tokens, {
    projects: {
      workspaces,
      pairingUrl: (secret) =>
        formatRelayV2AccessUrl({
          webEntryUrl: SELF_HOSTED_ENTRY_URL,
          relayUrl: SELF_HOSTED_RELAY_URL,
          hostId: TEST_HOST_ID,
          key: secret,
          compact: true,
        }),
    },
    port: () => 4400,
    activeRoutes: monitor.activeRoutes,
    routeAccess: monitor.readRouteAccess,
    access: async () => {
      fullAccessCalls += 1;
      return {
        ...(await monitor.readSnapshot({ forceRefresh: true })).access,
        directCandidates: [{ kind: "virtual", url: "http://192.168.30.1:4400/" }],
      };
    },
  });

  const startedAt = Date.now();
  const [first, second] = await Promise.all([
    rpc.dispatch("codexhost/projectLink", { args: { workspaceId: "ws-demo" } }, LOCAL_AUTH),
    rpc.dispatch("codexhost/projectLink", { args: { workspaceId: "ws-skill" } }, LOCAL_AUTH),
  ]);
  const elapsedMs = Date.now() - startedAt;

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.ok(elapsedMs < 500, `expected fast projectLink resolution, took ${String(elapsedMs)}ms`);
  assert.equal(fullAccessCalls, 0);
  assert.equal(latestVersionCalls, 0);
  assert.equal(tailscaleCalls, 0);
  assert.equal(forceRefreshCalls, 0);

  const firstUrl = (first.value as { url: string }).url;
  const secondUrl = (second.value as { url: string }).url;
  assert.match(firstUrl, /#2\.[A-Za-z0-9_-]{64}/u);
  assert.match(secondUrl, /#2\.[A-Za-z0-9_-]{64}/u);
  assert.notEqual(firstUrl, secondUrl);

  const parsedFirst = parseRelayV2PeerLink(firstUrl);
  const parsedSecond = parseRelayV2PeerLink(secondUrl);
  assert.ok(parsedFirst?.key);
  assert.ok(parsedSecond?.key);
  assert.notEqual(parsedFirst.key, parsedSecond.key);
  assert.equal(parsedFirst.relayUrl, SELF_HOSTED_RELAY_URL);
  assert.equal(parsedSecond.relayUrl, SELF_HOSTED_RELAY_URL);
  await t.test(
    "changes both copy entry points together and never silently substitutes a lost channel",
    async (st) => {
      // Both sidebar minting and copying an existing settings row use this same owner preference.
      const call = (method: string, args: Record<string, unknown>) =>
        rpc.dispatch("codexhost/" + method, { args }, LOCAL_AUTH);
      const id = tokens.projectLinks().find((link) => link.workspaceId === "ws-demo")!.id;
      const select = (route: string | null) => call("projectSharingSet", { route });
      assert.equal(
        (await select("virtual")).error?.code,
        "project-share/route-unavailable",
        "a disabled preview route cannot be saved",
      );
      const remote = { ...LOCAL_AUTH, local: false };
      for (const [method, args] of [
        ["projectSharingSet", { route: "lan" }],
        ["projectLink", { workspaceId: "ws-demo" }],
      ] as const) {
        const denied = await rpc.dispatch("codexhost/" + method, { args }, remote);
        assert.equal(denied.error?.code, "auth/local-required");
      }
      assert.equal((await select("lan")).ok, true);
      for (const args of [{ workspaceId: "ws-demo" }, { workspaceId: "ws-demo", id }]) {
        const reply = await call("projectLink", args);
        assert.equal(reply.ok, true);
        const url = new URL((reply.value as { url: string }).url);
        assert.equal(url.origin, "http://192.168.20.8:4400");
        assert.equal(new URLSearchParams(url.hash.slice(1)).get("token"), parsedFirst.key);
      }
      assert.equal(
        (await select("relay")).ok,
        false,
        "official Relay is not the active self-hosted Relay",
      );
      const reopened = new AccessTokenStore(new DataDir(dir));
      st.after(() => reopened.close());
      assert.equal(reopened.projectLinkRoute, "lan", "the host preference survives restarting");
      host = "127.0.0.1";
      const unavailable = await call("projectLink", { workspaceId: "ws-demo", id });
      assert.equal(
        unavailable.error?.code,
        "project-share/route-unavailable",
        "do not silently widen a LAN link to Relay",
      );
      assert.equal((await select(null)).ok, true);
      const automatic = await call("projectLink", { workspaceId: "ws-demo", id });
      assert.deepEqual(automatic.value, first.value);
      assert.equal(fullAccessCalls, 0);
      assert.equal(forceRefreshCalls, 0);
    },
  );
});

it("includes the project link route in accessTokenGet only when the owner requests it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-project-link-route-state-"));
  const tokens = new AccessTokenStore(new DataDir(dir), { token: "local-test-token-123456" });
  t.after(() => {
    tokens.close();
    rmSync(dir, { recursive: true, force: true });
  });
  tokens.projectLinkRoute = "lan";

  // The compatibility assertion needs a resolved snapshot, not the stalled probe used by
  // the fast-route test above to ensure projectLink avoids expensive access refreshes.
  const rpc = new RpcRegistry();
  registerAccessTokenRpc(rpc, tokens, {
    port: () => 4400,
    access: async () => ({
      networkUrls: [{ kind: "lan", url: "http://192.168.20.8:4400/" }],
      tailscale: { status: "not-installed" },
    }),
  });
  const legacy = await rpc.dispatch("codexhost/accessTokenGet", { args: {} }, LOCAL_AUTH);
  assert.equal(legacy.ok, true);
  assert.equal("projectLinkRoute" in (legacy.value as WebAccessState), false);
  const current = await rpc.dispatch(
    "codexhost/accessTokenGet",
    { args: { includeProjectLinkRoute: true } },
    LOCAL_AUTH,
  );
  assert.equal(current.ok, true);
  assert.equal((current.value as WebAccessState).projectLinkRoute, "lan");
});

it("codexhost/projectLink still returns project-share/unavailable when no active route exists and avoids forceRefresh", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-project-link-unavail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokens = new AccessTokenStore(new DataDir(dir), { token: "local-test-token-123456" });
  t.after(() => tokens.close());
  tokens.setProjectSharing(true);

  let forceRefreshCalls = 0;
  let latestVersionCalls = 0;
  const relayState: WebRelayState = { status: "off" };
  const relayAccess: NonNullable<WebAccessState["relay"]> = {
    enabled: false,
    kind: "self-hosted",
    protocol: "v2",
    officialHost: "relay.chost.dev",
    state: relayState,
  };

  const monitor = createNetworkAccessMonitor({
    trust: new RequestTrust(),
    relay: () => ({
      access: relayAccess,
      state: relayState,
      isOfficialV2DirectoryAllowed: () => false,
      refreshV2Nodes: async () => [],
      ensureLatestRelayV2Version: async () => {
        latestVersionCalls += 1;
        return undefined;
      },
    }),
    publicUrls: [],
    background: false,
    host: () => "127.0.0.1",
    port: () => 4400,
    tailscaleStatus: async (_port, _candidates, probeOptions) => {
      if (probeOptions?.forceRefresh) forceRefreshCalls += 1;
      return { state: { status: "not-installed" } satisfies WebTailscaleState, addresses: [] };
    },
  });

  const rpc = new RpcRegistry();
  registerAccessTokenRpc(rpc, tokens, {
    projects: {
      workspaces: createFakeWorkspaces([
        { workspaceId: "ws-demo", title: "codex-host-demo", path: "/tmp/codex-host-demo" },
      ]),
      pairingUrl: () => undefined,
    },
    port: () => 4400,
    routeAccess: monitor.readRouteAccess,
    access: async () => (await monitor.readSnapshot({ forceRefresh: true })).access,
  });

  const reply = await rpc.dispatch(
    "codexhost/projectLink",
    { args: { workspaceId: "ws-demo" } },
    LOCAL_AUTH,
  );
  assert.equal(reply.ok, false);
  assert.equal(reply.error?.code, "project-share/unavailable");
  assert.equal(forceRefreshCalls, 0);
  assert.equal(latestVersionCalls, 0);
});

it("codexhost/projectLink uses cached Tailscale Serve route without spawning a forced Tailscale probe", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-project-link-ts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokens = new AccessTokenStore(new DataDir(dir), { token: "local-test-token-123456" });
  t.after(() => tokens.close());
  tokens.setProjectSharing(true);

  let tailscaleCalls = 0;
  const relayState: WebRelayState = { status: "off" };
  const relayAccess: NonNullable<WebAccessState["relay"]> = {
    enabled: false,
    kind: "official",
    protocol: "v2",
    officialHost: "relay.chost.dev",
    state: relayState,
  };

  const monitor = createNetworkAccessMonitor({
    trust: new RequestTrust(),
    relay: () => ({
      access: relayAccess,
      state: relayState,
      isOfficialV2DirectoryAllowed: () => false,
      refreshV2Nodes: async () => [],
      ensureLatestRelayV2Version: async () => undefined,
    }),
    publicUrls: [],
    background: false,
    host: () => "127.0.0.1",
    port: () => 4400,
    tailscaleStatus: async () => {
      tailscaleCalls += 1;
      return { state: { status: "not-installed" } satisfies WebTailscaleState, addresses: [] };
    },
  });
  monitor.onTailscaleState({
    status: "serving",
    url: "https://my-mac.ts.net/",
    funnel: false,
  });

  const rpc = new RpcRegistry();
  registerAccessTokenRpc(rpc, tokens, {
    projects: {
      workspaces: createFakeWorkspaces([
        { workspaceId: "ws-a", title: "Alpha", path: "/tmp/alpha" },
        { workspaceId: "ws-b", title: "Beta", path: "/tmp/beta" },
      ]),
      pairingUrl: () => undefined,
    },
    port: () => 4400,
    routeAccess: monitor.readRouteAccess,
    access: async () => (await monitor.readSnapshot({ forceRefresh: true })).access,
  });

  const first = await rpc.dispatch(
    "codexhost/projectLink",
    { args: { workspaceId: "ws-a" } },
    LOCAL_AUTH,
  );
  const second = await rpc.dispatch(
    "codexhost/projectLink",
    { args: { workspaceId: "ws-b" } },
    LOCAL_AUTH,
  );
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(tailscaleCalls, 0);
  const firstUrl = new URL((first.value as { url: string }).url);
  const secondUrl = new URL((second.value as { url: string }).url);
  assert.equal(firstUrl.origin, "https://my-mac.ts.net");
  assert.equal(secondUrl.origin, "https://my-mac.ts.net");
  assert.notEqual(firstUrl.hash, secondUrl.hash);
});
