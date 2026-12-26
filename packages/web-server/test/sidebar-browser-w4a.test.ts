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
import { executeSidebarBrowserStep } from "../src/sidebar-browser-steps.ts";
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

  it("keeps user_control locked within the same turn, implicitly hands back on bound thread turn/started with needsFreshSnapshot, and ignores unrelated threads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-turn-start-"));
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
    const collabEvents: Array<Array<{ tabKey: string; controlMode: string }>> = [];
    const stopCollab = browser.onCollabChanged((tabs) => {
      collabEvents.push(tabs.map((t) => ({ tabKey: t.tabKey, controlMode: t.controlMode })));
    });

    try {
      const { tab } = createFakeTab({ collabTab: true });
      const { page } = await tab.ensurePage();
      const pageAny = page as unknown as Record<string, unknown>;
      let clickCount = 0;
      pageAny.ariaSnapshotJSON = async () => ({
        role: "document",
        children: [{ role: "button", name: "Submit", ref: "e1" }],
      });
      pageAny.evaluate = async () => ({ hasVisibleModal: false, names: [] });
      pageAny.getByRef = () => ({
        boundingBox: async () => ({ x: 0, y: 0, width: 80, height: 30 }),
        evaluate: async () => ({ isNativeCheckable: false }),
        click: async () => {
          clickCount += 1;
        },
      });

      // Register this fake tab under a lightweight browser facade backed by SidebarBrowser's turn-start logic.
      const boundTab = browser.createOrGetTab("collab:turn-start-1", {
        collabTab: true,
        createdByAgent: true,
        boundThreadId: "thread-bound",
        boundAgentLabel: "Agent",
      });
      assert.ok(boundTab);
      boundTab.takeover("manual_button");
      assert.equal(boundTab.controlMode, "user_control");

      // Unrelated thread `turn/started` must NOT release user_control or emit collab changes.
      const eventsBeforeOther = collabEvents.length;
      realtimeListener?.({
        type: "changed",
        cursor: { epoch: "11111111-1111-4111-8111-111111111111", sequence: 10 },
        threadId: "thread-other",
        method: "turn/started",
      });
      assert.equal(boundTab.controlMode, "user_control");
      assert.equal(collabEvents.length, eventsBeforeOther);

      // Bound thread `turn/started` releases user_control -> idle, notifies frontend, and keeps needsFreshSnapshot = true.
      realtimeListener?.({
        type: "changed",
        cursor: { epoch: "11111111-1111-4111-8111-111111111111", sequence: 11 },
        threadId: "thread-bound",
        method: "turn/started",
      });
      assert.equal(boundTab.controlMode, "idle");
      assert.equal(boundTab.needsFreshSnapshot, true);
      assert.ok(collabEvents.length > eventsBeforeOther);
      assert.equal(collabEvents.at(-1)?.[0]?.controlMode, "idle");

      // Controller-level flow: Turn 1 takeover locks same-turn commands -> bound turn/started unlocks
      // with STALE_AFTER_HANDOFF -> snapshot clears stale flag -> click succeeds.
      tab.bindCollab({ threadId: "thread-bound", agentLabel: "Agent" });
      const fakeBrowser = {
        getTab: (key: string) => (key === tab.key ? tab : undefined),
        listAllTabSummaries: () => [tab.summary()],
        notifyThreadTurnStarted: (threadId: string) => (tab.handbackOnTurnStart(threadId) ? 1 : 0),
        notifyThreadTurnSettled: (threadId: string) => (tab.settleThinkingHold(threadId) ? 1 : 0),
      } as unknown as SidebarBrowser;
      const stopSub2 = subscribeSidebarBrowserTurnSettlement(fakeRealtime, fakeBrowser);
      const controller = new SidebarBrowserCollabController({ browser: fakeBrowser });

      try {
        const snap1 = await controller.execute({
          callerThreadId: "thread-bound",
          command: "snapshot",
          params: { tabKey: tab.key },
        });
        assert.equal(snap1.ok, true);

        // User takes over during Turn 1.
        tab.takeover("pointer_input");
        assert.equal(tab.controlMode, "user_control");

        // Same turn: write commands remain strictly blocked with USER_IN_CONTROL and 0 clicks.
        const blockedInTurn1 = await controller.execute({
          callerThreadId: "thread-bound",
          command: "run",
          params: { tabKey: tab.key, steps: [{ action: "click", ref: "e1" }] },
        });
        assert.equal(blockedInTurn1.ok, false);
        assert.equal(blockedInTurn1.error.code, "USER_IN_CONTROL");
        assert.equal(clickCount, 0);

        // Unrelated thread turn/started leaves user_control untouched.
        realtimeListener?.({
          type: "changed",
          cursor: { epoch: "11111111-1111-4111-8111-111111111111", sequence: 12 },
          threadId: "thread-unrelated",
          method: "turn/started",
        });
        assert.equal(tab.controlMode, "user_control");

        // Bound thread starts Turn 2: implicit handback to idle while preserving needsFreshSnapshot.
        realtimeListener?.({
          type: "changed",
          cursor: { epoch: "11111111-1111-4111-8111-111111111111", sequence: 13 },
          threadId: "thread-bound",
          method: "turn/started",
        });
        assert.equal(tab.controlMode, "idle");
        assert.equal(tab.needsFreshSnapshot, true);

        // Using pre-handoff ref in Turn 2 must still fail with STALE_AFTER_HANDOFF.
        const staleInTurn2 = await controller.execute({
          callerThreadId: "thread-bound",
          command: "run",
          params: { tabKey: tab.key, steps: [{ action: "click", ref: "e1" }] },
        });
        assert.equal(staleInTurn2.ok, false);
        assert.equal(staleInTurn2.error.code, "STALE_AFTER_HANDOFF");
        assert.equal(clickCount, 0);

        // Fresh snapshot unlocks refs and normal click succeeds.
        const snap2 = await controller.execute({
          callerThreadId: "thread-bound",
          command: "snapshot",
          params: { tabKey: tab.key },
        });
        assert.equal(snap2.ok, true);
        assert.equal(tab.needsFreshSnapshot, false);

        const clickInTurn2 = await controller.execute({
          callerThreadId: "thread-bound",
          command: "run",
          params: { tabKey: tab.key, steps: [{ action: "click", ref: "e1" }] },
        });
        assert.equal(clickInTurn2.ok, true);
        assert.equal(clickCount, 1);
      } finally {
        stopSub2();
        await tab.close();
      }
    } finally {
      stopCollab();
      stopSub();
      await browser.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("clears chained and detached pending dialogs safely without leaving stale state on navigation error", async () => {
    const fakePage = Object.assign(new EventEmitter(), {
      isClosed: () => false,
    });
    const manager = new SidebarBrowserDialogManager(fakePage as never);

    // Chained dialog where dismissing dialog 1 opens dialog 2, whose dismiss rejects with Not attached error.
    let dismissCount = 0;
    fakePage.emit("dialog", {
      type: () => "confirm",
      message: () => "First dialog",
      defaultValue: () => "",
      accept: async () => undefined,
      dismiss: async () => {
        dismissCount += 1;
        fakePage.emit("dialog", {
          type: () => "alert",
          message: () => "Chained dialog",
          defaultValue: () => "",
          accept: async () => undefined,
          dismiss: async () => {
            dismissCount += 1;
            throw new Error(
              "Protocol error (Page.handleJavaScriptDialog): Not attached to an active page",
            );
          },
        });
      },
    });
    assert.equal(manager.hasPendingDialog, true);

    await manager.clear("navigation");
    assert.equal(dismissCount, 2);
    assert.equal(manager.hasPendingDialog, false);
    assert.equal(manager.pendingDialog, undefined);
    await manager.dispose();

    // Navigation failure in handleOpen must not leave a dirty pendingDialog behind.
    const { tab } = createFakeTab({ collabTab: true });
    try {
      const { page } = await tab.ensurePage();
      const pageAny = page as unknown as Record<string, unknown>;
      pageAny.goto = async () => {
        throw new Error("net::ERR_CONNECTION_REFUSED");
      };
      page.emit("dialog", {
        type: () => "alert",
        message: () => "Stale dialog",
        defaultValue: () => "",
        accept: async () => undefined,
        dismiss: async () => {
          throw new Error(
            "Protocol error (Page.handleJavaScriptDialog): Not attached to an active page",
          );
        },
      });
      assert.equal(tab.pendingDialog?.message, "Stale dialog");

      const fakeBrowser = {
        getTab: (key: string) => (key === tab.key ? tab : undefined),
        createOrGetTab: () => tab,
        listAllTabSummaries: () => [tab.summary()],
      } as unknown as SidebarBrowser;
      const controller = new SidebarBrowserCollabController({ browser: fakeBrowser });

      const failedOpen = await controller.execute({
        callerThreadId: "thread-nav-err",
        command: "open",
        params: { tabKey: tab.key, url: "http://127.0.0.1:1/unreachable" },
      });
      assert.equal(failedOpen.ok, false);
      assert.equal(tab.pendingDialog, undefined);
    } finally {
      await tab.close();
    }
  });

  it("executes select step with either single value string or values string[]", async () => {
    const calls: string[][] = [];
    const fakeLocator = {
      boundingBox: async () => ({ x: 10, y: 10, width: 100, height: 32 }),
      selectOption: async (values: string[]) => {
        calls.push(values);
        return values;
      },
    };
    const fakePage = {
      getByRef: () => fakeLocator,
      locator: () => fakeLocator,
    };
    const { tab } = createFakeTab({ collabTab: true });
    const session = await tab.beginAgentRun({ threadId: "t-select", agentLabel: "Agent" });
    try {
      await executeSidebarBrowserStep({
        tab,
        page: fakePage as never,
        step: { action: "select", ref: "e5", value: "available" },
        session,
        timeoutMs: 5_000,
        assertActive: () => undefined,
        createActionError: (msg) => new Error(msg),
      });
      await executeSidebarBrowserStep({
        tab,
        page: fakePage as never,
        step: { action: "select", selector: "#multi", values: ["a", "b"] },
        session,
        timeoutMs: 5_000,
        assertActive: () => undefined,
        createActionError: (msg) => new Error(msg),
      });
      assert.deepEqual(calls, [["available"], ["a", "b"]]);
    } finally {
      session.finish();
      await tab.close();
    }
  });

  it("cleans up tab state and listeners on attachPage failure and removes failed popup tabs unconditionally", async () => {
    const fakeCdp = Object.assign(new EventEmitter(), {
      send: async (command: string) => {
        if (command === "Page.enable") {
          throw new Error("Target closed during Page.enable");
        }
        return {};
      },
      detach: async () => undefined,
    });
    const fakeContext = {
      newCDPSession: async () => fakeCdp,
      newPage: async () => fakePage,
    };
    const fakePage = Object.assign(new EventEmitter(), {
      close: async () => undefined,
      isClosed: () => false,
      context: () => fakeContext,
      frames: () => [],
      mainFrame: () => undefined,
      exposeBinding: async () => undefined,
      url: () => "https://example.test/",
      title: async () => "Example",
    });

    const tab = new SidebarBrowserTab(
      "collab:attach-fail",
      async () => fakeContext as unknown as BrowserContext,
      DEFAULT_SIDEBAR_BROWSER_QUALITY,
      () => {},
      { collabTab: true },
    );

    await assert.rejects(() => tab.ensurePage(), /Target closed during Page\.enable/);
    assert.equal(tab.hasPage, false);
    assert.equal(tab.currentPage, undefined);
    assert.equal(tab.diagnostics, undefined);
    assert.equal(tab.dialogManager, undefined);
    assert.equal(tab.pageInstanceId, undefined);
    for (const event of fakePage.eventNames()) {
      assert.equal(
        fakePage.listenerCount(event),
        0,
        `Expected page listener '${String(event)}' to be detached`,
      );
    }
    for (const event of fakeCdp.eventNames()) {
      assert.equal(
        fakeCdp.listenerCount(event),
        0,
        `Expected cdp listener '${String(event)}' to be detached`,
      );
    }

    // Verify popup() unconditionally removes adopted tab even if adoptPage rejects while hasPage is true.
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-popup-fail-"));
    const browser = new SidebarBrowser({
      profileDirectory: join(dir, "profile"),
      artifactsDirectory: join(dir, "artifacts"),
    });
    try {
      const { tab: openerTab } = createFakeTab({ collabTab: true });
      const { page: openerPage } = await openerTab.ensurePage();
      const browserInternal = browser as unknown as {
        tabs: Map<string, SidebarBrowserTab>;
        popup(page: unknown): Promise<void>;
        createTab: SidebarBrowser["createOrGetTab"];
      };
      browserInternal.tabs.set(openerTab.key, openerTab);

      let adoptedKey: string | undefined;
      let adoptedCloseCalls = 0;
      const origCreateTab = browserInternal.createTab.bind(browser);
      browserInternal.createTab = (key, init) => {
        const created = origCreateTab(key, init);
        if (created) {
          adoptedKey = key;
          Object.defineProperty(created, "hasPage", { get: () => true });
          created.adoptPage = async () => {
            throw new Error("Simulated post-attach failure");
          };
          const origClose = created.close.bind(created);
          created.close = async () => {
            adoptedCloseCalls += 1;
            await origClose();
          };
        }
        return created;
      };

      const fakePopup = {
        opener: async () => openerPage,
        url: () => "https://example.test/popup",
        close: async () => undefined,
      };
      await browserInternal.popup(fakePopup);

      assert.ok(adoptedKey);
      assert.equal(browser.getTab(adoptedKey), undefined);
      assert.equal(adoptedCloseCalls, 1);
      await openerTab.close();
    } finally {
      await browser.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent dialog clear() calls so takeover and same-tick navigation wait for dismiss", async () => {
    let resolveDismiss!: () => void;
    const dismissPending = new Promise<void>((resolve) => {
      resolveDismiss = resolve;
    });
    let dismissCalls = 0;

    const fakePage = Object.assign(new EventEmitter(), {
      isClosed: () => false,
    });
    const manager = new SidebarBrowserDialogManager(fakePage as never);
    fakePage.emit("dialog", {
      type: () => "confirm",
      message: () => "Leave page?",
      defaultValue: () => "",
      accept: async () => undefined,
      dismiss: async () => {
        dismissCalls += 1;
        await dismissPending;
      },
    });

    let secondResolved = false;
    const firstClear = manager.clear("user_takeover");
    const secondClear = manager.clear("navigation").then(() => {
      secondResolved = true;
    });
    await setImmediate();
    assert.equal(dismissCalls, 1);
    assert.equal(secondResolved, false);

    resolveDismiss();
    await Promise.all([firstClear, secondClear]);
    assert.equal(secondResolved, true);
    assert.equal(manager.hasPendingDialog, false);
    await manager.dispose();

    // Tab-level same-tick takeover + navigate must wait for in-flight dismiss before calling page.goto.
    const { tab, attachViewer } = createFakeTab({ collabTab: true });
    try {
      const { page } = await tab.ensurePage();
      let resolveTabDismiss!: () => void;
      const tabDismissPending = new Promise<void>((resolve) => {
        resolveTabDismiss = resolve;
      });
      let gotoCalled = false;
      (page as unknown as { goto: () => Promise<void> }).goto = async () => {
        gotoCalled = true;
      };
      page.emit("dialog", {
        type: () => "alert",
        message: () => "Blocking alert",
        defaultValue: () => "",
        accept: async () => undefined,
        dismiss: async () => {
          await tabDismissPending;
        },
      });
      const session = await tab.beginAgentRun({ threadId: "t-race", agentLabel: "Agent" });
      const viewer = attachViewer();
      viewer.receive({ type: "navigate", url: "https://example.test/next" });
      await setImmediate();
      assert.equal(tab.controlMode, "user_control");
      assert.equal(gotoCalled, false);

      resolveTabDismiss();
      await waitForCondition(() => gotoCalled);
      session.finish();
    } finally {
      await tab.close();
    }
  });
});
