import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { it, type TestContext } from "node:test";
import type { BrowserContext } from "playwright-core";
import type { WebSocket } from "ws";
import type { SidebarBrowserServerMessage } from "@codexhost/shared-contracts/sidebar-browser";
import {
  SidebarBrowserElementPicker,
  inspectElementAtPoint,
  projectQuadToViewportBox,
  redactSensitiveText,
  sanitizePickedDomNode,
  viewportPointToDocumentPoint,
  type ElementPickerCdpLike,
} from "../src/element-picker-cdp.ts";
import { DEFAULT_SIDEBAR_BROWSER_QUALITY, SidebarBrowserTab } from "../src/sidebar-browser-tab.ts";

it("inspects elements via pure CDP DOM commands with scroll and scale coordinate mapping", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const cdp: ElementPickerCdpLike = {
    send: async (method, params) => {
      calls.push({ method, params });
      switch (method) {
        case "Page.getLayoutMetrics":
          return {
            cssVisualViewport: {
              offsetX: 10,
              offsetY: 20,
              pageX: 40,
              pageY: 400,
              scale: 1.5,
            },
          };
        case "DOM.getNodeForLocation":
          return { backendNodeId: 42, frameId: "main" };
        case "DOM.describeNode":
          return {
            node: {
              nodeType: 1,
              nodeName: "BUTTON",
              localName: "button",
              attributes: [
                "id",
                "save-btn",
                "class",
                "btn primary extra-1",
                "role",
                "button",
                "data-testid",
                "save-action",
                "data-secret",
                "sk-live-should-never-leak",
                "onclick",
                "steal()",
                "href",
                "https://example.com/?token=secret",
              ],
              children: [
                { nodeType: 3, nodeValue: "Save " },
                {
                  nodeType: 1,
                  localName: "span",
                  children: [{ nodeType: 3, nodeValue: "changes" }],
                },
              ],
            },
          };
        case "DOM.getBoxModel":
          // Layout-viewport border quad: [80..240, 120..160]
          return { model: { border: [80, 120, 240, 120, 240, 160, 80, 160] } };
        default:
          throw new Error(`Unexpected CDP method: ${method}`);
      }
    },
  };

  const result = await inspectElementAtPoint(cdp, { width: 800, height: 600 }, 150, 210);
  assert.ok(result);
  assert.equal(result.tag, "button");
  assert.equal(result.id, "save-btn");
  assert.deepEqual(result.classes, ["btn", "primary", "extra-1"]);
  assert.equal(result.role, "button");
  assert.equal(result.testId, "save-action");
  assert.equal(result.textSnippet, "Save changes");
  assert.equal(result.selector, "button#save-btn");
  // Projected box: ((80-10)*1.5=105, (120-20)*1.5=150, width=160*1.5=240, height=40*1.5=60)
  assert.deepEqual(result.box, { x: 105, y: 150, width: 240, height: 60 });
  assert.equal(result.viewportWidth, 800);
  assert.equal(result.viewportHeight, 600);

  // Verify DOM.getNodeForLocation received document coords: (40 + 150/1.5 = 140, 400 + 210/1.5 = 540).
  const hitCall = calls.find((entry) => entry.method === "DOM.getNodeForLocation");
  assert.deepEqual(hitCall?.params, {
    x: 140,
    y: 540,
    includeUserAgentShadowDOM: false,
    ignorePointerEventsNone: false,
  });

  // Never executes arbitrary page scripts or dumps outerHTML.
  assert.equal(
    calls.some(
      (entry) =>
        entry.method.startsWith("Runtime.") ||
        entry.method === "DOM.getOuterHTML" ||
        entry.method.startsWith("Network."),
    ),
    false,
  );
  assert.equal(JSON.stringify(result).includes("should-never-leak"), false);
  assert.equal(JSON.stringify(result).includes("token=secret"), false);
});

