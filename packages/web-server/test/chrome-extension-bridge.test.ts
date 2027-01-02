import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import {
  CHROME_EXTENSION_ID,
  CHROME_EXTENSION_NATIVE_HOST_NAME,
  CHROME_EXTENSION_STATUS_METHOD,
  formatChromeExtensionTabKey,
} from "@codexhost/shared-contracts/chrome-extension-browser";
import { chromium, type Browser, type CDPSession, type Page } from "playwright-core";

import { ChromeExtensionBridge } from "../src/chrome-extension-bridge.ts";
import { encodePackets, packetStream, PartInbox, type Packet } from "../src/chrome-bridge-codec.ts";
import { packetsFor, openInbox } from "../../../apps/chrome-extension/framing.js";
import {
  chromeExtensionEndpointFilePath,
  listNativeHostRegistrations,
  registerChromeNativeMessagingHost,
  resolveChromeExtensionDirectory,
} from "../src/chrome-extension-native-host.ts";
import { resolveBrowserDisplayName } from "../src/chrome-browser-catalog.ts";
import { buildChromeOverlayScript } from "../src/chrome-extension-overlay.ts";
import { ChromeExtensionServer } from "../src/chrome-extension-server.ts";
import { SidebarBrowserCollabController } from "../src/sidebar-browser-collab.ts";
import { SidebarBrowser } from "../src/sidebar-browser.ts";
import { sidebarBrowserCandidates } from "../src/sidebar-browser-candidates.ts";
import { RpcRegistry } from "../src/transport.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const CHROME_HOST_BIN = resolve(
  REPO_ROOT,
  "target",
  "debug",
  process.platform === "win32" ? "codexhost-chrome-host.exe" : "codexhost-chrome-host",
);

async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

test("manifest.json public key deterministically matches CHROME_EXTENSION_ID", async () => {
  const manifestPath = resolve(REPO_ROOT, "apps", "chrome-extension", "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { key: string };
  assert.equal(typeof manifest.key, "string");
  const der = Buffer.from(manifest.key, "base64");
  const digest = createHash("sha256").update(der).digest();
  const computedId = [...digest.subarray(0, 16)]
    .map((b) => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 0xf)))
    .join("");
  assert.equal(computedId, CHROME_EXTENSION_ID);
});

test("both codecs interoperate across UTF-8 boundaries, split headers and coalesced packets", async () => {
  const message = { jsonrpc: "2.0", id: 42, result: { data: '🌐中"\\'.repeat(230_000) } };
  const chunks = [...encodePackets(message)];
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.equal(chunk.readUInt32LE(), chunk.length - 4);
    assert.ok(chunk.length <= 1024 * 1024);
  }
  const bytes = Buffer.concat(chunks);
  const reader = packetStream();
  reader.write(bytes.subarray(0, 2));
  reader.write(bytes.subarray(2, 27));
  reader.end(bytes.subarray(27));
  const browser = openInbox();
  let output;
  for await (const packet of reader) output = browser.accept(packet);
  assert.deepEqual(output, message);
  const inbox = new PartInbox();
  const parts = [...packetsFor(message)];
  assert.throws(() => inbox.accept(parts[1]), /order/);
  for (const [index, part] of parts.entries()) {
    assert.equal(part.method, "$/part");
    assert.equal(part.params.index, index);
    assert.equal(part.params.done, index === parts.length - 1);
    assert.ok(Buffer.byteLength(JSON.stringify(part)) <= 1024 * 1024);
    output = inbox.accept(part);
  }
  assert.deepEqual(output, message);
  const bad = packetStream();
  const failed = once(bad, "error");
  bad.end(Buffer.from([1, 0, 16, 0]));
  assert.match((await failed)[0].message, /length/);
});

test("concurrent transfers share a byte budget and expired bytes are released", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const inbox = new PartInbox(5);
  const first = (transferId: string) => ({
    jsonrpc: "2.0",
    method: "$/part",
    params: { transferId, count: 2, index: 0, done: false, payload: "YWJj" },
  });
  inbox.accept(first("a"));
  assert.throws(() => inbox.accept(first("b")), /budget/);
  t.mock.timers.tick(45_001);
  inbox.accept(first("b"));
  inbox.dispose();
});

function wire(body: Packet) {
  return Buffer.concat([...encodePackets({ jsonrpc: "2.0", ...body })]);
}
function register(instanceId: string, protocolVersion = 2) {
  return {
    id: "register",
    method: "session.register",
    params: { instanceId, protocolVersion, sharedTabs: [{ tabId: 7, title: "initial" }] },
  };
}
async function fixture(
  t: TestContext,
  options: Partial<ConstructorParameters<typeof ChromeExtensionServer>[0]> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "bridge-"));
  const endpointPath = chromeExtensionEndpointFilePath(root);
  const server = new ChromeExtensionServer({
    dataDirectory: root,
    mode: "tcp",
    ...options,
  });
  await server.start();
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  return { server, endpointPath, ...(await bridgeClient(endpointPath)) };
}

