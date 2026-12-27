import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { BrowserContext, Page } from "playwright-core";
import type { WebSocket } from "ws";
import {
  BROWSER_ANNOTATE_BINDING,
  buildBrowserAnnotateTeardownScript,
} from "@codexhost/shared-contracts/browser-annotation-engine";
import type { SidebarBrowserServerMessage } from "@codexhost/shared-contracts/sidebar-browser";
import {
  applySidebarBrowserInput,
  SidebarBrowserSelectPopupManager,
  type SidebarBrowserInputViewer,
} from "../src/sidebar-browser-select.ts";
import { DEFAULT_SIDEBAR_BROWSER_QUALITY, SidebarBrowserTab } from "../src/sidebar-browser-tab.ts";

const actualUrl = "http://127.0.0.1:43512/shop?q=1#checkout";
const displayUrl = "https://shop.test/shop?q=1#checkout";
const click = { type: "mouse", x: 10, y: 20, button: "left", clickCount: 1 } as const;

async function openTab(t: TestContext, installGate?: Promise<void>) {
  const frame = {};
  const teardowns: number[] = [];
  const moves: number[] = [];
  const acks: number[] = [];
  let token: string | undefined;
  const cdp = Object.assign(new EventEmitter(), {
    async send(method: string, params: Record<string, unknown>) {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.getNavigationHistory") return { entries: [], currentIndex: 0 };
      if (method === "Page.screencastFrameAck") acks.push(Number(params.sessionId));
      if (method === "Page.captureScreenshot") return { data: "" };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
      if (method === "Runtime.evaluate") {
        if (params.expression === buildBrowserAnnotateTeardownScript()) {
          teardowns.push(Number(params.contextId));
        } else {
          token = /"([a-f0-9-]{36})"/u.exec(String(params.expression))?.[1];
          await installGate;
        }
        return { result: { value: true } };
      }
      return {};
    },
  });
  const context = { newPage: async () => page, newCDPSession: async () => cdp };
  const page = Object.assign(new EventEmitter(), {
    context: () => context,
    isClosed: () => false,
    mainFrame: () => frame,
    url: () => actualUrl,
    title: async () => "Shop",
    exposeBinding: async () => {},
    goto: async () => {},
    reload: async () => {},
    goBack: async () => {},
    goForward: async () => {},
    close: async () => page.emit("close"),
    mouse: { move: async (x: number) => moves.push(x) },
  });
  const tab = new SidebarBrowserTab(
    "shop",
    async () => context as unknown as BrowserContext,
    DEFAULT_SIDEBAR_BROWSER_QUALITY,
    undefined,
    { collabTab: true },
  );
  t.after(() => tab.close());
  tab.setUrlMapping({ actualUrl, displayUrl, forwardRemote: true });
  await tab.ensurePage();
  await tab.refreshState();

  function attach() {
    const states: boolean[] = [];
    const picks: Extract<SidebarBrowserServerMessage, { type: "annotated" }>["annotation"][] = [];
    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send(data: string | Buffer) {
        if (typeof data !== "string") return;
        const event = JSON.parse(data) as SidebarBrowserServerMessage;
        if (event.type === "annotate-state") states.push(event.active);
        if (event.type === "annotated") picks.push(event.annotation);
      },
      close() {
        socket.readyState = 3;
        socket.emit("close");
      },
    });
    tab.attach(socket as unknown as WebSocket);
    const send = (message: object) => socket.emit("message", JSON.stringify(message), false);
    send({ type: "visible", visible: true, touch: false });
    return {
      send,
      states,
      picks,
      disconnect: socket.close,
      hide: () => send({ type: "visible", visible: false }),
      annotate: (enabled = true) => send({ type: "annotate", enabled }),
    };
  }

  function report(type: "pick" | "exit" = "pick", issued = token) {
    assert.ok(issued);
    const element = { tag: "button", selector: "#buy", url: actualUrl };
    cdp.emit("Runtime.bindingCalled", {
      name: BROWSER_ANNOTATE_BINDING,
      payload: JSON.stringify({ type, token: issued, element }),
    });
  }
  return {
    tab,
    page,
    cdp,
    owner: attach(),
    attach,
    report,
    token: () => token,
    teardowns,
    moves,
    acks,
  };
}

it("delivers picks with the displayed URL only to the latest explicit owner", async (t) => {
  const { owner, attach, report, token, moves } = await openTab(t);
  const other = attach();
  owner.annotate();
  await setImmediate();
  const oldToken = token();
  other.annotate(false);
  other.send({ ...click, action: "move", x: 99 });
  owner.send({ ...click, action: "move" });
  await setImmediate();
  assert.deepEqual(moves, [10]);
  report();
  assert.deepEqual(owner.states, [true]);
  assert.equal(owner.picks[0]?.url, displayUrl);
  assert.equal(owner.picks[0]?.pageTitle, "Shop");
  assert.deepEqual(other.picks, []);

  other.annotate();
  await setImmediate();
  owner.hide();
  owner.disconnect();
  report("pick", oldToken);
  report();
  report("exit");
  assert.deepEqual(owner.states, [true, false]);
  assert.deepEqual(other.states, [true, false]);
  assert.deepEqual(
    owner.picks.map((item) => item.selector),
    ["#buy"],
  );
  assert.deepEqual(
    other.picks.map((item) => item.selector),
    ["#buy"],
  );
});

