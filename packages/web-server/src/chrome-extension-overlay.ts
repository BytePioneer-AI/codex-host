/**
 * Isolated-world in-page collaboration HUD for real Chrome tabs driven via the extension.
 *
 * Renders an unobtrusive edge glow + bottom pill ("Take over" / "Hand back") inside Shadow DOM
 * with a 4.5s heartbeat watchdog so a crashed or disconnected host can never leave a real user
 * webpage locked.
 */

import type { CDPSession } from "playwright-core";
import type { SidebarBrowserControlState } from "@codexhost/shared-contracts/sidebar-browser";

const OVERLAY_BINDING_NAME = "__codexhostChromeOverlayAction";
const OVERLAY_HOST_ID = "__codexhost_chrome_overlay_host__";
const HEARTBEAT_INTERVAL_MS = 1_500;
const HEARTBEAT_TTL_MS = 4_500;

interface OverlayRenderState {
  readonly kind: "idle" | "agent" | "awaiting_user" | "user_control";
  readonly agentLabel: string;
  readonly actionText: string;
  readonly reason: string;
}

function toOverlayRenderState(state: SidebarBrowserControlState): OverlayRenderState {
  switch (state.mode) {
    case "agent_driving":
      return {
        kind: "agent",
        agentLabel: state.agentLabel,
        actionText: state.actionText,
        reason: "",
      };
    case "awaiting_user":
      return {
        kind: "awaiting_user",
        agentLabel: state.agentLabel,
        actionText: "",
        reason: state.reason,
      };
    case "user_control":
      return {
        kind: "user_control",
        agentLabel: state.previousAgentLabel ?? "CodexHost Agent",
        actionText: "",
        reason: state.handoffReason ?? "",
      };
    default:
      return {
        kind: "idle",
        agentLabel: state.boundAgentLabel ?? "CodexHost Agent",
        actionText: "",
        reason: "",
      };
  }
}