it("falls back to DOM.getContentQuads when DOM.getBoxModel fails", async () => {
  const cdp: ElementPickerCdpLike = {
    send: async (method) => {
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { scale: 1 } };
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 7 };
      if (method === "DOM.describeNode") {
        return {
          node: {
            nodeType: 1,
            localName: "a",
            attributes: ["class", "nav-link"],
            children: [{ nodeType: 3, nodeValue: "Docs" }],
          },
        };
      }
      if (method === "DOM.getBoxModel") throw new Error("Could not compute box model");
      if (method === "DOM.getContentQuads") {
        return { quads: [[20, 30, 120, 30, 120, 54, 20, 54]] };
      }
      return undefined;
    },
  };

  const result = await inspectElementAtPoint(cdp, { width: 800, height: 600 }, 50, 40);
  assert.ok(result);
  assert.equal(result.selector, "a.nav-link");
  assert.deepEqual(result.box, { x: 20, y: 30, width: 100, height: 24 });
});

it("strictly redacts passwords, input values, editable text, cookies, and secret tokens", () => {
  const box = { x: 10, y: 10, width: 200, height: 32 };
  const viewport = { width: 800, height: 600 };

  const passwordInput = sanitizePickedDomNode(
    {
      nodeType: 1,
      localName: "input",
      attributes: [
        "id",
        "login-password",
        "type",
        "password",
        "value",
        "MySuperSecretPass!99",
        "aria-label",
        "Password: MySuperSecretPass!99",
        "data-cookie",
        "session=abc123",
      ],
      children: [{ nodeType: 3, nodeValue: "MySuperSecretPass!99" }],
    },
    box,
    viewport,
  );
  assert.ok(passwordInput);
  assert.equal(passwordInput.tag, "input");
  assert.equal(passwordInput.inputType, "password");
  assert.equal(passwordInput.selector, 'input#login-password[type="password"]');
  assert.equal(passwordInput.textSnippet, undefined);
  assert.equal(passwordInput.ariaLabel, undefined);
  assert.equal(JSON.stringify(passwordInput).includes("MySuperSecretPass"), false);
  assert.equal(JSON.stringify(passwordInput).includes("session=abc123"), false);

  const textInput = sanitizePickedDomNode(
    {
      nodeType: 1,
      localName: "input",
      attributes: ["id", "email", "type", "text", "value", "private@example.com"],
    },
    box,
    viewport,
  );
  assert.ok(textInput);
  assert.equal(textInput.textSnippet, undefined);
  assert.equal(JSON.stringify(textInput).includes("private@example.com"), false);

  const textarea = sanitizePickedDomNode(
    {
      nodeType: 1,
      localName: "textarea",
      attributes: ["id", "notes"],
      children: [{ nodeType: 3, nodeValue: "confidential journal entry" }],
    },
    box,
    viewport,
  );
  assert.ok(textarea);
  assert.equal(textarea.textSnippet, undefined);

  const contentEditable = sanitizePickedDomNode(
    {
      nodeType: 1,
      localName: "div",
      attributes: ["id", "editor", "contenteditable", "true"],
      children: [{ nodeType: 3, nodeValue: "unsent secret message" }],
    },
    box,
    viewport,
  );
  assert.ok(contentEditable);
  assert.equal(contentEditable.textSnippet, undefined);

  // Container with a nested password input and inline token text.
  const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "signature123"].join(".");
  const mixedCard = sanitizePickedDomNode(
    {
      nodeType: 1,
      localName: "div",
      attributes: ["class", "card"],
      children: [
        { nodeType: 3, nodeValue: "Header " },
        {
          nodeType: 1,
          localName: "input",
          attributes: ["type", "password", "value", "hidden-pw"],
          children: [{ nodeType: 3, nodeValue: "hidden-pw" }],
        },
        {
          nodeType: 3,
          nodeValue: `Bearer ${fakeJwt}`,
        },
      ],
    },
    box,
    viewport,
  );
  assert.ok(mixedCard);
  assert.equal(JSON.stringify(mixedCard).includes("hidden-pw"), false);
  assert.equal(JSON.stringify(mixedCard).includes("eyJhbGciOiJIUzI1NiJ9"), false);
  assert.match(mixedCard.textSnippet ?? "", /Header \[redacted\]/);

  // Direct secret redaction helper strips cookies, API keys, and standalone opaque hex secrets.
  assert.equal(redactSensitiveText("cookie=sid_1234567890"), undefined);
  assert.equal(redactSensitiveText(`${"sk"}-proj_1234567890abcdef`), undefined);
  assert.equal(redactSensitiveText("0123456789abcdef0123456789abcdef"), undefined);
  assert.equal(redactSensitiveText("Save changes"), "Save changes");
  assert.equal(
    redactSensitiveText("Status: token=secret_abc_999 ready"),
    "Status: [redacted] ready",
  );

  // CamelCase sensitive field hints (including multi-word camelCase) and odd-length CDP attributes are handled safely.
  for (const sensitiveId of ["userPassword", "apiKey", "sessionId", "creditCard"]) {
    const camelSecret = sanitizePickedDomNode(
      {
        nodeType: 1,
        localName: "div",
        attributes: ["id", sensitiveId, "data-orphan-key"],
        children: [{ nodeType: 3, nodeValue: "sensitive value" }],
      },
      box,
      viewport,
    );
    assert.ok(camelSecret);
    assert.equal(camelSecret.textSnippet, undefined);
  }
});

