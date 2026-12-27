import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { it, type TestContext } from "node:test";
import type { BrowserContext, Frame } from "playwright-core";
import type { WebSocket } from "ws";
import {
  SIDEBAR_BROWSER_FRAME_HEADER_BYTES,
  SIDEBAR_BROWSER_MAX_URL_LENGTH,
  decodeSidebarBrowserFrameHeader,
  parseSidebarBrowserOpenMessage,
  type SidebarBrowserServerMessage,
} from "@codexhost/shared-contracts/sidebar-browser";
import { SidebarBrowser } from "../src/sidebar-browser.ts";
import { DEFAULT_SIDEBAR_BROWSER_QUALITY, SidebarBrowserTab } from "../src/sidebar-browser-tab.ts";
import { SidebarBrowserIdleLifecycle } from "../src/sidebar-browser-lifecycle.ts";

/** Only the Chrome and socket boundaries are substituted; the tab owns all scheduling. */
async function openTab(
  t: TestContext,
  frames: () => Frame[] = () => [],
  quality = DEFAULT_SIDEBAR_BROWSER_QUALITY,
  tabOptions?: {
    readonly collabTab?: boolean;
    readonly hiddenFreezeDelayMs?: number;
    readonly thinkingHoldMs?: number;
  },
) {
  const starts: Record<string, unknown>[] = [];
  const screenshots: Record<string, unknown>[] = [];
  const lifecycleStates: string[] = [];
  const acks: Array<{ at: number; sessionId: number }> = [];
  const sessions: EventEmitter[] = [];
  const mouseMoves: Array<{ x: number; y: number }> = [];
  const mouseDowns: number[] = [];
  const mouseUps: string[] = [];
  const wheels: Array<{ deltaX: number; deltaY: number }> = [];
  const keyDowns: string[] = [];
  const keyUps: string[] = [];
  const context = {
    newCDPSession: async () => {
      const cdp = Object.assign(new EventEmitter(), {
        send: async (command: string, params: Record<string, unknown>) => {
          if (command === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
          if (command === "Page.getNavigationHistory") return { entries: [], currentIndex: 0 };
          if (command === "Page.startScreencast") starts.push(params);
          if (command === "Page.setWebLifecycleState")
            lifecycleStates.push(String(params.state ?? ""));
          if (command === "Page.screencastFrameAck")
            acks.push({ at: performance.now(), sessionId: Number(params.sessionId) });
          if (command === "Page.captureScreenshot") {
            screenshots.push(params);
            return { data: "" };
          }
        },
        detach: async () => undefined,
      });
      sessions.push(cdp);
      return cdp;
    },
    newPage: async () => page,
  };
  let editableChanged!: () => void;
  const page = Object.assign(new EventEmitter(), {
    close: async () => undefined,
    isClosed: () => false,
    context: () => context,
    frames,
    mainFrame: () => frames()[0],
    exposeBinding: async (_name: string, notify: () => void) => {
      editableChanged = notify;
    },
    goto: async () => undefined,
    url: () => "https://example.test/",
    title: async () => "Example",
    mouse: {
      move: async (x: number, y: number) => {
        mouseMoves.push({ x, y });
      },
      down: async () => {
        mouseDowns.push(1);
      },
      up: async (options?: { button?: string }) => {
        mouseUps.push(options?.button ?? "left");
      },
      wheel: async (deltaX: number, deltaY: number) => {
        wheels.push({ deltaX, deltaY });
      },
    },
    keyboard: {
      down: async (key: string) => {
        keyDowns.push(key);
      },
      up: async (key: string) => {
        keyUps.push(key);
      },
      insertText: async () => undefined,
    },
  });
  const tab = new SidebarBrowserTab(
    "test",
    async () => context as unknown as BrowserContext,
    quality,
    () => {},
    tabOptions,
  );
  t.after(() => tab.close());
  const attach = async () => {
    const frames: Buffer[] = [];
    const messages: SidebarBrowserServerMessage[] = [];
    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send: (data: string | Buffer) => {
        if (Buffer.isBuffer(data)) frames.push(data);
        else messages.push(JSON.parse(data) as SidebarBrowserServerMessage);
      },
      close: () => socket.emit("close"),
    });
    tab.attach(socket as unknown as WebSocket);
    const receive = (data: object) => socket.emit("message", JSON.stringify(data), false);
    receive({ type: "visible", visible: true });
    return { frames, messages, receive, disconnect: socket.close };
  };
  const viewer = await attach();
  viewer.receive({ type: "navigate", url: page.url() });
  await setImmediate();
  const paint = async (id: number, size = 1, session = 0, sessionId = 1) => {
    const cdp = sessions[session];
    assert.ok(cdp, `Expected CDP session ${session}`);
    cdp.emit("Page.screencastFrame", {
      data: Buffer.alloc(size, id).toString("base64"),
      sessionId,
    });
    await setImmediate();
  };
  return {
    tab,
    viewer,
    attach,
    paint,
    starts,
    screenshots,
    lifecycleStates,
    acks,
    mouseMoves,
    mouseDowns,
    mouseUps,
    wheels,
    keyDowns,
    keyUps,
    changeContent: () => editableChanged(),
  };
}