export function buildChromeOverlayScript(state: OverlayRenderState): string {
  return `(() => {
    const nextState = ${JSON.stringify(state)};
    const HOST_ID = ${JSON.stringify(OVERLAY_HOST_ID)};
    const BINDING = ${JSON.stringify(OVERLAY_BINDING_NAME)};
    const TTL_MS = ${String(HEARTBEAT_TTL_MS)};

    const sendAction = (action) => {
      try {
        const fn = globalThis[BINDING];
        if (typeof fn === "function") fn(JSON.stringify({ action }));
      } catch {}
    };

    const destroy = () => {
      if (globalThis.__chOverlayWatchdog) {
        clearInterval(globalThis.__chOverlayWatchdog);
        globalThis.__chOverlayWatchdog = null;
      }
      const existing = document.getElementById(HOST_ID);
      if (existing) existing.remove();
    };

    if (nextState.kind === "idle") {
      destroy();
      return;
    }

    globalThis.__chOverlayHeartbeat = Date.now();
    if (!globalThis.__chOverlayWatchdog) {
      globalThis.__chOverlayWatchdog = setInterval(() => {
        if (Date.now() - (globalThis.__chOverlayHeartbeat || 0) > TTL_MS) {
          destroy();
        }
      }, 1000);
    }

    let host = document.getElementById(HOST_ID);
    let shadow = host && host.shadowRoot;
    if (!host) {
      host = document.createElement("div");
      host.id = HOST_ID;
      host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
      shadow = host.attachShadow({ mode: "open" });
      shadow.innerHTML = \`
        <style>
          .frame { position:fixed; inset:0; pointer-events:none; box-sizing:border-box; border:2px solid transparent; transition:border-color .18s ease, box-shadow .18s ease; }
          .frame[data-kind="agent"] { border-color:rgba(59,130,246,.72); box-shadow:inset 0 0 18px rgba(59,130,246,.18); }
          .frame[data-kind="awaiting_user"] { border-color:rgba(245,158,11,.8); box-shadow:inset 0 0 18px rgba(245,158,11,.18); }
          .frame[data-kind="user_control"] { border-color:rgba(16,185,129,.7); }
          .pill { position:fixed; left:50%; bottom:16px; transform:translateX(-50%); pointer-events:auto; display:flex; align-items:center; gap:10px; padding:7px 12px 7px 14px; border-radius:999px; background:rgba(18,20,24,.92); color:#f5f7fa; font:500 13px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; box-shadow:0 8px 28px rgba(0,0,0,.28), 0 0 0 1px rgba(255,255,255,.12); backdrop-filter:blur(10px); max-width:min(92vw,520px); }
          .dot { width:8px; height:8px; border-radius:999px; flex:none; background:#3b82f6; }
          .pill[data-kind="awaiting_user"] .dot { background:#f59e0b; }
          .pill[data-kind="user_control"] .dot { background:#10b981; }
          .label { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
          .btn { border:0; border-radius:999px; padding:4px 11px; font:600 12px/1.2 inherit; cursor:pointer; background:#ffffff; color:#111827; flex:none; }
          .btn:hover { opacity:.9; }
        </style>
        <div class="frame"></div>
        <div class="pill">
          <span class="dot"></span>
          <span class="label"></span>
          <button class="btn" type="button"></button>
        </div>
      \`;
      shadow.querySelector(".btn").addEventListener("click", (ev) => {
        ev.stopPropagation();
        const kind = host.getAttribute("data-kind");
        if (kind === "agent" || kind === "awaiting_user") sendAction("takeover");
        else if (kind === "user_control") sendAction("handback");
      });
      (document.documentElement || document.body).appendChild(host);
    }

    host.setAttribute("data-kind", nextState.kind);
    const frame = shadow.querySelector(".frame");
    const pill = shadow.querySelector(".pill");
    const label = shadow.querySelector(".label");
    const btn = shadow.querySelector(".btn");
    if (!frame || !pill || !label || !btn) return;

    const isZh = String(navigator.language || "").toLowerCase().startsWith("zh");
    const name = nextState.agentLabel || "CodexHost Agent";
    frame.setAttribute("data-kind", nextState.kind);
    pill.setAttribute("data-kind", nextState.kind);

    if (nextState.kind === "agent") {
      label.textContent = isZh
        ? (nextState.actionText ? name + " · " + nextState.actionText : name + " 正在操作此标签页")
        : (nextState.actionText ? name + " · " + nextState.actionText : name + " is driving this tab");
      btn.textContent = isZh ? "接管" : "Take over";
    } else if (nextState.kind === "awaiting_user") {
      label.textContent = nextState.reason
        ? (isZh ? name + " 需要你操作：" + nextState.reason : name + " needs you: " + nextState.reason)
        : (isZh ? name + " 正在等待你完成这一步" : name + " is waiting for you");
      btn.textContent = isZh ? "接管" : "Take over";
    } else {
      label.textContent = isZh ? "你已接管 · " + name + " 暂停中" : "You are in control · " + name + " paused";
      btn.textContent = isZh ? "交还给 Agent" : "Hand back";
    }
  })();`;
}

export class ChromeTabOverlayController {
  private static readonly WORLD_NAME = "__codexhost_chrome_overlay__";

  private lastState: OverlayRenderState = {
    kind: "idle",
    agentLabel: "CodexHost Agent",
    actionText: "",
    reason: "",
  };
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private isolatedContextId: number | undefined;
  private mainFrameId: string | undefined;
  private worldReady: Promise<number | undefined> | undefined;
  private disposed = false;
  private readonly onBindingCalled: (event: {
    name: string;
    payload: string;
    executionContextId?: number;
  }) => void;
  private readonly onFrameNavigated: (event: {
    frame?: { id?: string; parentId?: string };
  }) => void;
  private readonly onExecutionContextDestroyed: (event: { executionContextId?: number }) => void;
  private readonly onExecutionContextsCleared: () => void;

  constructor(
    private readonly cdp: CDPSession,
    private readonly onAction: (action: "takeover" | "handback") => void,
  ) {
    this.onBindingCalled = (event) => {
      if (this.disposed || event.name !== OVERLAY_BINDING_NAME) return;
      if (
        this.isolatedContextId === undefined ||
        event.executionContextId !== this.isolatedContextId
      ) {
        return;
      }
      try {
        const parsed = JSON.parse(event.payload) as { action?: unknown };
        if (parsed.action === "takeover" || parsed.action === "handback") {
          this.onAction(parsed.action);
        }
      } catch {
        // Ignore malformed page payloads.
      }
    };
    this.onFrameNavigated = (event) => {
      const frame = event.frame;
      if (!frame || frame.parentId) return;
      this.mainFrameId = typeof frame.id === "string" ? frame.id : this.mainFrameId;
      this.isolatedContextId = undefined;
      if (!this.disposed && this.lastState.kind !== "idle") {
        void this.pushRender();
      }
    };
    this.onExecutionContextDestroyed = (event) => {
      if (
        this.isolatedContextId !== undefined &&
        event.executionContextId === this.isolatedContextId
      ) {
        this.isolatedContextId = undefined;
      }
    };
    this.onExecutionContextsCleared = () => {
      this.isolatedContextId = undefined;
    };
    this.cdp.on("Runtime.bindingCalled", this.onBindingCalled);
    this.cdp.on("Page.frameNavigated", this.onFrameNavigated);
    this.cdp.on("Runtime.executionContextDestroyed", this.onExecutionContextDestroyed);
    this.cdp.on("Runtime.executionContextsCleared", this.onExecutionContextsCleared);
  }