it("redacts descendant text inside sensitive ancestors via pure CDP DOM ancestor tracking", async () => {
  const cdp = Object.assign(new EventEmitter(), {
    send: async (method: string, params?: Record<string, unknown>) => {
      switch (method) {
        case "Page.getLayoutMetrics":
          return { cssVisualViewport: { scale: 1 } };
        case "DOM.getNodeForLocation":
          return { backendNodeId: Number(params?.y ?? 10) < 50 ? 101 : 202 };
        case "DOM.getDocument":
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document" } };
        case "DOM.pushNodesByBackendIdsToFrontend": {
          const id = (params?.backendNodeIds as number[])?.[0];
          if (id === 101) {
            cdp.emit("DOM.setChildNodes", {
              parentId: 1,
              nodes: [
                {
                  nodeId: 10,
                  nodeType: 1,
                  localName: "div",
                  attributes: ["id", "rich-editor", "contenteditable", "true"],
                },
              ],
            });
            cdp.emit("DOM.setChildNodes", {
              parentId: 10,
              nodes: [{ nodeId: 11, nodeType: 1, localName: "p", attributes: [] }],
            });
            return { nodeIds: [11] };
          }
          cdp.emit("DOM.setChildNodes", {
            parentId: 1,
            nodes: [
              {
                nodeId: 20,
                nodeType: 1,
                localName: "div",
                attributes: ["data-private", "true"],
              },
            ],
          });
          cdp.emit("DOM.setChildNodes", {
            parentId: 20,
            nodes: [{ nodeId: 21, nodeType: 1, localName: "span", attributes: [] }],
          });
          return { nodeIds: [21] };
        }
        case "DOM.describeNode":
          return params?.backendNodeId === 101
            ? {
                node: {
                  nodeType: 1,
                  localName: "p",
                  attributes: ["aria-label", "Private draft paragraph"],
                  children: [{ nodeType: 3, nodeValue: "Unsent private rich text" }],
                },
              }
            : {
                node: {
                  nodeType: 1,
                  localName: "span",
                  attributes: [],
                  children: [{ nodeType: 3, nodeValue: "Private account number" }],
                },
              };
        case "DOM.getBoxModel":
          return { model: { border: [10, 10, 210, 10, 210, 40, 10, 40] } };
        default:
          return undefined;
      }
    },
  });

  const richChild = await inspectElementAtPoint(cdp, { width: 800, height: 600 }, 20, 20);
  assert.ok(richChild);
  assert.equal(richChild.tag, "p");
  assert.equal(richChild.textSnippet, undefined);
  assert.equal(richChild.ariaLabel, undefined);

  const privateChild = await inspectElementAtPoint(cdp, { width: 800, height: 600 }, 20, 80);
  assert.ok(privateChild);
  assert.equal(privateChild.tag, "span");
  assert.equal(privateChild.textSnippet, undefined);
});