async function bridgeClient(endpointPath: string) {
  const config = JSON.parse(await readFile(endpointPath, "utf8"));
  function connect(secret = config.secret) {
    const socket = createConnection(config.port, config.host);
    const messages = socket.pipe(packetStream())[Symbol.asyncIterator]();
    const read = async () => (await messages.next()).value as Packet;
    const write = (body: Packet) => socket.write(wire(body));
    write({ method: "host.authenticate", params: { token: secret } });
    return { socket, read, write };
  }
  return { connect, config };
}

test(
  "extensions receive the local app icon on connection and after desktop changes",
  { timeout: 10000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "bridge-icon-"));
    const browser = new SidebarBrowser({ profileDirectory: join(root, "profile") });
    const rpc = new RpcRegistry();
    const bridge = new ChromeExtensionBridge({
      dataDirectory: root,
      browser,
      rpc,
      autoRegisterNativeHost: false,
      serverMode: "tcp",
    });
    t.after(async () => {
      await bridge.close();
      await browser.close();
      await rm(root, { recursive: true, force: true });
    });
    const file = join(root, "desktop-shell-app-icon-v1.json");
    const webAppUrl = "http://localhost";
    await writeFile(file, JSON.stringify({ icon: "otter-white", menuBarIcon: "obsidian" }));
    await bridge.start();
    const { connect } = await bridgeClient(chromeExtensionEndpointFilePath(root));
    const client = connect();
    client.write({
      id: "register",
      method: "session.register",
      params: { instanceId: "profile", protocolVersion: 2 },
    });
    assert.equal((await client.read()).id, "register");
    const expectIcon = async (appIcon: string) => {
      const message = await client.read();
      assert.equal(message.method, "bridge.syncAppIcon");
      assert.deepEqual(message.params, { appIcon });
    };
    await expectIcon("otter-white");
    bridge.setWebAppUrl(webAppUrl);
    assert.deepEqual((await client.read()).params, { webAppUrl });
    const refresh = (local: boolean) =>
      rpc.dispatch(
        CHROME_EXTENSION_STATUS_METHOD,
        { args: { refreshAppIcon: true, appIcon: "otter-midnight" } },
        { local, credential: local ? "local" : "remote", release() {} },
        undefined,
        false,
        undefined,
        undefined,
        true,
      );
    await writeFile(file, JSON.stringify({ icon: "otter-midnight" }));
    await refresh(false);
    await writeFile(file, JSON.stringify({ icon: "otter-wave" }));
    await refresh(true);
    await expectIcon("otter-wave");
    await writeFile(file, JSON.stringify({ icon: "../other" }));
    await refresh(true);
    await expectIcon("obsidian");
  },
);

test("TCP discovery publishes a private endpoint and preserves a replacement on close", async (t) => {
  const { server, endpointPath, config } = await fixture(t);
  assert.equal(config.schemaVersion, 1);
  assert.equal(config.pid, process.pid);
  assert.equal(config.transport, "tcp");
  assert.equal(config.host, "127.0.0.1");
  assert.match(config.secret, /^[a-f0-9]{64}$/);
  assert.equal(server.ipcEndpoint, `127.0.0.1:${config.port}`);
  if (process.platform !== "win32") assert.equal((await stat(endpointPath)).mode & 0o777, 0o600);
  const replacement = JSON.stringify({ ...config, pid: process.pid + 1 });
  await writeFile(endpointPath, replacement);
  await server.close();
  assert.equal(await readFile(endpointPath, "utf8"), replacement);
});

test(
  "Unix discovery protects a live socket and removes its descriptor on close",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "bridge-"));
    const options = {
      dataDirectory: root,
      mode: "unix" as const,
      socketPath: join(root, "a=b.sock"),
    };
    const server = new ChromeExtensionServer(options);
    t.after(async () => {
      await server.close();
      await rm(root, { recursive: true, force: true });
    });
    await server.start();
    await assert.rejects(new ChromeExtensionServer(options).start(), /already in use/);
    const file = join(root, "chrome-extension-host", "endpoint.json");
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
      schemaVersion: 1,
      pid: process.pid,
      transport: "unix",
      socketPath: options.socketPath,
    });
    await server.close();
    assert.equal(await exists(file), false);
  },
);

test("the native Ego Lite identity corrects only the extension's Chrome fallback", async (t) => {
  const { server, connect } = await fixture(t);
  for (const [hostBrowserId, browserId, browserName, expected] of [
    ["ego-lite", "chrome", "Google Chrome", ["ego-lite", "Ego Lite"]],
    ["chrome", "chrome", "Google Chrome", ["chrome", "Google Chrome"]],
    ["ego-lite", "edge", "Microsoft Edge", ["edge", "Microsoft Edge"]],
  ] as const) {
    const client = connect();
    client.write({ method: "host.identify", params: { hostBrowserId } });
    const msg = register(hostBrowserId + browserId);
    client.write({ ...msg, params: { ...msg.params, browserId, browserName } });
    await client.read();
    const session = server.getConnection(msg.params.instanceId)!;
    assert.deepEqual([session.browserId, session.browserName], expected);
  }
});

