import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { after, before, describe, it } from "node:test";
import { inflateSync } from "node:zlib";
import { WebSocket } from "ws";
import {
  SIDEBAR_BROWSER_BRIDGE_ROUTE,
  type SidebarBrowserActionObservation,
  type SidebarBrowserBridgeResponse,
} from "@codexhost/shared-contracts";
import {
  SIDEBAR_BROWSER_COLLAB_CHANGED_EVENT,
  SIDEBAR_BROWSER_COLLAB_LIST_METHOD,
  SIDEBAR_BROWSER_CONTROL_METHOD,
  SIDEBAR_BROWSER_FRAME_HEADER_BYTES,
  SIDEBAR_BROWSER_PATH,
  SIDEBAR_BROWSER_TAB_PARAM,
  decodeSidebarBrowserFrameHeader,
  type SidebarBrowserControlState,
  type SidebarBrowserServerMessage,
} from "@codexhost/shared-contracts/sidebar-browser";
import { RequestTrust } from "../src/request-trust.ts";
import { SidebarBrowser } from "../src/sidebar-browser.ts";
import { SidebarBrowserCollabController } from "../src/sidebar-browser-collab.ts";
import {
  resolveTabArtifactsDirectory,
  sanitizeTabArtifactSegment,
} from "../src/sidebar-browser-diagnostics.ts";
import {
  registerSidebarBrowserCollabRpc,
  startSidebarBrowserBridge,
} from "../src/sidebar-browser-bridge.ts";
import type {
  ForwardBindingResult,
  PeerPortForwardClient,
  PeerPortForwardEndpoint,
} from "../src/peer-port-forward-client.ts";

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function extractRef(snapshotText: string, pattern: RegExp): string {
  const line = snapshotText.split("\n").find((l) => pattern.test(l));
  assert.ok(line, `Expected line matching ${pattern} in snapshot:\n${snapshotText}`);
  const match = /ref=([a-z0-9]+)/iu.exec(line);
  assert.ok(match?.[1], `Expected ref= in line: ${line}`);
  return match[1];
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.fail(`Condition was not satisfied within ${timeoutMs}ms`);
}

function decodePngPixelSampler(buf: Buffer): {
  width: number;
  height: number;
  sample(x: number, y: number): [number, number, number];
} {
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idats: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9]!;
    } else if (type === "IDAT") {
      idats.push(data);
    }
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idats));
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = width * bpp;
  const recon = Buffer.alloc(height * stride);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let i = 0; i < stride; i += 1) {
      const x = raw[rowIn + i]!;
      const a = i >= bpp ? recon[rowOut + i - bpp]! : 0;
      const b = y > 0 ? recon[rowOut - stride + i]! : 0;
      const c = y > 0 && i >= bpp ? recon[rowOut - stride + i - bpp]! : 0;
      let val = x;
      if (filter === 1) val = (x + a) & 0xff;
      else if (filter === 2) val = (x + b) & 0xff;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (x + paeth(a, b, c)) & 0xff;
      recon[rowOut + i] = val;
    }
  }
  return {
    width,
    height,
    sample(x: number, y: number): [number, number, number] {
      const offset = y * stride + x * bpp;
      return [recon[offset]!, recon[offset + 1]!, recon[offset + 2]!];
    },
  };
}

function startTestFixtureServer(): Promise<{
  baseUrl: string;
  port: number;
  close(): Promise<void>;
}> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname === "/same-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><title>Same Page</title></head><body>
  <h1>Shared URL Page</h1>
  <button id="hit" onclick="window.__clicks = (window.__clicks || 0) + 1; document.getElementById('count').textContent = String(window.__clicks);">Hit Me</button>
  <span id="count">0</span>
  <script>window.__clicks = 0;</script>
</body></html>`);
      return;
    }

    if (pathname === "/takeover") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><title>Takeover Lab</title></head><body style="margin:0;padding:24px;">
  <div id="hit-area" style="width:200px;height:60px;background:#eee;" onmousedown="window.__userDown = (window.__userDown || 0) + 1;">User Area</div>
  <button id="submit-btn" disabled onclick="window.__submitCount = (window.__submitCount || 0) + 1;">Submit Order</button>
  <button id="step2-btn" onclick="window.__step2Count = (window.__step2Count || 0) + 1;">Step Two</button>
  <script>
    window.__submitCount = 0;
    window.__step2Count = 0;
    window.__userDown = 0;
  </script>
</body></html>`);
      return;
    }

    if (pathname === "/save-503") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><title>Save 503 Test</title></head><body>
  <h1>Editor</h1>
  <p>Document item 1</p>
  <p>Document item 2</p>
  <p>Document item 3</p>
  <p>Document item 4</p>
  <p>Document item 5</p>
  <button id="save-btn">Save</button>
  <div id="status" role="alert"></div>
  <script>
    document.getElementById("save-btn").addEventListener("click", async () => {
      const resp = await fetch("/api/save", { method: "POST", body: JSON.stringify({ title: "doc" }) });
      if (!resp.ok) {
        document.getElementById("status").textContent = "Save failed";
        console.error("save failed");
      }
    });
  </script>
</body></html>`);
      return;
    }

    if (pathname === "/api/save" && req.method === "POST") {
      setTimeout(() => {
        res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "db down" }));
      }, 200);
      return;
    }

    if (pathname === "/extras") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Extras Page</title><style>
  body { background: #1e3a8a; color: #ffffff; font-family: sans-serif; padding: 20px; }
  .sr-only { position: absolute; width: 1px; height: 1px; opacity: 0; overflow: hidden; }
  #modal { position: fixed; inset: 40px; background: #fff; color: #111; padding: 16px; border: 2px solid #111; }
</style></head><body>
  <h1>Background Heading</h1>
  <button id="bg-btn">Background Action</button>
  <div>
    <input id="agree-cb" type="checkbox" class="sr-only" />
    <label for="agree-cb" style="display:inline-block;padding:8px 12px;background:#334155;">Accept Terms</label>
  </div>
  <div>
    <input id="orphan-cb" type="checkbox" class="sr-only" />
  </div>
  <div id="modal" role="dialog" aria-modal="true" aria-label="Cookie Consent">
    <h2>Cookie Preferences</h2>
    <button id="accept-cookies" onclick="document.getElementById('modal').remove();">Accept All</button>
  </div>
  <script>
    console.warn("first-open-warning");
  </script>
</body></html>`);
      return;
    }

    if (pathname === "/page-error") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><title>Page Error</title></head><body>
  <h1>Second Navigation</h1>
  <script>
    console.error("second-open-console-error");
    setTimeout(() => { throw new Error("uncaught-boom"); }, 30);
  </script>
</body></html>`);
      return;
    }

    if (pathname === "/todomvc-toggle") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><title>Todo Toggle Fixture</title><style>
  .todo-item { position: relative; height: 48px; width: 320px; margin-bottom: 12px; }
  .toggle {
    position: absolute;
    left: 0;
    top: 0;
    width: 40px;
    height: 40px;
    opacity: 0;
    appearance: none;
    -webkit-appearance: none;
    margin: 0;
  }
  .toggle + label {
    display: block;
    padding: 12px 12px 12px 48px;
    background: #f1f5f9;
  }
  .covered-wrap { position: relative; height: 48px; width: 320px; }
  .covered-input {
    position: absolute;
    left: 8px;
    top: 8px;
    width: 24px;
    height: 24px;
    appearance: none;
    -webkit-appearance: none;
  }
  .covered-overlay {
    position: absolute;
    inset: 0;
    background: rgba(15, 23, 42, 0.15);
    z-index: 2;
  }
</style></head><body>
  <div class="todo-item">
    <input id="todo-1" class="toggle" type="checkbox" />
    <label>Buy milk</label>
  </div>
  <div class="covered-wrap">
    <input id="todo-2" class="covered-input" type="checkbox" />
    <div class="covered-overlay">Overlay</div>
  </div>
</body></html>`);
      return;
    }

    if (pathname === "/dialogs") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><title>Native Dialogs Lab</title></head><body>
  <h1>Dialogs</h1>
  <button id="alert-btn" onclick="alert('Hello alert'); document.getElementById('result').textContent = 'alert:done';">Trigger Alert</button>
  <button id="confirm-btn" onclick="const ok = confirm('Proceed action?'); document.getElementById('result').textContent = ok ? 'confirm:accepted' : 'confirm:dismissed';">Trigger Confirm</button>
  <button id="prompt-btn" onclick="const val = prompt('Enter token', 'default-token'); document.getElementById('result').textContent = val === null ? 'prompt:null' : 'prompt:' + val;">Trigger Prompt</button>
  <button id="chained-btn" onclick="if (confirm('First confirm?')) { alert('Second alert!'); document.getElementById('result').textContent = 'chained:done'; }">Trigger Chained</button>
  <div id="result">idle</div>
</body></html>`);
      return;
    }

    if (pathname === "/drag-drop") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><title>Drag Drop Lab</title><style>
  body { display: flex; gap: 32px; padding: 24px; font-family: sans-serif; }
  .col { width: 220px; min-height: 180px; border: 2px dashed #64748b; padding: 12px; }
  .card { padding: 12px; margin-bottom: 10px; background: #e2e8f0; border: 1px solid #475569; cursor: grab; }
</style></head><body>
  <div id="col-todo" class="col" aria-label="Todo Column">
    <div id="card-a" class="card" draggable="true" role="button" tabindex="0">Card Alpha</div>
    <div id="card-b" class="card" draggable="true" role="button" tabindex="0">Card Beta</div>
  </div>
  <div id="col-done" class="col" aria-label="Done Column" role="region">
    <div id="drop-zone" style="min-height:140px;">Drop Here</div>
  </div>
  <div id="drag-log"></div>
  <script>
    let draggedId = null;
    for (const card of document.querySelectorAll('.card')) {
      card.addEventListener('dragstart', (e) => {
        draggedId = card.id;
        e.dataTransfer.setData('text/plain', card.id);
      });
    }
    const zone = document.getElementById('drop-zone');
    zone.addEventListener('dragover', (e) => e.preventDefault());
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      const id = e.dataTransfer.getData('text/plain') || draggedId;
      const el = id ? document.getElementById(id) : null;
      if (el) {
        zone.appendChild(el);
        const log = document.getElementById('drag-log');
        log.textContent = (log.textContent ? log.textContent + ',' : '') + id;
      }
    });
  </script>
</body></html>`);
      return;
    }

    if (pathname === "/windows") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><title>Windows Origin</title><style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #ff3366; font-family: sans-serif; }
  .hero { padding: 24px; color: #fff; }
  #open-link { display: inline-block; padding: 12px 18px; background: #fff; color: #111; text-decoration: none; }
  #bottom-left-band { position: fixed; left: 0; bottom: 0; width: 45vw; height: 220px; background: #00cc66; }
  #bottom-right-band { position: fixed; right: 0; bottom: 0; width: 45vw; height: 220px; background: #0055ff; }
</style></head><body>
  <div class="hero">
    <h1>Opening a new window</h1>
    <a id="open-link" href="/windows/new" target="_blank">Click Here</a>
  </div>
  <div id="bottom-left-band">Bottom Left Region</div>
  <div id="bottom-right-band">Bottom Right Region</div>
</body></html>`);
      return;
    }

    if (pathname === "/windows/new") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><title>New Window</title><style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #0f766e; color: #fff; font-family: sans-serif; }
  h1 { margin: 0; padding: 32px; }
</style></head><body>
  <h1>New Window</h1>
</body></html>`);
      return;
    }

    if (pathname === "/popup-opener") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><title>Popup Opener</title><style>
  html, body { margin: 0; padding: 24px; font-family: sans-serif; }
  #pay-btn { width: 220px; height: 48px; font-size: 16px; }
</style></head><body>
  <button id="pay-btn" onclick="window.open('/popup-checkout', '_blank')">Launch Checkout</button>
  <div id="status">pending</div>
  <script>
    window.addEventListener("message", (event) => {
      document.getElementById("status").textContent = String(event.data);
    });
  </script>
</body></html>`);
      return;
    }

    if (pathname === "/popup-checkout") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><title>Popup Checkout</title><style>
  html, body { margin: 0; padding: 24px; font-family: sans-serif; }
  #finish-btn { width: 220px; height: 48px; font-size: 16px; }
</style></head><body>
  <button id="finish-btn" onclick="if (window.opener) window.opener.postMessage('paid-ok', '*'); window.close();">Complete</button>
</body></html>`);
      return;
    }

    if (pathname === "/select-lab") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><title>Select Lab</title></head><body>
  <label for="status-select">Status</label>
  <select id="status-select">
    <option value="draft">Draft</option>
    <option value="available">Available</option>
    <option value="archived">Archived</option>
  </select>
  <label for="tags-select">Tags</label>
  <select id="tags-select" multiple>
    <option value="a">Tag A</option>
    <option value="b">Tag B</option>
    <option value="c">Tag C</option>
  </select>
