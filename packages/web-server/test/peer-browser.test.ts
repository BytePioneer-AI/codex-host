import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { BrowserContext } from "playwright-core";
import { WebSocket } from "ws";
import {
  ClientChannelEvents,
  DelegationControlRegistry,
  forwardSidebarBrowserBridgeRequest,
} from "@codexhost/host-runtime";
import type { SidebarBrowserBridgeRequest } from "@codexhost/shared-contracts";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { AccessAuth, CredentialConnections } from "../src/auth.ts";
import { PeerBrowserServer, PEER_BROWSER_PATH, PeerBrowserLinks } from "../src/peer-browser.ts";
import { executePeerBrowserCommand, peerBrowserCommands } from "../src/peer-browser-command.ts";
import { startPeerDelegationBridge } from "../src/peer-delegation-bridge.ts";
import {
  PeerPortForwardClient,
  type PeerPortForwardEndpoint,
} from "../src/peer-port-forward-client.ts";
import { PeerPortForwardServer } from "../src/peer-port-forward-server.ts";
import { remoteSessionId } from "../src/remote-session-helpers.ts";
import { RequestTrust } from "../src/request-trust.ts";
import {
  createSidebarBrowserStack,
  createSidebarBrowserHandbackResume,
  startSidebarBrowserBridge,
} from "../src/sidebar-browser-bridge.ts";
import { DataDir } from "../src/store.ts";
import { DEFAULT_SIDEBAR_BROWSER_QUALITY, SidebarBrowserTab } from "../src/sidebar-browser-tab.ts";
import type { SidebarBrowser } from "../src/sidebar-browser.ts";

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "peer-browser-"));
  const tokens = new AccessTokenStore(new DataDir(dir));
  const auth = new AccessAuth(tokens, new RequestTrust(undefined), new CredentialConnections());
  const token = tokens.current().secret;
  const server = new PeerBrowserServer();
  const ports = new PeerPortForwardServer();
  const http = createServer();
  http.on("upgrade", (req, socket, head) =>
    (req.url === PEER_BROWSER_PATH ? server : ports).upgrade(req, socket, head, auth),
  );
  const origin = `http://127.0.0.1:${await listen(t, http)}`;
  const bridge = await startPeerDelegationBridge({
    dataDirectory: dir,
    peerManager: { client: () => undefined, delegationHosts: () => [] },
    forwardBrowser: (req, signal) => server.forward(req, signal),
  });
  const environment = { CODEXHOST_DATA_DIR: dir };
  const registry = new DelegationControlRegistry({ environment });
  const send = (request: SidebarBrowserBridgeRequest, signal?: AbortSignal) =>
    forwardSidebarBrowserBridgeRequest(request, {
      environment,
      signal,
      forwardRemote: registry.sidebarBrowser.forwardRemote,
    });
  const connect = async () => {
    const ws = new WebSocket(origin.replace("http:", "ws:") + PEER_BROWSER_PATH, {
      headers: { authorization: `Bearer ${token}` },
    });
    await once(ws, "open");
    return ws;
  };
  t.after(async () => {
    server.close();
    ports.close();
    tokens.close();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, server, send, connect, token, origin, http };
}

it("fails closed without a unique Hub, cancels on abort and settles pending calls on disconnect", async (t) => {
  const { server, send, connect, origin } = await setup(t);
  const anonymous = new WebSocket(origin.replace("http:", "ws:") + PEER_BROWSER_PATH);
  await assert.rejects(once(anonymous, "open"), /401/u);
  const unavailable = { code: "SIDEBAR_BROWSER_UNAVAILABLE" };
  const req = { callerThreadId: "thread", command: "tabs" } as const;
  const zeroHub = await server.forward(req, AbortSignal.timeout(5000));
  assert.equal(zeroHub.ok, false);
  assert.equal(zeroHub.error.code, "SIDEBAR_BROWSER_UNAVAILABLE");
  assert.deepEqual(zeroHub.error.details, { notDispatched: true });
  await assert.rejects(send(req), unavailable);
  const ws = await connect();
  const abort = new AbortController();
  const pending = assert.rejects(send(req, abort.signal), { code: "ACTION_FAILED" });
  const [message] = await once(ws, "message");
  const cancel = once(ws, "message");
  abort.abort();
  await pending;
  assert.deepEqual(JSON.parse(String((await cancel)[0])), { id: JSON.parse(String(message)).id });
  const failed = assert.rejects(send(req), unavailable);
  await once(ws, "message");
  await connect();
  const multiHub = await server.forward(req, AbortSignal.timeout(5000));
  assert.equal(multiHub.ok, false);
  assert.equal(multiHub.error.code, "SIDEBAR_BROWSER_UNAVAILABLE");
  assert.deepEqual(multiHub.error.details, { notDispatched: true });
  await assert.rejects(send(req), unavailable);
  ws.terminate();
  await failed;
});