function header(frame: Buffer | undefined) {
  assert.ok(frame, "Expected a browser frame");
  return decodeSidebarBrowserFrameHeader(Uint8Array.from(frame).buffer);
}
const sequence = (frame: Buffer | undefined): number => header(frame).sequence;
const pictures = (frames: Buffer[]) =>
  frames.map((frame) => frame[SIDEBAR_BROWSER_FRAME_HEADER_BYTES]);

it("pipelines two pictures, accepts cumulative ACKs and sends only the newest waiting picture", async (t) => {
  const { viewer, attach, paint } = await openTab(t);
  await paint(1);
  await paint(2);
  await paint(3);
  assert.deepEqual(pictures(viewer.frames), [undefined, 1]);

  const [first, second] = viewer.frames.map(sequence);
  assert.ok(first !== undefined && second !== undefined && first < second);
  viewer.receive({ type: "ack", sequence: second + 1 }); // Not sent to this viewer.
  assert.equal(viewer.frames.length, 2);
  viewer.receive({ type: "ack", sequence: second });
  await paint(4);
  await paint(5);
  viewer.receive({ type: "ack", sequence: first }); // Already cumulatively acknowledged.
  assert.deepEqual(pictures(viewer.frames), [undefined, 1, 3, 4]);
  const last = sequence(viewer.frames[3]);

  viewer.disconnect();
  const reconnected = await attach();
  await setImmediate();
  await paint(6);
  await paint(7);
  assert.deepEqual(pictures(reconnected.frames), [undefined, 6]);
  reconnected.receive({ type: "ack", sequence: last });
  assert.equal(reconnected.frames.length, 2);
  reconnected.receive({ type: "ack", sequence: sequence(reconnected.frames[0]) });
  assert.deepEqual(pictures(reconnected.frames), [undefined, 6, 7]);
});

it("bounds outstanding bytes without starving an oversized picture", async (t) => {
  const { viewer, paint } = await openTab(t);
  const ackLatest = () => viewer.receive({ type: "ack", sequence: sequence(viewer.frames.at(-1)) });
  ackLatest();
  await paint(1, 300 * 1024);
  await paint(2, 300 * 1024);
  assert.deepEqual(pictures(viewer.frames), [undefined, 1]);
  ackLatest();
  assert.deepEqual(pictures(viewer.frames), [undefined, 1, 2]);
  await paint(3, 600 * 1024);
  ackLatest();
  await paint(4);
  assert.deepEqual(pictures(viewer.frames), [undefined, 1, 2, 3]);
  ackLatest();
  assert.deepEqual(pictures(viewer.frames), [undefined, 1, 2, 3, 4]);
});

