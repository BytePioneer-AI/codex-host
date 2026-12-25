import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { BrowserContext } from "playwright-core";
import type { WebSocket } from "ws";
import { SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE } from "@codexhost/shared-contracts";
import type {
  SidebarBrowserControlState,
  SidebarBrowserServerMessage,
} from "@codexhost/shared-contracts/sidebar-browser";

import type { PeerPortForwardClient } from "../src/peer-port-forward-client.ts";
import { SidebarBrowser } from "../src/sidebar-browser.ts";
import {
  createSidebarBrowserStack,
  startSidebarBrowserBridge,
  subscribeSidebarBrowserTurnSettlement,
  type SidebarBrowserRealtimeSource,
} from "../src/sidebar-browser-bridge.ts";
import type { SidebarBrowserCollabController } from "../src/sidebar-browser-collab.ts";
import { SidebarBrowserTabControlState } from "../src/sidebar-browser-control-state.ts";
import {
  DEFAULT_SIDEBAR_BROWSER_QUALITY,
  SidebarBrowserTab,
  computeCollabAutoViewport,
} from "../src/sidebar-browser-tab.ts";

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
  intervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.fail(`Condition not satisfied within ${timeoutMs}ms`);
}

function createFakeTab(options: { collabTab?: boolean; thinkingHoldMs?: number } = {}) {
  const cdpOverrides: Array<Record<string, unknown>> = [];
  const context = {
    newCDPSession: async () =>
      Object.assign(new EventEmitter(), {
        send: async (command: string, params: Record<string, unknown>) => {
          if (command === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
          if (command === "Page.getNavigationHistory") return { entries: [], currentIndex: 0 };
          if (command === "Emulation.setDeviceMetricsOverride") cdpOverrides.push(params);
          if (command === "Page.captureScreenshot") return { data: "" };
        },
        detach: async () => undefined,
      }),
    newPage: async () => page,
  };
  const page = Object.assign(new EventEmitter(), {
    close: async () => undefined,
    isClosed: () => false,
    context: () => context,
    frames: () => [],
    mainFrame: () => undefined,
    exposeBinding: async () => undefined,
    goto: async () => undefined,
    url: () => "https://example.test/",
    title: async () => "Example",
    mouse: {
      move: async () => undefined,
      down: async () => undefined,
      up: async () => undefined,
    },
  });
  const tab = new SidebarBrowserTab(
    "collab:test",
    async () => context as unknown as BrowserContext,
    DEFAULT_SIDEBAR_BROWSER_QUALITY,
    () => {},
    {
      collabTab: options.collabTab ?? true,
      ...(options.thinkingHoldMs === undefined ? {} : { thinkingHoldMs: options.thinkingHoldMs }),
    },
  );
  const attachViewer = () => {
    const messages: SidebarBrowserServerMessage[] = [];
    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send: (data: string | Buffer) => {
        if (!Buffer.isBuffer(data)) {
          messages.push(JSON.parse(data) as SidebarBrowserServerMessage);
        }
      },
      close: () => socket.emit("close"),
    });
    tab.attach(socket as unknown as WebSocket);
    const receive = (data: object) => socket.emit("message", JSON.stringify(data), false);
    return { messages, receive, disconnect: socket.close };
  };
  return { tab, cdpOverrides, attachViewer };
}

