import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { BrowserContext } from "playwright-core";
import type { WebSocket } from "ws";
import {
  SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE,
  SIDEBAR_BROWSER_BRIDGE_DIR,
} from "@codexhost/shared-contracts";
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
import { captureTabScreenshotViaCdp } from "../src/sidebar-browser-popup.ts";
import {
  DEFAULT_SANDBOX_ACTION_TIMEOUT_MS,
  executeInBrowserSandbox,
} from "../src/sidebar-browser-sandbox.ts";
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
          if (command === "Page.captureScreenshot") {
            return {
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X8sAAAAASUVORK5CYII=",
            };
          }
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
    evaluate: async () => undefined,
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

  it("keeps surviving bridge discoverable after a second shared-dataDir bridge exits cleanly and prunes stale dead-PID descriptors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-multi-"));
    const legacyPath = join(dir, SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE);
    const bridgeDir = join(dir, SIDEBAR_BROWSER_BRIDGE_DIR);
    const makeController = (label: string) =>
      ({
        execute: async () => ({ ok: true, value: { from: label } }),
      }) as unknown as SidebarBrowserCollabController;

    const resident = await startSidebarBrowserBridge({
      controller: makeController("resident"),
      dataDirectory: dir,
    });
    const transient = await startSidebarBrowserBridge({
      controller: makeController("transient"),
      dataDirectory: dir,
    });

    try {
      // Both instances publish distinct 0600 per-instance descriptors under sidebar-browser-bridges/.
      assert.notEqual(resident.descriptorPath, transient.descriptorPath);
      if (process.platform !== "win32") {
        assert.equal((await stat(resident.descriptorPath)).mode & 0o777, 0o600);
        assert.equal((await stat(transient.descriptorPath)).mode & 0o777, 0o600);
      }

      // Closing the newer transient instance must keep the resident's per-instance file
      // and restore the legacy single-file pointer to the surviving resident instance.
      await transient.close();
      await assert.rejects(() => stat(transient.descriptorPath));
      const residentOnDisk = JSON.parse(await readFile(resident.descriptorPath, "utf8")) as {
        instanceId: string;
        endpoint: string;
      };
      assert.equal(residentOnDisk.instanceId, resident.descriptor.instanceId);

      const healedLegacy = JSON.parse(await readFile(legacyPath, "utf8")) as {
        instanceId: string;
        endpoint: string;
      };
      assert.equal(healedLegacy.instanceId, resident.descriptor.instanceId);
      assert.equal(healedLegacy.endpoint, resident.descriptor.endpoint);

      // Plant a stale dead-PID descriptor in sidebar-browser-bridges/ and start a new bridge:
      // the dead-PID file is pruned while the live resident descriptor stays intact.
      const deadPath = join(bridgeDir, "bridge-999999-dead-inst.json");
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        deadPath,
        JSON.stringify({
          version: 1,
          instanceId: "dead-inst",
          pid: 999999,
          endpoint: "http://127.0.0.1:43210",
          token: "a".repeat(64),
          startedAt: Date.now() - 60_000,
        }),
        { mode: 0o600 },
      );

      const third = await startSidebarBrowserBridge({
        controller: makeController("third"),
        dataDirectory: dir,
        isProcessAlive: (pid) => pid === process.pid,
      });
      try {
        await assert.rejects(() => stat(deadPath));
        assert.ok(await stat(resident.descriptorPath));
        assert.ok(await stat(third.descriptorPath));
      } finally {
        await third.close();
      }

      // After third exits, legacy pointer still heals back to resident.
      const healedAgain = JSON.parse(await readFile(legacyPath, "utf8")) as {
        instanceId: string;
      };
      assert.equal(healedAgain.instanceId, resident.descriptor.instanceId);
    } finally {
      await transient.close();
      await resident.close();
      await assert.rejects(() => stat(legacyPath));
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

      // Collaborative tabs default to a fixed 1280x800 desktop viewport unaffected by viewer resize.
      assert.equal(tab.viewportMode, "fixed");
      assert.deepEqual(tab.currentViewport(), { width: 1280, height: 800 });

      viewer.receive({ type: "viewport", width: 700, height: 820 });
      await setImmediate();
      assert.equal(tab.viewportMode, "fixed");
      assert.deepEqual(tab.currentViewport(), { width: 1280, height: 800 });

      // Calling `--viewport auto` opts into fill-height using the latest viewer dimensions.
      await tab.applyAgentViewport({ viewportMode: "auto" });
      assert.equal(tab.viewportMode, "auto");
      assert.equal(tab.devicePreset, "desktop");
      assert.deepEqual(tab.currentViewport(), { width: 1280, height: 1499 });

      // Dragging the sidebar recalculates height dynamically while in auto mode.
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

  it("holds gentle thinking state between commands, expires to idle, settles on turn completion, and yields immediately to takeover", async (t) => {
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
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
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

      const delta = { type: "item-delta", threadId: "thread-settle" };
      t.mock.timers.tick(8_000);
      const revision = tab.currentControlState().revision;
      realtimeListener?.(delta);
      t.mock.timers.tick(8_000);
      assert.equal(tab.controlMode, "agent_driving");
      realtimeListener?.({ ...delta, type: "changed", method: "item/started" });
      t.mock.timers.tick(8_000);
      assert.equal(tab.controlMode, "agent_driving");
      assert.equal(tab.currentControlState().revision, revision);

      // Matching thread turn completion immediately settles thinking hold to idle.
      realtimeListener?.({
        type: "changed",
        cursor: { epoch: "11111111-1111-4111-8111-111111111111", sequence: 2 },
        threadId: "thread-settle",
        method: "turn/completed",
      });
      assert.equal(tab.controlMode, "idle");
      realtimeListener?.(delta);
      assert.equal(tab.controlMode, "idle");

      const startHold = async () => {
        const run = await tab.beginAgentRun({ threadId: delta.threadId, agentLabel: "Agent" });
        run.finish();
      };
      await startHold();
      t.mock.timers.tick(8_000);
      realtimeListener?.({ ...delta, threadId: "thread-other" });
      t.mock.timers.tick(4_000);
      assert.equal(tab.controlMode, "idle");
      const inFlight = await tab.beginAgentRun({ threadId: delta.threadId, agentLabel: "Agent" });
      realtimeListener?.({ ...delta, type: "changed", method: "thread/closed" });
      assert.equal(tab.controlMode, "idle");
      inFlight.finish();
      assert.equal(tab.controlMode, "idle");

      await startHold();
      tab.takeover("pointer_input");
      realtimeListener?.(delta);
      realtimeListener?.({ ...delta, type: "changed", method: "turn/completed" });
      t.mock.timers.tick(12_000);
      assert.equal(tab.controlMode, "user_control");
    } finally {
      stopSub();
      await browser.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("holds thread screenshots across observations but keeps standalone client holds short", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-shot-"));
    const { tab } = createFakeTab();
    const controller = new SidebarBrowserCollabController({
      browser: { getTab: () => tab } as unknown as SidebarBrowser,
    });
    const callerThreadId = "thread-shot";
    const params = { tabKey: tab.key, out: join(dir, "shot.png") };
    const screenshot = () => controller.execute({ callerThreadId, command: "screenshot", params });
    try {
      await tab.ensurePage();
      tab.bindCollab({ threadId: callerThreadId });
      t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
      assert.equal((await screenshot()).ok, true);
      const state = tab.currentControlState();
      assert.equal(state.mode, "agent_driving");
      assert.equal(state.actionKind, "snapshot");
      t.mock.timers.tick(80_000);
      for (const command of ["console", "network", "status"] as const) {
        const result = await controller.execute({
          callerThreadId,
          command,
          params: { tabKey: tab.key },
        });
        assert.equal(result.ok, true);
        t.mock.timers.tick(80_000);
        assert.equal(tab.controlMode, "agent_driving", command);
      }
      t.mock.timers.tick(40_000);
      assert.equal(tab.controlMode, "idle");
      tab.takeover("manual_button");
      assert.equal((await screenshot()).ok, true);
      assert.equal(tab.controlMode, "user_control");
      tab.handback();
      const run = await tab.beginAgentRun({ threadId: "client:cli", agentLabel: "CLI" });
      run.finish();
      t.mock.timers.tick(11_999);
      assert.equal(tab.controlMode, "agent_driving");
      t.mock.timers.tick(1);
      assert.equal(tab.controlMode, "idle");
    } finally {
      await tab.close();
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

  it("cancels only the settled thread's waiters on settleThinkingHold and wakes other queued threads", async () => {
    const control = new SidebarBrowserTabControlState({
      tabKey: "collab:cross-thread-settle",
      collabTab: true,
      now: () => Date.now(),
      thinkingHoldMs: 120,
      onBroadcast: () => {},
      onCollabChange: () => {},
    });

    const runA = await control.beginAgentRun(
      { threadId: "thread-a", agentLabel: "A" },
      () => "http://localhost:3000",
    );
    const queuedA = control.beginAgentRun(
      { threadId: "thread-a", agentLabel: "A" },
      () => "http://localhost:3000",
    );
    const queuedB = control.beginAgentRun(
      { threadId: "thread-b", agentLabel: "B" },
      () => "http://localhost:3000",
    );
    const queuedC = control.beginAgentRun(
      { threadId: "thread-c", agentLabel: "C" },
      () => "http://localhost:3000",
    );

    // Settling queued thread-c while thread-a is active rejects only thread-c.
    assert.equal(control.settleThinkingHold("thread-c", "http://localhost:3000"), true);
    await assert.rejects(() => queuedC);
    assert.equal(runA.signal.aborted, false);
    assert.equal(control.controlMode, "agent_driving");

    // Settling active thread-a aborts runA and thread-a's queued waiter, while preserving thread-b.
    assert.equal(control.settleThinkingHold("thread-a", "http://localhost:3000"), true);
    assert.equal(runA.signal.aborted, true);
    await assert.rejects(() => queuedA);

    // When runA finishes, thread-b wakes cleanly instead of receiving ACTION_FAILED.
    runA.finish();
    const runB = await queuedB;
    assert.equal(control.controlMode, "agent_driving");
    assert.equal(runB.isFinished, false);
    runB.finish();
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

  it("supports sandbox page.screenshot, page.setViewport, page.waitForFunction (no JSHandle leak), and locator.or/and/all/allInnerTexts/allTextContents", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-sandbox-ext-"));
    try {
      // 1. Direct sandbox checks: waitForFunction JSHandle disposal, locator.or/and/all/allInnerTexts/allTextContents
      let handleDisposed = false;
      let badHandleDisposed = false;
      let waitCallArgs: unknown[] = [];

      const createFakeRawLocator = (label: string): Record<string, unknown> => ({
        __label: label,
        or(other: { __label?: string }) {
          return createFakeRawLocator(`${label}|${other.__label ?? "?"}`);
        },
        and(other: { __label?: string }) {
          return createFakeRawLocator(`${label}&${other.__label ?? "?"}`);
        },
        async all() {
          return [createFakeRawLocator(`${label}[0]`), createFakeRawLocator(`${label}[1]`)];
        },
        async innerText() {
          return `text:${label}`;
        },
        async allInnerTexts(...extra: unknown[]) {
          assert.equal(extra.length, 0, "allInnerTexts must not receive forged option args");
          return [`inner:${label}:a`, `inner:${label}:b`];
        },
        async allTextContents(...extra: unknown[]) {
          assert.equal(extra.length, 0, "allTextContents must not receive forged option args");
          return [`content:${label}:a`, `content:${label}:b`];
        },
      });

      const fakePageA = {
        url: () => "https://example.test/",
        viewportSize: () => ({ width: 1280, height: 800 }),
        locator: (sel: string) => createFakeRawLocator(sel),
        waitForFunction: async (fn: unknown, arg: unknown, opts: unknown) => {
          waitCallArgs = [fn, arg, opts];
          if (arg === "unserializable") {
            return {
              jsonValue: async () => {
                throw new Error("Circular structure");
              },
              dispose: async () => {
                badHandleDisposed = true;
              },
            };
          }
          return {
            jsonValue: async () => ({ ready: true, seenArg: arg }),
            dispose: async () => {
              handleDisposed = true;
            },
            evaluate: () => "MUST_NOT_LEAK",
          };
        },
        keyboard: {},
        mouse: {},
      };

      const sandboxRes = await executeInBrowserSandbox({
        code: `
          const a = page.locator('.a');
          const b = page.locator('.b');
          const combinedOr = await a.or(b).innerText();
          const combinedAnd = await a.and(b).innerText();
          const list = await a.all();
          const listIsVmArray = Array.isArray(list) && (list instanceof Array) && list.constructor === Array;
          const itemTexts = [];
          for (const item of list) {
            itemTexts.push(await item.innerText());
          }
          const allInner = await a.allInnerTexts();
          const allText = await a.allTextContents();
          const waitVal = await page.waitForFunction((x) => x, { n: 3 }, { polling: 50 });
          const waitLeaksHandle = typeof waitVal.dispose === 'function' || typeof waitVal.evaluate === 'function';
          const waitUnserializable = await page.waitForFunction('true', 'unserializable');
          return {
            combinedOr,
            combinedAnd,
            listIsVmArray,
            itemTexts,
            allInner,
            allText,
            waitVal,
            waitLeaksHandle,
            waitUnserializableDefined: waitUnserializable !== undefined,
          };
        `,
        page: fakePageA as never,
        signal: new AbortController().signal,
        timeoutMs: 15_000,
        assertActive: () => {},
      });

      assert.deepEqual(sandboxRes.value, {
        combinedOr: "text:.a|.b",
        combinedAnd: "text:.a&.b",
        listIsVmArray: true,
        itemTexts: ["text:.a[0]", "text:.a[1]"],
        allInner: ["inner:.a:a", "inner:.a:b"],
        allText: ["content:.a:a", "content:.a:b"],
        waitVal: { ready: true, seenArg: { n: 3 } },
        waitLeaksHandle: false,
        waitUnserializableDefined: false,
      });
      assert.equal(handleDisposed, true);
      assert.equal(badHandleDisposed, true);
      assert.equal((waitCallArgs[2] as { timeout?: number })?.timeout, undefined);

      // 2. locator.or / locator.and reject forged objects and cross-page locators
      await assert.rejects(
        () =>
          executeInBrowserSandbox({
            code: `page.locator('.a').or({ click: () => {} });`,
            page: fakePageA as never,
            signal: new AbortController().signal,
            timeoutMs: 5_000,
            assertActive: () => {},
          }),
        /same sandbox page/,
      );
      await assert.rejects(
        () =>
          executeInBrowserSandbox({
            code: `page.locator('.a').and({ click: () => {} });`,
            page: fakePageA as never,
            signal: new AbortController().signal,
            timeoutMs: 5_000,
            assertActive: () => {},
          }),
        /same sandbox page/,
      );

      // Cross-page locator proxy created in another sandbox must be rejected by locatorRegistry.
      let locatorProxyA:
        { or: (other: unknown) => unknown; and: (other: unknown) => unknown } | undefined;
      let locatorProxyB: unknown;
      await executeInBrowserSandbox({
        code: `await page.evaluate(page.locator('.a'));`,
        page: {
          ...fakePageA,
          evaluate: async (arg: unknown) => {
            locatorProxyA = arg as typeof locatorProxyA;
            return null;
          },
        } as never,
        signal: new AbortController().signal,
        timeoutMs: 5_000,
        assertActive: () => {},
      });
      await executeInBrowserSandbox({
        code: `await page.evaluate(page.locator('.foreign'));`,
        page: {
          ...fakePageA,
          evaluate: async (arg: unknown) => {
            locatorProxyB = arg;
            return null;
          },
        } as never,
        signal: new AbortController().signal,
        timeoutMs: 5_000,
        assertActive: () => {},
      });
      assert.ok(locatorProxyA && locatorProxyB);
      assert.throws(() => locatorProxyA!.or(locatorProxyB), /same sandbox page/);
      assert.throws(() => locatorProxyA!.and(locatorProxyB), /same sandbox page/);

      const controllerTab = createFakeTab({ collabTab: true });
      try {
        const { page } = await controllerTab.tab.ensurePage();
        const pageAny = page as unknown as Record<string, unknown>;
        pageAny.locator = (sel: string) => createFakeRawLocator(sel);
        pageAny.viewportSize = () => controllerTab.tab.currentViewport();
        pageAny.ariaSnapshotJSON = async () => ({ role: "document", children: [] });

        const fakeBrowser = {
          getTab: (key: string) => (key === controllerTab.tab.key ? controllerTab.tab : undefined),
          listAllTabSummaries: () => [controllerTab.tab.summary()],
        } as unknown as SidebarBrowser;
        const controller = new SidebarBrowserCollabController({ browser: fakeBrowser });

        // 3. page.setViewport + page.screenshot (local custom out & Playwright path alias + remote peer confined to artifactsDirectory)
        const localOut = join(dir, "custom", "phone.png");
        const localPathOut = join(dir, "custom", "desktop-path.png");
        const localSameOut = join(dir, "custom", "same.png");
        const localRun = await controller.execute({
          callerThreadId: "thread-vp-shot",
          originHostId: "local",
          command: "run-code",
          params: {
            tabKey: controllerTab.tab.key,
            noSnapshot: true,
            code: `
              const phone = await page.setViewport("phone");
              const phoneShot = await page.screenshot({ out: ${JSON.stringify(localOut)} });
              const pathShot = await page.screenshot({ path: ${JSON.stringify(localPathOut)}, fullPage: false });
              const sameShot = await page.screenshot({ out: ${JSON.stringify(localSameOut)}, path: ${JSON.stringify(localSameOut)} });
              const custom = await page.setViewport({ width: 1024, height: 700 });
              const desktop = await page.setViewport("desktop");
              const autoVp = await page.setViewport("auto");
              return { phone, phoneShot, pathShot, sameShot, custom, desktop, autoVp };
            `,
          },
        });
        assert.equal(localRun.ok, true);
        const val = localRun.value as {
          result: {
            phone: Record<string, unknown>;
            phoneShot: Record<string, unknown>;
            pathShot: Record<string, unknown>;
            sameShot: Record<string, unknown>;
            custom: Record<string, unknown>;
            desktop: Record<string, unknown>;
            autoVp: Record<string, unknown>;
          };
          observation: Record<string, unknown>;
        };
        assert.deepEqual(val.result.phone, {
          width: 390,
          height: 844,
          device: "phone",
          viewportMode: "fixed",
        });
        assert.equal(val.result.phoneShot.file, localOut);
        assert.equal(val.result.phoneShot.device, "phone");
        assert.equal(val.result.phoneShot.width, 1);
        assert.equal(val.result.phoneShot.height, 1);
        assert.ok((await readFile(localOut)).byteLength > 0);
        assert.equal(val.result.pathShot.file, localPathOut);
        assert.ok((await readFile(localPathOut)).byteLength > 0);
        assert.equal(val.result.sameShot.file, localSameOut);
        assert.ok((await readFile(localSameOut)).byteLength > 0);
        assert.deepEqual(val.result.custom, {
          width: 1024,
          height: 700,
          device: "phone",
          viewportMode: "fixed",
        });
        assert.equal(val.result.desktop.device, "desktop");
        assert.equal(val.result.autoVp.viewportMode, "auto");
        assert.equal(val.observation.snapshot, undefined);

        // Conflicting { out, path } or empty { path } must reject with a clear error
        const conflictingShot = await controller.execute({
          callerThreadId: "thread-vp-shot",
          originHostId: "local",
          command: "run-code",
          params: {
            tabKey: controllerTab.tab.key,
            noSnapshot: true,
            code: `return await page.screenshot({ out: "/tmp/a.png", path: "/tmp/b.png" });`,
          },
        });
        assert.equal(conflictingShot.ok, false);
        assert.match(conflictingShot.error.message, /conflicting/i);

        const invalidPathShot = await controller.execute({
          callerThreadId: "thread-vp-shot",
          originHostId: "local",
          command: "run-code",
          params: {
            tabKey: controllerTab.tab.key,
            noSnapshot: true,
            code: `return await page.screenshot({ path: "   " });`,
          },
        });
        assert.equal(invalidPathShot.ok, false);
        assert.match(invalidPathShot.error.message, /path/i);

        // Remote peer screenshot MUST ignore external `out` and `path` and stay strictly under tab.artifactsDirectory
        const escapedOut = join(dir, "must-not-write.png");
        const escapedPath = join(dir, "must-not-write-path.png");
        const remoteRun = await controller.execute({
          callerThreadId: "thread-vp-shot",
          originHostId: "remote-peer:peer-1",
          command: "run-code",
          params: {
            tabKey: controllerTab.tab.key,
            noSnapshot: true,
            code: `return {
              byOut: await page.screenshot({ out: ${JSON.stringify(escapedOut)} }),
              byPath: await page.screenshot({ path: ${JSON.stringify(escapedPath)} }),
            };`,
          },
        });
        assert.equal(remoteRun.ok, true);
        const remoteShots = (
          remoteRun.value as { result: { byOut: { file: string }; byPath: { file: string } } }
        ).result;
        assert.ok(remoteShots.byOut.file.startsWith(controllerTab.tab.artifactsDirectory));
        assert.ok(remoteShots.byPath.file.startsWith(controllerTab.tab.artifactsDirectory));
        await assert.rejects(() => stat(escapedOut));
        await assert.rejects(() => stat(escapedPath));

        // Invalid setViewport arguments throw clear Error
        for (const badExpr of [
          `await page.setViewport("tablet")`,
          `await page.setViewport({ width: 0, height: 800 })`,
          `await page.setViewport({ width: 12.5, height: 800 })`,
          `await page.setViewport({ width: 5000, height: 800 })`,
        ]) {
          const badRes = await controller.execute({
            callerThreadId: "thread-vp-shot",
            originHostId: "local",
            command: "run-code",
            params: { tabKey: controllerTab.tab.key, noSnapshot: true, code: badExpr },
          });
          assert.equal(badRes.ok, false, `Expected failure for ${badExpr}`);
        }
      } finally {
        await controllerTab.tab.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("applies 6000ms fast-fail default timeout to sandbox actions & reads while preserving explicit overrides and long waits", async () => {
    const recorded: Array<{ method: string; args: unknown[] }> = [];
    const record = (method: string, ret: unknown = undefined) => {
      return async (...args: unknown[]) => {
        recorded.push({ method, args });
        return ret;
      };
    };

    const fakeLocator = {
      click: record("locator.click"),
      innerText: record("locator.innerText", "hello"),
      getAttribute: record("locator.getAttribute", "val"),
      boundingBox: record("locator.boundingBox", { x: 1, y: 2, width: 3, height: 4 }),
      isVisible: record("locator.isVisible", true),
      dragTo: record("locator.dragTo"),
      waitFor: record("locator.waitFor"),
      count: record("locator.count", 2),
      allInnerTexts: record("locator.allInnerTexts", ["a"]),
      allTextContents: record("locator.allTextContents", ["a"]),
      first() {
        return fakeLocator;
      },
    };

    const fakePage = {
      url: () => "https://example.test/",
      viewportSize: () => ({ width: 1280, height: 800 }),
      locator: () => fakeLocator,
      click: record("page.click"),
      innerText: record("page.innerText", "hi"),
      getAttribute: record("page.getAttribute", "attr"),
      goto: record("page.goto"),
      reload: record("page.reload"),
      goBack: record("page.goBack"),
      goForward: record("page.goForward"),
      waitForLoadState: record("page.waitForLoadState"),
      waitForURL: record("page.waitForURL"),
      waitForFunction: record("page.waitForFunction", {
        jsonValue: async () => true,
        dispose: async () => {},
      }),
      keyboard: {},
      mouse: {},
    };

    await executeInBrowserSandbox({
      code: `
        const loc = page.locator('#x');
        const dst = page.locator('#y');
        await page.click('#a');
        await page.click('#a', { timeout: 11000 });
        await page.innerText('#a');
        await page.getAttribute('#a', 'href');
        await page.getAttribute('#a', 'href', { timeout: 9500 });
        await loc.click();
        await loc.click({ timeout: 9000 });
        await loc.dragTo(dst);
        await loc.dragTo(dst, { timeout: 12000 });
        await loc.innerText();
        await loc.getAttribute('data-id');
        await loc.boundingBox();
        await loc.isVisible();
        await loc.count();
        await loc.allInnerTexts();
        await loc.allTextContents();
        await loc.waitFor();
        await page.goto('https://example.test/next');
        await page.reload();
        await page.goBack();
        await page.goForward();
        await page.waitForLoadState('networkidle');
        await page.waitForURL('**/next');
        await page.waitForSelector('#ready');
        await page.waitForFunction(() => true);
      `,
      page: fakePage as never,
      signal: new AbortController().signal,
      timeoutMs: 15_000,
      assertActive: () => {},
    });

    const byMethod = (method: string) => recorded.filter((entry) => entry.method === method);
    assert.equal(
      (byMethod("page.click")[0]!.args[1] as { timeout?: number }).timeout,
      DEFAULT_SANDBOX_ACTION_TIMEOUT_MS,
    );
    assert.equal((byMethod("page.click")[1]!.args[1] as { timeout?: number }).timeout, 11_000);
    assert.equal(
      (byMethod("page.innerText")[0]!.args[1] as { timeout?: number }).timeout,
      DEFAULT_SANDBOX_ACTION_TIMEOUT_MS,
    );
    assert.equal(
      (byMethod("page.getAttribute")[0]!.args[2] as { timeout?: number }).timeout,
      DEFAULT_SANDBOX_ACTION_TIMEOUT_MS,
    );
    assert.equal(
      (byMethod("page.getAttribute")[1]!.args[2] as { timeout?: number }).timeout,
      9_500,
    );
    assert.equal(
      (byMethod("locator.click")[0]!.args[0] as { timeout?: number }).timeout,
      DEFAULT_SANDBOX_ACTION_TIMEOUT_MS,
    );
    assert.equal((byMethod("locator.click")[1]!.args[0] as { timeout?: number }).timeout, 9_000);
    assert.equal(
      (byMethod("locator.dragTo")[0]!.args[1] as { timeout?: number }).timeout,
      DEFAULT_SANDBOX_ACTION_TIMEOUT_MS,
    );
    assert.equal((byMethod("locator.dragTo")[1]!.args[1] as { timeout?: number }).timeout, 12_000);
    assert.equal(
      (byMethod("locator.innerText")[0]!.args[0] as { timeout?: number }).timeout,
      DEFAULT_SANDBOX_ACTION_TIMEOUT_MS,
    );
    assert.equal(
      (byMethod("locator.getAttribute")[0]!.args[1] as { timeout?: number }).timeout,
      DEFAULT_SANDBOX_ACTION_TIMEOUT_MS,
    );
    assert.equal(
      (byMethod("locator.boundingBox")[0]!.args[0] as { timeout?: number }).timeout,
      DEFAULT_SANDBOX_ACTION_TIMEOUT_MS,
    );
    assert.equal(
      (byMethod("locator.isVisible")[0]!.args[0] as { timeout?: number }).timeout,
      DEFAULT_SANDBOX_ACTION_TIMEOUT_MS,
    );

    // Zero-option read methods must never receive forged options arguments
    assert.equal(byMethod("locator.count")[0]!.args.length, 0);
    assert.equal(byMethod("locator.allInnerTexts")[0]!.args.length, 0);
    assert.equal(byMethod("locator.allTextContents")[0]!.args.length, 0);

    // Navigation & explicit waits must NOT be shrunk to 6s
    assert.equal(
      (byMethod("locator.waitFor")[0]!.args[0] as { timeout?: number }).timeout,
      undefined,
    );
    assert.equal(
      (byMethod("locator.waitFor")[1]!.args[0] as { timeout?: number }).timeout,
      undefined,
    );
    assert.equal((byMethod("page.goto")[0]!.args[1] as { timeout?: number }).timeout, undefined);
    assert.equal((byMethod("page.reload")[0]!.args[0] as { timeout?: number }).timeout, undefined);
    assert.equal((byMethod("page.goBack")[0]!.args[0] as { timeout?: number }).timeout, undefined);
    assert.equal(
      (byMethod("page.goForward")[0]!.args[0] as { timeout?: number }).timeout,
      undefined,
    );
    assert.equal(
      (byMethod("page.waitForLoadState")[0]!.args[1] as { timeout?: number }).timeout,
      undefined,
    );
    assert.equal(
      (byMethod("page.waitForURL")[0]!.args[1] as { timeout?: number }).timeout,
      undefined,
    );
    assert.equal(
      (byMethod("page.waitForFunction")[0]!.args[2] as { timeout?: number }).timeout,
      undefined,
    );
  });

  it("skips snapshot capture on run-code --no-snapshot while preserving error diagnostics radar", async () => {
    const { tab } = createFakeTab({ collabTab: true });
    try {
      const { page } = await tab.ensurePage();
      const pageAny = page as unknown as Record<string, unknown>;
      let snapshotCalls = 0;
      pageAny.ariaSnapshotJSON = async () => {
        snapshotCalls += 1;
        return { role: "document", children: [{ role: "heading", name: "Demo" }] };
      };
      pageAny.viewportSize = () => ({ width: 1280, height: 800 });

      const fakeBrowser = {
        getTab: (key: string) => (key === tab.key ? tab : undefined),
        listAllTabSummaries: () => [tab.summary()],
      } as unknown as SidebarBrowser;
      const controller = new SidebarBrowserCollabController({ browser: fakeBrowser });

      // Trigger a real console error and uncaught pageerror inside run-code with noSnapshot: true
      pageAny.evaluate = async () => {
        page.emit("console", {
          type: () => "error",
          text: () => "boom-console-error",
          location: () => ({ url: "https://example.test/", lineNumber: 1, columnNumber: 1 }),
        });
        page.emit("pageerror", new Error("boom-page-error"));
        return "done";
      };

      const noSnapRes = await controller.execute({
        callerThreadId: "thread-nosnap",
        command: "run-code",
        params: {
          tabKey: tab.key,
          noSnapshot: true,
          code: `return await page.evaluate(() => 'done');`,
        },
      });
      assert.equal(noSnapRes.ok, true);
      assert.equal(
        snapshotCalls,
        0,
        "noSnapshot: true must not call captureSidebarBrowserSnapshot",
      );
      const val = noSnapRes.value as {
        result: unknown;
        observation: {
          hasErrors: boolean;
          consoleErrors: string[];
          pageErrors: string[];
          snapshot?: unknown;
        };
      };
      assert.equal(val.result, "done");
      assert.equal(val.observation.snapshot, undefined);
      assert.equal(val.observation.hasErrors, true);
      assert.ok(val.observation.consoleErrors.some((msg) => msg.includes("boom-console-error")));
      assert.ok(val.observation.pageErrors.some((msg) => msg.includes("boom-page-error")));

      // Default (without noSnapshot) still captures snapshot normally
      const defaultRes = await controller.execute({
        callerThreadId: "thread-nosnap",
        command: "run-code",
        params: {
          tabKey: tab.key,
          code: `return 123;`,
        },
      });
      assert.equal(defaultRes.ok, true);
      assert.equal(snapshotCalls, 1);
      assert.ok((defaultRes.value as { observation: { snapshot?: unknown } }).observation.snapshot);

      // run-code forwards settleMs: 0 so a pending request does not trigger the 1500ms settle wait
      const settledCalls: number[] = [];
      const origWaitForSettle = tab.diagnostics!.waitForSettle.bind(tab.diagnostics!);
      tab.diagnostics!.waitForSettle = async (win, settleMs, sig) => {
        settledCalls.push(settleMs);
        return origWaitForSettle(win, settleMs, sig);
      };
      const settleZeroRes = await controller.execute({
        callerThreadId: "thread-nosnap",
        command: "run-code",
        params: {
          tabKey: tab.key,
          noSnapshot: true,
          settleMs: 0,
          code: `return "fast";`,
        },
      });
      assert.equal(settleZeroRes.ok, true);
      assert.deepEqual(settledCalls, [0]);
    } finally {
      await tab.close();
    }
  });

  it("skips initial snapshot on open --no-snapshot while preserving navigation, settle, and error diagnostics", async () => {
    const { tab } = createFakeTab({ collabTab: true });
    try {
      const { page } = await tab.ensurePage();
      const pageAny = page as unknown as Record<string, unknown>;
      let gotoCalls = 0;
      let snapshotCalls = 0;
      pageAny.goto = async () => {
        gotoCalls += 1;
        page.emit("console", {
          type: () => "error",
          text: () => "open-console-error",
          location: () => ({ url: "https://example.test/", lineNumber: 1, columnNumber: 1 }),
        });
        page.emit("pageerror", new Error("open-page-error"));
      };
      pageAny.ariaSnapshotJSON = async () => {
        snapshotCalls += 1;
        return { role: "document", children: [{ role: "heading", name: "Home" }] };
      };
      pageAny.evaluate = async () => ({ hasVisibleModal: false, names: [] });
      pageAny.viewportSize = () => ({ width: 1280, height: 800 });

      const fakeBrowser = {
        getTab: (key: string) => (key === tab.key ? tab : undefined),
        createOrGetTab: () => tab,
        listAllTabSummaries: () => [tab.summary()],
      } as unknown as SidebarBrowser;
      const controller = new SidebarBrowserCollabController({ browser: fakeBrowser });

      const noSnapOpen = await controller.execute({
        callerThreadId: "thread-open-nosnap",
        command: "open",
        params: {
          tabKey: tab.key,
          url: "https://example.test/app",
          settleMs: 0,
          noSnapshot: true,
        },
      });
      assert.equal(noSnapOpen.ok, true);
      assert.equal(gotoCalls, 1);
      assert.equal(snapshotCalls, 0);
      const val = noSnapOpen.value as {
        observation: {
          hasErrors: boolean;
          consoleErrors: string[];
          pageErrors: string[];
          snapshot?: unknown;
        };
      };
      assert.equal(val.observation.snapshot, undefined);
      assert.equal(val.observation.hasErrors, true);
      assert.ok(val.observation.consoleErrors.some((msg) => msg.includes("open-console-error")));
      assert.ok(val.observation.pageErrors.some((msg) => msg.includes("open-page-error")));

      // Default open still captures the initial snapshot
      const defaultOpen = await controller.execute({
        callerThreadId: "thread-open-nosnap",
        command: "open",
        params: {
          tabKey: tab.key,
          url: "https://example.test/app",
          settleMs: 0,
        },
      });
      assert.equal(defaultOpen.ok, true);
      assert.equal(gotoCalls, 2);
      assert.equal(snapshotCalls, 1);
      assert.ok(
        (defaultOpen.value as { observation: { snapshot?: unknown } }).observation.snapshot,
      );
    } finally {
      await tab.close();
    }
  });

  it("filters wait.for=text by visibility only when waiting for visible state", async () => {
    const events: string[] = [];
    const createFakeLocator = (path: string) => ({
      filter(opts?: { visible?: boolean }) {
        return createFakeLocator(`${path}.filter(${JSON.stringify(opts)})`);
      },
      first() {
        return createFakeLocator(`${path}.first()`);
      },
      async waitFor(opts?: { state?: string }) {
        events.push(`${path}.waitFor(${opts?.state ?? "undefined"})`);
      },
    });
    const fakePage = {
      getByText(text: string) {
        return createFakeLocator(`getByText(${text})`);
      },
    };
    const { tab } = createFakeTab({ collabTab: true });
    const session = await tab.beginAgentRun({ threadId: "t-wait-text", agentLabel: "Agent" });
    try {
      await executeSidebarBrowserStep({
        tab,
        page: fakePage as never,
        step: { action: "wait", for: "text", text: "Ready" },
        session,
        timeoutMs: 3_000,
        assertActive: () => undefined,
        createActionError: (msg) => new Error(msg),
      });
      await executeSidebarBrowserStep({
        tab,
        page: fakePage as never,
        step: { action: "wait", for: "text", text: "Loading", state: "hidden" },
        session,
        timeoutMs: 3_000,
        assertActive: () => undefined,
        createActionError: (msg) => new Error(msg),
      });
      await executeSidebarBrowserStep({
        tab,
        page: fakePage as never,
        step: { action: "wait", for: "text", text: "Toast", state: "detached" },
        session,
        timeoutMs: 3_000,
        assertActive: () => undefined,
        createActionError: (msg) => new Error(msg),
      });
      await executeSidebarBrowserStep({
        tab,
        page: fakePage as never,
        step: { action: "wait", for: "text", text: "Mounted", state: "attached" },
        session,
        timeoutMs: 3_000,
        assertActive: () => undefined,
        createActionError: (msg) => new Error(msg),
      });
      assert.deepEqual(events, [
        'getByText(Ready).filter({"visible":true}).first().waitFor(visible)',
        "getByText(Loading).first().waitFor(hidden)",
        "getByText(Toast).first().waitFor(detached)",
        "getByText(Mounted).first().waitFor(attached)",
      ]);
    } finally {
      session.finish();
      await tab.close();
    }
  });

  it("omits captureBeyondViewport for viewport screenshots while preserving it for fullPage", async () => {
    const cdpCalls: Array<{ command: string; params?: Record<string, unknown> }> = [];
    const fakeCdp = {
      send: async (command: string, params?: Record<string, unknown>) => {
        cdpCalls.push({ command, ...(params === undefined ? {} : { params }) });
        if (command === "Page.getLayoutMetrics") {
          return {
            cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 },
            cssContentSize: { width: 1280, height: 2400 },
          };
        }
        if (command === "Page.captureScreenshot") {
          return { data: Buffer.from("png").toString("base64") };
        }
        return {};
      },
    };
    const fakePage = {
      isClosed: () => false,
      evaluate: async () => undefined,
    };

    const viewportPng = await captureTabScreenshotViaCdp({
      cdp: fakeCdp as never,
      page: fakePage as never,
      fullPage: false,
    });
    assert.equal(viewportPng.toString("utf8"), "png");
    assert.deepEqual(cdpCalls, [{ command: "Page.captureScreenshot", params: { format: "png" } }]);

    cdpCalls.length = 0;
    const fullPng = await captureTabScreenshotViaCdp({
      cdp: fakeCdp as never,
      page: fakePage as never,
      fullPage: true,
    });
    assert.equal(fullPng.toString("utf8"), "png");
    assert.deepEqual(cdpCalls, [
      { command: "Page.getLayoutMetrics" },
      {
        command: "Page.captureScreenshot",
        params: {
          format: "png",
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: 1280, height: 2400, scale: 1 },
        },
      },
    ]);
  });

  it("reports best-effort virtual cursor target rects for sandbox locator, page, and mouse actions", async () => {
    const reported: Array<{ kind: string; text: string; targetRect?: unknown }> = [];
    const makeLocator = (
      box: { x: number; y: number; width: number; height: number } | null | "throw",
    ): Record<string, unknown> => {
      const loc: Record<string, unknown> = {
        first: () => loc,
        boundingBox: async () => {
          if (box === "throw") throw new Error("not attached");
          return box;
        },
        click: async () => undefined,
        fill: async () => undefined,
        dragTo: async () => undefined,
      };
      return loc;
    };

    const locators: Record<string, Record<string, unknown>> = {
      "#btn": makeLocator({ x: 100, y: 200, width: 80, height: 36 }),
      "#input": makeLocator({ x: 120, y: 260, width: 240, height: 32 }),
      "#broken": makeLocator("throw"),
      "#dst": makeLocator({ x: 400, y: 300, width: 90, height: 40 }),
    };
    const fakePage = {
      viewportSize: () => ({ width: 1280, height: 800 }),
      locator: (sel: string) => locators[sel] ?? makeLocator(null),
      click: async () => undefined,
      mouse: {
        move: async () => undefined,
        click: async () => undefined,
        wheel: async () => undefined,
      },
      keyboard: {},
    };

    await executeInBrowserSandbox({
      code: `
        await page.locator('#btn').click();
        await page.locator('#input').fill('hello');
        await page.locator('#broken').click();
        await page.locator('#btn').dragTo(page.locator('#dst'));
        await page.click('#btn');
        await page.mouse.move(320, 180);
        await page.mouse.click(320, 180);
        await page.mouse.wheel(0, 120);
      `,
      page: fakePage as never,
      signal: new AbortController().signal,
      timeoutMs: 10_000,
      assertActive: () => {},
      reportAction: (kind, text, targetRect) => {
        reported.push({ kind, text, ...(targetRect === undefined ? {} : { targetRect }) });
      },
    });

    assert.deepEqual(reported, [
      {
        kind: "click",
        text: "Click element",
        targetRect: {
          x: 100,
          y: 200,
          width: 80,
          height: 36,
          viewportWidth: 1280,
          viewportHeight: 800,
        },
      },
      {
        kind: "fill",
        text: "Fill input",
        targetRect: {
          x: 120,
          y: 260,
          width: 240,
          height: 32,
          viewportWidth: 1280,
          viewportHeight: 800,
        },
      },
      {
        kind: "click",
        text: "Click element",
      },
      {
        kind: "drag",
        text: "Drag element",
        targetRect: {
          x: 100,
          y: 200,
          width: 80,
          height: 36,
          viewportWidth: 1280,
          viewportHeight: 800,
        },
      },
      {
        kind: "drag",
        text: "Drop element",
        targetRect: {
          x: 400,
          y: 300,
          width: 90,
          height: 40,
          viewportWidth: 1280,
          viewportHeight: 800,
        },
      },
      {
        kind: "click",
        text: "Click element",
        targetRect: {
          x: 100,
          y: 200,
          width: 80,
          height: 36,
          viewportWidth: 1280,
          viewportHeight: 800,
        },
      },
      {
        kind: "hover",
        text: "Move pointer",
        targetRect: {
          x: 320,
          y: 180,
          width: 1,
          height: 1,
          viewportWidth: 1280,
          viewportHeight: 800,
        },
      },
      {
        kind: "click",
        text: "Click point",
        targetRect: {
          x: 320,
          y: 180,
          width: 1,
          height: 1,
          viewportWidth: 1280,
          viewportHeight: 800,
        },
      },
      {
        kind: "scroll",
        text: "Scroll page",
      },
    ]);
  });

  it("uses getViewport over null page.viewportSize for run-code target rects and falls back when invalid", async () => {
    const reported: Array<{ kind: string; text: string; targetRect?: unknown }> = [];
    const btnLocator: Record<string, unknown> = {
      first: () => btnLocator,
      boundingBox: async () => ({ x: 10, y: 20, width: 60, height: 30 }),
      click: async () => undefined,
    };
    const fakePage = {
      viewportSize: () => null,
      locator: () => btnLocator,
      click: async () => undefined,
      mouse: {
        move: async () => undefined,
        click: async () => undefined,
      },
      keyboard: {},
    };

    await executeInBrowserSandbox({
      code: `
        await page.locator('#btn').click();
        await page.click('#btn');
        await page.mouse.move(100, 200);
        await page.mouse.click(100, 200);
      `,
      page: fakePage as never,
      signal: new AbortController().signal,
      timeoutMs: 5_000,
      assertActive: () => {},
      getViewport: () => ({ width: 390, height: 844 }),
      reportAction: (kind, text, targetRect) => {
        reported.push({ kind, text, ...(targetRect === undefined ? {} : { targetRect }) });
      },
    });

    assert.deepEqual(reported, [
      {
        kind: "click",
        text: "Click element",
        targetRect: {
          x: 10,
          y: 20,
          width: 60,
          height: 30,
          viewportWidth: 390,
          viewportHeight: 844,
        },
      },
      {
        kind: "click",
        text: "Click element",
        targetRect: {
          x: 10,
          y: 20,
          width: 60,
          height: 30,
          viewportWidth: 390,
          viewportHeight: 844,
        },
      },
      {
        kind: "hover",
        text: "Move pointer",
        targetRect: {
          x: 100,
          y: 200,
          width: 1,
          height: 1,
          viewportWidth: 390,
          viewportHeight: 844,
        },
      },
      {
        kind: "click",
        text: "Click point",
        targetRect: {
          x: 100,
          y: 200,
          width: 1,
          height: 1,
          viewportWidth: 390,
          viewportHeight: 844,
        },
      },
    ]);

    // Invalid getViewport falls back to valid page.viewportSize(), then 1280x800.
    reported.length = 0;
    await executeInBrowserSandbox({
      code: `await page.mouse.click(12, 34);`,
      page: { ...fakePage, viewportSize: () => ({ width: 1000, height: 800 }) } as never,
      signal: new AbortController().signal,
      timeoutMs: 5_000,
      assertActive: () => {},
      getViewport: () => ({ width: 0, height: Number.NaN }),
      reportAction: (kind, text, targetRect) => {
        reported.push({ kind, text, ...(targetRect === undefined ? {} : { targetRect }) });
      },
    });
    assert.deepEqual(reported[0]?.targetRect, {
      x: 12,
      y: 34,
      width: 1,
      height: 1,
      viewportWidth: 1000,
      viewportHeight: 800,
    });

    // Collab controller wires tab.currentViewport() into run-code sandbox.
    const { tab, attachViewer } = createFakeTab({ collabTab: true });
    try {
      const { page } = await tab.ensurePage();
      await tab.applyAgentViewport({ device: "phone" });
      const pageAny = page as unknown as Record<string, unknown>;
      pageAny.viewportSize = () => null;
      pageAny.locator = () => btnLocator;
      pageAny.click = async () => undefined;
      pageAny.mouse = {
        move: async () => undefined,
        click: async () => undefined,
      };
      const viewer = attachViewer();
      const controller = new SidebarBrowserCollabController({
        browser: {
          getTab: (key: string) => (key === tab.key ? tab : undefined),
          listAllTabSummaries: () => [tab.summary()],
        } as unknown as SidebarBrowser,
      });
      const res = await controller.execute({
        callerThreadId: "thread-vp",
        command: "run-code",
        params: {
          tabKey: tab.key,
          noSnapshot: true,
          code: `await page.locator('#btn').click(); await page.mouse.click(25, 35);`,
        },
      });
      assert.equal(res.ok, true);
      const rects = viewer.messages
        .map((m) => ("targetRect" in m ? m.targetRect : undefined))
        .filter((r): r is NonNullable<typeof r> => r !== undefined);
      assert.ok(rects.length >= 2);
      assert.ok(rects.every((r) => r.viewportWidth === 390 && r.viewportHeight === 844));
    } finally {
      await tab.close();
    }
  });

  it("runs locator actions without blocking on hanging boundingBox probes, skips probes without observers, and preserves takeover safety", async () => {
    const controller = new AbortController();
    const reported: Array<{ kind: string; text: string; targetRect?: unknown }> = [];
    let clicked = false;
    let capturedOpts: { timeout?: number; signal?: AbortSignal } | undefined;
    let rejectLate!: (reason: Error) => void;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const hangingLocator: Record<string, unknown> = {
      first: () => hangingLocator,
      boundingBox: (opts?: { timeout?: number; signal?: AbortSignal }) => {
        capturedOpts = opts;
        return new Promise((_resolve, reject) => {
          rejectLate = reject;
        });
      },
      click: async () => {
        clicked = true;
      },
    };
    const fakePage = {
      viewportSize: () => ({ width: 1280, height: 800 }),
      locator: () => hangingLocator,
      keyboard: {},
      mouse: {},
    };

    let guardTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const startedAt = Date.now();
      await Promise.race([
        executeInBrowserSandbox({
          code: `await page.locator('#hang').click();`,
          page: fakePage as never,
          signal: controller.signal,
          timeoutMs: 5_000,
          assertActive: () => {},
          reportAction: (kind, text, targetRect) => {
            reported.push({ kind, text, ...(targetRect === undefined ? {} : { targetRect }) });
          },
        }),
        new Promise<never>((_resolve, reject) => {
          guardTimer = setTimeout(
            () => reject(new Error("boundingBox probe hung past 1000ms")),
            1_000,
          );
        }),
      ]);
      const elapsedMs = Date.now() - startedAt;

      assert.equal(clicked, true);
      assert.equal(capturedOpts?.timeout, 120);
      assert.equal(capturedOpts?.signal, controller.signal);
      assert.ok(
        elapsedMs < 80,
        `Expected non-blocking click to finish without waiting for 120ms probe deadline, got ${elapsedMs}ms`,
      );
      assert.deepEqual(reported, [{ kind: "click", text: "Click element" }]);

      // Trigger a late rejection after action completion and ensure it is swallowed.
      rejectLate(new Error("late boundingBox failure"));
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(unhandled, []);

      // When no observer wants target rects (e.g. tab.viewerCount === 0), boundingBox IPC is skipped completely.
      let probeCount = 0;
      const skippedReported: Array<{ kind: string; text: string; targetRect?: unknown }> = [];
      const noProbeLocator: Record<string, unknown> = {
        first: () => noProbeLocator,
        boundingBox: async () => {
          probeCount += 1;
          return { x: 1, y: 2, width: 3, height: 4 };
        },
        click: async () => undefined,
      };
      await executeInBrowserSandbox({
        code: `await page.locator('#quiet').click();`,
        page: { ...fakePage, locator: () => noProbeLocator } as never,
        signal: new AbortController().signal,
        timeoutMs: 5_000,
        assertActive: () => {},
        shouldProbeActionRect: () => false,
        reportAction: (kind, text, targetRect) => {
          skippedReported.push({ kind, text, ...(targetRect === undefined ? {} : { targetRect }) });
        },
      });
      assert.equal(probeCount, 0);
      assert.deepEqual(skippedReported, [{ kind: "click", text: "Click element" }]);

      // User takeover aborting mid-flight immediately rejects and suppresses any late reportAction.
      const takeoverAbort = new AbortController();
      let resolveTakeoverBox!: (value: {
        x: number;
        y: number;
        width: number;
        height: number;
      }) => void;
      const takeoverReported: unknown[] = [];
      const { UserTakeoverError } = await import("../src/sidebar-browser-tab.ts");
      const takeoverLocator: Record<string, unknown> = {
        first: () => takeoverLocator,
        boundingBox: () =>
          new Promise((resolve) => {
            resolveTakeoverBox = resolve;
          }),
        click: () => new Promise(() => {}),
      };
      const takeoverRun = executeInBrowserSandbox({
        code: `await page.locator('#slow').click();`,
        page: { ...fakePage, locator: () => takeoverLocator } as never,
        signal: takeoverAbort.signal,
        timeoutMs: 5_000,
        assertActive: () => {
          if (takeoverAbort.signal.aborted) throw new UserTakeoverError();
        },
        reportAction: (...args) => {
          takeoverReported.push(args);
        },
      });
      await setImmediate();
      takeoverAbort.abort(new UserTakeoverError("User took over"));
      resolveTakeoverBox({ x: 5, y: 5, width: 20, height: 20 });
      await assert.rejects(() => takeoverRun, UserTakeoverError);
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(takeoverReported, []);
    } finally {
      if (guardTimer !== undefined) clearTimeout(guardTimer);
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("adopts collab and non-collab popups in-place, broadcasts attachOnly open messages, enforces burst cap, and cleans up on window.close()", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-popup-adopt-"));
    let now = 10_000;
    const browser = new SidebarBrowser({
      profileDirectory: join(dir, "profile"),
      artifactsDirectory: join(dir, "artifacts"),
      now: () => now,
    });
    const makeFakePopupPage = (openerPage: unknown, initialUrl: string) => {
      let closed = false;
      let closeCalls = 0;
      const fakeCdp = Object.assign(new EventEmitter(), {
        send: async (command: string) => {
          if (command === "Page.getFrameTree")
            return { frameTree: { frame: { id: "popup-main" } } };
          if (command === "Page.getNavigationHistory") {
            return { entries: [{ url: initialUrl }], currentIndex: 0 };
          }
          return {};
        },
        detach: async () => undefined,
      });
      const fakeContext = {
        newCDPSession: async () => fakeCdp,
      };
      const popupPage = Object.assign(new EventEmitter(), {
        opener: async () => openerPage,
        close: async () => {
          closeCalls += 1;
          closed = true;
        },
        isClosed: () => closed,
        context: () => fakeContext,
        frames: () => [],
        mainFrame: () => undefined,
        exposeBinding: async () => undefined,
        waitForURL: async () => undefined,
        waitForLoadState: async () => undefined,
        url: () => initialUrl,
        title: async () => "Checkout",
      });
      return {
        popupPage,
        get closeCalls() {
          return closeCalls;
        },
      };
    };

    try {
      const browserInternal = browser as unknown as {
        tabs: Map<string, SidebarBrowserTab>;
        popup(page: unknown): Promise<void>;
        isRecentlyClosed(key: string): boolean;
      };

      // 1. User-clicked popup from an idle collab tab keeps the real Page alive, marks createdByAgent=false,
      // and broadcasts an attachOnly open message to the opener viewer.
      const { tab: collabOpener, attachViewer: attachCollabOpener } = createFakeTab({
        collabTab: true,
      });
      const { page: collabOpenerPage } = await collabOpener.ensurePage();
      browserInternal.tabs.set(collabOpener.key, collabOpener);
      const openerViewer = attachCollabOpener();

      const checkout = makeFakePopupPage(collabOpenerPage, "https://checkout.example/session/1");
      await browserInternal.popup(checkout.popupPage);

      assert.equal(checkout.closeCalls, 0, "Adopted popup page must not be closed and reopened");
      const openMessages = openerViewer.messages.filter((msg) => msg.type === "open");
      assert.equal(openMessages.length, 1);
      const adoptedOpen = openMessages[0]!;
      assert.equal(adoptedOpen.type, "open");
      assert.equal(adoptedOpen.url, "https://checkout.example/session/1");
      assert.equal(adoptedOpen.collabTab, true);
      assert.equal(adoptedOpen.attachOnly, true);
      assert.equal(adoptedOpen.createdByAgent, false);
      assert.ok(adoptedOpen.tabKey?.startsWith("collab:"));

      const adoptedTab = browser.getTab(adoptedOpen.tabKey);
      assert.ok(adoptedTab);
      assert.equal(adoptedTab.owns(checkout.popupPage as never), true);
      assert.equal(adoptedTab.collabMeta.createdByAgent, false);

      // Attach a viewer to the adopted popup tab and simulate page calling window.close().
      const popupMessages: SidebarBrowserServerMessage[] = [];
      let popupSocketClosed = false;
      const popupSocket = Object.assign(new EventEmitter(), {
        OPEN: 1,
        readyState: 1,
        bufferedAmount: 0,
        send: (data: string | Buffer) => {
          if (!Buffer.isBuffer(data)) {
            popupMessages.push(JSON.parse(data) as SidebarBrowserServerMessage);
          }
        },
        close: () => {
          popupSocketClosed = true;
          popupSocket.emit("close");
        },
      });
      adoptedTab.attach(popupSocket as unknown as WebSocket);
      checkout.popupPage.emit("close");
      await setImmediate();

      assert.ok(
        popupMessages.some((msg) => msg.type === "closed" && msg.reason === "page_closed"),
        `Expected closed notification on window.close(), got ${JSON.stringify(popupMessages)}`,
      );
      assert.equal(popupSocketClosed, true);
      assert.equal(browser.getTab(adoptedOpen.tabKey), undefined);
      assert.equal(browserInternal.isRecentlyClosed(adoptedOpen.tabKey), true);

      // 2. Non-collab remote stream tab also adopts popups in-place under `popup:` with collabTab=false
      // and caps rapid popup bursts cleanly.
      const { tab: plainOpener, attachViewer: attachPlainOpener } = createFakeTab({
        collabTab: false,
      });
      const { page: plainOpenerPage } = await plainOpener.ensurePage();
      browserInternal.tabs.set("session-plain:tab-1", plainOpener);
      const plainViewer = attachPlainOpener();

      const oauthPopups = Array.from({ length: 5 }, (_, index) =>
        makeFakePopupPage(plainOpenerPage, `https://oauth.example/step/${index}`),
      );
      for (const entry of oauthPopups) {
        await browserInternal.popup(entry.popupPage);
      }

      const plainOpens = plainViewer.messages.filter((msg) => msg.type === "open");
      assert.equal(plainOpens.length, 4, "Burst cap should admit 4 rapid popups and drop the 5th");
      for (const msg of plainOpens) {
        assert.equal(msg.type, "open");
        assert.equal(msg.collabTab, false);
        assert.equal(msg.attachOnly, true);
        assert.equal(msg.createdByAgent, false);
        assert.ok(msg.tabKey?.startsWith("popup:"));
        assert.ok(browser.getTab(msg.tabKey));
      }
      assert.equal(oauthPopups[0]!.closeCalls, 0);
      assert.equal(oauthPopups[4]!.closeCalls, 1, "Excess popup beyond burst cap must be closed");

      // After the burst window passes, new popups are admitted again.
      now += 2_500;
      const afterWindow = makeFakePopupPage(plainOpenerPage, "https://oauth.example/after");
      await browserInternal.popup(afterWindow.popupPage);
      assert.equal(afterWindow.closeCalls, 0);
      assert.equal(plainViewer.messages.filter((msg) => msg.type === "open").length, 5);

      await collabOpener.close();
      await plainOpener.close();
    } finally {
      await browser.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