it("paces JPEG and sends a newer full PNG to both viewers when motion stops", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { viewer, attach, paint, starts, screenshots } = await openTab(t);
  const second = await attach();
  await setImmediate();

  // Two slow viewers share one cast; queue pressure replaces PNGs waiting behind a large frame.
  for (let i = 1; i <= 5; i++) {
    now += 30;
    t.mock.timers.tick(30);
    await paint(i, 1400 * 1024);
  }
  assert.deepEqual(
    starts.map(({ format }) => format),
    ["png", "jpeg"],
  );
  assert.equal(starts.at(-1)?.quality, 80);
  assert.equal(starts.at(-1)?.maxWidth, 2000);
  assert.equal(starts.at(-1)?.maxHeight, 1600);
  const viewers = [viewer, second];
  const ack = () => {
    for (const v of viewers) v.receive({ type: "ack", sequence: sequence(v.frames.at(-1)) });
  };
  ack();
  await paint(6, 100, 1);
  await paint(7, 100, 1); // Same output slot, even if Chrome already finished another encode.
  for (const v of viewers) {
    assert.equal(header(v.frames.at(-1)).format, "jpeg");
    assert.equal(pictures(v.frames).at(-1), 6);
  }
  const jpeg = viewer.frames.at(-1);
  now += 400;
  t.mock.timers.tick(400);
  await setImmediate();
  assert.deepEqual(
    starts.map(({ format }) => format),
    ["png", "jpeg", "png"],
  );
  assert.deepEqual(screenshots.at(-1), { format: "png" });
  await paint(8, 100, 1); // A pending JPEG encode completed after its cast stopped.
  for (const v of viewers) {
    assert.equal(header(v.frames.at(-1)).format, "png");
    assert.ok(sequence(v.frames.at(-1)) > sequence(jpeg));
  }
});

it("keeps editable areas valid while streaming during scans", { timeout: 3000 }, async (t) => {
  const region = { x: 15, y: 20, width: 40, height: 25 };
  const regions = [region];
  const nextScan = () => ({
    started: Promise.withResolvers<undefined>(),
    result: Promise.withResolvers<{ regions: typeof regions; width: number; height: number }>(),
  });
  let scan = nextScan();
  const main = {
    evaluate: () => {
      scan.started.resolve(undefined);
      return scan.result.promise;
    },
  } as unknown as Frame;
  const { viewer, paint, changeContent } = await openTab(t, () => [main]);
  const latestEditable = () => viewer.messages.findLast((message) => message.type === "editable");
  const latestFrame = () => header(viewer.frames.at(-1));
  const ackLatest = () => viewer.receive({ type: "ack", sequence: latestFrame().sequence });
  const finishScan = async (result: typeof regions) => {
    scan.result.resolve({ regions: result, width: 1000, height: 800 });
    await setImmediate();
  };

  await scan.started.promise;
  await paint(1);
  assert.deepEqual(pictures(viewer.frames), [undefined, 1]);
  assert.deepEqual(latestEditable()?.regions, []);
  await finishScan(regions);
  const metadata = latestEditable();
  assert.ok(metadata);
  assert.deepEqual(metadata.regions, regions);
  ackLatest();
  await paint(2);
  assert.equal(latestFrame().generation, metadata.generation);

  scan = nextScan();
  changeContent();
  await scan.started.promise;
  assert.deepEqual(latestEditable(), metadata, "a pending content scan must not clear hit areas");
  changeContent(); // Another mutation during the scan queues a refresh without invalidating it.
  const moved = [{ ...region, x: 35 }];
  await finishScan(moved);
  assert.deepEqual(latestEditable(), { ...metadata, regions: moved });
  await paint(3);
  assert.equal(pictures(viewer.frames).at(-1), 3);
  assert.equal(latestFrame().generation, metadata.generation);

  scan = nextScan();
  await scan.started.promise;
  await finishScan([]);
  assert.deepEqual(latestEditable(), { ...metadata, regions: [] });

  ackLatest();
  viewer.receive({ type: "viewport", width: 900, height: 800 });
  const resized = latestEditable();
  assert.ok(resized && resized.generation > metadata.generation);
  assert.deepEqual(resized.regions, []);
  await setImmediate();
  await paint(4);
  assert.equal(latestFrame().width, 900);
  assert.equal(latestFrame().generation, resized.generation);
});