</body></html>`);
      return;
    }

    if (pathname === "/run-code-batch") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Run Code Batch</title><style>
  body { margin: 0; padding: 16px; font-family: sans-serif; background: #0f172a; color: #f8fafc; }
  .batch-item { padding: 8px 12px; margin: 6px 0; background: #1e293b; border-radius: 6px; }
  @media (max-width: 500px) { body { background: #14532d; } }
</style></head><body>
  <h1 id="heading">Batch Regression</h1>
  <ul id="items">
    <li class="batch-item" data-active="false">Alpha</li>
    <li class="batch-item" data-active="true">Beta</li>
    <li class="batch-item" data-active="false">Gamma</li>
  </ul>
  <script>
    window.__batchCount = 0;
    setTimeout(() => { window.__batchCount = 3; }, 60);
  </script>
</body></html>`);
      return;
    }

    if (pathname === "/wait-text-and-modal") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Wait Text and Modal</title><style>
  html, body { margin: 0; padding: 0; min-height: 2200px; background: #0f172a; color: #f8fafc; font-family: sans-serif; }
  @keyframes modalIn {
    from { opacity: 0; transform: translate3d(0, 12px, 0); }
    to { opacity: 1; transform: translateZ(0); }
  }
  #fixed-modal {
    position: fixed;
    left: 50%;
    top: 50%;
    width: 300px;
    height: 200px;
    margin-left: -150px;
    margin-top: -100px;
    background: #ffffff;
    color: #0f172a;
    transform: translateZ(0);
    will-change: transform, opacity;
    animation: modalIn 120ms ease-out forwards;
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 9999;
  }
</style></head><body>
  <header>
    <span style="display:none">Target Banner</span>
    <div aria-hidden="true" hidden><span>Target Banner</span></div>
    <span id="only-hidden" style="display:none">Hidden Only Text</span>
  </header>
  <main>
    <span id="visible-leaf">Target Banner</span>
  </main>
  <div id="fixed-modal" role="dialog" aria-modal="true"><span>Modal Ready</span></div>