it("flushes a delayed screencast ACK on picker hover without a held button", async (t) => {
  const { owner, cdp, acks } = await openTab(t);
  owner.annotate();
  await setImmediate();
  const frame = { data: "YQ==", sessionId: 7 };
  cdp.emit("Page.screencastFrame", frame);
  cdp.emit("Page.screencastFrame", frame);
  assert.deepEqual(acks, []);
  owner.send({ ...click, action: "move" });
  assert.deepEqual(acks, [7, 7]);
});

for (const leave of ["hide", "disconnect"] as const) {
  it(`removes the picker on owner ${leave} and ignores late reports`, async (t) => {
    const { owner, report, teardowns } = await openTab(t);
    owner.annotate();
    await setImmediate();
    owner[leave]();
    report();
    assert.deepEqual(owner.picks, []);
    assert.deepEqual(teardowns, [42]);
    if (leave === "hide") assert.deepEqual(owner.states, [true, false]);
  });
}

it("does not revive an install cancelled during resume or CDP evaluation", async (t) => {
  const gate = Promise.withResolvers<void>();
  const { owner, teardowns, report } = await openTab(t, gate.promise);
  owner.annotate();
  owner.annotate(false);
  owner.annotate();
  await setImmediate();
  owner.hide();
  gate.resolve();
  await setImmediate();
  report();
  assert.deepEqual(owner.states, [false, false]);
  assert.deepEqual(owner.picks, []);
  assert.deepEqual(teardowns, [42]);
});

for (const blocker of ["agent", "dialog"]) {
  it(`interrupts picking and refuses new requests during a blocking ${blocker}`, async (t) => {
    const { tab, page, owner, attach, teardowns } = await openTab(t);
    const other = attach();
    owner.annotate();
    await setImmediate();
    if (blocker === "agent") {
      await tab.beginAgentRun({ threadId: "thread", agentLabel: "Agent" });
      assert.equal(tab.controlMode, "agent_driving");
    } else {
      page.emit("dialog", {
        type: () => "alert",
        message: () => "Pause",
        defaultValue: () => "",
        dismiss: async () => {},
      });
    }
    other.annotate();
    assert.deepEqual(owner.states, [true, false]);
    assert.deepEqual(other.states, [false]);
    assert.deepEqual(teardowns, [42]);
  });
}

it("tears down before navigation and history actions and on same-document navigation", async (t) => {
  const { owner, cdp, page, teardowns } = await openTab(t);
  for (const type of ["navigate", "reload", "back", "forward", "fragment"]) {
    owner.annotate();
    await setImmediate();
    page.emit("framenavigated", {});
    assert.equal(owner.states.at(-1), true);
    if (type === "fragment") {
      page.emit("framenavigated", page.mainFrame());
      cdp.emit("Page.navigatedWithinDocument", { frameId: "main" });
    } else owner.send({ type, url: actualUrl });
    assert.equal(owner.states.at(-1), false);
    assert.equal(teardowns.pop(), 42);
    await setImmediate();
  }
});

for (const reason of ["framenavigated", "crash", "close", "tab close"]) {
  it(`drops the old document binding without evaluating in a lost context on ${reason}`, async (t) => {
    const { owner, page, tab, report, teardowns } = await openTab(t);
    owner.annotate();
    await setImmediate();
    if (reason === "tab close") await tab.close();
    else page.emit(reason, page.mainFrame());
    report();
    await setImmediate();
    assert.deepEqual(owner.states, [true, false]);
    assert.deepEqual(owner.picks, []);
    assert.deepEqual(teardowns, []);
  });
}

it("dispatches picker clicks without inspecting a native select popup", async () => {
  const events: string[] = [];
  const page = {
    mouse: {
      move: async () => {},
      down: async () => events.push("down"),
      up: async () => events.push("up"),
    },
    mainFrame: () => ({
      async evaluateHandle() {
        events.push("inspect");
        return { getProperty: async () => undefined, dispose: async () => {} };
      },
    }),
  } as unknown as Page;
  const viewer: SidebarBrowserInputViewer = { heldButtons: new Set(), heldKeys: new Set() };
  const popups = new SidebarBrowserSelectPopupManager(() => {});
  const dispatch = (action: "down" | "up", suppressSelectPopup: boolean) =>
    applySidebarBrowserInput(page, viewer, { ...click, action }, popups, undefined, {
      suppressSelectPopup,
    });
  await dispatch("down", true);
  await dispatch("up", true);
  // A normal press may already be pending when the picker takes over.
  await dispatch("down", false);
  await dispatch("up", true);
  assert.deepEqual(events, ["down", "up", "down", "up"]);
  assert.equal(viewer.heldButtons.size, 0);
  await dispatch("down", false);
  await dispatch("up", false);
  assert.equal(events.at(-1), "inspect");
});