it("backs off ACKs and skips duplicate frames on static pages, and keeps base pace on changes", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const advance = async (ms: number) => {
    now += ms;
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  const { viewer, paint, acks } = await openTab(t, () => [], {
    ...DEFAULT_SIDEBAR_BROWSER_QUALITY,
    maxFps: 20, // 50ms base interval
  });
  const ackLatest = () => viewer.receive({ type: "ack", sequence: sequence(viewer.frames.at(-1)) });
  ackLatest();

  // First changed frame ACKs immediately and is delivered.
  await paint(1, 20 * 1024, 0, 1);
  await advance(0);
  assert.deepEqual(pictures(viewer.frames), [undefined, 1]);
  assert.equal(acks.length, 1);
  ackLatest();

  // Second changed frame in full mode must wait the full 50ms base interval (never 25ms).
  await paint(2, 20 * 1024, 0, 2);
  await advance(49);
  assert.equal(acks.length, 1);
  await advance(1);
  assert.equal(acks.length, 2);
  assert.deepEqual(pictures(viewer.frames), [undefined, 1, 2]);
  ackLatest();

  // Consecutive identical small PNG frames are skipped for delivery and back off 100 -> 200 -> 400 -> 500ms.
  for (const [index, expectedGap] of [100, 200, 400, 500].entries()) {
    const beforeAcks: number = acks.length;
    await paint(2, 20 * 1024, 0, 10 + index);
    await advance(expectedGap - 1);
    assert.equal(acks.length, beforeAcks);
    await advance(1);
    assert.equal(acks.length, beforeAcks + 1);
  }
  assert.deepEqual(pictures(viewer.frames), [undefined, 1, 2]);

  // A new changed frame immediately restores the 50ms base interval and delivers.
  await paint(3, 20 * 1024, 0, 20);
  await advance(49);
  assert.equal(acks.length, 6);
  await advance(1);
  assert.equal(acks.length, 7);
  assert.deepEqual(pictures(viewer.frames), [undefined, 1, 2, 3]);
});

it("still delivers a newer frame in motion mode after an earlier same-slot arrival was rate-limited", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { viewer, attach, paint } = await openTab(t);
  const second = await attach();
  await setImmediate();

  // Drive into motion mode.
  for (let i = 1; i <= 5; i++) {
    now += 30;
    t.mock.timers.tick(30);
    await paint(i, 1400 * 1024);
  }
  const viewers = [viewer, second];
  const ack = () => {
    for (const v of viewers) v.receive({ type: "ack", sequence: sequence(v.frames.at(-1)) });
  };
  ack();

  // Slot A: frame 6 is delivered; frame 7 arrives in the same slot and is rate-limited.
  await paint(6, 100, 1, 1);
  await paint(7, 100, 1, 2);
  assert.equal(pictures(viewer.frames).at(-1), 6);
  ack();

  // Next slot: Chrome repeats settled frame 7 — viewers must receive 7 instead of staying stuck on 6.
  now += 40;
  t.mock.timers.tick(40);
  await paint(7, 100, 1, 3);
  assert.equal(pictures(viewer.frames).at(-1), 7);
  ack();

  // Subsequent slot: repeating already-delivered frame 7 is skipped.
  const deliveredBefore = viewer.frames.length;
  now += 40;
  t.mock.timers.tick(40);
  await paint(7, 100, 1, 4);
  assert.equal(viewer.frames.length, deliveredBefore);
});