test(
  "authentication, handshake deadline, version negotiation and physical session replacement",
  { timeout: 4000 },
  async (t) => {
    const disconnected: number[] = [];
    const { server, connect } = await fixture(t, {
      registrationTimeoutMs: 250,
      events: { onDisconnect: (c) => disconnected.push(c.connectionEpoch) },
    });
    const denied = connect("wrong");
    denied.write(register("bad"));
    assert.equal(await denied.read(), undefined);
    assert.equal(await connect().read(), undefined);
    const old = connect();
    old.write(register("test", 1));
    assert.deepEqual(await old.read(), {
      jsonrpc: "2.0",
      id: "register",
      error: { code: -32002, message: "Unsupported bridge protocolVersion; expected 2" },
    });
    assert.equal(server.listConnections().length, 0);
    const first = connect();
    first.write(register("test"));
    await first.read();
    const prior = server.getConnection("test")!;
    const pending = assert.rejects(prior.request("tabs.list"), /replaced/);
    const second = connect();
    second.write(register("test"));
    await second.read();
    await pending;
    await first.read();
    assert.equal(await first.read(), undefined);
    second.write({ id: 0, method: "session.ping", params: {} });
    assert.deepEqual(await second.read(), { jsonrpc: "2.0", id: 0, result: {} });
    assert.ok(server.getConnection("test")!.connectionEpoch > prior.connectionEpoch);
    assert.deepEqual(disconnected, []);
  },
);

test(
  "notifications and replies are scoped to the registered instance and CDP child",
  { timeout: 4000 },
  async (t) => {
    const events: unknown[] = [];
    const { server, connect } = await fixture(t, {
      events: {
        onCdpEvent: (conn, tab, method, params, session) =>
          events.push([conn.instanceId, tab, method, params, session]),
        onUserAction: (_, action, data) => events.push([action, data.tabId]),
        onDebuggerDetached: (_, id, reason) => events.push([id, reason]),
      },
    });
    const client = connect();
    client.write(register("profile"));
    await client.read();
    const conn = server.getConnection("profile")!;
    assert.equal(conn.getSharedTab(7)?.title, "initial");
    server.broadcastState({ webAppUrl: "http://localhost" });
    assert.deepEqual(await client.read(), {
      jsonrpc: "2.0",
      method: "bridge.syncState",
      params: { webAppUrl: "http://localhost" },
    });
    const request = conn.request("cdp.send", {
      tabId: 8,
      sessionId: "worker",
      method: "Runtime.enable",
    });
    const call = await client.read();
    assert.equal(call.method, "cdp.send");
    client.write({ method: "tabs.replace", params: { tabs: [{ tabId: 8 }, { tabId: 9 }] } });
    client.write({
      method: "tabs.updated",
      params: { tab: { tabId: 8, title: "new", attached: true } },
    });
    client.write({ method: "tabs.removed", params: { tabId: 9 } });
    client.write({
      method: "cdp.event",
      params: { tabId: 8, sessionId: "worker", method: "Runtime.ready", params: { ok: true } },
    });
    client.write({ method: "debugger.detached", params: { tabId: 8, reason: "closed" } });
    client.write({ method: "overlay.action", params: { tabId: 8, action: "handback" } });
    client.write({ id: call.id, error: { code: -32000, message: "CDP unavailable" } });
    await assert.rejects(request, { message: "CDP unavailable", code: -32000 });
    assert.deepEqual(
      conn.listSharedTabs().map((tab) => [tab.tabId, tab.title, tab.attached]),
      [[8, "new", false]],
    );
    assert.deepEqual(events, [
      ["profile", 8, "Runtime.ready", { ok: true }, "worker"],
      [8, "closed"],
      ["handback", 8],
    ]);
  },
);

test(
  "idle probe retries once, traffic resets suspicion, two unanswered probes close",
  { timeout: 4000 },
  async (t) => {
    const { server, connect } = await fixture(t, { idleMs: 80, probeTimeoutMs: 60 });
    const peer = connect();
    peer.write(register("idle"));
    await peer.read();
    const probe = async () => assert.equal((await peer.read()).method, "session.ping");
    await probe();
    await probe();
    assert.ok(server.getConnection("idle"));
    peer.write({ method: "tabs.removed", params: { tabId: 7 } });
    await probe();
    assert.equal(server.getConnection("idle")?.listSharedTabs().length, 0);
    await probe();
    assert.equal(await peer.read(), undefined);
    assert.equal(server.getConnection("idle"), undefined);
  },
);