it("tracks dynamic childNodeInserted, iframe contentDocument, shadowRootPushed, and fails closed on broken chains", async () => {
  const cdp = Object.assign(new EventEmitter(), {
    send: async (method: string, params?: Record<string, unknown>) => {
      switch (method) {
        case "Page.getLayoutMetrics":
          return { cssVisualViewport: { scale: 1 } };
        case "DOM.getNodeForLocation":
          return { backendNodeId: Number(params?.x ?? 10) };
        case "DOM.getDocument":
          return {
            root: {
              nodeId: 1,
              nodeType: 9,
              nodeName: "#document",
              children: [
                {
                  nodeId: 2,
                  nodeType: 1,
                  localName: "body",
                  children: [
                    {
                      nodeId: 10,
                      nodeType: 1,
                      localName: "div",
                      attributes: ["contenteditable", "true"],
                    },
                    {
                      nodeId: 30,
                      nodeType: 1,
                      localName: "iframe",
                      contentDocument: {
                        nodeId: 31,
                        nodeType: 9,
                        nodeName: "#document",
                        children: [{ nodeId: 32, nodeType: 1, localName: "p", attributes: [] }],
                      },
                    },
                    {
                      nodeId: 40,
                      nodeType: 1,
                      localName: "div",
                      attributes: ["data-private", "true"],
                    },
                  ],
                },
              ],
            },
          };
        case "DOM.pushNodesByBackendIdsToFrontend": {
          const bId = (params?.backendNodeIds as number[])?.[0];
          if (bId === 101) return { nodeIds: [12] }; // dynamically inserted under contenteditable div#10
          if (bId === 202) return { nodeIds: [32] }; // inside iframe contentDocument
          if (bId === 303) return { nodeIds: [42] }; // inside pushed shadowRoot under data-private div#40
          if (bId === 404) return { nodeIds: [999] }; // uncached / broken parent chain -> fail closed
          return { nodeIds: [2] };
        }
        case "DOM.describeNode":
          return {
            node: {
              nodeType: 1,
              localName: "span",
              attributes: ["aria-label", "Sensitive label"],
              children: [{ nodeType: 3, nodeValue: "Sensitive inner text" }],
            },
          };
        case "DOM.getBoxModel":
          return { model: { border: [10, 10, 120, 10, 120, 40, 10, 40] } };
        default:
          return undefined;
      }
    },
  });

  // Prime document and emit dynamic DOM mutations before hitting them.
  const bodyHit = await inspectElementAtPoint(cdp, { width: 800, height: 600 }, 2, 10);
  assert.ok(bodyHit);
  assert.equal(bodyHit.textSnippet, "Sensitive inner text");

  cdp.emit("DOM.childNodeInserted", {
    parentNodeId: 10,
    node: { nodeId: 12, nodeType: 1, localName: "p", attributes: [] },
  });
  const dynEditable = await inspectElementAtPoint(cdp, { width: 800, height: 600 }, 101, 10);
  assert.equal(dynEditable?.textSnippet, undefined);
  assert.equal(dynEditable?.ariaLabel, undefined);

  const iframeInner = await inspectElementAtPoint(cdp, { width: 800, height: 600 }, 202, 10);
  assert.equal(iframeInner?.textSnippet, undefined);
  assert.equal(iframeInner?.ariaLabel, undefined);

  cdp.emit("DOM.shadowRootPushed", {
    hostId: 40,
    root: {
      nodeId: 41,
      nodeType: 11,
      nodeName: "#document-fragment",
      children: [{ nodeId: 42, nodeType: 1, localName: "span", attributes: [] }],
    },
  });
  const shadowInner = await inspectElementAtPoint(cdp, { width: 800, height: 600 }, 303, 10);
  assert.equal(shadowInner?.textSnippet, undefined);
  assert.equal(shadowInner?.ariaLabel, undefined);

  const brokenChain = await inspectElementAtPoint(cdp, { width: 800, height: 600 }, 404, 10);
  assert.equal(brokenChain?.textSnippet, undefined);
  assert.equal(brokenChain?.ariaLabel, undefined);
});