it("cancels delayed idle ACK immediately on fresh input and acknowledges each frame once", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { viewer, paint, acks } = await openTab(t, () => [], {
    ...DEFAULT_SIDEBAR_BROWSER_QUALITY,
    maxFps: 20, // 50ms base interval
  });
  viewer.receive({ type: "ack", sequence: sequence(viewer.frames.at(-1)) });

  await paint(1, 20 * 1024, 0, 1);
  now += 0;
  t.mock.timers.tick(0);
  await setImmediate();
  assert.equal(acks.length, 1);

  // Static duplicate frame queues a 100ms delayed ACK within the same sessionId.
  await paint(1, 20 * 1024, 0, 1);
  assert.equal(acks.length, 1);

  // Fresh wheel input wakes up immediately and flushes the pending frame without waiting 100ms.
  viewer.receive({ type: "wheel", x: 100, y: 100, deltaX: 0, deltaY: 120 });
  assert.equal(acks.length, 2);
  assert.equal(acks.at(-1)?.sessionId, 1);

  // Advancing past the original backoff deadline must not re-ACK the flushed frame.
  now += 600;
  t.mock.timers.tick(600);
  await setImmediate();
  assert.equal(acks.length, 2);
});

it("acknowledges every frame that shares the same screencast sessionId", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { viewer, paint, acks } = await openTab(t, () => [], {
    ...DEFAULT_SIDEBAR_BROWSER_QUALITY,
    maxFps: 20, // 50ms base interval
  });
  viewer.receive({ type: "ack", sequence: sequence(viewer.frames.at(-1)) });

  // First frame sets lastAck = 1000.
  await paint(1, 20 * 1024, 0, 7);
  now += 0;
  t.mock.timers.tick(0);
  await setImmediate();
  assert.equal(acks.length, 1);

  // Three more frames arrive with the exact same sessionId before any delayed ACK timer fires.
  await paint(2, 20 * 1024, 0, 7);
  await paint(3, 20 * 1024, 0, 7);
  await paint(4, 20 * 1024, 0, 7);
  assert.equal(acks.length, 1);

  now += 50;
  t.mock.timers.tick(50);
  await setImmediate();
  assert.equal(acks.length, 4);
  assert.deepEqual(
    acks.map((ack) => ack.sessionId),
    [7, 7, 7, 7],
  );
});

it("decouples fixed collab screencast capture size from logical 1280x800 viewport", async (t) => {
  const { tab, viewer, paint, starts } = await openTab(
    t,
    () => [],
    DEFAULT_SIDEBAR_BROWSER_QUALITY,
    { collabTab: true },
  );
  assert.equal(tab.viewportMode, "fixed");
  assert.deepEqual(tab.currentViewport(), { width: 1280, height: 800 });

  // 960x800 viewer shrinks screencast capture pixels to 1920x1200 (1.5x) below 2x
  // while keeping logical page viewport and frame header at 1280x800.
  viewer.receive({ type: "viewport", width: 960, height: 800 });
  await setImmediate();
  assert.deepEqual(tab.currentViewport(), { width: 1280, height: 800 });
  assert.equal(starts.at(-1)?.maxWidth, 1920);
  assert.equal(starts.at(-1)?.maxHeight, 1200);

  // Narrow 500x800 viewer keeps full-mode capture at the 1x logical clarity floor (1280x800).
  viewer.receive({ type: "viewport", width: 500, height: 800 });
  await setImmediate();
  assert.deepEqual(tab.currentViewport(), { width: 1280, height: 800 });
  assert.equal(starts.at(-1)?.maxWidth, 1280);
  assert.equal(starts.at(-1)?.maxHeight, 800);

  viewer.receive({ type: "ack", sequence: sequence(viewer.frames.at(-1)) });
  await paint(1);
  assert.equal(header(viewer.frames.at(-1)).width, 1280);
  assert.equal(header(viewer.frames.at(-1)).height, 800);
});

it("skips editable DOM scans when only desktop non-touch viewers are visible, and enables on touch", async (t) => {
  let scanCount = 0;
  const main = {
    evaluate: async () => {
      scanCount += 1;
      return { regions: [], width: 1000, height: 800 };
    },
  } as unknown as Frame;
  const { tab, viewer } = await openTab(t, () => [main]);
  // Switch viewer to desktop non-touch immediately before the 100ms debounce timer fires.
  viewer.receive({ type: "visible", visible: true, touch: false });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(scanCount, 0);

  // Switching to a touch viewer enables editable scans on demand.
  viewer.receive({ type: "visible", visible: true, touch: true });
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(scanCount >= 1);
  await tab.close();
});