  update(state: SidebarBrowserControlState): void {
    if (this.disposed) return;
    this.lastState = toOverlayRenderState(state);
    this.syncHeartbeat();
    void this.pushRender();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.cdp.off("Runtime.bindingCalled", this.onBindingCalled);
    this.cdp.off("Page.frameNavigated", this.onFrameNavigated);
    this.cdp.off("Runtime.executionContextDestroyed", this.onExecutionContextDestroyed);
    this.cdp.off("Runtime.executionContextsCleared", this.onExecutionContextsCleared);
    this.lastState = {
      kind: "idle",
      agentLabel: "CodexHost Agent",
      actionText: "",
      reason: "",
    };
    const contextId = this.isolatedContextId;
    this.isolatedContextId = undefined;
    if (contextId !== undefined) {
      void this.cdp
        .send("Runtime.evaluate", {
          expression: buildChromeOverlayScript(this.lastState),
          contextId,
          awaitPromise: false,
          returnByValue: false,
        })
        .catch(() => undefined);
    }
  }

  private async ensureIsolatedWorld(): Promise<number | undefined> {
    if (this.disposed) return undefined;
    if (this.isolatedContextId !== undefined) return this.isolatedContextId;
    if (this.worldReady) return await this.worldReady;

    this.worldReady = (async () => {
      try {
        await this.cdp.send("Runtime.enable");
        await this.cdp.send("Page.enable");
        let frameId = this.mainFrameId;
        if (!frameId) {
          const tree = (await this.cdp.send("Page.getFrameTree")) as {
            frameTree?: { frame?: { id?: string } };
          };
          frameId = tree.frameTree?.frame?.id;
          this.mainFrameId = frameId;
        }
        if (!frameId || this.disposed) return undefined;
        const created = (await this.cdp.send("Page.createIsolatedWorld", {
          frameId,
          worldName: ChromeTabOverlayController.WORLD_NAME,
        })) as { executionContextId?: number };
        const contextId = created.executionContextId;
        if (typeof contextId !== "number" || this.disposed) return undefined;
        await this.cdp.send("Runtime.addBinding", {
          name: OVERLAY_BINDING_NAME,
          executionContextId: contextId,
        });
        if (this.disposed) return undefined;
        this.isolatedContextId = contextId;
        return contextId;
      } catch {
        this.isolatedContextId = undefined;
        return undefined;
      } finally {
        this.worldReady = undefined;
      }
    })();

    return await this.worldReady;
  }

  private syncHeartbeat(): void {
    const active = this.lastState.kind !== "idle";
    if (!active && this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
      return;
    }
    if (active && this.heartbeatTimer === undefined) {
      this.heartbeatTimer = setInterval(() => {
        if (this.disposed || this.lastState.kind === "idle") return;
        void this.pushRender();
      }, HEARTBEAT_INTERVAL_MS);
      this.heartbeatTimer.unref?.();
    }
  }

  private async pushRender(): Promise<void> {
    if (this.disposed) return;
    if (this.lastState.kind === "idle" && this.isolatedContextId === undefined) return;
    const contextId = await this.ensureIsolatedWorld();
    if (contextId === undefined || this.disposed) return;
    try {
      await this.cdp.send("Runtime.evaluate", {
        expression: buildChromeOverlayScript(this.lastState),
        contextId,
        awaitPromise: false,
        returnByValue: false,
      });
    } catch {
      if (this.isolatedContextId === contextId) {
        this.isolatedContextId = undefined;
      }
      // Ignore transient navigation or detach errors; watchdog handles cleanup.
    }
  }
}