</body></html>`);
      return;
    }

    res.writeHead(404).end("not found");
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        port: addr.port,
        close: () =>
          new Promise<void>((resClose) => {
            server.closeAllConnections();
            server.close(() => resClose());
          }),
      });
    });
  });
}

describe("SidebarBrowser collaborative engine real Chrome regressions", () => {
  let rootDir: string;
  let fixture: { baseUrl: string; port: number; close(): Promise<void> };
  let browser: SidebarBrowser;
  let controller: SidebarBrowserCollabController;
  let wsServer: ReturnType<typeof createServer>;
  let wsPort: number;

  before(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "codexhost-sb-real-"));
    fixture = await startTestFixtureServer();
    browser = new SidebarBrowser({
      profileDirectory: join(rootDir, "profile"),
      artifactsDirectory: join(rootDir, "artifacts"),
    });
    controller = new SidebarBrowserCollabController({ browser });

    const trust = new RequestTrust(undefined);
    wsServer = createServer((_req, res) => {
      res.writeHead(404).end();
    });
    wsServer.on("upgrade", (req, socket, head) => {
      browser.upgrade(req, socket, head, trust);
    });
    await new Promise<void>((resolve, reject) => {
      wsServer.once("error", reject);
      wsServer.listen(0, "127.0.0.1", () => resolve());
    });
    wsPort = (wsServer.address() as AddressInfo).port;
  });

  after(async () => {
    await browser?.close();
    if (wsServer) {
      await new Promise<void>((resolve) => {
        wsServer.closeAllConnections();
        wsServer.close(() => resolve());
      });
    }
    await fixture?.close();
    if (rootDir) await rm(rootDir, { recursive: true, force: true });
  });

  it("R1: closing one of two same-URL tabs causes 0 cross-tab misclicks and returns TAB_CLOSED", async () => {
    const openA = await controller.execute({
      callerThreadId: "thread-r1",
      agentLabel: "TestAgent",
      command: "open",
      params: { url: `${fixture.baseUrl}/same-page`, newTab: true },
    });
    assert.equal(openA.ok, true);
    const valA = asRecord(openA.value);
    const tabKeyA = String(valA.tabKey);

    const openB = await controller.execute({
      callerThreadId: "thread-r1",
      agentLabel: "TestAgent",
      command: "open",
      params: { url: `${fixture.baseUrl}/same-page`, newTab: true },
    });
    assert.equal(openB.ok, true);
    const valB = asRecord(openB.value);
    const tabKeyB = String(valB.tabKey);
    assert.notEqual(tabKeyA, tabKeyB);

    const snapB = await controller.execute({
      callerThreadId: "thread-r1",
      command: "snapshot",
      params: { tabKey: tabKeyB },
    });
    assert.equal(snapB.ok, true);
    const hitRef = extractRef(String(asRecord(asRecord(snapB.value).snapshot).text), /Hit Me/u);

    const clickB = await controller.execute({
      callerThreadId: "thread-r1",
      command: "run",
      params: { tabKey: tabKeyB, steps: [{ action: "click", ref: hitRef }] },
    });
    assert.equal(clickB.ok, true);

    const tabA = browser.getTab(tabKeyA);
    const tabB = browser.getTab(tabKeyB);
    assert.ok(tabA?.currentPage && tabB?.currentPage);
    const countA1 = await tabA.currentPage.evaluate(
      () => (window as unknown as { __clicks: number }).__clicks,
    );
    const countB1 = await tabB.currentPage.evaluate(
      () => (window as unknown as { __clicks: number }).__clicks,
    );
    assert.equal(countB1, 1);
    assert.equal(countA1, 0);

    // Close B's real Playwright Page directly; subsequent commands on tabKeyB must NOT jump to A.
    await tabB.currentPage.close();

    const clickAfterClose = await controller.execute({
      callerThreadId: "thread-r1",
      command: "run",
      params: { tabKey: tabKeyB, steps: [{ action: "click", ref: hitRef }] },
    });
    assert.equal(clickAfterClose.ok, false);
    assert.equal(clickAfterClose.error.code, "TAB_CLOSED");
    assert.ok(Array.isArray(clickAfterClose.error.details?.aliveTabs));

    const countA2 = await tabA.currentPage.evaluate(
      () => (window as unknown as { __clicks: number }).__clicks,
    );
    assert.equal(countA2, 0, "Page A must receive strictly 0 clicks after Page B closes");

    await controller.execute({
      callerThreadId: "thread-r1",
      command: "close",
      params: { tabKey: tabKeyA },
    });
  });

  it("R2: canvas input is shielded during agent_driving and explicit control:takeover aborts with 0 extra clicks and enforces handoff", async () => {
    const rpcHandlers = new Map<string, (args: Record<string, unknown>) => unknown>();
    const rpc = {
      register(method: string, handler: (args: Record<string, unknown>) => unknown) {
        rpcHandlers.set(method, handler);
      },
      dispatch(method: string, payload: { args?: Record<string, unknown> }) {
        const handler = rpcHandlers.get(method);
        assert.ok(handler, `Missing RPC handler for ${method}`);
        return { ok: true, value: handler(payload.args ?? {}) };
      },
    };
    const emittedCollabEvents: unknown[] = [];
    const events = {
      emit(event: string, ...args: unknown[]) {
        if (event === SIDEBAR_BROWSER_COLLAB_CHANGED_EVENT) emittedCollabEvents.push(args[0]);
      },
    };
    const stopRpc = registerSidebarBrowserCollabRpc(rpc, events, browser);

    try {
      const opened = await controller.execute({
        callerThreadId: "thread-r2",
        agentLabel: "Designer",
        command: "open",
        params: { url: `${fixture.baseUrl}/takeover`, newTab: true },
      });
      assert.equal(opened.ok, true);
      const tabKey = String(asRecord(opened.value).tabKey);
      const tab = browser.getTab(tabKey);
      assert.ok(tab?.currentPage);

      const snap = await controller.execute({
        callerThreadId: "thread-r2",
        command: "snapshot",
        params: { tabKey },
      });
      assert.equal(snap.ok, true);
      const snapText = String(asRecord(asRecord(snap.value).snapshot).text);
      const submitRef = extractRef(snapText, /Submit Order/u);
      const step2Ref = extractRef(snapText, /Step Two/u);

      const controlStates: SidebarBrowserControlState[] = [];
      const ws = new WebSocket(
        `ws://127.0.0.1:${wsPort}${SIDEBAR_BROWSER_PATH}?${SIDEBAR_BROWSER_TAB_PARAM}=${encodeURIComponent(tabKey)}`,
        { origin: `http://127.0.0.1:${wsPort}` },
      );
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(String(data)) as SidebarBrowserServerMessage;
        if (msg.type === "control-state") controlStates.push(msg);
      });

      try {
        await waitForCondition(() => controlStates.length >= 1);

        // Start a 2-step run where step 1 waits on a disabled button.
        const pendingRun = controller.execute({
          callerThreadId: "thread-r2",
          agentLabel: "Designer",
          command: "run",
          params: {
            tabKey,
            steps: [
              { action: "click", ref: submitRef, label: "Click Submit", timeoutMs: 8_000 },
              { action: "click", ref: step2Ref, label: "Click Step Two" },
            ],
          },
        });

        await waitForCondition(() =>
          controlStates.some((s) => s.mode === "agent_driving" && s.targetRect !== undefined),
        );
        const drivingState = controlStates.findLast((s) => s.mode === "agent_driving");
        assert.ok(drivingState && drivingState.mode === "agent_driving");
        assert.ok(drivingState.targetRect && drivingState.targetRect.width > 0);
        assert.ok(drivingState.targetRect.viewportWidth > 0);

        // Accidental canvas input (move, click, wheel, key) while agent_driving must be ignored.
        ws.send(
          JSON.stringify({
            type: "mouse",
            action: "move",
            x: 30,
            y: 30,
            button: "none",
            clickCount: 0,
          }),
        );
        ws.send(
          JSON.stringify({
            type: "mouse",
            action: "down",
            x: 40,
            y: 40,
            button: "left",
            clickCount: 1,
          }),
        );
        ws.send(
          JSON.stringify({
            type: "wheel",
            x: 40,
            y: 40,
            deltaX: 0,
            deltaY: 120,
          }),
        );
        ws.send(
          JSON.stringify({
            type: "key",
            action: "down",
            key: "Enter",
            code: "Enter",
          }),
        );
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(tab.controlMode, "agent_driving");
        assert.equal(
          await tab.currentPage.evaluate(
            () => (window as unknown as { __userDown: number }).__userDown,
          ),
          0,
        );

        // Explicit control:takeover immediately triggers synchronous takeover.
        ws.send(JSON.stringify({ type: "control", action: "takeover" }));

        const runResult = await pendingRun;
        assert.equal(runResult.ok, false);
        assert.equal(runResult.error.code, "USER_TOOK_OVER");
        assert.equal(runResult.error.details?.completedSteps, 0);

        await waitForCondition(() => controlStates.at(-1)?.mode === "user_control");
        const takeoverState = controlStates.at(-1);
        assert.ok(takeoverState && takeoverState.mode === "user_control");
        assert.equal(takeoverState.reason, "manual_button");

        // Once user_control is active, canvas mouse input reaches the page normally.
        ws.send(
          JSON.stringify({
            type: "mouse",
            action: "down",
            x: 40,
            y: 40,
            button: "left",
            clickCount: 1,
          }),
        );
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(
          await tab.currentPage.evaluate(
            () => (window as unknown as { __userDown: number }).__userDown,
          ),
          1,
        );

        // Enable the disabled button and wait 500ms; strictly 0 post-takeover clicks allowed.
        await tab.currentPage.evaluate(() => {
          const btn = document.getElementById("submit-btn") as HTMLButtonElement;
          btn.disabled = false;
        });
        await new Promise((r) => setTimeout(r, 500));
        const countsAfterMouseTakeover = await tab.currentPage.evaluate(() => ({
          submit: (window as unknown as { __submitCount: number }).__submitCount,
          step2: (window as unknown as { __step2Count: number }).__step2Count,
        }));
        assert.equal(countsAfterMouseTakeover.submit, 0);
        assert.equal(countsAfterMouseTakeover.step2, 0);

        // Agent write command while user is in control returns USER_IN_CONTROL.
        const blockedRun = await controller.execute({
          callerThreadId: "thread-r2",
          command: "run",
          params: { tabKey, steps: [{ action: "click", ref: step2Ref }] },
        });
        assert.equal(blockedRun.ok, false);
        assert.equal(blockedRun.error.code, "USER_IN_CONTROL");

        // Handback via WebSocket transitions immediately to idle.
        ws.send(JSON.stringify({ type: "control", action: "handback" }));
        await waitForCondition(() => controlStates.at(-1)?.mode === "idle");

        // Using pre-handoff ref returns STALE_AFTER_HANDOFF.
        const staleRun = await controller.execute({
          callerThreadId: "thread-r2",
          command: "run",
          params: { tabKey, steps: [{ action: "click", ref: submitRef }] },
        });
        assert.equal(staleRun.ok, false);
        assert.equal(staleRun.error.code, "STALE_AFTER_HANDOFF");

        // Subcase B: fresh snapshot + explicit `control: takeover` + RPC handback & collab list.
        await tab.currentPage.evaluate(() => {
          const btn = document.getElementById("submit-btn") as HTMLButtonElement;
          btn.disabled = true;
        });
        const freshSnap = await controller.execute({
          callerThreadId: "thread-r2",
          command: "snapshot",
          params: { tabKey },
        });
        assert.equal(freshSnap.ok, true);
        const freshSubmitRef = extractRef(
          String(asRecord(asRecord(freshSnap.value).snapshot).text),
          /Submit Order/u,
        );

        const secondRun = controller.execute({
          callerThreadId: "thread-r2",
          agentLabel: "Designer",
          command: "run",
          params: {
            tabKey,
            steps: [{ action: "click", ref: freshSubmitRef, timeoutMs: 8_000 }],
          },
        });
        await waitForCondition(() => tab.controlMode === "agent_driving");
        ws.send(JSON.stringify({ type: "control", action: "takeover" }));

        const secondResult = await secondRun;
        assert.equal(secondResult.ok, false);
        assert.equal(secondResult.error.code, "USER_TOOK_OVER");

        await tab.currentPage.evaluate(() => {
          const btn = document.getElementById("submit-btn") as HTMLButtonElement;
          btn.disabled = false;
        });
        await new Promise((r) => setTimeout(r, 400));
        const submitCountFinal = await tab.currentPage.evaluate(
          () => (window as unknown as { __submitCount: number }).__submitCount,
        );
        assert.equal(submitCountFinal, 0);

        const listRes = await rpc.dispatch(SIDEBAR_BROWSER_COLLAB_LIST_METHOD, {});
        assert.equal(listRes.ok, true);
        assert.ok(Array.isArray(asRecord(listRes.value).tabs));

        const handbackRpc = await rpc.dispatch(SIDEBAR_BROWSER_CONTROL_METHOD, {
          args: { tabKey, action: "handback" },
        });
        assert.equal(handbackRpc.ok, true);
        assert.equal(tab.controlMode, "idle");
        assert.ok(emittedCollabEvents.length > 0);
      } finally {
        ws.close();
      }

      await controller.execute({
        callerThreadId: "thread-r2",
        command: "close",
        params: { tabKey },
      });
    } finally {
      stopRpc();
    }
  });

  it("R3: Save returning delayed 503 sets hasErrors, captures bodyPreview + consoleErrors + delta snapshot", async () => {
    const opened = await controller.execute({
      callerThreadId: "thread-r3",
      agentLabel: "DevAgent",
      command: "open",
      params: { url: `${fixture.baseUrl}/save-503`, newTab: true },
    });
    assert.equal(opened.ok, true);
    const tabKey = String(asRecord(opened.value).tabKey);

    const snap = await controller.execute({
      callerThreadId: "thread-r3",
      command: "snapshot",
      params: { tabKey },
    });
    assert.equal(snap.ok, true);
    const saveRef = extractRef(String(asRecord(asRecord(snap.value).snapshot).text), /Save/u);

    const runRes = await controller.execute({
      callerThreadId: "thread-r3",
      agentLabel: "DevAgent",
      command: "run",
      params: {
        tabKey,
        steps: [{ action: "click", ref: saveRef, label: "Click Save" }],
      },
    });
    assert.equal(runRes.ok, true);
    const runVal = asRecord(runRes.value);
    assert.equal(runVal.actionExecuted, true);

    const obs = runVal.observation as SidebarBrowserActionObservation;
    assert.equal(obs.settled, true);
    assert.equal(obs.hasErrors, true);

    const failedSave = obs.failedRequests.find(
      (item) => item.method === "POST" && item.url.includes("/api/save"),
    );
    assert.ok(
      failedSave,
      `Expected failed POST /api/save in ${JSON.stringify(obs.failedRequests)}`,
    );
    assert.equal(failedSave.status, 503);
    assert.equal(failedSave.kind, "httpError");
    assert.ok(failedSave.bodyPreview?.includes("db down"));

    assert.ok(
      obs.consoleErrors.some((msg) => msg.includes("save failed")),
      `Expected console error "save failed" in ${JSON.stringify(obs.consoleErrors)}`,
    );
    assert.equal(obs.snapshot?.mode, "delta");
    assert.ok(
      obs.snapshot?.text.includes("Save failed"),
      `Expected "Save failed" in delta snapshot:\n${obs.snapshot?.text}`,
    );

    await controller.execute({
      callerThreadId: "thread-r3",
      command: "close",
      params: { tabKey },
    });
  });

  it("R4: active collab tab survives >5m detached sweep and user-opened tabs are protected from close/cleanup", async () => {
    const r4Dir = await mkdtemp(join(tmpdir(), "codexhost-sb-r4-"));
    let fakeNow = 1_700_000_000_000;
    const clockBrowser = new SidebarBrowser({
      profileDirectory: join(r4Dir, "profile"),
      artifactsDirectory: join(r4Dir, "artifacts"),
      now: () => fakeNow,
    });
    const clockController = new SidebarBrowserCollabController({ browser: clockBrowser });

    try {
      const opened = await clockController.execute({
        callerThreadId: "thread-r4",
        agentLabel: "AgentR4",
        command: "open",
        params: { url: `${fixture.baseUrl}/same-page`, newTab: true },
      });
      assert.equal(opened.ok, true);
      const collabTabKey = String(asRecord(opened.value).tabKey);

      // Create a user-opened tab (`createdByAgent: false`).
      const userTab = clockBrowser.createOrGetTab("user-tab-1", {
        collabTab: false,
        createdByAgent: false,
      });
      assert.ok(userTab);
      await userTab.ensurePage();
      await userTab.currentPage!.goto(`${fixture.baseUrl}/same-page`);

      // Advance clock by 6 minutes (> 5 min DETACHED_TAB_MS, < 30 min lease) and sweep.
      fakeNow += 6 * 60_000;
      await clockBrowser.sweepNow();

      assert.ok(
        clockBrowser.getTab(collabTabKey)?.currentPage,
        "Collab tab within 30m lease must be exempt from 5m detached sweep",
      );
      const statusAfter6m = await clockController.execute({
        callerThreadId: "thread-r4",
        command: "status",
        params: { tabKey: collabTabKey },
      });
      assert.equal(statusAfter6m.ok, true);

      // Re-create a user tab to verify user tab protection against `close` without `force: true`.
      const protectedUserTab = clockBrowser.createOrGetTab("user-tab-2", {
        collabTab: false,
        createdByAgent: false,
      });
      assert.ok(protectedUserTab);
      await protectedUserTab.ensurePage();

      const refuseClose = await clockController.execute({
        callerThreadId: "thread-r4",
        command: "close",
        params: { tabKey: "user-tab-2" },
      });
      assert.equal(refuseClose.ok, false);
      assert.equal(refuseClose.error.code, "ACTION_FAILED");
      assert.ok(clockBrowser.getTab("user-tab-2"));

      // Thread cleanup closes agent-created tabs without viewers, never user-opened tabs.
      const cleaned = await clockBrowser.cleanupThreadTabs("thread-r4");
      assert.deepEqual(cleaned, [collabTabKey]);
      assert.equal(clockBrowser.getTab(collabTabKey), undefined);
      assert.ok(clockBrowser.getTab("user-tab-2"));
    } finally {
      await clockBrowser.close();
      await rm(r4Dir, { recursive: true, force: true });
    }
  });

  it("R5: remote Peer localhost never falls back to Hub localhost on offline/forward failure and uses forwarded port when connected", async () => {
    let hubLocalHits = 0;
    const hubLocalServer = createServer((_req, res) => {
      hubLocalHits += 1;
      res.writeHead(200, { "content-type": "text/html" }).end("<h1>Hub Local Secret</h1>");
    });
    await new Promise<void>((resolve, reject) => {
      hubLocalServer.once("error", reject);
      hubLocalServer.listen(0, "127.0.0.1", () => resolve());
    });
    const hubPort = (hubLocalServer.address() as AddressInfo).port;

    let remoteForwardedHits = 0;
    const remoteTargetServer = createServer((_req, res) => {
      remoteForwardedHits += 1;
      res
        .writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end(
          "<html><head><title>Remote Peer App</title></head><body><h1>From Peer</h1></body></html>",
        );
    });
    await new Promise<void>((resolve, reject) => {
      remoteTargetServer.once("error", reject);
      remoteTargetServer.listen(0, "127.0.0.1", () => resolve());
    });
    const forwardedPort = (remoteTargetServer.address() as AddressInfo).port;

    try {
      let forwardShouldFail = false;
      const peers = new Map<string, PeerPortForwardEndpoint>([
        [
          "remote-peer:offline-1",
          {
            hostId: "remote-peer:offline-1",
            state: "disconnected",
            manifest: { capabilities: { portForward: 1 } },
          } as unknown as PeerPortForwardEndpoint,
        ],
        [
          "remote-peer:online-1",
          {
            hostId: "remote-peer:online-1",
            state: "connected",
            manifest: { capabilities: { portForward: 1 } },
          } as unknown as PeerPortForwardEndpoint,
        ],
      ]);

      const mockForwardClient = {
        ensureForward: async (): Promise<ForwardBindingResult> => {
          if (forwardShouldFail) throw new Error("tunnel closed");
          return { localPort: forwardedPort, remotePort: hubPort, remapped: true };
        },
      } as unknown as PeerPortForwardClient;

      const remoteController = new SidebarBrowserCollabController({
        browser,
        getPeerClient: (hostId) => peers.get(hostId),
        forwardClient: mockForwardClient,
      });

      // Case 1: Peer offline -> PEER_OFFLINE, 0 hits to Hub localhost.
      const offlineRes = await remoteController.execute({
        callerThreadId: "thread-r5",
        originHostId: "remote-peer:offline-1",
        command: "open",
        params: { url: `http://localhost:${hubPort}/app`, newTab: true },
      });
      assert.equal(offlineRes.ok, false);
      assert.equal(offlineRes.error.code, "PEER_OFFLINE");
      assert.equal(hubLocalHits, 0);

      // Case 2: Forward error -> FORWARD_FAILED, 0 hits to Hub localhost.
      forwardShouldFail = true;
      const failRes = await remoteController.execute({
        callerThreadId: "thread-r5",
        originHostId: "remote-peer:online-1",
        command: "open",
        params: { url: `http://127.0.0.1:${hubPort}/app`, newTab: true },
      });
      assert.equal(failRes.ok, false);
      assert.equal(failRes.error.code, "FORWARD_FAILED");
      assert.equal(hubLocalHits, 0);

      // Case 2b: Credentialed or special loopback variants must be rejected without touching Hub.
      const bypassAttempts: Array<{ url: string; expectedCode: string }> = [
        { url: `http://u:p@localhost:${hubPort}/app`, expectedCode: "INVALID_ARGUMENT" },
        { url: `http://sub.localhost:${hubPort}/app`, expectedCode: "FORWARD_FAILED" },
        { url: `http://127.0.0.2:${hubPort}/app`, expectedCode: "FORWARD_FAILED" },
        { url: `http://0.0.0.0:${hubPort}/app`, expectedCode: "FORWARD_FAILED" },
        { url: `http://[::1]:${hubPort}/app`, expectedCode: "FORWARD_FAILED" },
      ];
      for (const attempt of bypassAttempts) {
        const res = await remoteController.execute({
          callerThreadId: "thread-r5",
          originHostId: "remote-peer:online-1",
          command: "open",
          params: { url: attempt.url, newTab: true },
        });
        assert.equal(res.ok, false, `Expected rejection for ${attempt.url}`);
        assert.equal(res.error.code, attempt.expectedCode, `Unexpected code for ${attempt.url}`);
      }
      assert.equal(hubLocalHits, 0);

      // Case 3: Forward succeeds -> routes to forwarded port, restores displayUrl, Hub stays at 0 hits.
      forwardShouldFail = false;
      const okRes = await remoteController.execute({
        callerThreadId: "thread-r5",
        originHostId: "remote-peer:online-1",
        command: "open",
        params: { url: `http://localhost:${hubPort}/app`, newTab: true },
      });
      assert.equal(okRes.ok, true);
      const val = asRecord(okRes.value);
      assert.equal(val.forwardScope, "remote");
      assert.equal(val.url, `http://localhost:${hubPort}/app`);
      assert.ok(String(val.actualUrl).includes(`127.0.0.1:${forwardedPort}`));
      assert.equal(val.title, "Remote Peer App");
      assert.ok(remoteForwardedHits >= 1);
      assert.equal(hubLocalHits, 0);

      // Remote screenshot includes inlineFile base64 payload.
      const shotRes = await remoteController.execute({
        callerThreadId: "thread-r5",
        originHostId: "remote-peer:online-1",
        command: "screenshot",
        params: { tabKey: String(val.tabKey) },
      });
      assert.equal(shotRes.ok, true);
      assert.ok(shotRes.inlineFile);
      assert.equal(shotRes.inlineFile.encoding, "base64");
      assert.ok(shotRes.inlineFile.content.length > 100);

      await remoteController.execute({
        callerThreadId: "thread-r5",
        command: "close",
        params: { tabKey: String(val.tabKey) },
      });
    } finally {
      await new Promise<void>((r) => {
        hubLocalServer.closeAllConnections();
        hubLocalServer.close(() => r());
      });
      await new Promise<void>((r) => {
        remoteTargetServer.closeAllConnections();
        remoteTargetServer.close(() => r());
      });
    }
  });

  it("extras: modalScoped, hidden checkbox/label tolerance, --device phone stable screenshot, --since-open logs, and run-code sandbox", async () => {
    const opened = await controller.execute({
      callerThreadId: "thread-extras",
      agentLabel: "QA",
      command: "open",
      params: {
        url: `${fixture.baseUrl}/extras`,
        newTab: true,
        device: "phone",
      },
    });
    assert.equal(opened.ok, true);
    const openVal = asRecord(opened.value);
    const tabKey = String(openVal.tabKey);
    assert.equal(openVal.device, "phone");
    assert.deepEqual(openVal.viewport, { width: 390, height: 844 });

    // Verify phone preset keeps 390x844 CSS layout, touch support, and accurate click hit-testing.
    const phoneCheck = await controller.execute({
      callerThreadId: "thread-extras",
      command: "run-code",
      params: {
        tabKey,
        code: "return await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight, touch: navigator.maxTouchPoints, ua: navigator.userAgent }));",
      },
    });
    assert.equal(phoneCheck.ok, true);
    const phoneMetrics = asRecord(asRecord(phoneCheck.value).result);
    assert.equal(phoneMetrics.w, 390);
    assert.equal(phoneMetrics.h, 844);
    assert.ok(Number(phoneMetrics.touch) > 0);
    assert.match(String(phoneMetrics.ua), /iPhone/u);

    // Modal-scoped default snapshot focuses on Cookie Consent dialog and hides Background Action.
    const modalSnap = await controller.execute({
      callerThreadId: "thread-extras",
      command: "snapshot",
      params: { tabKey },
    });
    assert.equal(modalSnap.ok, true);
    const modalVal = asRecord(modalSnap.value);
    const modalText = String(asRecord(modalVal.snapshot).text);
    assert.equal(modalVal.modalScoped, true);
    assert.ok(modalText.startsWith("[modal-scoped: use --full for background]"));
    assert.ok(modalText.includes("Accept All"));
    assert.ok(!modalText.includes("Background Action"));

    // `--full` reveals background controls.
    const fullSnap = await controller.execute({
      callerThreadId: "thread-extras",
      command: "snapshot",
      params: { tabKey, full: true },
    });
    assert.equal(fullSnap.ok, true);
    assert.equal(asRecord(fullSnap.value).modalScoped, false);
    assert.ok(
      String(asRecord(asRecord(fullSnap.value).snapshot).text).includes("Background Action"),
    );

    // Dismiss modal first, then exercise hidden checkbox with visible label + orphan hidden checkbox.
    const acceptRef = extractRef(modalText, /Accept All/u);
    const dismissRes = await controller.execute({
      callerThreadId: "thread-extras",
      command: "run",
      params: { tabKey, steps: [{ action: "click", ref: acceptRef }] },
    });
    assert.equal(dismissRes.ok, true);

    const hiddenCheckRes = await controller.execute({
      callerThreadId: "thread-extras",
      command: "run",
      params: { tabKey, steps: [{ action: "click", selector: "#agree-cb" }] },
    });
    assert.equal(hiddenCheckRes.ok, true);
    const isChecked = await browser
      .getTab(tabKey)!
      .currentPage!.evaluate(
        () => (document.getElementById("agree-cb") as HTMLInputElement).checked,
      );
    assert.equal(isChecked, true);

    // Orphan hidden checkbox without label fails fast instead of waiting 10s.
    const orphanStart = Date.now();
    const orphanRes = await controller.execute({
      callerThreadId: "thread-extras",
      command: "run",
      params: { tabKey, steps: [{ action: "click", selector: "#orphan-cb" }], timeoutMs: 8_000 },
    });
    assert.equal(orphanRes.ok, false);
    assert.equal(orphanRes.error.code, "ACTION_FAILED");
    assert.ok(Date.now() - orphanStart < 3_000, "Hidden checkbox without label must fail fast");

    // Phone screenshot after rAF stabilization produces a real non-empty PNG.
    const shotRes = await controller.execute({
      callerThreadId: "thread-extras",
      command: "screenshot",
      params: { tabKey },
    });
    assert.equal(shotRes.ok, true);
    const shotVal = asRecord(shotRes.value);
    const pngBytes = await readFile(String(shotVal.file));
    assert.equal(pngBytes[0], 0x89);
    assert.equal(pngBytes[1], 0x50);
    assert.ok(pngBytes.byteLength > 1_000);
    assert.ok(Number(shotVal.width) >= 390);

    // `run-code` executes Playwright page operations and blocks `page.context()`.
    const codeOk = await controller.execute({
      callerThreadId: "thread-extras",
      command: "run-code",
      params: {
        tabKey,
        code: "async (page) => ({ title: await page.title(), w: await page.evaluate(() => innerWidth) })",
      },
    });
    assert.equal(codeOk.ok, true);
    assert.equal(asRecord(asRecord(codeOk.value).result).title, "Extras Page");
    assert.equal(asRecord(asRecord(codeOk.value).result).w, 390);

    const codeBlocked = await controller.execute({
      callerThreadId: "thread-extras",
      command: "run-code",
      params: { tabKey, code: "return page.context().pages().length;" },
    });
    assert.equal(codeBlocked.ok, false);
    assert.equal(codeBlocked.error.code, "ACTION_FAILED");

    // Navigate to `/page-error` and verify `--since-open` filters out `/extras` warnings and captures `pageerror`.
    const nav2 = await controller.execute({
      callerThreadId: "thread-extras",
      command: "open",
      params: { tabKey, url: `${fixture.baseUrl}/page-error`, settleMs: 300 },
    });
    assert.equal(nav2.ok, true);
    await new Promise((r) => setTimeout(r, 100));

    const consoleSinceOpen = await controller.execute({
      callerThreadId: "thread-extras",
      command: "console",
      params: { tabKey },
    });
    assert.equal(consoleSinceOpen.ok, true);
    const sinceOpenItems = asRecord(consoleSinceOpen.value).items as Array<Record<string, unknown>>;
    assert.ok(
      sinceOpenItems.some(
        (i) => i.source === "pageerror" && String(i.text).includes("uncaught-boom"),
      ),
    );
    assert.ok(
      sinceOpenItems.some(
        (i) => i.level === "error" && String(i.text).includes("second-open-console-error"),
      ),
    );
    assert.ok(!sinceOpenItems.some((i) => String(i.text).includes("first-open-warning")));

    const consoleAll = await controller.execute({
      callerThreadId: "thread-extras",
      command: "console",
      params: { tabKey, sinceOpen: false },
    });
    assert.equal(consoleAll.ok, true);
    const allItems = asRecord(consoleAll.value).items as Array<Record<string, unknown>>;
    assert.ok(allItems.some((i) => String(i.text).includes("first-open-warning")));

    await browser.getTab(tabKey)?.diagnostics?.flush();
    const logStat = await stat(String(asRecord(consoleSinceOpen.value).logFile));
    assert.ok(logStat.size > 0);

    await controller.execute({
      callerThreadId: "thread-extras",
      command: "close",
      params: { tabKey },
    });
  });

  it("bridge: enforces 0600 descriptor, Bearer token, rejects Origin header, and aborts on client disconnect", async () => {
    const bridgeDir = await mkdtemp(join(tmpdir(), "codexhost-sb-bridge-"));
    let abortObserved = false;
    let commandStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      commandStarted = resolve;
    });

    const mockController = {
      execute: async (
        req: { command: string },
        signal?: AbortSignal,
      ): Promise<SidebarBrowserBridgeResponse> => {
        if (req.command === "tabs") {
          return { ok: true, value: { tabs: [] } };
        }
        commandStarted();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 10_000);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              abortObserved = true;
              resolve();
            },
            { once: true },
          );
        });
        return { ok: false, error: { code: "ACTION_FAILED", message: "aborted" } };
      },
    } as unknown as SidebarBrowserCollabController;

    const bridge = await startSidebarBrowserBridge({
      controller: mockController,
      dataDirectory: bridgeDir,
    });

    try {
      const descStat = await stat(bridge.descriptorPath);
      assert.equal(descStat.mode & 0o777, 0o600);

      // Missing auth -> 401
      const noAuth = await fetch(`${bridge.descriptor.endpoint}${SIDEBAR_BROWSER_BRIDGE_ROUTE}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ callerThreadId: "t1", command: "tabs" }),
      });
      assert.equal(noAuth.status, 401);

      // Valid Bearer token + Origin header -> 401 (CSRF guard)
      const withOrigin = await fetch(
        `${bridge.descriptor.endpoint}${SIDEBAR_BROWSER_BRIDGE_ROUTE}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${bridge.descriptor.token}`,
            origin: "https://evil.example",
          },
          body: JSON.stringify({ callerThreadId: "t1", command: "tabs" }),
        },
      );
      assert.equal(withOrigin.status, 401);

      // Valid Bearer token without Origin -> 200
      const valid = await fetch(`${bridge.descriptor.endpoint}${SIDEBAR_BROWSER_BRIDGE_ROUTE}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bridge.descriptor.token}`,
        },
        body: JSON.stringify({ callerThreadId: "t1", command: "tabs" }),
      });
      assert.equal(valid.status, 200);
      const validJson = (await valid.json()) as SidebarBrowserBridgeResponse;
      assert.equal(validJson.ok, true);

      // Client disconnect triggers AbortSignal propagation.
      const url = new URL(`${bridge.descriptor.endpoint}${SIDEBAR_BROWSER_BRIDGE_ROUTE}`);
      const req = httpRequest({
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bridge.descriptor.token}`,
        },
      });
      req.on("error", () => undefined);
      req.end(JSON.stringify({ callerThreadId: "t1", command: "status" }));
      await startedPromise;
      req.destroy();

      await waitForCondition(() => abortObserved, 3_000);
      assert.equal(abortObserved, true);
    } finally {
      await bridge.close();
      await assert.rejects(() => stat(bridge.descriptorPath));
      await rm(bridgeDir, { recursive: true, force: true });
    }
  });

  it("security & isolation: run-code vm blocks host globals/escapes, enforces takeover 0-clicks, rejects client:, and tabKey '..' stays in artifactsRoot", async () => {
    // 1. Artifact directory containment for traversal tabKeys.
    const artifactsRoot = join(rootDir, "artifacts-boundary");
    const resolvedRoot = resolve(artifactsRoot);
    const requiredPrefix = `${resolvedRoot}${sep}`;
    for (const trickyKey of ["..", ".", "../escape", "a..b", "collab:ok"]) {
      const seg = sanitizeTabArtifactSegment(trickyKey);
      assert.notEqual(seg, ".");
      assert.notEqual(seg, "..");
      assert.ok(!seg.includes(".."), `Segment must not contain '..': ${seg}`);
      const resolvedDir = resolveTabArtifactsDirectory(artifactsRoot, trickyKey);
      assert.ok(
        resolvedDir.startsWith(requiredPrefix),
        `Expected ${resolvedDir} to stay inside ${requiredPrefix}`,
      );
    }
    const dotDotTab = browser.createOrGetTab("..", { collabTab: false, createdByAgent: true });
    assert.ok(dotDotTab);
    assert.ok(
      resolve(dotDotTab.artifactsDirectory).startsWith(
        `${resolve(join(rootDir, "artifacts"))}${sep}`,
      ),
    );
    await browser.closeTab("..");

    // 2. Open takeover fixture for VM sandbox + takeover zero-extra-click tests.
    const opened = await controller.execute({
      callerThreadId: "thread-sandbox",
      agentLabel: "SandboxAgent",
      command: "open",
      params: { url: `${fixture.baseUrl}/takeover`, newTab: true },
    });
    assert.equal(opened.ok, true);
    const tabKey = String(asRecord(opened.value).tabKey);
    const tab = browser.getTab(tabKey)!;

    // Unmanaged `client:` callerThreadId must be rejected for run-code.
    const clientRejected = await controller.execute({
      callerThreadId: "client:external-1",
      command: "run-code",
      params: { tabKey, code: "return await page.title();" },
    });
    assert.equal(clientRejected.ok, false);
    assert.equal(clientRejected.error.code, "ACTION_FAILED");

    // Host globals & prototype/constructor escape vectors must all fail inside node:vm.
    const blockedPayloads = [
      "return typeof process !== 'undefined' ? process.pid : (function(){ throw new Error('no-process'); })();",
      "return require('node:fs');",
      "return Buffer.from('x').toString();",
      "return globalThis.process.env;",
      "return ({}).constructor.constructor('return process')();",
      "return page.constructor.constructor('return process')();",
      "return page.click.constructor('return process')();",
      "return page.locator('#submit-btn').page().context();",
      "return page.mainFrame().page().context();",
    ];
    for (const payload of blockedPayloads) {
      const res = await controller.execute({
        callerThreadId: "thread-sandbox",
        command: "run-code",
        params: { tabKey, code: payload },
      });
      assert.equal(res.ok, false, `Expected sandbox to block payload: ${payload}`);
      assert.equal(res.error.code, "ACTION_FAILED");
    }

    // run-code takeover: script catches first error and attempts a second click -> strictly 0 clicks!
    const pendingCode = controller.execute({
      callerThreadId: "thread-sandbox",
      agentLabel: "SandboxAgent",
      command: "run-code",
      params: {
        tabKey,
        timeoutMs: 8_000,
        code: `
          try {
            await page.locator('#submit-btn').click({ timeout: 6000 });
          } catch {
            // Even if script swallows abort error and tries another side effect, proxy must block it.
            await page.locator('#step2-btn').click();
          }
        `,
      },
    });
    await waitForCondition(() => tab.controlMode === "agent_driving");
    tab.takeover("manual_button");

    const codeTakeoverRes = await pendingCode;
    assert.equal(codeTakeoverRes.ok, false);
    assert.equal(codeTakeoverRes.error.code, "USER_TOOK_OVER");

    await tab.currentPage!.evaluate(() => {
      (document.getElementById("submit-btn") as HTMLButtonElement).disabled = false;
    });
    await new Promise((r) => setTimeout(r, 400));
    const counts = await tab.currentPage!.evaluate(() => ({
      submit: (window as unknown as { __submitCount: number }).__submitCount,
      step2: (window as unknown as { __step2Count: number }).__step2Count,
    }));
    assert.equal(counts.submit, 0);
    assert.equal(counts.step2, 0);

    // Allowlist + VM-realm error isolation + timeout revocation (no post-timeout zombie side effects).
    tab.handback();
    const allowlistRes = await controller.execute({
      callerThreadId: "thread-sandbox",
      command: "run-code",
      params: {
        tabKey,
        code: `
          let errorEscapeBlocked = false;
          try {
            await page.locator('#nonexistent-xyz').click({ timeout: 50 });
          } catch (err) {
            try {
              err.constructor.constructor('return process')();
            } catch {
              errorEscapeBlocked = true;
            }
          }
          return {
            hasEvaluateHandle: typeof page.evaluateHandle,
            hasRoute: typeof page.route,
            hasWaitForResponse: typeof page.waitForResponse,
            hasContext: typeof page.context,
            errorEscapeBlocked,
          };
        `,
      },
    });
    assert.equal(allowlistRes.ok, true);
    const allowlistVal = asRecord(asRecord(allowlistRes.value).result);
    assert.equal(allowlistVal.hasEvaluateHandle, "undefined");
    assert.equal(allowlistVal.hasRoute, "undefined");
    assert.equal(allowlistVal.hasWaitForResponse, "undefined");
    assert.equal(allowlistVal.hasContext, "undefined");
    assert.equal(allowlistVal.errorEscapeBlocked, true);

    const timedOutCode = await controller.execute({
      callerThreadId: "thread-sandbox",
      command: "run-code",
      params: {
        tabKey,
        timeoutMs: 120,
        code: `
          try {
            await page.waitForTimeout(2000);
          } catch {
            // After timeout revokes execution, any follow-up mutation must be blocked.
            await page.locator('#step2-btn').click();
          }
        `,
      },
    });
    assert.equal(timedOutCode.ok, false);
    await new Promise((r) => setTimeout(r, 250));
    const afterTimeoutStep2 = await tab.currentPage!.evaluate(
      () => (window as unknown as { __step2Count: number }).__step2Count,
    );
    assert.equal(afterTimeoutStep2, 0);

    // Handback + verify `run` unlocated `type` aborts mid-string without sending Enter on takeover.
    tab.handback();
    await tab.currentPage!.evaluate(() => {
      const input = document.createElement("input");
      input.id = "type-target";
      document.body.appendChild(input);
      input.focus();
      (window as unknown as { __enterPressed: number }).__enterPressed = 0;
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter")
          (window as unknown as { __enterPressed: number }).__enterPressed += 1;
      });
    });

    const pendingType = controller.execute({
      callerThreadId: "thread-sandbox",
      agentLabel: "SandboxAgent",
      command: "run",
      params: {
        tabKey,
        steps: [{ action: "type", text: "abcdefghijklmnop", delayMs: 80, submit: true }],
      },
    });
    await waitForCondition(() => tab.controlMode === "agent_driving");
    await new Promise((r) => setTimeout(r, 120));
    tab.takeover("keyboard_input");

    const typeRes = await pendingType;
    assert.equal(typeRes.ok, false);
    assert.equal(typeRes.error.code, "USER_TOOK_OVER");
    await new Promise((r) => setTimeout(r, 300));
    const typeOutcome = await tab.currentPage!.evaluate(() => ({
      value: (document.getElementById("type-target") as HTMLInputElement).value,
      enterPressed: (window as unknown as { __enterPressed: number }).__enterPressed,
    }));
    assert.ok(
      typeOutcome.value.length < "abcdefghijklmnop".length,
      `Expected typing to stop early on takeover, got "${typeOutcome.value}"`,
    );
    assert.equal(typeOutcome.enterPressed, 0);

    await controller.execute({
      callerThreadId: "thread-sandbox",
      command: "close",
      params: { tabKey },
    });
  });

  it("check: tolerates TodoMVC-style hidden and occluded native checkboxes with and without force", async () => {
    const opened = await controller.execute({
      callerThreadId: "thread-check-toggle",
      agentLabel: "QA",
      command: "open",
      params: { url: `${fixture.baseUrl}/todomvc-toggle`, newTab: true },
    });
    assert.equal(opened.ok, true);
    const tabKey = String(asRecord(opened.value).tabKey);
    const page = browser.getTab(tabKey)!.currentPage!;

    // Standard `run check` without `force` succeeds in one step on opacity:0 TodoMVC `.toggle` (no label[for]).
    const check1 = await controller.execute({
      callerThreadId: "thread-check-toggle",
      command: "run",
      params: {
        tabKey,
        steps: [{ action: "check", selector: "#todo-1" }],
      },
    });
    assert.equal(check1.ok, true);
    assert.equal(
      await page.evaluate(() => (document.getElementById("todo-1") as HTMLInputElement).checked),
      true,
    );

    // Unchecking the same hidden toggle also succeeds in one step.
    const uncheck1 = await controller.execute({
      callerThreadId: "thread-check-toggle",
      command: "run",
      params: {
        tabKey,
        steps: [{ action: "check", selector: "#todo-1", checked: false }],
      },
    });
    assert.equal(uncheck1.ok, true);
    assert.equal(
      await page.evaluate(() => (document.getElementById("todo-1") as HTMLInputElement).checked),
      false,
    );

    // Occluded native checkbox succeeds both without force (auto-tolerance) and with explicit force: true.
    const check2Auto = await controller.execute({
      callerThreadId: "thread-check-toggle",
      command: "run",
      params: {
        tabKey,
        steps: [{ action: "check", selector: "#todo-2" }],
      },
    });
    assert.equal(check2Auto.ok, true);
    assert.equal(
      await page.evaluate(() => (document.getElementById("todo-2") as HTMLInputElement).checked),
      true,
    );

    const uncheck2Force = await controller.execute({
      callerThreadId: "thread-check-toggle",
      command: "run",
      params: {
        tabKey,
        steps: [{ action: "check", selector: "#todo-2", checked: false, force: true }],
      },
    });
    assert.equal(uncheck2Force.ok, true);
    assert.equal(
      await page.evaluate(() => (document.getElementById("todo-2") as HTMLInputElement).checked),
      false,
    );

    await controller.execute({
      callerThreadId: "thread-check-toggle",
      command: "close",
      params: { tabKey },
    });
  });

  it("dialog: controls alert/confirm/prompt without hanging, keeps snapshot/screenshot/status deadlock-free, and cleans up on takeover and close", async () => {
    const opened = await controller.execute({
      callerThreadId: "thread-dialog",
      agentLabel: "DialogAgent",
      command: "open",
      params: { url: `${fixture.baseUrl}/dialogs`, newTab: true },
    });
    assert.equal(opened.ok, true);
    const tabKey = String(asRecord(opened.value).tabKey);
    const tab = browser.getTab(tabKey)!;
    const page = tab.currentPage!;

    // 1. Triggering `alert` via click returns promptly with pendingDialog instead of hanging 30s.
    const alertClickStart = Date.now();
    const alertClick = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "run",
      params: {
        tabKey,
        timeoutMs: 15_000,
        steps: [{ action: "click", selector: "#alert-btn" }],
      },
    });
    assert.equal(alertClick.ok, true);
    assert.ok(Date.now() - alertClickStart < 4_000, "Dialog-triggering click must not hang");
    const alertVal = asRecord(alertClick.value);
    const alertPending = asRecord(alertVal.pendingDialog);
    assert.equal(alertPending.type, "alert");
    assert.equal(alertPending.message, "Hello alert");
    assert.equal(alertPending.defaultValue, "");

    // 2. While alert is open, status / snapshot / screenshot must return promptly without deadlocking.
    const deadlockCheckStart = Date.now();
    const statusDuringDialog = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "status",
      params: { tabKey },
    });
    assert.equal(statusDuringDialog.ok, true);
    assert.equal(asRecord(asRecord(statusDuringDialog.value).pendingDialog).type, "alert");

    const snapDuringDialog = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "snapshot",
      params: { tabKey },
    });
    assert.equal(snapDuringDialog.ok, true);
    assert.equal(asRecord(asRecord(snapDuringDialog.value).pendingDialog).type, "alert");
    assert.ok(
      String(asRecord(asRecord(snapDuringDialog.value).snapshot).text).includes("Hello alert"),
    );

    const shotDuringDialog = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "screenshot",
      params: { tabKey },
    });
    assert.equal(shotDuringDialog.ok, true);
    assert.equal(asRecord(shotDuringDialog.value).blockedByDialog, true);
    assert.equal(asRecord(asRecord(shotDuringDialog.value).pendingDialog).type, "alert");
    assert.ok(
      Date.now() - deadlockCheckStart < 3_000,
      "status/snapshot/screenshot must stay deadlock-free while a native dialog is open",
    );

    // Non-dialog `run` while a dialog is pending fails fast instead of timing out.
    const blockedRun = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "run",
      params: { tabKey, steps: [{ action: "click", selector: "#confirm-btn" }] },
    });
    assert.equal(blockedRun.ok, false);
    assert.equal(blockedRun.error.code, "ACTION_FAILED");

    // 3. Accept the alert via first-class `dialog` command and verify page resumes.
    const acceptAlert = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "dialog",
      params: { tabKey, action: "accept" },
    });
    assert.equal(acceptAlert.ok, true);
    assert.equal(asRecord(asRecord(acceptAlert.value).handledDialog).type, "alert");
    assert.equal(asRecord(acceptAlert.value).pendingDialog, undefined);
    assert.equal(await page.locator("#result").textContent(), "alert:done");

    // 4. Confirm: test both accept and dismiss.
    const clickConfirm1 = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "run",
      params: { tabKey, steps: [{ action: "click", selector: "#confirm-btn" }] },
    });
    assert.equal(clickConfirm1.ok, true);
    assert.equal(asRecord(asRecord(clickConfirm1.value).pendingDialog).type, "confirm");

    const acceptConfirm = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "dialog",
      params: { tabKey, action: "accept" },
    });
    assert.equal(acceptConfirm.ok, true);
    assert.equal(await page.locator("#result").textContent(), "confirm:accepted");

    const dismissConfirm = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "run",
      params: {
        tabKey,
        steps: [
          { action: "click", selector: "#confirm-btn" },
          { action: "dialog", decision: "dismiss" },
        ],
      },
    });
    assert.equal(dismissConfirm.ok, true);
    assert.equal(asRecord(dismissConfirm.value).completedSteps, 2);
    assert.equal(await page.locator("#result").textContent(), "confirm:dismissed");

    // 5. Prompt: verify non-null entered text via both inline `run` dialog step and `dialog` command.
    const promptBatch = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "run",
      params: {
        tabKey,
        steps: [
          { action: "click", selector: "#prompt-btn" },
          { action: "dialog", decision: "accept", promptText: "token-inline-7" },
        ],
      },
    });
    assert.equal(promptBatch.ok, true);
    assert.equal(await page.locator("#result").textContent(), "prompt:token-inline-7");

    const promptClick = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "run",
      params: { tabKey, steps: [{ action: "click", selector: "#prompt-btn" }] },
    });
    assert.equal(promptClick.ok, true);
    const promptPending = asRecord(asRecord(promptClick.value).pendingDialog);
    assert.equal(promptPending.type, "prompt");
    assert.equal(promptPending.defaultValue, "default-token");

    const promptAccept = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "dialog",
      params: { tabKey, action: "accept", promptText: "token-cmd-99" },
    });
    assert.equal(promptAccept.ok, true);
    assert.equal(await page.locator("#result").textContent(), "prompt:token-cmd-99");

    // 6. Chained confirm -> alert: accepting confirm surfaces the follow-up alert without hanging.
    const chainedClick = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "run",
      params: { tabKey, steps: [{ action: "click", selector: "#chained-btn" }] },
    });
    assert.equal(chainedClick.ok, true);
    assert.equal(asRecord(asRecord(chainedClick.value).pendingDialog).type, "confirm");

    const acceptFirst = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "dialog",
      params: { tabKey, action: "accept" },
    });
    assert.equal(acceptFirst.ok, true);
    assert.equal(asRecord(asRecord(acceptFirst.value).pendingDialog).type, "alert");
    assert.equal(asRecord(asRecord(acceptFirst.value).pendingDialog).message, "Second alert!");

    const acceptSecond = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "dialog",
      params: { tabKey, action: "accept" },
    });
    assert.equal(acceptSecond.ok, true);
    assert.equal(await page.locator("#result").textContent(), "chained:done");

    // 7. Human takeover safely clears/dismisses any residual pending dialog so page unblocks.
    const alertForTakeover = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "run",
      params: { tabKey, steps: [{ action: "click", selector: "#alert-btn" }] },
    });
    assert.equal(alertForTakeover.ok, true);
    assert.ok(tab.pendingDialog !== undefined);

    tab.takeover("manual_button");
    assert.equal(tab.pendingDialog, undefined);
    tab.handback();

    const snapAfterTakeover = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "snapshot",
      params: { tabKey },
    });
    assert.equal(snapAfterTakeover.ok, true);
    assert.equal(asRecord(snapAfterTakeover.value).pendingDialog, undefined);

    // 8. Navigating directly via `browser open` while an alert/confirm dialog is pending clears
    //    the pending dialog safely without hanging or leaving stale dialog state.
    const alertForOpen = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "run",
      params: { tabKey, steps: [{ action: "click", selector: "#alert-btn" }] },
    });
    assert.equal(alertForOpen.ok, true);
    assert.equal(asRecord(asRecord(alertForOpen.value).pendingDialog).type, "alert");
    assert.ok(tab.pendingDialog !== undefined);

    const openOverAlertStart = Date.now();
    const openOverAlert = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "open",
      params: { tabKey, url: `${fixture.baseUrl}/same-page` },
    });
    assert.equal(openOverAlert.ok, true);
    assert.ok(
      Date.now() - openOverAlertStart < 5_000,
      "open over pending alert must complete promptly without hanging",
    );
    assert.equal(asRecord(openOverAlert.value).pendingDialog, undefined);
    assert.equal(tab.pendingDialog, undefined);

    const snapAfterOpen = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "snapshot",
      params: { tabKey },
    });
    assert.equal(snapAfterOpen.ok, true);
    assert.equal(asRecord(snapAfterOpen.value).pendingDialog, undefined);
    const hitRef = extractRef(
      String(asRecord(asRecord(snapAfterOpen.value).snapshot).text),
      /Hit Me/u,
    );
    const clickAfterOpen = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "run",
      params: { tabKey, steps: [{ action: "click", ref: hitRef }] },
    });
    assert.equal(clickAfterOpen.ok, true);
    assert.equal(
      await page.evaluate(() => (window as unknown as { __clicks: number }).__clicks),
      1,
    );

    // Repeat with a pending `confirm` dialog and explicit viewport switch on `open`.
    const backToDialogs = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "open",
      params: { tabKey, url: `${fixture.baseUrl}/dialogs` },
    });
    assert.equal(backToDialogs.ok, true);

    const confirmForOpen = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "run",
      params: { tabKey, steps: [{ action: "click", selector: "#confirm-btn" }] },
    });
    assert.equal(confirmForOpen.ok, true);
    assert.equal(asRecord(asRecord(confirmForOpen.value).pendingDialog).type, "confirm");

    const openOverConfirmStart = Date.now();
    const openOverConfirm = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "open",
      params: {
        tabKey,
        url: `${fixture.baseUrl}/same-page`,
        viewport: { width: 1024, height: 768 },
      },
    });
    assert.equal(openOverConfirm.ok, true);
    assert.ok(
      Date.now() - openOverConfirmStart < 5_000,
      "open over pending confirm must complete promptly without hanging",
    );
    assert.equal(asRecord(openOverConfirm.value).pendingDialog, undefined);
    assert.equal(tab.pendingDialog, undefined);

    const snapAfterConfirmOpen = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "snapshot",
      params: { tabKey },
    });
    assert.equal(snapAfterConfirmOpen.ok, true);
    assert.equal(asRecord(snapAfterConfirmOpen.value).pendingDialog, undefined);

    // 9. Closing a tab while a native dialog is pending cleans up promptly without hanging.
    const backAgain = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "open",
      params: { tabKey, url: `${fixture.baseUrl}/dialogs` },
    });
    assert.equal(backAgain.ok, true);
    const alertForClose = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "run",
      params: { tabKey, steps: [{ action: "click", selector: "#alert-btn" }] },
    });
    assert.equal(alertForClose.ok, true);
    assert.ok(tab.pendingDialog !== undefined);

    const closeStart = Date.now();
    const closed = await controller.execute({
      callerThreadId: "thread-dialog",
      command: "close",
      params: { tabKey },
    });
    assert.equal(closed.ok, true);
    assert.ok(Date.now() - closeStart < 4_000, "Closing a tab with pending dialog must not hang");
  });

  it("drag: executes native run drag step with virtual cursor rects and allows sandboxed locator.dragTo", async () => {
    const opened = await controller.execute({
      callerThreadId: "thread-drag",
      agentLabel: "DragAgent",
      command: "open",
      params: { url: `${fixture.baseUrl}/drag-drop`, newTab: true },
    });
    assert.equal(opened.ok, true);
    const tabKey = String(asRecord(opened.value).tabKey);
    const page = browser.getTab(tabKey)!.currentPage!;

    const snap = await controller.execute({
      callerThreadId: "thread-drag",
      command: "snapshot",
      params: { tabKey },
    });
    assert.equal(snap.ok, true);
    const snapText = String(asRecord(asRecord(snap.value).snapshot).text);
    const cardAlphaRef = extractRef(snapText, /Card Alpha/u);

    // Attach a WS viewer to observe start & end virtual cursor targetRect updates during drag.
    const controlStates: SidebarBrowserControlState[] = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${wsPort}${SIDEBAR_BROWSER_PATH}?${SIDEBAR_BROWSER_TAB_PARAM}=${encodeURIComponent(tabKey)}`,
      { origin: `http://127.0.0.1:${wsPort}` },
    );
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      const msg = JSON.parse(String(data)) as SidebarBrowserServerMessage;
      if (msg.type === "control-state") controlStates.push(msg);
    });

    try {
      await waitForCondition(() => controlStates.length >= 1);

      // 1. Native `run` drag step using fromRef + toSelector.
      const dragRes = await controller.execute({
        callerThreadId: "thread-drag",
        agentLabel: "DragAgent",
        command: "run",
        params: {
          tabKey,
          steps: [{ action: "drag", fromRef: cardAlphaRef, toSelector: "#drop-zone" }],
        },
      });
      assert.equal(dragRes.ok, true);
      assert.equal(await page.locator("#drag-log").textContent(), "card-a");
      assert.equal(await page.locator("#drop-zone #card-a").count(), 1);

      const dragRects = controlStates.filter(
        (s): s is Extract<SidebarBrowserControlState, { mode: "agent_driving" }> =>
          s.mode === "agent_driving" && s.actionKind === "drag" && s.targetRect !== undefined,
      );
      assert.ok(
        dragRects.length >= 2,
        `Expected start & end drag targetRects, got ${dragRects.length}`,
      );
      assert.notEqual(dragRects[0]!.targetRect!.x, dragRects.at(-1)!.targetRect!.x);

      // 2. Sandboxed `run-code` locator.dragTo succeeds for same-page locator proxies.
      const codeDragRes = await controller.execute({
        callerThreadId: "thread-drag",
        agentLabel: "DragAgent",
        command: "run-code",
        params: {
          tabKey,
          code: `
            const src = page.locator('#card-b');
            const dst = page.locator('#drop-zone');
            await src.dragTo(dst, { timeout: 5000 });
            return await page.locator('#drag-log').textContent();
          `,
        },
      });
      assert.equal(codeDragRes.ok, true);
      assert.equal(asRecord(codeDragRes.value).result, "card-a,card-b");
      assert.equal(await page.locator("#drop-zone #card-b").count(), 1);

      // 3. Sandboxed `locator.dragTo` rejects forged/non-locator targets cleanly.
      const forgedDrag = await controller.execute({
        callerThreadId: "thread-drag",
        agentLabel: "DragAgent",
        command: "run-code",
        params: {
          tabKey,
          code: `await page.locator('#card-b').dragTo({ click: () => {} });`,
        },
      });
      assert.equal(forgedDrag.ok, false);
      assert.equal(forgedDrag.error.code, "ACTION_FAILED");
    } finally {
      ws.close();
    }

    await controller.execute({
      callerThreadId: "thread-drag",
      command: "close",
      params: { tabKey },
    });
  });

  it("popup & screenshot: adopts target=_blank as a collab tab, reports openedTabs, and captures full uncropped desktop screenshots", async () => {
    // Open desktop page, exercise phone->desktop switch, then click target=_blank.
    const opened = await controller.execute({
      callerThreadId: "thread-popup",
      agentLabel: "PopupAgent",
      command: "open",
      params: { url: `${fixture.baseUrl}/windows`, newTab: true, device: "phone" },
    });
    assert.equal(opened.ok, true);
    const origTabKey = String(asRecord(opened.value).tabKey);

    const backDesktop = await controller.execute({
      callerThreadId: "thread-popup",
      agentLabel: "PopupAgent",
      command: "open",
      params: { tabKey: origTabKey, url: `${fixture.baseUrl}/windows`, device: "desktop" },
    });
    assert.equal(backDesktop.ok, true);

    // Take an initial screenshot before clicking target=_blank (historically triggered CDP metrics wipe).
    const preShot = await controller.execute({
      callerThreadId: "thread-popup",
      command: "screenshot",
      params: { tabKey: origTabKey },
    });
    assert.equal(preShot.ok, true);

    const snapOrig = await controller.execute({
      callerThreadId: "thread-popup",
      command: "snapshot",
      params: { tabKey: origTabKey },
    });
    assert.equal(snapOrig.ok, true);
    const clickRef = extractRef(
      String(asRecord(asRecord(snapOrig.value).snapshot).text),
      /Click Here/u,
    );

    const clickRes = await controller.execute({
      callerThreadId: "thread-popup",
      agentLabel: "PopupAgent",
      command: "run",
      params: {
        tabKey: origTabKey,
        steps: [{ action: "click", ref: clickRef }],
      },
    });
    assert.equal(clickRes.ok, true);
    const clickVal = asRecord(clickRes.value);
    const openedTabs = clickVal.openedTabs as Array<Record<string, unknown>> | undefined;
    assert.ok(
      Array.isArray(openedTabs) && openedTabs.length === 1,
      `Expected 1 openedTab: ${JSON.stringify(clickVal.openedTabs)}`,
    );
    const popupTabKey = String(openedTabs[0]!.tabKey);
    assert.ok(popupTabKey.startsWith("collab:"));
    assert.ok(String(openedTabs[0]!.url).endsWith("/windows/new"));
    assert.equal(openedTabs[0]!.title, "New Window");

    // `tabs` lists both original and adopted popup tabs under the same thread.
    const tabsRes = await controller.execute({
      callerThreadId: "thread-popup",
      command: "tabs",
      params: {},
    });
    assert.equal(tabsRes.ok, true);
    const tabsList = asRecord(tabsRes.value).tabs as Array<Record<string, unknown>>;
    const origEntry = tabsList.find((t) => t.tabKey === origTabKey);
    const popupEntry = tabsList.find((t) => t.tabKey === popupTabKey);
    assert.ok(origEntry && popupEntry);
    assert.equal(popupEntry.boundThreadId, "thread-popup");
    assert.equal(popupEntry.createdByAgent, true);

    // Switch to adopted popup tab via --tab <popupTabKey> and verify content.
    const popupSnap = await controller.execute({
      callerThreadId: "thread-popup",
      command: "snapshot",
      params: { tabKey: popupTabKey, full: true },
    });
    assert.equal(popupSnap.ok, true);
    assert.ok(
      String(asRecord(asRecord(popupSnap.value).snapshot).text).includes("New Window"),
      "Popup snapshot should contain 'New Window'",
    );

    // Close the adopted popup tab cleanly; original tab must remain intact.
    const closePopup = await controller.execute({
      callerThreadId: "thread-popup",
      command: "close",
      params: { tabKey: popupTabKey },
    });
    assert.equal(closePopup.ok, true);
    assert.equal(browser.getTab(popupTabKey), undefined);

    // Original tab snapshot still reads "Opening a new window".
    const origSnapAfter = await controller.execute({
      callerThreadId: "thread-popup",
      command: "snapshot",
      params: { tabKey: origTabKey, full: true },
    });
    assert.equal(origSnapAfter.ok, true);
    assert.ok(
      String(asRecord(asRecord(origSnapAfter.value).snapshot).text).includes(
        "Opening a new window",
      ),
      "Original page snapshot must still contain 'Opening a new window'",
    );

    // Screenshot of original page must be full 2560x1600 with rendered bottom-left green & bottom-right blue bands (no 500x170 top-left crop).
    const postShot = await controller.execute({
      callerThreadId: "thread-popup",
      command: "screenshot",
      params: { tabKey: origTabKey },
    });
    assert.equal(postShot.ok, true);
    const shotVal = asRecord(postShot.value);
    const shotBuf = await readFile(String(shotVal.file));
    const decoded = decodePngPixelSampler(shotBuf);
    assert.equal(decoded.width, 2560);
    assert.equal(decoded.height, 1600);

    const midPixel = decoded.sample(Math.floor(decoded.width / 2), Math.floor(decoded.height / 2));
    const bottomLeftPixel = decoded.sample(200, decoded.height - 150);
    const bottomRightPixel = decoded.sample(decoded.width - 200, decoded.height - 150);
    // Mid-screen is #ff3366, bottom-left band is #00cc66, bottom-right band is #0055ff.
    assert.ok(midPixel[0] > 220 && midPixel[1] < 80, `Expected #ff3366 mid pixel, got ${midPixel}`);
    assert.ok(
      bottomLeftPixel[1] > 170 && bottomLeftPixel[0] < 40,
      `Expected #00cc66 bottom-left pixel (uncropped), got ${bottomLeftPixel}`,
    );
    assert.ok(
      bottomRightPixel[2] > 200 && bottomRightPixel[0] < 40,
      `Expected #0055ff bottom-right pixel (uncropped), got ${bottomRightPixel}`,
    );

    // Tall viewport (>1600px) with an active downscaled screencast viewer must remain 100% full-bleed
    // with zero right/bottom white margin.
    const origTab = browser.getTab(origTabKey)!;
    const tallWs = new WebSocket(
      `ws://127.0.0.1:${wsPort}${SIDEBAR_BROWSER_PATH}?${SIDEBAR_BROWSER_TAB_PARAM}=${encodeURIComponent(origTabKey)}`,
      { origin: `http://127.0.0.1:${wsPort}` },
    );
    await new Promise<void>((resolve, reject) => {
      tallWs.once("open", () => resolve());
      tallWs.once("error", reject);
    });
    try {
      tallWs.send(JSON.stringify({ type: "visible", visible: true, touch: false }));
      tallWs.send(JSON.stringify({ type: "viewport", width: 550, height: 800 }));
      await new Promise((r) => setTimeout(r, 150));
      // Default fixed 1280x800 must stay locked despite narrow viewer resize.
      assert.deepEqual(origTab.currentViewport(), { width: 1280, height: 800 });

      // Explicit tall viewport (1280x1862 via auto) triggers downscaled cast snapshot (< deviceScale).
      await origTab.applyAgentViewport({ viewportMode: "auto" });
      assert.deepEqual(origTab.currentViewport(), { width: 1280, height: 1862 });
      await new Promise((r) => setTimeout(r, 250));

      const tallShot = await controller.execute({
        callerThreadId: "thread-popup",
        command: "screenshot",
        params: { tabKey: origTabKey },
      });
      assert.equal(tallShot.ok, true);
      const tallBuf = await readFile(String(asRecord(tallShot.value).file));
      const tallDecoded = decodePngPixelSampler(tallBuf);
      assert.equal(tallDecoded.width, 2560);
      assert.equal(tallDecoded.height, 3724);
      const tallBottomRight = tallDecoded.sample(tallDecoded.width - 20, tallDecoded.height - 20);
      assert.ok(
        tallBottomRight[2] > 200 && tallBottomRight[0] < 40,
        `Expected full-bleed #0055ff at bottom-right of tall screenshot, got ${tallBottomRight}`,
      );
    } finally {
      tallWs.close();
    }

    await controller.execute({
      callerThreadId: "thread-popup",
      command: "close",
      params: { tabKey: origTabKey },
    });
  });

  it("narrow sidebar stream: keeps snapshot and screencast frames 100% full-bleed at 636px, 390px, and after scroll", async () => {
    const tabKey = "collab:narrow-fullbleed";
    const tab = browser.createOrGetTab(tabKey, {
      collabTab: true,
      createdByAgent: true,
      boundThreadId: "thread-narrow",
      boundAgentLabel: "NarrowAgent",
    });
    assert.ok(tab);

    const receivedFrames: Array<{
      readonly header: ReturnType<typeof decodeSidebarBrowserFrameHeader>;
      readonly image: Buffer;
    }> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${wsPort}${SIDEBAR_BROWSER_PATH}?${SIDEBAR_BROWSER_TAB_PARAM}=${encodeURIComponent(tabKey)}`,
      { origin: `http://127.0.0.1:${wsPort}` },
    );
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (data, isBinary) => {
      if (!isBinary) return;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      const header = decodeSidebarBrowserFrameHeader(Uint8Array.from(buf).buffer);
      receivedFrames.push({ header, image: buf.subarray(SIDEBAR_BROWSER_FRAME_HEADER_BYTES) });
      ws.send(JSON.stringify({ type: "ack", sequence: header.sequence }));
    });

    const assertFullBleedPng = (png: Buffer, label: string) => {
      const decoded = decodePngPixelSampler(png);
      // `/windows` paints #00cc66 at bottom-left and #0055ff at bottom-right; if the frame is
      // shrunk into the top-left corner, those bands move inward and the edges turn white/pink.
      const bl = decoded.sample(20, decoded.height - 20);
      const br = decoded.sample(decoded.width - 20, decoded.height - 20);
      assert.ok(
        bl[1] > 170 && bl[0] < 40,
        `${label}: expected #00cc66 bottom-left band at edge (${decoded.width}x${decoded.height}), got ${bl}`,
      );
      assert.ok(
        br[2] > 200 && br[0] < 40,
        `${label}: expected #0055ff bottom-right band at edge (${decoded.width}x${decoded.height}), got ${br}`,
      );
    };

    try {
      // Attach narrow 636x800 viewer BEFORE page creation/navigation (the exact auto-open race).
      ws.send(JSON.stringify({ type: "viewport", width: 636, height: 800 }));
      ws.send(JSON.stringify({ type: "visible", visible: true, touch: false }));
      await new Promise((r) => setTimeout(r, 80));

      const { page } = await tab.ensurePage();
      await page.goto(`${fixture.baseUrl}/windows`, { waitUntil: "domcontentloaded" });
      await waitForCondition(() =>
        receivedFrames.some(
          (f) => f.header.format === "png" && f.header.width === 1280 && f.header.height === 800,
        ),
      );
      await new Promise((r) => setTimeout(r, 250));
      const desktopFrame = receivedFrames.findLast((f) => f.header.format === "png");
      assert.ok(desktopFrame);
      assertFullBleedPng(desktopFrame.image, "636x800 after goto");

      // Full-mode casts clamp at a 1x logical floor (1280x800), so resize through 960x800 (1.5x ->
      // 1920x1200) before 390x844 (back to 1x) to trigger real cast restarts and verify full-bleed.
      const countBeforeWide = receivedFrames.length;
      ws.send(JSON.stringify({ type: "viewport", width: 960, height: 800 }));
      await waitForCondition(() => receivedFrames.length > countBeforeWide);
      await new Promise((r) => setTimeout(r, 250));
      const wideFrame = receivedFrames.findLast((f) => f.header.format === "png");
      assert.ok(wideFrame);
      assertFullBleedPng(wideFrame.image, "960x800 resize");

      const countBeforeMobile = receivedFrames.length;
      ws.send(JSON.stringify({ type: "viewport", width: 390, height: 844 }));
      await waitForCondition(() => receivedFrames.length > countBeforeMobile);
      await new Promise((r) => setTimeout(r, 250));
      const mobileFrame = receivedFrames.findLast((f) => f.header.format === "png");
      assert.ok(mobileFrame);
      assertFullBleedPng(mobileFrame.image, "390x844 mobile resize");

      // Resize back to 636x800 and trigger a live repaint so a screencast frame is checked directly.
      ws.send(JSON.stringify({ type: "viewport", width: 636, height: 800 }));
      await new Promise((r) => setTimeout(r, 200));
      const countBeforeRepaint = receivedFrames.length;
      await page.evaluate(() => {
        document.body.style.background = "#1d4ed8";
      });
      await waitForCondition(() => receivedFrames.length > countBeforeRepaint);
      const liveScreencastFrame = receivedFrames.findLast((f) => f.header.format === "png");
      assert.ok(liveScreencastFrame);
      assertFullBleedPng(liveScreencastFrame.image, "636x800 live screencast");
    } finally {
      ws.close();
      await browser.closeTab(tabKey);
    }
  });

  it("passkey & select: suppresses platform Passkey probes and supports select value + values in real Chrome", async () => {
    const opened = await controller.execute({
      callerThreadId: "thread-passkey",
      agentLabel: "AuthAgent",
      command: "open",
      params: { url: `${fixture.baseUrl}/select-lab`, newTab: true },
    });
    assert.equal(opened.ok, true);
    const tabKey = String(asRecord(opened.value).tabKey);
    const page = browser.getTab(tabKey)!.currentPage!;

    const passkeyProbe = await page.evaluate(async () => {
      const hasPkc = typeof PublicKeyCredential !== "undefined";
      const uvpa = hasPkc
        ? await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()
        : null;
      const hasConditional =
        hasPkc && typeof PublicKeyCredential.isConditionalMediationAvailable === "function";
      const conditional = hasConditional
        ? await PublicKeyCredential.isConditionalMediationAvailable()
        : null;
      return { hasPkc, uvpa, hasConditional, conditional };
    });
    assert.equal(
      passkeyProbe.hasPkc,
      true,
      "127.0.0.1 is a secure context exposing PublicKeyCredential",
    );
    assert.equal(passkeyProbe.uvpa, false);
    if (passkeyProbe.hasConditional) {
      assert.equal(passkeyProbe.conditional, false);
    }

    // Verify `select` step works with single `value` and array `values` in real Chrome.
    const selectRun = await controller.execute({
      callerThreadId: "thread-passkey",
      agentLabel: "AuthAgent",
      command: "run",
      params: {
        tabKey,
        steps: [
          { action: "select", selector: "#status-select", value: "available" },
          { action: "select", selector: "#tags-select", values: ["a", "b"] },
        ],
      },
    });
    assert.equal(selectRun.ok, true);
    const selectedState = await page.evaluate(() => ({
      status: (document.getElementById("status-select") as HTMLSelectElement).value,
      tags: Array.from(
        (document.getElementById("tags-select") as HTMLSelectElement).selectedOptions,
      ).map((opt) => opt.value),
    }));
    assert.deepEqual(selectedState, { status: "available", tags: ["a", "b"] });

    await controller.execute({
      callerThreadId: "thread-passkey",
      command: "close",
      params: { tabKey },
    });
  });

  it("run-code --no-snapshot batch: runs setViewport/screenshot/locator.or+and+all+allInnerTexts/waitForFunction in one call faster than multi-step CLI commands", async () => {
    const opened = await controller.execute({
      callerThreadId: "thread-batch",
      agentLabel: "BatchAgent",
      command: "open",
      params: { url: `${fixture.baseUrl}/run-code-batch`, newTab: true },
    });
    assert.equal(opened.ok, true);
    const tabKey = String(asRecord(opened.value).tabKey);

    try {
      // 1. Baseline: multi-command sequence (open phone -> screenshot -> open desktop -> screenshot -> run-code inspect)
      const multiStart = performance.now();
      const m1 = await controller.execute({
        callerThreadId: "thread-batch",
        command: "open",
        params: { tabKey, url: `${fixture.baseUrl}/run-code-batch`, device: "phone" },
      });
      assert.equal(m1.ok, true);
      const m2 = await controller.execute({
        callerThreadId: "thread-batch",
        command: "screenshot",
        params: { tabKey },
      });
      assert.equal(m2.ok, true);
      const m3 = await controller.execute({
        callerThreadId: "thread-batch",
        command: "open",
        params: { tabKey, url: `${fixture.baseUrl}/run-code-batch`, device: "desktop" },
      });
      assert.equal(m3.ok, true);
      const m4 = await controller.execute({
        callerThreadId: "thread-batch",
        command: "screenshot",
        params: { tabKey },
      });
      assert.equal(m4.ok, true);
      const m5 = await controller.execute({
        callerThreadId: "thread-batch",
        command: "run-code",
        params: {
          tabKey,
          code: `
            const texts = await page.locator('#nonexistent').or(page.locator('.batch-item')).allInnerTexts();
            const ready = await page.waitForFunction((min) => window.__batchCount >= min ? { count: window.__batchCount } : false, 2);
            return { texts, ready };
          `,
        },
      });
      assert.equal(m5.ok, true);
      const multiElapsedMs = Math.round(performance.now() - multiStart);

      // 2. Single batched `run-code --no-snapshot` doing the full viewport + screenshot + locator + waitForFunction workflow
      const singleStart = performance.now();
      const batched = await controller.execute({
        callerThreadId: "thread-batch",
        agentLabel: "BatchAgent",
        command: "run-code",
        params: {
          tabKey,
          noSnapshot: true,
          code: `
            const phoneVp = await page.setViewport("phone");
            const phoneShot = await page.screenshot();
            const desktopVp = await page.setViewport("desktop");
            const desktopShot = await page.screenshot();
            const combined = page.locator("#missing-alt").or(page.locator(".batch-item"));
            const texts = await combined.allInnerTexts();
            const contents = await combined.allTextContents();
            const activeText = await page.locator(".batch-item").and(page.locator('[data-active="true"]')).innerText();
            const items = await page.locator(".batch-item").all();
            const allCount = items.length;
            const ready = await page.waitForFunction(
              (min) => (window.__batchCount >= min ? { ok: true, count: window.__batchCount } : false),
              2,
            );
            const hasDispose = typeof ready?.dispose === "function";
            return {
              phoneVp,
              phoneShot,
              desktopVp,
              desktopShot,
              texts,
              contents,
              activeText,
              allCount,
              ready,
              hasDispose,
            };
          `,
        },
      });
      const singleElapsedMs = Math.round(performance.now() - singleStart);

      assert.equal(batched.ok, true);
      const val = asRecord(batched.value);
      const obs = asRecord(val.observation);
      assert.equal(obs.snapshot, undefined, "--no-snapshot must omit trailing snapshot");
      assert.equal(obs.hasErrors, false);

      const res = asRecord(val.result);
      assert.deepEqual(res.phoneVp, {
        width: 390,
        height: 844,
        device: "phone",
        viewportMode: "fixed",
      });
      assert.equal(asRecord(res.desktopVp).device, "desktop");
      assert.deepEqual(res.texts, ["Alpha", "Beta", "Gamma"]);
      assert.deepEqual(res.contents, ["Alpha", "Beta", "Gamma"]);
      assert.equal(res.activeText, "Beta");
      assert.equal(res.allCount, 3);
      assert.deepEqual(res.ready, { ok: true, count: 3 });
      assert.equal(res.hasDispose, false);

      const phoneShot = asRecord(res.phoneShot);
      const desktopShot = asRecord(res.desktopShot);
      assert.notEqual(phoneShot.file, desktopShot.file);
      const phoneImg = decodePngPixelSampler(await readFile(String(phoneShot.file)));
      const desktopImg = decodePngPixelSampler(await readFile(String(desktopShot.file)));
      assert.ok(
        phoneImg.width < desktopImg.width,
        `Expected phone width (${phoneImg.width}) < desktop width (${desktopImg.width})`,
      );
      console.log(
        `[run-code benchmark] multi-step CLI equivalent=${multiElapsedMs}ms vs single run-code --no-snapshot=${singleElapsedMs}ms (speedup=${(multiElapsedMs / Math.max(1, singleElapsedMs)).toFixed(2)}x)`,
      );
      assert.ok(
        singleElapsedMs < multiElapsedMs,
        `Expected single run-code --no-snapshot (${singleElapsedMs}ms) to beat multi-step CLI (${multiElapsedMs}ms)`,
      );
    } finally {
      await controller.execute({
        callerThreadId: "thread-batch",
        command: "close",
        params: { tabKey },
      });
    }
  });

  it("wait.for=text & fixed modal screenshot: matches visible leaf past hidden duplicates and captures solid GPU-composited fixed modal", async () => {
    const opened = await controller.execute({
      callerThreadId: "thread-wait-modal",
      agentLabel: "ModalAgent",
      command: "open",
      params: { url: `${fixture.baseUrl}/wait-text-and-modal`, newTab: true },
    });
    assert.equal(opened.ok, true);
    const tabKey = String(asRecord(opened.value).tabKey);

    try {
      // 1. Default wait.for="text" (state="visible") must skip preceding hidden nodes and match the visible leaf <span> immediately.
      const visibleWaitStart = performance.now();
      const visibleWait = await controller.execute({
        callerThreadId: "thread-wait-modal",
        agentLabel: "ModalAgent",
        command: "run",
        params: {
          tabKey,
          timeoutMs: 3_000,
          steps: [{ action: "wait", for: "text", text: "Target Banner" }],
        },
      });
      assert.equal(visibleWait.ok, true);
      assert.ok(
        performance.now() - visibleWaitStart < 2_000,
        "Visible wait.for=text should resolve promptly without blocking on earlier hidden duplicates",
      );

      // Explicit state="hidden" preserves original behavior for hidden-only text.
      const hiddenWait = await controller.execute({
        callerThreadId: "thread-wait-modal",
        agentLabel: "ModalAgent",
        command: "run",
        params: {
          tabKey,
          timeoutMs: 3_000,
          steps: [{ action: "wait", for: "text", text: "Hidden Only Text", state: "hidden" }],
        },
      });
      assert.equal(hiddenWait.ok, true);

      // Let the 120ms modal entrance animation finish before taking screenshots.
      await new Promise((r) => setTimeout(r, 250));

      // 2. Desktop 1280x800 (!fullPage): 2560x1600, dark corner background (#0f172a), solid white fixed modal center (#ffffff).
      const desktopShot = await controller.execute({
        callerThreadId: "thread-wait-modal",
        command: "screenshot",
        params: { tabKey },
      });
      assert.equal(desktopShot.ok, true);
      const desktopImg = decodePngPixelSampler(
        await readFile(String(asRecord(desktopShot.value).file)),
      );
      assert.equal(desktopImg.width, 2560);
      assert.equal(desktopImg.height, 1600);
      const desktopCorner = desktopImg.sample(20, desktopImg.height - 20);
      assert.ok(
        desktopCorner[0] < 35 && desktopCorner[1] < 45 && desktopCorner[2] < 70,
        `Expected solid #0f172a corner on desktop screenshot (no white margin), got ${desktopCorner}`,
      );
      const desktopCenter = desktopImg.sample(
        Math.floor(desktopImg.width / 2),
        Math.floor(desktopImg.height / 2) - 40,
      );
      assert.ok(
        desktopCenter[0] > 245 && desktopCenter[1] > 245 && desktopCenter[2] > 245,
        `Expected solid opaque #ffffff fixed modal on desktop screenshot, got ${desktopCenter}`,
      );

      // 3. Phone 390x844 (!fullPage): 780x1688, dark corner background, solid white fixed modal center.
      const tab = browser.getTab(tabKey)!;
      await tab.applyAgentViewport({ device: "phone" });
      await new Promise((r) => setTimeout(r, 100));
      const phoneShot = await controller.execute({
        callerThreadId: "thread-wait-modal",
        command: "screenshot",
        params: { tabKey },
      });
      assert.equal(phoneShot.ok, true);
      const phoneImg = decodePngPixelSampler(
        await readFile(String(asRecord(phoneShot.value).file)),
      );
      assert.equal(phoneImg.width, 780);
      assert.equal(phoneImg.height, 1688);
      const phoneCorner = phoneImg.sample(20, phoneImg.height - 20);
      assert.ok(
        phoneCorner[0] < 35 && phoneCorner[1] < 45 && phoneCorner[2] < 70,
        `Expected solid #0f172a corner on phone screenshot (no white margin), got ${phoneCorner}`,
      );
      const phoneCenter = phoneImg.sample(
        Math.floor(phoneImg.width / 2),
        Math.floor(phoneImg.height / 2) - 40,
      );
      assert.ok(
        phoneCenter[0] > 245 && phoneCenter[1] > 245 && phoneCenter[2] > 245,
        `Expected solid opaque #ffffff fixed modal on phone screenshot, got ${phoneCenter}`,
      );

      // 4. fullPage: true still captures the full scrollable page height (> viewport height).
      const fullShot = await controller.execute({
        callerThreadId: "thread-wait-modal",
        command: "screenshot",
        params: { tabKey, fullPage: true },
      });
      assert.equal(fullShot.ok, true);
      const fullImg = decodePngPixelSampler(await readFile(String(asRecord(fullShot.value).file)));
      assert.ok(
        fullImg.height >= 4000,
        `Expected fullPage screenshot height >= 4000 (2200px @ 2x), got ${fullImg.height}`,
      );
    } finally {
      await controller.execute({
        callerThreadId: "thread-wait-modal",
        command: "close",
        params: { tabKey },
      });
    }
  });

  it("viewer popup flow: adopts user window.open() in-place, preserves window.opener.postMessage, and closes cleanly on window.close()", async () => {
    const openerKey = "session-viewer-popup:tab-1";
    const connectWs = async (tabKey: string) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${wsPort}${SIDEBAR_BROWSER_PATH}?${SIDEBAR_BROWSER_TAB_PARAM}=${encodeURIComponent(tabKey)}`,
        { origin: `http://127.0.0.1:${wsPort}` },
      );
      const messages: Array<Record<string, unknown>> = [];
      let closed = false;
      ws.on("message", (data, isBinary) => {
        if (!isBinary) messages.push(JSON.parse(String(data)) as Record<string, unknown>);
      });
      ws.on("close", () => {
        closed = true;
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      return {
        ws,
        messages,
        isClosed: () => closed,
      };
    };

    const waitFor = async <T>(fn: () => T | undefined, timeoutMs = 5_000): Promise<T> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const result = fn();
        if (result !== undefined) return result;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out after ${timeoutMs}ms`);
    };

    const openerViewer = await connectWs(openerKey);
    let popupViewer: Awaited<ReturnType<typeof connectWs>> | undefined;
    try {
      openerViewer.ws.send(JSON.stringify({ type: "visible", visible: true, touch: false }));
      openerViewer.ws.send(JSON.stringify({ type: "viewport", width: 800, height: 600 }));
      openerViewer.ws.send(
        JSON.stringify({ type: "navigate", url: `${fixture.baseUrl}/popup-opener` }),
      );

      await waitFor(() =>
        openerViewer.messages.find(
          (m) =>
            m.type === "state" &&
            typeof m.url === "string" &&
            m.url.endsWith("/popup-opener") &&
            m.loading === false,
        ),
      );

      // Click #pay-btn via real viewer mouse events (user-triggered popup).
      openerViewer.ws.send(
        JSON.stringify({
          type: "mouse",
          action: "down",
          x: 80,
          y: 48,
          button: "left",
          clickCount: 1,
        }),
      );
      openerViewer.ws.send(
        JSON.stringify({
          type: "mouse",
          action: "up",
          x: 80,
          y: 48,
          button: "left",
          clickCount: 1,
        }),
      );

      const openMsg = await waitFor(() =>
        openerViewer.messages.find((m) => m.type === "open" && m.attachOnly === true),
      );
      const popupKey = String(openMsg.tabKey);
      assert.ok(popupKey.startsWith("popup:"));
      assert.equal(openMsg.collabTab, false);
      assert.equal(openMsg.createdByAgent, false);
      assert.ok(browser.getTab(popupKey), "Adopted popup tab must exist on server");

      // Attach viewer directly to adopted popup tabKey without sending navigate.
      popupViewer = await connectWs(popupKey);
      popupViewer.ws.send(JSON.stringify({ type: "visible", visible: true, touch: false }));
      await waitFor(() =>
        popupViewer!.messages.find(
          (m) =>
            m.type === "state" &&
            typeof m.url === "string" &&
            m.url.endsWith("/popup-checkout") &&
            m.title === "Popup Checkout",
        ),
      );

      // Click #finish-btn inside the adopted popup: calls window.opener.postMessage('paid-ok') + window.close().
      popupViewer.ws.send(
        JSON.stringify({
          type: "mouse",
          action: "down",
          x: 80,
          y: 48,
          button: "left",
          clickCount: 1,
        }),
      );
      popupViewer.ws.send(
        JSON.stringify({
          type: "mouse",
          action: "up",
          x: 80,
          y: 48,
          button: "left",
          clickCount: 1,
        }),
      );

      await waitFor(() =>
        popupViewer!.messages.find((m) => m.type === "closed" && m.reason === "page_closed"),
      );
      await waitFor(() => (popupViewer!.isClosed() ? true : undefined));
      assert.equal(browser.getTab(popupKey), undefined);

      // Confirm window.opener.postMessage('paid-ok') actually arrived at the opener page.
      const openerPage = browser.getTab(openerKey)?.currentPage;
      assert.ok(openerPage);
      await openerPage.waitForFunction(
        () => document.getElementById("status")?.textContent === "paid-ok",
        { timeout: 5_000 },
      );
    } finally {
      popupViewer?.ws.close();
      openerViewer.ws.close();
      await browser.closeTab(openerKey);
    }
  });
});
