import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { BrowserContext } from "playwright-core";
import type { WebSocket } from "ws";
import { parseBrowserHandbackNotice } from "@codexhost/shared-contracts";
import {
  SIDEBAR_BROWSER_CONTROL_METHOD,
  type SidebarBrowserControlState,
} from "@codexhost/shared-contracts/sidebar-browser";

import type { PeerPortForwardClient } from "../src/peer-port-forward-client.ts";
import { SidebarBrowser } from "../src/sidebar-browser.ts";
import {
  createSidebarBrowserHandbackResume,
  createSidebarBrowserStack,
  subscribeSidebarBrowserTurnSettlement,
  type SidebarBrowserRealtimeSource,
} from "../src/sidebar-browser-bridge.ts";
import { SidebarBrowserCollabController } from "../src/sidebar-browser-collab.ts";
import {
  SidebarBrowserTabControlState,
  type BrowserHandbackResumePayload,
} from "../src/sidebar-browser-control-state.ts";
import { DEFAULT_SIDEBAR_BROWSER_QUALITY, SidebarBrowserTab } from "../src/sidebar-browser-tab.ts";

function createFakeBrowserContext(url = "https://github.com/login") {
  const page = Object.assign(new EventEmitter(), {
    close: async () => undefined,
    isClosed: () => false,
    context: () => context,
    frames: () => [],
    mainFrame: () => undefined,
    exposeBinding: async () => undefined,
    goto: async () => undefined,
    evaluate: async () => undefined,
    url: () => url,
    title: async () => "Sign in",
    mouse: { move: async () => undefined, down: async () => undefined, up: async () => undefined },
  });
  const context = {
    newCDPSession: async () =>
      Object.assign(new EventEmitter(), {
        send: async (command: string) => {
          if (command === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
          if (command === "Page.getNavigationHistory") return { entries: [], currentIndex: 0 };
        },
        detach: async () => undefined,
      }),
    newPage: async () => page,
  };
  return context as unknown as BrowserContext;
}

describe("SidebarBrowser handoff & auto-resume state machine", () => {
  it("preserves awaiting_user across turn/completed and wakes once on takeover -> handback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-handoff-"));
    const resumes: BrowserHandbackResumePayload[] = [];
    let realtimeListener: ((event: unknown) => void) | undefined;
    const fakeRealtime = {
      subscribe(listener: (event: unknown) => void) {
        realtimeListener = listener;
        return () => {
          realtimeListener = undefined;
        };
      },
    } as unknown as SidebarBrowserRealtimeSource;

    const rpcHandlers = new Map<string, (args: Record<string, unknown>) => unknown>();
    const stack = await createSidebarBrowserStack({
      profileDirectory: join(dir, "profile"),
      dataDirectory: dir,
      deferBridgeStart: true,
      realtime: fakeRealtime,
      thinkingHoldMs: 30_000,
      onHandbackResume: (payload) => {
        resumes.push(payload);
      },
      rpc: {
        register(method, handler) {
          rpcHandlers.set(method, handler as (args: Record<string, unknown>) => unknown);
        },
      },
      events: { emit() {} },
      forwardClient: {} as PeerPortForwardClient,
      getPeerClient: () => undefined,
    });

    try {
      const tab = stack.browser.createOrGetTab("collab:login-1", {
        collabTab: true,
        createdByAgent: true,
        boundThreadId: "thread-auth",
        boundAgentLabel: "Claude",
      });
      assert.ok(tab);
      // Seed a fake bound page via direct tab helper so controller.execute("handoff") resolves it.
      const fakeTab = new SidebarBrowserTab(
        "collab:login-direct",
        async () => createFakeBrowserContext("https://github.com/login"),
        DEFAULT_SIDEBAR_BROWSER_QUALITY,
        () => {},
        {
          collabTab: true,
          createdByAgent: true,
          boundThreadId: "thread-auth",
          boundAgentLabel: "Claude",
          onHandbackResume: (payload) => {
            resumes.push(payload);
          },
        },
      );
      await fakeTab.ensurePage();
      const controller = new SidebarBrowserCollabController({
        browser: {
          getTab: (key: string) => (key === fakeTab.key ? fakeTab : undefined),
          listAllTabSummaries: () => [fakeTab.summary()],
        } as unknown as SidebarBrowser,
      });
      const handoffResp = await controller.execute({
        callerThreadId: "thread-auth",
        agentLabel: "Claude",
        originHostId: "local",
        command: "handoff",
        params: { tabKey: fakeTab.key, reason: "Sign in to GitHub" },
      });
      assert.equal(handoffResp.ok, true);
      assert.equal(fakeTab.controlMode, "awaiting_user");
      const awaitingState = fakeTab.currentControlState();
      assert.equal(awaitingState.mode, "awaiting_user");
      assert.equal(awaitingState.reason, "Sign in to GitHub");
      assert.equal(awaitingState.canTakeover, true);
      await fakeTab.close();

      // Now test the full lifecycle through SidebarBrowser + realtime subscription.
      tab.setUrlMapping({
        actualUrl: "https://github.com/login",
        displayUrl: "https://github.com/login",
        forwardRemote: false,
      });
      tab.requestHandoff({
        threadId: "thread-auth",
        agentLabel: "Claude",
        reason: "Sign in to GitHub",
      });
      assert.equal(tab.controlMode, "awaiting_user");

      // Critical timing invariant: turn/completed from the handoff turn MUST NOT clear awaiting_user.
      realtimeListener?.({
        type: "changed",
        threadId: "thread-auth",
        method: "turn/completed",
        completedTurn: { id: "turn-1" },
      });
      assert.equal(tab.controlMode, "awaiting_user");
      assert.equal(tab.summary().handoffReason, "Sign in to GitHub");

      // Takeover inherits resume token + handoffReason.
      const takeoverState = stack.browser.controlTab("collab:login-1", "takeover");
      assert.ok(takeoverState);
      assert.equal(takeoverState.mode, "user_control");
      assert.equal(takeoverState.canResume, true);
      assert.equal(takeoverState.handoffReason, "Sign in to GitHub");

      // Handback triggers onHandbackResume once; a second concurrent/duplicate handback is a no-op.
      const controlRpc = rpcHandlers.get(SIDEBAR_BROWSER_CONTROL_METHOD);
      assert.ok(controlRpc);
      controlRpc({ tabKey: "collab:login-1", action: "handback" });
      controlRpc({ tabKey: "collab:login-1", action: "handback" });

      assert.equal(tab.controlMode, "idle");
      assert.equal(tab.needsFreshSnapshot, true);
      assert.equal(resumes.length, 1);
      assert.deepEqual(resumes[0], {
        threadId: "thread-auth",
        tabKey: "collab:login-1",
        url: "https://github.com/login",
        reason: "Sign in to GitHub",
      });
    } finally {
      await stack.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("wakes once on agent_driving (active or thinkingHold) -> takeover -> handback, including via WebSocket", async () => {
    const resumes: BrowserHandbackResumePayload[] = [];
    const tab = new SidebarBrowserTab(
      "collab:drive-1",
      async () => createFakeBrowserContext("http://localhost:3000/dashboard"),
      DEFAULT_SIDEBAR_BROWSER_QUALITY,
      () => {},
      {
        collabTab: true,
        createdByAgent: true,
        thinkingHoldMs: 30_000,
        onHandbackResume: (payload) => {
          resumes.push(payload);
        },
      },
    );
    tab.setUrlMapping({
      actualUrl: "http://localhost:3000/dashboard",
      displayUrl: "http://localhost:3000/dashboard",
      forwardRemote: false,
    });

    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send: () => {},
      close: () => socket.emit("close"),
    });
    tab.attach(socket as unknown as WebSocket);

    try {
      const run = await tab.beginAgentRun({ threadId: "thread-drive", agentLabel: "Codex" });
      run.reportAction("click", "Clicking button");
      run.finish();
      assert.equal(tab.controlMode, "agent_driving");

      // User takes over during thinkingHold via WebSocket control message, then hands back twice.
      socket.emit("message", JSON.stringify({ type: "control", action: "takeover" }), false);
      assert.equal(tab.controlMode, "user_control");
      const userState = tab.currentControlState();
      assert.equal(userState.mode, "user_control");
      assert.equal(userState.canResume, true);

      socket.emit("message", JSON.stringify({ type: "control", action: "handback" }), false);
      socket.emit("message", JSON.stringify({ type: "control", action: "handback" }), false);
      assert.equal(tab.controlMode, "idle");
      assert.equal(resumes.length, 1);
      assert.deepEqual(resumes[0], {
        threadId: "thread-drive",
        tabKey: "collab:drive-1",
        url: "http://localhost:3000/dashboard",
      });
    } finally {
      await tab.close();
    }
  });

  it("never wakes on dismiss, turn/started, thread/closed|deleted|archived, tab close, or idle takeover", async () => {
    const broadcasts: SidebarBrowserControlState[] = [];
    const makeControl = () =>
      new SidebarBrowserTabControlState({
        tabKey: "collab:guards",
        collabTab: true,
        now: () => 1_000,
        thinkingHoldMs: 30_000,
        onBroadcast: (state) => broadcasts.push(state),
        onCollabChange: () => {},
      });

    // 1. dismiss from awaiting_user clears resumeToken and never wakes.
    const c1 = makeControl();
    c1.requestHandoff(
      { threadId: "t-1", agentLabel: "Agent", reason: "2FA" },
      "https://example.com",
    );
    const dismissedAwaiting = c1.dismiss("https://example.com");
    assert.equal(dismissedAwaiting.mode, "idle");
    assert.equal(c1.handback("https://example.com").resume, undefined);

    // 2. dismiss from user_control clears resumeToken and never wakes.
    const c2 = makeControl();
    c2.requestHandoff(
      { threadId: "t-2", agentLabel: "Agent", reason: "CAPTCHA" },
      "https://example.com",
    );
    c2.takeover("manual_button", "https://example.com");
    const dismissedUser = c2.dismiss("https://example.com");
    assert.equal(dismissedUser.mode, "idle");
    assert.equal(c2.handback("https://example.com").resume, undefined);

    // 3. turn/started (user typed a message in chat) clears awaiting_user and user_control without wake.
    const c3 = makeControl();
    c3.requestHandoff(
      { threadId: "t-3", agentLabel: "Agent", reason: "Login" },
      "https://example.com",
    );
    assert.equal(c3.handbackOnTurnStart("t-3", "https://example.com"), true);
    assert.equal(c3.controlMode, "idle");
    assert.equal(c3.handback("https://example.com").resume, undefined);

    // 4. idle -> takeover -> handback never wakes (canResume: false).
    const c4 = makeControl();
    const idleTakeover = c4.takeover("manual_button", "https://example.com");
    assert.equal(idleTakeover.mode, "user_control");
    assert.equal(idleTakeover.canResume, false);
    assert.equal(c4.handback("https://example.com").resume, undefined);

    // 5. abortAll / tab close invalidates resumeToken.
    const c5 = makeControl();
    c5.requestHandoff(
      { threadId: "t-5", agentLabel: "Agent", reason: "Login" },
      "https://example.com",
    );
    c5.takeover("manual_button", "https://example.com");
    c5.abortAll(new Error("Tab closed"));
    assert.equal(c5.handback("https://example.com").resume, undefined);

    // 6. thread/closed, thread/deleted, thread/archived invalidate awaiting_user and user_control tokens.
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-invalidate-"));
    const resumes: BrowserHandbackResumePayload[] = [];
    const browser = new SidebarBrowser({
      profileDirectory: join(dir, "profile"),
      artifactsDirectory: join(dir, "artifacts"),
      onHandbackResume: (payload) => {
        resumes.push(payload);
      },
    });
    let realtimeListener: ((event: unknown) => void) | undefined;
    const stopSub = subscribeSidebarBrowserTurnSettlement(
      {
        subscribe(listener: (event: unknown) => void) {
          realtimeListener = listener;
          return () => {
            realtimeListener = undefined;
          };
        },
      } as unknown as SidebarBrowserRealtimeSource,
      browser,
    );
    try {
      for (const method of ["thread/closed", "thread/deleted", "thread/archived"] as const) {
        const threadId = `thread-${method}`;
        const tab = browser.createOrGetTab(`collab:${method}`, {
          collabTab: true,
          createdByAgent: true,
          boundThreadId: threadId,
        });
        assert.ok(tab);
        tab.requestHandoff({ threadId, agentLabel: "Agent", reason: "Sign in" });
        assert.equal(tab.controlMode, "awaiting_user");
        realtimeListener?.({ type: "changed", threadId, method });
        assert.equal(tab.controlMode, "idle");
        tab.handback();
      }
      // Also verify user_control loses canResume when thread/deleted arrives.
      const userTab = browser.createOrGetTab("collab:deleted-in-user-control", {
        collabTab: true,
        createdByAgent: true,
        boundThreadId: "thread-del-user",
      });
      assert.ok(userTab);
      userTab.requestHandoff({
        threadId: "thread-del-user",
        agentLabel: "Agent",
        reason: "2FA",
      });
      userTab.takeover("manual_button");
      realtimeListener?.({
        type: "changed",
        threadId: "thread-del-user",
        method: "thread/deleted",
      });
      const afterDel = userTab.currentControlState();
      assert.equal(afterDel.mode, "user_control");
      assert.equal(afterDel.canResume, false);
      userTab.handback();
      assert.equal(resumes.length, 0);
    } finally {
      stopSub();
      await browser.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("delivers formatted turn/start wake-ups to local and remote-peer hosts and swallows failures", async () => {
    const localCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const peerCalls: Array<{ method: string; params: Record<string, unknown> }> = [];

    const resume = createSidebarBrowserHandbackResume({
      localHost: {
        async request(method, params) {
          localCalls.push({ method, params });
          return { turn: { id: "turn-new" } };
        },
      },
      peerHost: (hostId) =>
        hostId === "remote-peer:box-1"
          ? {
              async request(method, params) {
                peerCalls.push({ method, params });
                return { turn: { id: "turn-remote" } };
              },
            }
          : undefined,
    });

    await resume({
      threadId: "thread-local",
      tabKey: "collab:1",
      url: "https://github.com/login",
      reason: "Complete SSO",
    });
    assert.equal(localCalls.length, 1);
    assert.equal(localCalls[0]?.method, "turn/start");
    assert.equal(localCalls[0]?.params.threadId, "thread-local");
    assert.equal(localCalls[0]?.params.delivery, "queue");
    const input = localCalls[0]?.params.input as Array<{ type: string; text: string }>;
    assert.deepEqual(parseBrowserHandbackNotice(input[0]!.text), {
      tabKey: "collab:1",
      url: "https://github.com/login",
      reason: "Complete SSO",
    });

    await resume({
      threadId: "thread-peer",
      tabKey: "collab:2",
      url: "http://localhost:3000",
      originHostId: "remote-peer:box-1",
    });
    assert.equal(peerCalls.length, 1);
    assert.equal(peerCalls[0]?.params.threadId, "thread-peer");

    // Unmanaged client threads are skipped.
    await resume({ threadId: "client:external", tabKey: "collab:3" });
    assert.equal(localCalls.length, 1);

    // Host errors are caught and logged without throwing.
    const failingResume = createSidebarBrowserHandbackResume({
      localHost: {
        async request() {
          throw new Error("host offline");
        },
      },
    });
    await assert.doesNotReject(() =>
      failingResume({ threadId: "thread-err", tabKey: "collab:4", url: "https://example.com" }),
    );
  });
});