it("omits redundant mouse.move for consecutive wheel events at the same coordinate and shields agent_driving input", async (t) => {
  const { tab, viewer, mouseMoves, mouseDowns, wheels, keyDowns } = await openTab(
    t,
    () => [],
    DEFAULT_SIDEBAR_BROWSER_QUALITY,
    { collabTab: true },
  );

  // Consecutive wheel events at the same (x, y) only move the mouse once.
  viewer.receive({ type: "wheel", x: 120, y: 240, deltaX: 0, deltaY: 80 });
  await setImmediate();
  viewer.receive({ type: "wheel", x: 120, y: 240, deltaX: 0, deltaY: -40 });
  await setImmediate();
  assert.equal(wheels.length, 2);
  assert.equal(mouseMoves.length, 1);

  // While agent_driving, canvas mouse/wheel/key inputs are ignored without interrupting the Agent.
  const run = await tab.beginAgentRun({ threadId: "t-shield", agentLabel: "Agent" });
  viewer.receive({ type: "mouse", action: "down", x: 50, y: 50, button: "left", clickCount: 1 });
  viewer.receive({ type: "wheel", x: 50, y: 50, deltaX: 0, deltaY: 100 });
  viewer.receive({ type: "key", action: "down", key: "Enter", code: "Enter" });
  await setImmediate();
  assert.equal(tab.controlMode, "agent_driving");
  assert.equal(run.signal.aborted, false);
  assert.equal(mouseDowns.length, 0);
  assert.equal(wheels.length, 2);
  assert.equal(keyDowns.length, 0);

  // Explicit control:takeover aborts the Agent and unlocks user input (and resets cached mouse position).
  viewer.receive({ type: "control", action: "takeover" });
  assert.equal(tab.controlMode, "user_control");
  assert.equal(run.signal.aborted, true);
  viewer.receive({ type: "wheel", x: 120, y: 240, deltaX: 0, deltaY: 60 });
  await setImmediate();
  assert.equal(wheels.length, 3);
  assert.equal(mouseMoves.length, 2);
});

it("releases viewer held keys and buttons when entering agent_driving without disturbing mouse position", async (t) => {
  const { tab, viewer, mouseMoves, mouseDowns, mouseUps, keyDowns, keyUps } = await openTab(
    t,
    () => [],
    DEFAULT_SIDEBAR_BROWSER_QUALITY,
    { collabTab: true },
  );

  // User presses Shift and left mouse button while idle.
  viewer.receive({ type: "key", action: "down", key: "Shift", code: "ShiftLeft" });
  viewer.receive({ type: "mouse", action: "down", x: 40, y: 60, button: "left", clickCount: 1 });
  await setImmediate();
  assert.deepEqual(keyDowns, ["Shift"]);
  assert.equal(mouseDowns.length, 1);
  assert.equal(mouseMoves.length, 1);

  // Entering agent_driving immediately releases held viewer modifiers and buttons.
  const run = await tab.beginAgentRun({ threadId: "t-release", agentLabel: "Agent" });
  await setImmediate();
  assert.deepEqual(keyUps, ["Shift"]);
  assert.deepEqual(mouseUps, ["left"]);

  // Subsequent viewer release events (including unheld keys/buttons) do not move the mouse or double-release.
  viewer.receive({ type: "key", action: "up", key: "Shift", code: "ShiftLeft" });
  viewer.receive({ type: "key", action: "up", key: "Control", code: "ControlLeft" });
  viewer.receive({ type: "mouse", action: "up", x: 99, y: 99, button: "left", clickCount: 1 });
  await setImmediate();
  assert.deepEqual(keyUps, ["Shift"]);
  assert.deepEqual(mouseUps, ["left"]);
  assert.equal(mouseMoves.length, 1);

  run.finish();
});