test("browser registration follows platform paths and includes only supported targets", () => {
  const list = (platform: NodeJS.Platform) =>
    listNativeHostRegistrations({
      platform,
      home: "home",
      env: { XDG_CONFIG_HOME: "/config", LOCALAPPDATA: "local" },
    });
  assert.equal(
    list("darwin").find((t) => t.browserId === "arc")?.probeDir,
    join("home", "Library", "Application Support", "Arc", "User Data"),
  );
  const linux = list("linux");
  assert.equal(
    linux.find((t) => t.browserId === "chrome-beta")?.probeDir,
    join("/config", "google-chrome-beta"),
  );
  assert.ok(!linux.some((t) => t.browserId === "chrome-canary"));
  const edge = list("win32").find((t) => t.browserId === "edge");
  assert.equal(edge?.browserName, "Microsoft Edge");
  assert.equal(edge?.probeDir, join("local", "Microsoft", "Edge", "User Data"));
  assert.equal(
    edge?.registryKey,
    `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${CHROME_EXTENSION_NATIVE_HOST_NAME}`,
  );
  assert.equal(resolveBrowserDisplayName("chrome-dev"), "Google Chrome Dev");
  assert.equal(resolveBrowserDisplayName("unknown"), "Chrome");
});

test("tab lease renews, expires at six seconds and releases immediately on idle", async (t) => {
  const browser = await launchTestChromium();
  if (!browser) return t.skip("no local Chromium available");
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "en-US" });
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  const render = (kind: "agent" | "user_control" | "idle") =>
    page.evaluate(
      buildChromeOverlayScript({
        kind,
        agentLabel: "Agent",
        actionText: "",
        reason: "",
      }),
    );
  const button = page.getByRole("button");
  await render("agent");
  assert.equal(await button.textContent(), "Take over");
  await page.clock.runFor(2000);
  await render("user_control");
  await page.clock.runFor(5999);
  assert.equal(await button.textContent(), "Hand back");
  await page.clock.runFor(1);
  assert.equal(await button.count(), 0);
  await render("agent");
  await render("idle");
  assert.equal(await button.count(), 0);
});