describe("SidebarBrowser Wave 4A backend improvements", () => {
  it("defers bridge descriptor publication until startBridge() and guards close() by instanceId", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-defer-"));
    const descriptorPath = join(dir, SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE);
    const stack = await createSidebarBrowserStack({
      profileDirectory: join(dir, "profile"),
      dataDirectory: dir,
      deferBridgeStart: true,
      rpc: { register() {} },
      events: { emit() {} },
      forwardClient: {} as PeerPortForwardClient,
      getPeerClient: () => undefined,
    });

    try {
      // Before startBridge(): no bridge listening and no descriptor published.
      assert.equal(stack.bridge, undefined);
      assert.equal(stack.bridgePort, undefined);
      await assert.rejects(() => stat(descriptorPath));

      // Calling startBridge() publishes the descriptor atomically.
      const port = await stack.startBridge();
      assert.ok(typeof port === "number" && port > 0);
      assert.equal(stack.bridgePort, port);
      const firstDesc = JSON.parse(await readFile(descriptorPath, "utf8")) as {
        instanceId: string;
        endpoint: string;
      };
      assert.equal(firstDesc.instanceId, stack.bridge?.descriptor.instanceId);

      // A second live instance takes over the descriptor file.
      const secondBridge = await startSidebarBrowserBridge({
        controller: {
          execute: async () => ({ ok: true, value: { tabs: [] } }),
        } as unknown as SidebarBrowserCollabController,
        dataDirectory: dir,
      });
      try {
        const secondDesc = JSON.parse(await readFile(descriptorPath, "utf8")) as {
          instanceId: string;
        };
        assert.equal(secondDesc.instanceId, secondBridge.descriptor.instanceId);
        assert.notEqual(secondDesc.instanceId, firstDesc.instanceId);

        // Closing the superseded first instance MUST NOT remove the second instance's descriptor.
        await stack.close();
        const stillThere = JSON.parse(await readFile(descriptorPath, "utf8")) as {
          instanceId: string;
        };
        assert.equal(stillThere.instanceId, secondBridge.descriptor.instanceId);
      } finally {
        // Closing the active owner removes its own descriptor cleanly.
        await secondBridge.close();
      }
      await assert.rejects(() => stat(descriptorPath));
    } finally {
      await stack.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("computes fill-height desktop viewports in auto mode, locks fixed viewports, and restores auto", async () => {
    assert.deepEqual(computeCollabAutoViewport({ width: 700, height: 820 }), {
      width: 1280,
      height: 1499,
    });
    assert.deepEqual(computeCollabAutoViewport({ width: 1120, height: 820 }), {
      width: 1120,
      height: 820,
    });
    assert.deepEqual(computeCollabAutoViewport({ width: 360, height: 900 }), {
      width: 1280,
      height: 2400,
    });
    assert.deepEqual(computeCollabAutoViewport({ width: 900, height: 200 }), {
      width: 1280,
      height: 600,
    });

    const { tab, attachViewer } = createFakeTab({ collabTab: true });
    try {
      await tab.ensurePage();
      const viewer = attachViewer();
      viewer.receive({ type: "visible", visible: true });

      // Auto mode on narrow sidebar (700x820) expands to 1280x1499 to fill height without mobile collapse.
      viewer.receive({ type: "viewport", width: 700, height: 820 });
      await setImmediate();
      assert.equal(tab.viewportMode, "auto");
      assert.deepEqual(tab.currentViewport(), { width: 1280, height: 1499 });

      // Dragging the sidebar recalculates height dynamically.
      viewer.receive({ type: "viewport", width: 640, height: 800 });
      await setImmediate();
      assert.deepEqual(tab.currentViewport(), { width: 1280, height: 1600 });

      // Explicit `--viewport 1280x800` locks fixed dimensions; subsequent viewer resize does not override it.
      await tab.applyAgentViewport({ viewport: { width: 1280, height: 800 } });
      assert.equal(tab.viewportMode, "fixed");
      assert.deepEqual(tab.currentViewport(), { width: 1280, height: 800 });

      viewer.receive({ type: "viewport", width: 700, height: 820 });
      await setImmediate();
      assert.deepEqual(tab.currentViewport(), { width: 1280, height: 800 });

      // Calling `--viewport auto` immediately restores auto fill-height using the latest viewer dimensions.
      await tab.applyAgentViewport({ viewportMode: "auto" });
      assert.equal(tab.viewportMode, "auto");
      assert.equal(tab.devicePreset, "desktop");
      assert.deepEqual(tab.currentViewport(), { width: 1280, height: 1499 });

      // Switching to phone locks 390x844, and `--viewport auto` switches back to desktop fill-height.
      await tab.applyAgentViewport({ device: "phone" });
      assert.equal(tab.devicePreset, "phone");
      assert.equal(tab.viewportMode, "fixed");
      assert.deepEqual(tab.currentViewport(), { width: 390, height: 844 });

      await tab.applyAgentViewport({ viewportMode: "auto" });
      assert.equal(tab.devicePreset, "desktop");
      assert.equal(tab.viewportMode, "auto");
      assert.deepEqual(tab.currentViewport(), { width: 1280, height: 1499 });
    } finally {
      await tab.close();
    }
  });

  it("holds gentle thinking state between commands, expires to idle, settles on turn completion, and yields immediately to takeover", async () => {
    const broadcasts: SidebarBrowserControlState[] = [];
    const control = new SidebarBrowserTabControlState({
      tabKey: "collab:think",
      collabTab: true,
      now: () => Date.now(),
      thinkingHoldMs: 160,
      onBroadcast: (state) => broadcasts.push(state),
      onCollabChange: () => {},
    });

    // 1. After command finishes, enters thinking hold (actionKind=wait, no targetRect) then expires to idle.
    const run1 = await control.beginAgentRun(
      { threadId: "t-think", agentLabel: "Agent" },
      () => "http://localhost:3000",
    );
    run1.reportAction("click", "Click Save", {
      x: 10,
      y: 20,
      width: 80,
      height: 30,
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    run1.finish();
    assert.equal(control.controlMode, "agent_driving");

    await waitForCondition(() =>
      broadcasts.some(
        (s) =>
          s.mode === "agent_driving" &&
          s.actionKind === "wait" &&
          s.actionText === "正在思考下一步…" &&
          s.targetRect === undefined,
      ),
    );
    assert.equal(control.controlMode, "agent_driving");

    await waitForCondition(() => control.controlMode === "idle");
    assert.equal(broadcasts.at(-1)?.mode, "idle");

    // 2. Back-to-back command during thinking hold never flickers to idle.
    broadcasts.length = 0;
    const run2 = await control.beginAgentRun(
      { threadId: "t-think", agentLabel: "Agent" },
      () => "http://localhost:3000",
    );
    run2.reportAction("click", "Step 1");
    run2.finish();
    await waitForCondition(() =>
      broadcasts.some((s) => s.mode === "agent_driving" && s.actionKind === "wait"),
    );
    const run3 = await control.beginAgentRun(
      { threadId: "t-think", agentLabel: "Agent" },
      () => "http://localhost:3000",
    );
    run3.reportAction("fill", "Step 2");
    assert.equal(
      broadcasts.some((s) => s.mode === "idle"),
      false,
      "Must not broadcast idle between back-to-back commands inside thinking hold",
    );
    run3.finish();

    // 3. Immediate user takeover during thinking hold switches synchronously to user_control.
    await waitForCondition(() =>
      broadcasts.some((s) => s.mode === "agent_driving" && s.actionKind === "wait"),
    );
    const takeoverState = control.takeover("manual_button", "http://localhost:3000");
    assert.equal(takeoverState.mode, "user_control");
    assert.equal(control.controlMode, "user_control");
    assert.equal(takeoverState.previousThreadId, "t-think");
    assert.equal(takeoverState.previousAgentLabel, "Agent");

    // 4. Turn settlement via SidebarBrowser.notifyThreadTurnSettled & realtime subscription immediately returns to idle.
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-settle-"));
    const browser = new SidebarBrowser({
      profileDirectory: join(dir, "profile"),
      artifactsDirectory: join(dir, "artifacts"),
      thinkingHoldMs: 12_000,
    });
    let realtimeListener: ((event: unknown) => void) | undefined;
    const fakeRealtime = {
      subscribe(listener: (event: unknown) => void) {
        realtimeListener = listener;
        return () => {
          realtimeListener = undefined;
        };
      },
    } as unknown as SidebarBrowserRealtimeSource;
    const stopSub = subscribeSidebarBrowserTurnSettlement(fakeRealtime, browser);

    try {
      const tab = browser.createOrGetTab("collab:settle-1", {
        collabTab: true,
        createdByAgent: true,
        boundThreadId: "thread-settle",
        boundAgentLabel: "Agent",
      });
      assert.ok(tab);
      const session = await tab.beginAgentRun({
        threadId: "thread-settle",
        agentLabel: "Agent",
      });
      session.reportAction("navigate", "Opening page");
      session.finish();
      assert.equal(tab.controlMode, "agent_driving");

      // Unrelated thread completion must not disturb this tab.
      realtimeListener?.({
        type: "changed",
        cursor: { epoch: "11111111-1111-4111-8111-111111111111", sequence: 1 },
        threadId: "thread-other",
        method: "turn/completed",
      });
      assert.equal(tab.controlMode, "agent_driving");

      // Matching thread turn completion immediately settles thinking hold to idle.
      realtimeListener?.({
        type: "changed",
        cursor: { epoch: "11111111-1111-4111-8111-111111111111", sequence: 2 },
        threadId: "thread-settle",
        method: "turn/completed",
      });
      assert.equal(tab.controlMode, "idle");
    } finally {
      stopSub();
      await browser.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
