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
import { executeTolerantCheck } from "../src/sidebar-browser-checkable.ts";
import { SidebarBrowserCollabController } from "../src/sidebar-browser-collab.ts";
import { SidebarBrowserTabControlState } from "../src/sidebar-browser-control-state.ts";
import { SidebarBrowserDialogManager } from "../src/sidebar-browser-dialog.ts";
import { executeInBrowserSandbox } from "../src/sidebar-browser-sandbox.ts";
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

  it("aborts actionSignal when a native dialog opens and marks finished sessions inactive", async () => {
    const fakePage = Object.assign(new EventEmitter(), {
      isClosed: () => false,
    });
    const manager = new SidebarBrowserDialogManager(fakePage as never);
    let capturedSignal: AbortSignal | undefined;
    let resolveAction!: () => void;
    const racePromise = manager.raceWithDialog(manager.generation, (actionSignal) => {
      capturedSignal = actionSignal;
      return new Promise<string>((resolve) => {
        resolveAction = () => resolve("stale");
      });
    });

    fakePage.emit("dialog", {
      type: () => "alert",
      message: () => "Wait!",
      defaultValue: () => "",
      accept: async () => undefined,
      dismiss: async () => undefined,
    });

    const outcome = await racePromise;
    assert.equal(outcome.kind, "dialog");
    assert.equal(capturedSignal?.aborted, true);
    resolveAction();
    await manager.dispose();
  });

  it("keeps single-writer mutual exclusion when a stale run finishes or concurrent runs wake up", async () => {
    const broadcasts: SidebarBrowserControlState[] = [];
    const control = new SidebarBrowserTabControlState({
      tabKey: "collab:mutex",
      collabTab: true,
      now: () => Date.now(),
      thinkingHoldMs: 120,
      onBroadcast: (state) => broadcasts.push(state),
      onCollabChange: () => {},
    });

    const run1 = await control.beginAgentRun(
      { threadId: "t1", agentLabel: "A1" },
      () => "http://localhost:3000",
    );
    const run2Promise = control.beginAgentRun(
      { threadId: "t2", agentLabel: "A2" },
      () => "http://localhost:3000",
    );

    // Takeover invalidates run1 and rejects queued run2.
    control.takeover("manual_button", "http://localhost:3000");
    await assert.rejects(() => run2Promise);
    assert.equal(control.controlMode, "user_control");

    // Stale run1.finish() must abort its session signal, mark isFinished, and stay a no-op on control state.
    const broadcastCountAfterTakeover = broadcasts.length;
    run1.finish();
    assert.equal(run1.isFinished, true);
    assert.equal(run1.signal.aborted, true);
    assert.equal(control.controlMode, "user_control");
    assert.equal(broadcasts.length, broadcastCountAfterTakeover);

    // Handback then test concurrent queue re-check when an external abort races with wakeup.
    control.handback("http://localhost:3000");
    const run3 = await control.beginAgentRun(
      { threadId: "t3", agentLabel: "A3" },
      () => "http://localhost:3000",
    );
    const abort4 = new AbortController();
    const run4Promise = control.beginAgentRun(
      { threadId: "t4", agentLabel: "A4", externalSignal: abort4.signal },
      () => "http://localhost:3000",
    );
    const run5Promise = control.beginAgentRun(
      { threadId: "t5", agentLabel: "A5" },
      () => "http://localhost:3000",
    );

    // Finishing run3 wakes run4; aborting run4 right after must reject run4 and still wake run5.
    run3.finish();
    abort4.abort();
    await assert.rejects(() => run4Promise);
    const run5 = await run5Promise;
    assert.equal(control.controlMode, "agent_driving");
    assert.equal(run5.isFinished, false);
    run5.finish();
    assert.equal(run5.isFinished, true);
  });

  it("handles named helper declarations in run-code without miswrapping them as function expressions", async () => {
    const fakePage = {
      url: () => "https://example.test/",
      viewportSize: () => ({ width: 1280, height: 800 }),
      title: async () => "Example",
      keyboard: {},
      mouse: {},
    };

    const helperResult = await executeInBrowserSandbox({
      code: "function helper() { return 41; }\nreturn helper() + 1;",
      page: fakePage as never,
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      assertActive: () => {},
    });
    assert.equal(helperResult.value, 42);

    const arrowResult = await executeInBrowserSandbox({
      code: "async (page) => await page.title()",
      page: fakePage as never,
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      assertActive: () => {},
    });
    assert.equal(arrowResult.value, "Example");

    const anonFnResult = await executeInBrowserSandbox({
      code: "async function(page) { return page.url(); }",
      page: fakePage as never,
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      assertActive: () => {},
    });
    assert.equal(anonFnResult.value, "https://example.test/");

    const namedSingleFnResult = await executeInBrowserSandbox({
      code: "async function main(page) { return await page.title(); };",
      page: fakePage as never,
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      assertActive: () => {},
    });
    assert.equal(namedSingleFnResult.value, "Example");
  });

  it("races handleRunCode against native dialogs and returns pendingDialog immediately", async () => {
    const { tab } = createFakeTab({ collabTab: true });
    try {
      const { page } = await tab.ensurePage();
      const pageAny = page as unknown as Record<string, unknown>;
      let capturedSignal: AbortSignal | undefined;
      pageAny.click = async (_selector: string, opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        page.emit("dialog", {
          type: () => "confirm",
          message: () => "Delete item?",
          defaultValue: () => "",
          accept: async () => undefined,
          dismiss: async () => undefined,
        });
        await new Promise(() => {});
      };
      pageAny.locator = () => ({});
      pageAny.viewportSize = () => ({ width: 1280, height: 800 });

      const fakeBrowser = {
        getTab: (key: string) => (key === tab.key ? tab : undefined),
        listAllTabSummaries: () => [],
      } as unknown as SidebarBrowser;
      const controller = new SidebarBrowserCollabController({ browser: fakeBrowser });

      const startedAt = Date.now();
      const response = await controller.execute({
        command: "run-code",
        callerThreadId: "thread-1",
        originHostId: "local",
        params: { tabKey: tab.key, code: "await page.click('#del');", timeoutMs: 10_000 },
      });
      const elapsedMs = Date.now() - startedAt;

      assert.equal(response.ok, true);
      assert.ok(
        elapsedMs < 2_000,
        `Expected dialog race to return immediately, got ${elapsedMs}ms`,
      );
      assert.equal(capturedSignal?.aborted, true);
      const val = response.value as Record<string, unknown>;
      assert.equal((val.pendingDialog as Record<string, unknown>)?.type, "confirm");
      assert.equal((val.pendingDialog as Record<string, unknown>)?.message, "Delete item?");
    } finally {
      await tab.close();
    }
  });

  it("resolves hidden checkable labels relative to inputLocator (same frame) with XPath escaping", async () => {
    let pageLocatorCalled = false;
    const relativeSelectors: string[] = [];
    let labelClicked = false;
    const fakePage = {
      locator: () => {
        pageLocatorCalled = true;
        throw new Error("Must not query top-level page for iframe label");
      },
    };
    const idWithQuotes = `it's "tricky"`;
    let evalCount = 0;
    const fakeInputLocator = {
      evaluate: async () => {
        evalCount += 1;
        if (evalCount === 1) {
          return {
            isNativeCheckable: true,
            isHiddenCheckable: true,
            inputType: "checkbox",
            checked: false,
            labelTarget: { kind: "for-id" as const, id: idWithQuotes },
            labelBox: { x: 0, y: 0, width: 40, height: 20 },
          };
        }
        return true;
      },
      locator: (selector: string) => {
        relativeSelectors.push(selector);
        return {
          first: () => ({
            click: async () => {
              labelClicked = true;
            },
          }),
        };
      },
    };

    await executeTolerantCheck({
      page: fakePage as never,
      locator: fakeInputLocator as never,
      desired: true,
      force: undefined,
      label: "agree",
      timeoutMs: 1_000,
      signal: new AbortController().signal,
      toTargetRect: (box) => ({ ...box, viewportWidth: 1280, viewportHeight: 800 }),
      reportAction: () => {},
      assertActive: () => {},
    });

    assert.equal(pageLocatorCalled, false);
    assert.equal(labelClicked, true);
    assert.equal(
      relativeSelectors[0],
      `xpath=ancestor::*[last()]//label[@for=concat('it', "'", 's "tricky"')]`,
    );
  });
});