test("registerChromeNativeMessagingHost copies binary and writes browser manifests", async (t) => {
  if (!(await exists(CHROME_HOST_BIN))) {
    t.skip("codexhost-chrome-host binary not built");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "codexhost-chrome-reg-"));
  const home = join(root, "home");
  const dataDir = join(root, "data");
  try {
    const chromeDir =
      process.platform === "darwin"
        ? join(home, "Library", "Application Support", "Google", "Chrome")
        : join(home, ".config", "google-chrome");
    await mkdir(chromeDir, { recursive: true });

    const result = await registerChromeNativeMessagingHost({
      dataDirectory: dataDir,
      sourceBinaryPath: CHROME_HOST_BIN,
      platform: process.platform === "win32" ? "linux" : process.platform,
      home,
      env: {},
    });
    assert.equal(result.ok, true);
    assert.ok(result.nativeHostPath);
    assert.equal(await exists(result.nativeHostPath), true);
    assert.ok(result.registeredBrowsers.includes("Google Chrome"));

    const chromeTarget = result.targets.find((item) => item.browserId === "chrome");
    assert.ok(chromeTarget?.registered);
    const manifest = JSON.parse(await readFile(chromeTarget.manifestPath, "utf8")) as {
      name: string;
      path: string;
      type: string;
      allowed_origins: string[];
    };
    assert.equal(manifest.name, CHROME_EXTENSION_NATIVE_HOST_NAME);
    assert.equal(manifest.path, result.nativeHostPath);
    assert.equal(manifest.type, "stdio");
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${CHROME_EXTENSION_ID}/`]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Rust codexhost-chrome-host binary relays native frames to ChromeExtensionServer", async (t) => {
  if (!(await exists(CHROME_HOST_BIN))) {
    t.skip("codexhost-chrome-host binary not built");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "codexhost-chrome-ipc-"));
  const server = new ChromeExtensionServer({
    dataDirectory: root,
    mode: "tcp",
    idleMs: 0,
  });
  await server.start();

  const child = spawn(CHROME_HOST_BIN, [], {
    env: {
      ...process.env,
      CODEXHOST_DATA_DIR: root,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  try {
    const reader = child.stdout.pipe(packetStream())[Symbol.asyncIterator]();
    child.stdin.write(wire(register("inst-rust-test")));
    const ack = (await reader.next()).value;
    assert.equal(ack.result.instanceId, "inst-rust-test");
    assert.equal(ack.result.protocolVersion, 2);
    assert.equal(server.listConnections().length, 1);

    // Respond to a server-initiated ping through the Rust binary.
    const conn = server.getConnection("inst-rust-test");
    assert.ok(conn);
    const pingPromise = conn.ping(3_000);
    assert.equal(conn.hostPid, child.pid);
    const pingMsg = (await reader.next()).value;
    assert.equal(pingMsg.method, "session.ping");
    child.stdin.write(wire({ id: pingMsg.id, result: {} }));
    const latency = await pingPromise;
    assert.ok(latency >= 0);
  } finally {
    child.kill();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function launchTestChromium(): Promise<Browser | undefined> {
  const candidates = sidebarBrowserCandidates();
  for (const candidate of candidates) {
    try {
      return await chromium.launch({ ...candidate, headless: true });
    } catch {
      // Try next browser binary.
    }
  }
  return undefined;
}

test("end-to-end: ChromeExtensionBridge + CDP Relay reuses full SidebarBrowserCollabController (snapshot, run, console, network, screenshot, run-code, handoff)", async (t) => {
  if (!(await exists(CHROME_HOST_BIN))) {
    t.skip("codexhost-chrome-host binary not built");
    return;
  }
  const realChrome = await launchTestChromium();
  if (!realChrome) {
    t.skip("no local Chromium available");
    return;
  }

  // Local test fixture web app.
  let apiCalls = 0;
  const fixtureServer = createServer((req, res) => {
    if (req.url === "/api/submit" && req.method === "POST") {
      apiCalls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, count: apiCalls }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
<html>
  <head><title>Real Chrome Extension Test</title></head>
  <body>
    <h1>CodexHost Chrome Bridge</h1>
    <label for="nameInput">Your Name</label>
    <input id="nameInput" type="text" />
    <button id="submitBtn" type="button">Submit Form</button>
    <div id="status" role="status">Ready</div>
    <script>
      document.getElementById("submitBtn").addEventListener("click", async () => {
        const val = document.getElementById("nameInput").value;
        console.log("submitted:" + val);
        const res = await fetch("/api/submit", { method: "POST" });
        const json = await res.json();
        document.getElementById("status").textContent = "Saved " + val + " (#" + json.count + ")";
      });
    </script>
  </body>
</html>`);
  });
  await new Promise<void>((resolveListen) => fixtureServer.listen(0, "127.0.0.1", resolveListen));
  const fixtureUrl = `http://127.0.0.1:${String((fixtureServer.address() as AddressInfo).port)}/`;

  const root = await mkdtemp(join(tmpdir(), "codexhost-chrome-e2e-"));
  const sidebarBrowser = new SidebarBrowser({
    profileDirectory: join(root, "sidebar-profile"),
    artifactsDirectory: join(root, "artifacts"),
    downloadsDirectory: join(root, "downloads"),
  });
  const queuedMessages: Array<{ sessionId: string; text: string }> = [];
  const extBridge = new ChromeExtensionBridge({
    dataDirectory: root,
    browser: sidebarBrowser,
    autoRegisterNativeHost: false,
    serverMode: "tcp",
    idleMs: 0,
    initialIdleDetachMode: "manual",
    onQueueSessionMessage: async (payload) => {
      queuedMessages.push(payload);
      return true;
    },
  });
  await extBridge.start();

  const controller = new SidebarBrowserCollabController({
    browser: sidebarBrowser,
    openExternalTab: (opts) => extBridge.openExternalTab(opts),
    reattachExternalTab: (tabKey) => extBridge.reattachExternalTab(tabKey),
    getChromeExtensionSummary: () => {
      const snap = extBridge.status();
      return { connected: snap.instances.length > 0, sharedTabs: snap.sharedTabs };
    },
  });

  // Simulate Chrome's extension background process connected via the real Rust native host binary,
  // delegating chrome.debugger commands directly to a real headless Chromium browser's CDP sessions.
  const chromeContext = await realChrome.newContext();
  const realPage = await chromeContext.newPage();
  const TAB_ID = 101;
  const INSTANCE_ID = "chrome-e2e-1";
  const pages = new Map<number, Page>([[TAB_ID, realPage]]);
  const sessions = new Map<number, CDPSession>();
  let detachCount = 0;
  const child = spawn(CHROME_HOST_BIN, [], {
    env: { ...process.env, CODEXHOST_DATA_DIR: root },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const sendToHost = (msg: Packet) => child.stdin.write(wire(msg));

  async function ensureRealCdpSession(tabId: number): Promise<CDPSession> {
    const existing = sessions.get(tabId);
    if (existing) return existing;
    const page = pages.get(tabId);
    if (!page) throw new Error(`Unknown tabId ${String(tabId)}`);
    const cdp = await page.context().newCDPSession(page);
    // Tap raw Playwright CRSession events so every CDP event from Chromium forwards like chrome.debugger.onEvent.
    const rawEmit = cdp.emit.bind(cdp);
    cdp.emit = ((event: string | symbol, ...args: unknown[]) => {
      if (typeof event === "string" && event.includes(".")) {
        sendToHost({
          method: "cdp.event",
          params: { tabId, method: event, params: args[0] ?? {} },
        });
      }
      return rawEmit(event, ...args);
    }) as typeof cdp.emit;
    sessions.set(tabId, cdp);
    return cdp;
  }

  try {
    const inbox = new PartInbox();
    const connectedPromise = new Promise<void>((resolveConn) => {
      const off = extBridge.onStatusChanged((snap) => {
        if (snap.instances.some((i) => i.instanceId === INSTANCE_ID)) {
          off();
          resolveConn();
        }
      });
    });

    child.stdout.pipe(packetStream()).on("data", (raw: Packet) => {
      const msg = inbox.accept(raw);
      if (
        msg &&
        msg.jsonrpc === "2.0" &&
        typeof msg.id === "number" &&
        typeof msg.method === "string"
      ) {
        const reqId = msg.id;
        const method = msg.method;
        const params = (msg.params as Record<string, unknown>) ?? {};
        void (async () => {
          try {
            if (method === "cdp.attach") {
              const tabId = Number(params.tabId);
              const cdp = await ensureRealCdpSession(tabId);
              const info = (await cdp.send("Target.getTargetInfo")) as {
                targetInfo?: { targetId?: string };
              };
              sendToHost({
                id: reqId,
                result: { ok: true, targetId: info.targetInfo?.targetId },
              });
            } else if (method === "cdp.send") {
              const tabId = Number(params.tabId);
              const cdp = await ensureRealCdpSession(tabId);
              const result = await cdp.send(
                String(params.method) as never,
                ((params.params as Record<string, unknown>) ?? {}) as never,
              );
              sendToHost({ id: reqId, result: result ?? {} });
            } else if (method === "cdp.detach") {
              const tabId = Number(params.tabId);
              detachCount += 1;
              const cdp = sessions.get(tabId);
              sessions.delete(tabId);
              await cdp?.detach().catch(() => undefined);
              sendToHost({ id: reqId, result: { ok: true } });
            } else if (method === "tabs.close") {
              const tabId = Number(params.tabId);
              const page = pages.get(tabId);
              pages.delete(tabId);
              await page?.close().catch(() => undefined);
              sendToHost({ id: reqId, result: { ok: true } });
            } else {
              sendToHost({ id: reqId, result: {} });
            }
          } catch (error) {
            sendToHost({
              id: reqId,
              error: {
                code: -32000,
                message: error instanceof Error ? error.message : String(error),
              },
            });
          }
        })();
      }
    });

    sendToHost({
      id: "register",
      method: "session.register",
      params: {
        protocolVersion: 2,
        instanceId: INSTANCE_ID,
        browserId: "chrome",
        browserName: "Google Chrome",
        browserVersion: "136.0.0.0",
        userAgent: "Mozilla/5.0 Chrome/136.0.0.0",
        profileName: "Default",
        extensionVersion: "0.1.0",
        extensionId: CHROME_EXTENSION_ID,
        sharedTabs: [
          {
            tabId: TAB_ID,
            url: "about:blank",
            title: "New Tab",
            attached: false,
            inGroup: true,
            active: true,
          },
        ],
      },
    });

    await connectedPromise;
    const expectedTabKey = formatChromeExtensionTabKey(INSTANCE_ID, TAB_ID);

    // 1. Open URL via existing SidebarBrowserCollabController with `--target chrome`.
    const openRes = await controller.execute({
      callerThreadId: "thread-chrome-e2e",
      agentLabel: "TestAgent",
      command: "open",
      params: { url: fixtureUrl, target: "chrome" },
    });
    assert.equal(openRes.ok, true, `open failed: ${JSON.stringify(openRes)}`);
    const openVal = openRes.value as {
      tabKey: string;
      observation: { snapshot?: { text: string } };
    };
    assert.equal(openVal.tabKey, expectedTabKey);
    const snapText = openVal.observation.snapshot?.text ?? "";
    assert.match(snapText, /Your Name/);
    assert.match(snapText, /Submit Form/);

    // Extract element refs generated by Playwright's `ariaSnapshotJSON()`.
    const inputRef = snapText.match(/textbox "Your Name" \[ref=([^\]]+)\]/)?.[1];
    const buttonRef = snapText.match(/button "Submit Form" \[ref=([^\]]+)\]/)?.[1];
    assert.ok(inputRef, `expected textbox ref in snapshot:\n${snapText}`);
    assert.ok(buttonRef, `expected button ref in snapshot:\n${snapText}`);

    // 2. Run batch steps (fill + click + wait for text) using those refs!
    const runRes = await controller.execute({
      callerThreadId: "thread-chrome-e2e",
      agentLabel: "TestAgent",
      command: "run",
      params: {
        tabKey: expectedTabKey,
        steps: [
          { action: "fill", ref: inputRef, value: "CodexHost" },
          { action: "click", ref: buttonRef },
          { action: "wait", for: "text", text: "Saved CodexHost (#1)" },
        ],
      },
    });
    assert.equal(runRes.ok, true, `run failed: ${JSON.stringify(runRes)}`);
    assert.equal(apiCalls, 1);

    // 3. Verify console & network diagnostics captured from the real Chrome page!
    const consoleRes = await controller.execute({
      callerThreadId: "thread-chrome-e2e",
      command: "console",
      params: { tabKey: expectedTabKey, level: "all" },
    });
    assert.equal(consoleRes.ok, true);
    const consoleItems = (consoleRes.value as { items: Array<{ text: string }> }).items;
    assert.ok(consoleItems.some((item) => item.text.includes("submitted:CodexHost")));

    const netRes = await controller.execute({
      callerThreadId: "thread-chrome-e2e",
      command: "network",
      params: { tabKey: expectedTabKey, status: "all" },
    });
    assert.equal(netRes.ok, true);
    const netItems = (netRes.value as { items: Array<{ url: string; status?: number }> }).items;
    assert.ok(netItems.some((item) => item.url.includes("/api/submit") && item.status === 200));

    // 4. Verify screenshot capture works seamlessly over the CDP relay.
    const shotRes = await controller.execute({
      callerThreadId: "thread-chrome-e2e",
      command: "screenshot",
      params: { tabKey: expectedTabKey },
    });
    assert.equal(shotRes.ok, true, `screenshot failed: ${JSON.stringify(shotRes)}`);
    const shotFile = (shotRes.value as { file: string }).file;
    assert.equal(await exists(shotFile), true);

    // 5. Verify `run-code` Playwright VM sandbox works identically on the real Chrome tab!
    const codeRes = await controller.execute({
      callerThreadId: "thread-chrome-e2e",
      command: "run-code",
      params: {
        tabKey: expectedTabKey,
        code: `return await page.locator("#status").textContent();`,
        noSnapshot: true,
        settleMs: 0,
      },
    });
    assert.equal(codeRes.ok, true, `run-code failed: ${JSON.stringify(codeRes)}`);
    assert.equal((codeRes.value as { result: string }).result, "Saved CodexHost (#1)");

    // 6. Verify `handoff` state machine works identically on the real Chrome tab.
    const handoffRes = await controller.execute({
      callerThreadId: "thread-chrome-e2e",
      agentLabel: "TestAgent",
      command: "handoff",
      params: { tabKey: expectedTabKey, reason: "Please complete 2FA" },
    });
    assert.equal(handoffRes.ok, true);
    assert.equal(sidebarBrowser.getTab(expectedTabKey)?.controlMode, "awaiting_user");

    // 7. Verify "Use local Chrome" queues a non-disruptive message into the active session.
    const queuedRes = await extBridge.useInSession({
      sessionId: "thread-chrome-e2e",
      url: fixtureUrl,
    });
    assert.equal(queuedRes.ok, true);
    assert.equal(queuedMessages.length, 1);
    assert.match(queuedMessages[0]!.text, /--target chrome/);

    // 8. Verify idle auto-detach dismisses the debugger banner and next `snapshot` re-attaches seamlessly!
    sidebarBrowser.controlTab(expectedTabKey, "dismiss");
    assert.equal(sidebarBrowser.getTab(expectedTabKey)?.controlMode, "idle");
    await extBridge.setIdleDetachMode("immediate");
    await new Promise((r) => setTimeout(r, 650));
    assert.ok(detachCount >= 1, `expected cdp.detach to fire on idle, got ${String(detachCount)}`);
    assert.equal(sidebarBrowser.getTab(expectedTabKey), undefined);

    // `tabs` still reports Chrome extension online + the shared tab even while idle-detached.
    const tabsRes = await controller.execute({
      callerThreadId: "thread-chrome-e2e",
      command: "tabs",
    });
    assert.equal(tabsRes.ok, true);
    assert.equal(
      (tabsRes.value as { chromeExtensionConnected?: boolean }).chromeExtensionConnected,
      true,
    );

    // Next `snapshot` seamlessly re-attaches without requiring a fresh `open`.
    const snapAfterDetach = await controller.execute({
      callerThreadId: "thread-chrome-e2e",
      command: "snapshot",
      params: { tabKey: expectedTabKey },
    });
    assert.equal(
      snapAfterDetach.ok,
      true,
      `re-attach snapshot failed: ${JSON.stringify(snapAfterDetach)}`,
    );
    assert.match(
      (snapAfterDetach.value as { snapshot?: { text: string } }).snapshot?.text ?? "",
      /Submit Form/,
    );
  } finally {
    child.kill();
    await extBridge.close();
    await sidebarBrowser.close();
    await chromeContext.close().catch(() => undefined);
    await realChrome.close().catch(() => undefined);
    await new Promise<void>((resolveClose) => fixtureServer.close(() => resolveClose()));
    await rm(root, { recursive: true, force: true });
  }
});

