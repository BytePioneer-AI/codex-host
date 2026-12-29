import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  CHROME_EXTENSION_ID,
  CHROME_EXTENSION_NATIVE_HOST_NAME,
  formatChromeExtensionTabKey,
} from "@codexhost/shared-contracts/chrome-extension-browser";
import { chromium, type Browser, type CDPSession, type Page } from "playwright-core";

import { ChromeExtensionBridge } from "../src/chrome-extension-bridge.ts";
import {
  ExtensionChunkReassembler,
  NativeFrameDecoder,
  encodeExtensionFrames,
  packNativeFrame,
} from "../src/chrome-extension-framing.ts";
import {
  registerChromeNativeMessagingHost,
  resolveChromeExtensionDirectory,
} from "../src/chrome-extension-native-host.ts";
import { ChromeExtensionServer } from "../src/chrome-extension-server.ts";
import { SidebarBrowserCollabController } from "../src/sidebar-browser-collab.ts";
import { SidebarBrowser } from "../src/sidebar-browser.ts";
import { sidebarBrowserCandidates } from "../src/sidebar-browser-candidates.ts";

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

test("chunking round-trips payloads larger than the 1 MiB Native Messaging ceiling", () => {
  const bigPayload = {
    type: "res",
    id: 42,
    ok: true,
    result: { data: "A".repeat(1_600_000) },
  };
  const frames = encodeExtensionFrames(bigPayload);
  assert.ok(frames.length >= 3, `expected >= 3 chunks, got ${String(frames.length)}`);

  const decoder = new NativeFrameDecoder();
  const reassembler = new ExtensionChunkReassembler();
  let output: unknown;
  for (const frame of frames) {
    const packed = packNativeFrame(frame);
    assert.ok(packed.byteLength <= 1024 * 1024);
    for (const decoded of decoder.push(packed)) {
      const maybe = reassembler.push(decoded);
      if (maybe !== undefined) output = maybe;
    }
  }
  assert.deepEqual(output, bigPayload);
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
    heartbeatIntervalMs: 0,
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
    const decoder = new NativeFrameDecoder();
    const received: unknown[] = [];
    const messageListeners = new Set<(msg: unknown) => void>();
    child.stdout.on("data", (chunk: Buffer) => {
      for (const msg of decoder.push(chunk)) {
        received.push(msg);
        for (const listener of [...messageListeners]) {
          listener(msg);
        }
      }
    });
    const waitForMessageType = (type: string, timeoutMs: number) =>
      new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
        const existing = received.find(
          (m) => m && typeof m === "object" && (m as Record<string, unknown>).type === type,
        );
        if (existing) {
          resolveMsg(existing as Record<string, unknown>);
          return;
        }
        const timer = setTimeout(() => {
          messageListeners.delete(onMessage);
          rejectMsg(new Error(`timed out waiting for ${type}`));
        }, timeoutMs);
        const onMessage = (msg: unknown) => {
          if (msg && typeof msg === "object" && (msg as Record<string, unknown>).type === type) {
            clearTimeout(timer);
            messageListeners.delete(onMessage);
            resolveMsg(msg as Record<string, unknown>);
          }
        };
        messageListeners.add(onMessage);
      });

    const waitForAck = waitForMessageType("helloAck", 5_000);

    child.stdin.write(
      packNativeFrame({
        type: "hello",
        instanceId: "inst-rust-test",
        browserId: "chrome",
        browserName: "Google Chrome",
        browserVersion: "136.0.0.0",
        userAgent: "Mozilla/5.0 Chrome/136.0.0.0",
        profileName: "Default",
        extensionVersion: "0.1.0",
        extensionId: CHROME_EXTENSION_ID,
        sharedTabs: [],
      }),
    );

    const ack = await waitForAck;
    assert.equal(ack.instanceId, "inst-rust-test");
    assert.equal(server.listConnections().length, 1);

    // Respond to a server-initiated ping through the Rust binary.
    const conn = server.getConnection("inst-rust-test");
    assert.ok(conn);
    const pingPromise = conn.ping(3_000);
    const pingMsg = await waitForMessageType("ping", 3_000);
    child.stdin.write(packNativeFrame({ type: "pong", ts: pingMsg.ts }));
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
    heartbeatIntervalMs: 0,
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

  const sendToHost = (msg: unknown) => {
    for (const frame of encodeExtensionFrames(msg)) {
      child.stdin.write(packNativeFrame(frame));
    }
  };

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
          type: "cdpEvent",
          tabId,
          method: event,
          params: (args[0] as Record<string, unknown>) ?? {},
        });
      }
      return rawEmit(event, ...args);
    }) as typeof cdp.emit;
    sessions.set(tabId, cdp);
    return cdp;
  }

  try {
    const decoder = new NativeFrameDecoder();
    const reassembler = new ExtensionChunkReassembler();
    const connectedPromise = new Promise<void>((resolveConn) => {
      const off = extBridge.onStatusChanged((snap) => {
        if (snap.instances.some((i) => i.instanceId === INSTANCE_ID)) {
          off();
          resolveConn();
        }
      });
    });

    child.stdout.on("data", (chunk: Buffer) => {
      for (const raw of decoder.push(chunk)) {
        const msg = reassembler.push(raw) as Record<string, unknown> | undefined;
        if (!msg) continue;
        if (msg.type === "ping" && typeof msg.ts === "number") {
          sendToHost({ type: "pong", ts: msg.ts });
        } else if (
          msg.type === "req" &&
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
                  type: "res",
                  id: reqId,
                  ok: true,
                  result: { ok: true, targetId: info.targetInfo?.targetId },
                });
              } else if (method === "cdp.send") {
                const tabId = Number(params.tabId);
                const cdp = await ensureRealCdpSession(tabId);
                const result = await cdp.send(
                  String(params.method) as never,
                  ((params.params as Record<string, unknown>) ?? {}) as never,
                );
                sendToHost({ type: "res", id: reqId, ok: true, result: result ?? {} });
              } else if (method === "cdp.detach") {
                const tabId = Number(params.tabId);
                detachCount += 1;
                const cdp = sessions.get(tabId);
                sessions.delete(tabId);
                await cdp?.detach().catch(() => undefined);
                sendToHost({ type: "res", id: reqId, ok: true, result: { ok: true } });
              } else if (method === "tabs.close") {
                const tabId = Number(params.tabId);
                const page = pages.get(tabId);
                pages.delete(tabId);
                await page?.close().catch(() => undefined);
                sendToHost({ type: "res", id: reqId, ok: true, result: { ok: true } });
              } else {
                sendToHost({ type: "res", id: reqId, ok: true, result: {} });
              }
            } catch (error) {
              sendToHost({
                type: "res",
                id: reqId,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          })();
        }
      }
    });

    sendToHost({
      type: "hello",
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