it("freezes hidden idle pages via CDP lifecycle state and resumes before viewer or agent activity", async (t) => {
  const { tab, viewer, lifecycleStates } = await openTab(
    t,
    () => [],
    DEFAULT_SIDEBAR_BROWSER_QUALITY,
    { collabTab: true, hiddenFreezeDelayMs: 25, thinkingHoldMs: 500 },
  );

  // Hiding the only viewer freezes the idle page after the grace period.
  viewer.receive({ type: "visible", visible: false });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(lifecycleStates, ["frozen"]);

  // Re-showing the viewer resumes the page immediately.
  viewer.receive({ type: "visible", visible: true });
  await setImmediate();
  assert.deepEqual(lifecycleStates, ["frozen", "active"]);

  // While an Agent run is active, hiding the viewer must not freeze the page.
  const run = await tab.beginAgentRun({ threadId: "t-freeze", agentLabel: "Agent" });
  viewer.receive({ type: "visible", visible: false });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(lifecycleStates, ["frozen", "active"]);

  // Settling the thread back to idle allows the hidden page to freeze again.
  run.finish();
  tab.settleThinkingHold("t-freeze");
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(lifecycleStates, ["frozen", "active", "frozen"]);

  // Starting a fresh Agent run wakes the frozen page cleanly.
  const nextRun = await tab.beginAgentRun({ threadId: "t-freeze-2", agentLabel: "Agent" });
  await setImmediate();
  assert.deepEqual(lifecycleStates, ["frozen", "active", "frozen", "active"]);
  nextRun.finish();
  tab.settleThinkingHold("t-freeze-2");
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(lifecycleStates, ["frozen", "active", "frozen", "active", "frozen"]);

  // refreshState() wakes the frozen page and re-schedules freezing once finished.
  await tab.refreshState();
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(lifecycleStates, [
    "frozen",
    "active",
    "frozen",
    "active",
    "frozen",
    "active",
    "frozen",
  ]);
});

it("serializes concurrent idle lifecycle resumes behind a single CDP active barrier", async () => {
  const releaseActive = Promise.withResolvers<void>();
  let activeCalls = 0;
  const cdp = {
    send: async (command: string, params?: Record<string, unknown>) => {
      if (command === "Page.setWebLifecycleState" && params?.state === "active") {
        activeCalls += 1;
        await releaseActive.promise;
      }
    },
  };
  const lifecycle = new SidebarBrowserIdleLifecycle({
    delayMs: 5,
    canFreeze: () => true,
    getCdp: () => cdp as never,
  });
  lifecycle.schedule();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(lifecycle.isFrozen, true);

  let firstResolved = false;
  let secondResolved = false;
  const p1 = lifecycle.resume();
  const p2 = lifecycle.resume();
  assert.equal(p1, p2);
  const r1 = p1.then(() => {
    firstResolved = true;
  });
  const r2 = p2.then(() => {
    secondResolved = true;
  });
  await setImmediate();
  assert.equal(lifecycle.isFrozen, true);
  assert.equal(firstResolved, false);
  assert.equal(secondResolved, false);
  assert.equal(activeCalls, 1);

  releaseActive.resolve();
  await Promise.all([r1, r2]);
  assert.equal(lifecycle.isFrozen, false);
  assert.equal(firstResolved, true);
  assert.equal(secondResolved, true);
});