test("discovers packaged libexec/codexhost-chrome-host and app/chrome-extension in macOS .app and npm/desktop layouts", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexhost-chrome-layout-"));
  try {
    // 1. macOS .app layout: Contents/MacOS/codexhost + Contents/Resources/{libexec,app/chrome-extension}
    const macApp = join(root, "codexhost.app");
    const macLauncher = join(macApp, "Contents", "MacOS", "codexhost");
    const macHostBin = join(macApp, "Contents", "Resources", "libexec", "codexhost-chrome-host");
    const macExtDir = join(macApp, "Contents", "Resources", "app", "chrome-extension");
    const macWebModules = join(macApp, "Contents", "Resources", "app", "web-modules");
    const macHome = join(root, "mac-home");
    const macData = join(root, "mac-data");
    await mkdir(join(macApp, "Contents", "MacOS"), { recursive: true });
    await mkdir(join(macApp, "Contents", "Resources", "libexec"), { recursive: true });
    await mkdir(macExtDir, { recursive: true });
    await mkdir(macWebModules, { recursive: true });
    await mkdir(join(macHome, "Library", "Application Support", "Google", "Chrome"), {
      recursive: true,
    });
    await writeFile(macLauncher, "launcher", "utf8");
    await writeFile(macHostBin, "mac-chrome-host-bin", "utf8");
    await writeFile(join(macExtDir, "manifest.json"), "{}", "utf8");

    const macReg = await registerChromeNativeMessagingHost({
      dataDirectory: macData,
      launcherExecutable: macLauncher,
      moduleDir: root,
      cwd: root,
      platform: "darwin",
      home: macHome,
      env: {},
    });
    assert.equal(macReg.ok, true);
    assert.equal(macReg.errorCode, undefined);
    assert.ok(macReg.nativeHostPath);
    assert.equal(await readFile(macReg.nativeHostPath, "utf8"), "mac-chrome-host-bin");
    assert.equal(
      await resolveChromeExtensionDirectory({
        launcherExecutable: macLauncher,
        moduleDir: root,
        cwd: root,
        env: {},
      }),
      macExtDir,
    );
    assert.equal(
      await resolveChromeExtensionDirectory({
        moduleDir: macWebModules,
        cwd: root,
        env: {},
      }),
      macExtDir,
    );

    // 2. npm / Linux / Windows installed layout: bin/codexhost + libexec/codexhost-chrome-host + app/chrome-extension
    const pkgRoot = join(root, "pkg-install");
    const pkgLauncher = join(pkgRoot, "bin", "codexhost");
    const pkgHostBin = join(pkgRoot, "libexec", "codexhost-chrome-host");
    const pkgExtDir = join(pkgRoot, "app", "chrome-extension");
    const pkgWebModules = join(pkgRoot, "app", "web-modules");
    const linuxHome = join(root, "linux-home");
    const linuxData = join(root, "linux-data");
    await mkdir(join(pkgRoot, "bin"), { recursive: true });
    await mkdir(join(pkgRoot, "libexec"), { recursive: true });
    await mkdir(pkgExtDir, { recursive: true });
    await mkdir(pkgWebModules, { recursive: true });
    await mkdir(join(linuxHome, ".config", "google-chrome"), { recursive: true });
    await writeFile(pkgLauncher, "launcher", "utf8");
    await writeFile(pkgHostBin, "pkg-chrome-host-bin", "utf8");
    await writeFile(join(pkgExtDir, "manifest.json"), "{}", "utf8");

    const pkgRegFromLauncher = await registerChromeNativeMessagingHost({
      dataDirectory: linuxData,
      launcherExecutable: pkgLauncher,
      moduleDir: root,
      cwd: root,
      platform: "linux",
      home: linuxHome,
      env: {},
    });
    assert.equal(pkgRegFromLauncher.ok, true);
    assert.ok(pkgRegFromLauncher.nativeHostPath);
    assert.equal(await readFile(pkgRegFromLauncher.nativeHostPath, "utf8"), "pkg-chrome-host-bin");

    // Also discovers libexec/ from bundled app/web-modules/server.mjs when launcherExecutable is omitted.
    const linuxDataFromModule = join(root, "linux-data-module");
    const pkgRegFromModule = await registerChromeNativeMessagingHost({
      dataDirectory: linuxDataFromModule,
      moduleDir: pkgWebModules,
      cwd: root,
      platform: "linux",
      home: linuxHome,
      env: {},
    });
    assert.equal(pkgRegFromModule.ok, true);
    assert.ok(pkgRegFromModule.nativeHostPath);
    assert.equal(await readFile(pkgRegFromModule.nativeHostPath, "utf8"), "pkg-chrome-host-bin");
    assert.equal(
      await resolveChromeExtensionDirectory({
        moduleDir: pkgWebModules,
        cwd: root,
        env: {},
      }),
      pkgExtDir,
    );

    // 3. Missing native host binary returns structured errorCode without dev build commands.
    const missingData = join(root, "missing-data");
    const missingReg = await registerChromeNativeMessagingHost({
      dataDirectory: missingData,
      launcherExecutable: join(root, "empty", "bin", "codexhost"),
      moduleDir: join(root, "empty", "app", "web-modules"),
      cwd: join(root, "empty"),
      platform: "linux",
      home: linuxHome,
      env: {},
    });
    assert.equal(missingReg.ok, false);
    assert.equal(missingReg.errorCode, "binary_not_found");
    assert.equal(missingReg.nativeHostPath, null);
    assert.ok(missingReg.error);
    assert.doesNotMatch(missingReg.error, /cargo build/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