it("executes structured Peer commands in a scoped Chrome tab through the authenticated reverse link", async (t) => {
  const { dir, send, http, token, origin } = await setup(t);
  const hostId = "remote-peer:box";
  const peer: PeerPortForwardEndpoint = {
    hostId,
    record: {
      peerId: "box",
      name: "Box",
      origin: "ssh://box",
      token,
      enabled: true,
      createdAt: "",
      updatedAt: "",
    },
    state: "connected",
    manifest: {
      version: "1.0.0",
      platform: process.platform,
      hostname: "box",
      epoch: "e1",
      projects: [],
      capabilities: { portForward: 1, sidebarBrowser: 1 },
    },
    httpOrigin: () => origin,
    outboundFetchOptions: () => ({ managedLoopbackPort: () => Number(new URL(origin).port) }),
  };
  const forwardClient = new PeerPortForwardClient();
  let resumed: unknown;
  const stack = await createSidebarBrowserStack({
    profileDirectory: join(dir, "profile"),
    dataDirectory: dir,
    deferBridgeStart: true,
    forwardClient,
    getPeerClient: (id) => (id === hostId ? peer : undefined),
    events: { emit() {} },
    rpc: { register() {} },
    onHandbackResume: createSidebarBrowserHandbackResume({
      localHost: { request: async () => assert.fail() },
      peerHost: (id) =>
        id === hostId
          ? {
              request: async <T>(method: string, params: Record<string, unknown>) => {
                resumed = [method, params.threadId];
                return {} as T;
              },
            }
          : undefined,
    }),
  });
  const local = await startSidebarBrowserBridge({
    controller: stack.controller,
    dataDirectory: dir,
    localAvailable: async () => false,
  });
  const links = new PeerBrowserLinks((id) => (id === hostId ? peer : undefined));
  const events = new ClientChannelEvents();
  const stop = links.watch(hostId, {
    subscribe(listener) {
      listener({ type: "connection", online: true });
      return events.subscribe(listener);
    },
  });
  t.after(async () => {
    stop();
    await local.close();
    forwardClient.close();
    await stack.close();
  });
  const upgraded = once(http, "upgrade", { signal: AbortSignal.timeout(5000) });
  links.start(stack);
  await upgraded;
  let hits = 0;
  const privatePort = await listen(
    t,
    createServer((_req, res) => {
      hits++;
      res.end("private");
    }),
  );
  const port = await listen(
    t,
    createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(
        `<title>Dev</title><button>Ready</button><img src="http://127.0.0.1:${privatePort}/">`,
      );
    }),
  );
  const base = { callerThreadId: "t", agentLabel: "Assistant", originHostId: "local" };
  stack.browser.createOrGetTab("collab:local", { collabTab: true, boundThreadId: "t" });
  await assert.rejects(
    send({ ...base, command: "close", params: { tabKey: "collab:local", force: true } }),
    { code: "TAB_CLOSED" },
  );
  await assert.rejects(
    send({
      ...base,
      command: "open",
      params: { url: `http://127.0.0.1:${port}/`, tabKey: "collab:local" },
    }),
    { code: "TAB_CLOSED" },
  );
  await assert.rejects(
    send({ ...base, command: "snapshot", params: { tabKey: "collab:missing" } }),
    {
      code: "TAB_CLOSED",
    },
  );
  await assert.rejects(send({ ...base, command: "run-code", params: { code: "return 1" } }), {
    code: "INVALID_ARGUMENT",
  });
  await assert.rejects(send({ ...base, command: "open", params: { url: "file:///private.txt" } }), {
    code: "INVALID_ARGUMENT",
  });
  const namedKey = "collab:peer-named";
  const namedOpened = await send({
    ...base,
    command: "open",
    params: { url: `http://127.0.0.1:${port}/`, tabKey: namedKey },
  });
  assert.equal((namedOpened.value as { tabKey: string }).tabKey, namedKey);
  assert.equal(stack.browser.peerTab(hostId, namedKey)?.collabMeta.originHostId, hostId);
  await send({ ...base, command: "close", params: { tabKey: namedKey, force: true } });
  assert.equal(stack.browser.getTab(namedKey), undefined);
  const namedReopened = await send({
    ...base,
    command: "open",
    params: { url: `http://127.0.0.1:${port}/`, tabKey: namedKey },
  });
  assert.equal((namedReopened.value as { tabKey: string }).tabKey, namedKey);
  assert.equal(stack.browser.peerTab(hostId, namedKey)?.collabMeta.originHostId, hostId);
  await send({ ...base, command: "close", params: { tabKey: namedKey, force: true } });
  const opened = await send({
    ...base,
    command: "open",
    params: { url: `http://127.0.0.1:${port}/` },
  });
  assert.equal((opened.value as { title: string }).title, "Dev");
  assert.equal(hits, 0);
  const key = (opened.value as { tabKey: string }).tabKey;
  const tab = stack.browser.getTab(key)!;
  assert.equal(tab.collabMeta.originHostId, hostId);
  assert.equal(tab.summary().boundThreadId, remoteSessionId(hostId, "t"));
  assert.equal(tab.summary().boundAgentLabel, "Assistant");
  const snap = await send({ ...base, command: "snapshot" });
  assert.match(snap.inlineFiles?.[0]?.content ?? "", /Ready/u);
  const out = join(dir, "forbidden.png");
  const shot = await send({
    ...base,
    originHostId: "remote-peer:other",
    command: "screenshot",
    params: { out },
  });
  assert.equal(existsSync(out), false);
  assert.equal(shot.inlineFile?.encoding, "base64");
  assert.match(shot.inlineFile!.content, /^iVBOR/u);
  const life = (method: string) => events.changed("t", method);
  life("turn/completed");
  assert.equal(tab.controlMode, "idle");
  stack.browser.controlTab(key, "takeover");
  life("turn/started");
  assert.equal(tab.controlMode, "idle");
  await send({ ...base, command: "handoff", params: { reason: "Review" } });
  stack.browser.controlTab(key, "handback");
  assert.deepEqual(resumed, ["turn/start", "t"]);
  await send({ ...base, command: "handoff", params: { reason: "Review" } });
  life("thread/archived");
  assert.equal(tab.controlMode, "idle");
});