it("preserves real test-id attribute names and long kebab/BEM identifiers while rejecting high-entropy secrets", () => {
  const box = { x: 10, y: 10, width: 120, height: 32 };
  const viewport = { width: 800, height: 600 };

  // data-cy emits [data-cy="..."], not fake [data-testid="..."].
  const cyBtn = sanitizePickedDomNode(
    {
      nodeType: 1,
      localName: "button",
      attributes: ["class", "btn primary", "data-cy", "checkout-btn"],
    },
    box,
    viewport,
  );
  assert.equal(cyBtn?.selector, 'button[data-cy="checkout-btn"]');

  // Blank data-cy must not shadow a valid data-testid.
  const priorityBtn = sanitizePickedDomNode(
    {
      nodeType: 1,
      localName: "button",
      attributes: ["data-cy", "   ", "data-testid", "sidebar-browser-element-picker-add-draft"],
    },
    box,
    viewport,
  );
  assert.equal(
    priorityBtn?.selector,
    'button[data-testid="sidebar-browser-element-picker-add-draft"]',
  );

  // Long BEM class name (>= 40 chars) is preserved, whereas hex/base64 secrets are dropped.
  const bemDiv = sanitizePickedDomNode(
    {
      nodeType: 1,
      localName: "div",
      attributes: [
        "class",
        "settings-panel__account-provider-section a1b2c3d4e5f60718293a4b5c6d7e8f90 AbC123xYz987+qRsTuVwXyZ0123456789+/aBcDeF==",
      ],
    },
    box,
    viewport,
  );
  assert.deepEqual(bemDiv?.classes, ["settings-panel__account-provider-section"]);
  assert.equal(bemDiv?.selector, "div.settings-panel__account-provider-section");
});

it("clamps projected boxes to viewport and handles document point scaling", () => {
  assert.deepEqual(viewportPointToDocumentPoint(100, 150, { pageX: 20, pageY: 300, scale: 2 }), {
    x: 70,
    y: 375,
  });
  assert.deepEqual(
    projectQuadToViewportBox([-20, -10, 900, -10, 900, 50, -20, 50], undefined, {
      width: 400,
      height: 300,
    }),
    { x: 0, y: 0, width: 400, height: 50 },
  );
  assert.equal(
    projectQuadToViewportBox([500, 500, 600, 500, 600, 600, 500, 600], undefined, {
      width: 400,
      height: 300,
    }),
    null,
  );
});

it("coalesces rapid hovers, prioritizes select, and invalidates on navigation", async () => {
  const sent: Array<{ viewer: string; message: SidebarBrowserServerMessage }> = [];
  let inFlightHit!: { resolve: (value: unknown) => void };
  let hitCount = 0;
  const cdp: ElementPickerCdpLike = {
    send: async (method, params) => {
      if (method === "DOM.enable") return undefined;
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { scale: 1 } };
      if (method === "DOM.getNodeForLocation") {
        hitCount += 1;
        if (hitCount === 1) {
          return await new Promise((resolve) => {
            inFlightHit = { resolve };
          });
        }
        return { backendNodeId: Number(params?.x ?? 1) };
      }
      if (method === "DOM.describeNode") {
        return {
          node: {
            nodeType: 1,
            localName: "button",
            attributes: ["id", `el-${String(params?.backendNodeId)}`],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [10, 10, 110, 10, 110, 40, 10, 40] } };
      }
      return undefined;
    },
  };

  const picker = new SidebarBrowserElementPicker<string>(
    () => ({ cdp, viewport: { width: 800, height: 600 } }),
    (viewer, message) => sent.push({ viewer, message }),
  );

  // First hover stays in flight; queued hover is replaced by click select, and trailing hover cannot drop select.
  picker.handle("v1", { type: "picker-inspect", action: "hover", requestId: 1, x: 10, y: 10 });
  await setImmediate();
  picker.handle("v1", { type: "picker-inspect", action: "hover", requestId: 2, x: 20, y: 20 });
  picker.handle("v1", { type: "picker-inspect", action: "select", requestId: 3, x: 30, y: 30 });
  picker.handle("v1", { type: "picker-inspect", action: "hover", requestId: 4, x: 40, y: 40 });
  inFlightHit.resolve({ backendNodeId: 10 });
  await new Promise((resolve) => setTimeout(resolve, 15));

  const results = sent.filter((item) => item.message.type === "picker-result");
  assert.deepEqual(
    results.map((item) => ({
      action: item.message.type === "picker-result" ? item.message.action : "",
      requestId: item.message.type === "picker-result" ? item.message.requestId : 0,
      id: item.message.type === "picker-result" ? item.message.element?.id : undefined,
    })),
    [
      { action: "hover", requestId: 1, id: "el-10" },
      { action: "select", requestId: 3, id: "el-30" },
    ],
  );

  // Navigation resets active picker viewers and cancels stale traffic.
  picker.invalidate("navigation");
  assert.deepEqual(sent.at(-1), {
    viewer: "v1",
    message: { type: "picker-reset", reason: "navigation" },
  });

  // After picker-cancel, viewer receives no further reset notifications.
  sent.length = 0;
  picker.handle("v1", { type: "picker-cancel" });
  picker.invalidate("resize");
  assert.equal(sent.length, 0);
});