it("clears loading after a settled about:blank popup and keeps it while document is still loading", async (t) => {
  const adoptWithReadyState = async (
    readyState: string | Error,
  ): Promise<Array<Extract<SidebarBrowserServerMessage, { type: "state" }>>> => {
    const cdp = Object.assign(new EventEmitter(), {
      send: async (command: string) => {
        if (command === "Page.getFrameTree") return { frameTree: { frame: { id: "popup-main" } } };
        if (command === "Page.getNavigationHistory") {
          return { entries: [{ url: "about:blank" }], currentIndex: 0 };
        }
        return {};
      },
      detach: async () => undefined,
    });
    const fakeContext = { newCDPSession: async () => cdp };
    const page = Object.assign(new EventEmitter(), {
      close: async () => undefined,
      isClosed: () => false,
      context: () => fakeContext,
      frames: () => [],
      mainFrame: () => undefined,
      exposeBinding: async () => undefined,
      waitForURL: async () => undefined,
      waitForLoadState: async () => undefined,
      evaluate: async () => {
        if (readyState instanceof Error) throw readyState;
        return readyState;
      },
      url: () => "about:blank",
      title: async () => "Receipt",
    });
    const tab = new SidebarBrowserTab(
      "popup:blank-test",
      async () => fakeContext as unknown as BrowserContext,
      DEFAULT_SIDEBAR_BROWSER_QUALITY,
    );
    t.after(() => tab.close());
    const states: Array<Extract<SidebarBrowserServerMessage, { type: "state" }>> = [];
    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send: (data: string | Buffer) => {
        if (typeof data === "string") {
          const parsed = JSON.parse(data) as SidebarBrowserServerMessage;
          if (parsed.type === "state") states.push(parsed);
        }
      },
      close: () => socket.emit("close"),
    });
    tab.attach(socket as unknown as WebSocket);
    await tab.adoptPage(page as never);
    return states;
  };

  const settledStates = await adoptWithReadyState("complete");
  assert.ok(settledStates.some((state) => state.loading === true));
  assert.equal(settledStates.at(-1)?.loading, false);

  const loadingStates = await adoptWithReadyState("loading");
  assert.equal(loadingStates.at(-1)?.loading, true);

  const navigatingStates = await adoptWithReadyState(new Error("Execution context destroyed"));
  assert.equal(navigatingStates.at(-1)?.loading, true);
});

it("emits empty url for oversized popup URLs so clients still accept attachOnly open notifications", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-popup-url-"));
  const browser = new SidebarBrowser({ profileDirectory: dir });
  t.after(async () => {
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  });

  const makePage = (url: string, opener: unknown) => {
    const cdp = Object.assign(new EventEmitter(), {
      send: async (command: string) => {
        if (command === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
        if (command === "Page.getNavigationHistory") return { entries: [{ url }], currentIndex: 0 };
        return {};
      },
      detach: async () => undefined,
    });
    const fakeContext = { newCDPSession: async () => cdp };
    return Object.assign(new EventEmitter(), {
      opener: async () => opener,
      close: async () => undefined,
      isClosed: () => false,
      context: () => fakeContext,
      frames: () => [],
      mainFrame: () => undefined,
      exposeBinding: async () => undefined,
      waitForURL: async () => undefined,
      waitForLoadState: async () => undefined,
      evaluate: async () => "complete",
      url: () => url,
      title: async () => "SSO",
    });
  };

  const openerPage = makePage("https://app.example/", null);
  const openerTab = new SidebarBrowserTab(
    "session-plain:tab-1",
    async () => ({ newPage: async () => openerPage }) as unknown as BrowserContext,
    DEFAULT_SIDEBAR_BROWSER_QUALITY,
  );
  t.after(() => openerTab.close());
  await openerTab.ensurePage();
  const opened: SidebarBrowserServerMessage[] = [];
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send: (data: string | Buffer) => {
      if (typeof data === "string") opened.push(JSON.parse(data) as SidebarBrowserServerMessage);
    },
    close: () => socket.emit("close"),
  });
  openerTab.attach(socket as unknown as WebSocket);
  const browserInternal = browser as unknown as {
    tabs: Map<string, SidebarBrowserTab>;
    popup: (page: unknown) => Promise<void>;
  };
  browserInternal.tabs.set(openerTab.key, openerTab);

  const oversizedUrl = `https://sso.example/saml?state=${"a".repeat(SIDEBAR_BROWSER_MAX_URL_LENGTH)}`;
  await browserInternal.popup(makePage(oversizedUrl, openerPage));
  const openMsg = opened.filter((msg) => msg.type === "open").at(-1);
  assert.ok(openMsg && openMsg.type === "open");
  assert.equal(openMsg.url, "");
  assert.equal(openMsg.attachOnly, true);
  assert.ok(openMsg.tabKey?.startsWith("popup:"));
  assert.ok(parseSidebarBrowserOpenMessage(openMsg));
});