it("allows remote open --tab for a missing key, allows reopen after close, and refuses other owners", async () => {
  const hostId = "remote-peer:box";
  const otherHostId = "remote-peer:other";
  const tabs = new Map<string, SidebarBrowserTab>();
  const owners = new WeakMap<SidebarBrowserTab, string>();

  const makeTab = (
    key: string,
    owner: string | undefined,
    init?: Parameters<SidebarBrowser["createOrGetTab"]>[1],
  ) => {
    const context = {
      newCDPSession: async () =>
        Object.assign(new EventEmitter(), {
          send: async (command: string) => {
            if (command === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
            if (command === "Page.getNavigationHistory") return { entries: [], currentIndex: 0 };
          },
          detach: async () => undefined,
        }),
      newPage: async () =>
        Object.assign(new EventEmitter(), {
          close: async () => undefined,
          isClosed: () => false,
          context: () => context,
          frames: () => [],
          mainFrame: () => undefined,
          exposeBinding: async () => undefined,
          goto: async () => undefined,
          evaluate: async () => ({ hasVisibleModal: false, names: [] }),
          url: () => "https://example.com/",
          title: async () => "Example",
          ariaSnapshotJSON: async () => [{ role: "document", name: "Example" }],
          mouse: {
            move: async () => undefined,
            down: async () => undefined,
            up: async () => undefined,
          },
        }),
    } as unknown as BrowserContext;
    const tab = new SidebarBrowserTab(
      key,
      async () => context,
      DEFAULT_SIDEBAR_BROWSER_QUALITY,
      () => {},
      init,
    );
    tabs.set(key, tab);
    if (owner) owners.set(tab, owner);
    return tab;
  };

  const browser = {
    getTab: (key: string) => tabs.get(key),
    peerTab: (owner: string, key: string) => {
      const tab = tabs.get(key);
      return tab && owners.get(tab) === owner ? tab : undefined;
    },
    createPeerTab: (
      owner: string,
      key: string,
      init?: Parameters<SidebarBrowser["createOrGetTab"]>[1],
    ) => (tabs.has(key) ? undefined : makeTab(key, owner, init)),
    closeTab: async (key: string) => {
      const tab = tabs.get(key);
      if (!tab) return false;
      tabs.delete(key);
      await tab.close();
      return true;
    },
    listCollabTabSummaries: () => [...tabs.values()].map((tab) => tab.summary()),
    onPopupAdopted: () => () => undefined,
    waitForPendingPopups: async () => undefined,
  } as unknown as SidebarBrowser;

  const stack = { browser, peerController: peerBrowserCommands(browser, {}) };
  const signal = AbortSignal.timeout(5000);

  makeTab("collab:local", undefined, { collabTab: true, boundThreadId: "t-local" });
  makeTab("collab:other", otherHostId, {
    collabTab: true,
    boundThreadId: "t-other",
    originHostId: otherHostId,
  });

  // Other-owner tabKeys remain strictly rejected on open.
  const localOpen = await executePeerBrowserCommand(
    stack,
    hostId,
    {
      callerThreadId: "t",
      command: "open",
      params: { url: "https://example.com/", tabKey: "collab:local" },
    },
    signal,
  );
  assert.equal(localOpen.ok, false);
  assert.equal(localOpen.error.code, "TAB_CLOSED");
  assert.equal(owners.get(tabs.get("collab:local")!), undefined);

  const otherOpen = await executePeerBrowserCommand(
    stack,
    hostId,
    {
      callerThreadId: "t",
      command: "open",
      params: { url: "https://example.com/", tabKey: "collab:other" },
    },
    signal,
  );
  assert.equal(otherOpen.ok, false);
  assert.equal(otherOpen.error.code, "TAB_CLOSED");
  assert.equal(owners.get(tabs.get("collab:other")!), otherHostId);

  // Non-open commands targeting a missing tabKey still return TAB_CLOSED.
  const missingSnap = await executePeerBrowserCommand(
    stack,
    hostId,
    { callerThreadId: "t", command: "snapshot", params: { tabKey: "collab:missing" } },
    signal,
  );
  assert.equal(missingSnap.ok, false);
  assert.equal(missingSnap.error.code, "TAB_CLOSED");

  // Missing tabKey on open creates a new tab owned by this Peer, and can be reopened after close.
  const namedKey = "collab:peer-named";
  const created = await executePeerBrowserCommand(
    stack,
    hostId,
    {
      callerThreadId: "t",
      command: "open",
      params: { url: "https://example.com/", tabKey: namedKey },
    },
    signal,
  );
  assert.equal(created.ok, true);
  assert.equal((created.value as { tabKey: string }).tabKey, namedKey);
  const firstTab = browser.peerTab(hostId, namedKey);
  assert.ok(firstTab);
  assert.equal(firstTab.collabMeta.originHostId, hostId);

  const closed = await executePeerBrowserCommand(
    stack,
    hostId,
    { callerThreadId: "t", command: "close", params: { tabKey: namedKey, force: true } },
    signal,
  );
  assert.equal(closed.ok, true);
  assert.equal(tabs.get(namedKey), undefined);

  const reopened = await executePeerBrowserCommand(
    stack,
    hostId,
    {
      callerThreadId: "t",
      command: "open",
      params: { url: "https://example.com/", tabKey: namedKey },
    },
    signal,
  );
  assert.equal(reopened.ok, true);
  assert.equal((reopened.value as { tabKey: string }).tabKey, namedKey);
  const secondTab = browser.peerTab(hostId, namedKey);
  assert.ok(secondTab);
  assert.notEqual(secondTab, firstTab);
  assert.equal(secondTab.collabMeta.originHostId, hostId);
});