it("wires picker messages and navigation reset through SidebarBrowserTab", async (t: TestContext) => {
  const cdp = Object.assign(new EventEmitter(), {
    send: async (command: string) => {
      if (command === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (command === "Page.getNavigationHistory") return { entries: [], currentIndex: 0 };
      if (command === "Page.captureScreenshot") return { data: "" };
      if (command === "Page.getLayoutMetrics") return { cssVisualViewport: { scale: 1 } };
      if (command === "DOM.getNodeForLocation") return { backendNodeId: 9 };
      if (command === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              { nodeId: 90, nodeType: 1, localName: "h1", attributes: ["class", "hero-title"] },
            ],
          },
        };
      }
      if (command === "DOM.pushNodesByBackendIdsToFrontend") return { nodeIds: [90] };
      if (command === "DOM.describeNode") {
        return {
          node: {
            nodeType: 1,
            localName: "h1",
            attributes: ["class", "hero-title"],
            children: [{ nodeType: 3, nodeValue: "Welcome" }],
          },
        };
      }
      if (command === "DOM.getBoxModel") {
        return { model: { border: [24, 32, 324, 32, 324, 72, 24, 72] } };
      }
      return undefined;
    },
    detach: async () => undefined,
  });
  const context = {
    newCDPSession: async () => cdp,
    newPage: async () => page,
  };
  const page = Object.assign(new EventEmitter(), {
    close: async () => undefined,
    context: () => context,
    frames: () => [],
    mainFrame: () => undefined,
    exposeBinding: async () => undefined,
    goto: async () => undefined,
    url: () => "https://example.test/dashboard",
    title: async () => "Dashboard",
    mouse: { move: async () => undefined, down: async () => undefined, up: async () => undefined },
  });
  const tab = new SidebarBrowserTab(
    "picker-tab",
    async () => context as unknown as BrowserContext,
    DEFAULT_SIDEBAR_BROWSER_QUALITY,
  );
  t.after(() => tab.close());

  const messages: SidebarBrowserServerMessage[] = [];
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send: (data: string | Buffer) => {
      if (!Buffer.isBuffer(data)) messages.push(JSON.parse(data) as SidebarBrowserServerMessage);
    },
    close: () => socket.emit("close"),
  });
  tab.attach(socket as unknown as WebSocket);
  const receive = (data: object) => socket.emit("message", JSON.stringify(data), false);
  receive({ type: "visible", visible: true });
  receive({ type: "navigate", url: "https://example.test/dashboard" });
  await setImmediate();

  receive({ type: "picker-inspect", action: "select", requestId: 1, x: 100, y: 50 });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const picked = messages.find((msg) => msg.type === "picker-result");
  assert.ok(picked && picked.type === "picker-result");
  assert.equal(picked.action, "select");
  assert.equal(picked.requestId, 1);
  assert.equal(picked.element?.selector, "h1.hero-title");
  assert.equal(picked.element?.textSnippet, "Welcome");

  receive({ type: "navigate", url: "https://example.test/settings" });
  await setImmediate();
  assert.ok(
    messages.some((msg) => msg.type === "picker-reset" && msg.reason === "navigation"),
    "Expected navigation to reset active picker",
  );
});
