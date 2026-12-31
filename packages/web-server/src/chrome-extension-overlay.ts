/**
 * Isolated-world in-page collaboration HUD for real Chrome tabs driven via the extension.
 *
 * The page removes the Shadow DOM capsule when its lease expires without renewal.
 */

import type { CDPSession } from "playwright-core";
import type { SidebarBrowserControlState } from "@codexhost/shared-contracts/sidebar-browser";

const OVERLAY_BINDING_NAME = "__codexhostTabLeaseAction";
const OVERLAY_HOST_ID = "__codexhost_tab_lease_host__";
const RENEWAL_INTERVAL_MS = 2_000;
const LEASE_DURATION_MS = 6_000;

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
    const leaseDurationMs = ${String(LEASE_DURATION_MS)};

    const sendAction = (action) => {
      try {
        const fn = globalThis[BINDING];
        if (typeof fn === "function") fn(JSON.stringify({ action }));
      } catch {}
    };

    let host = document.getElementById(HOST_ID);
    clearTimeout(globalThis.__codexhostTabLeaseTimer);
    if (nextState.kind === "idle") {
      host?.remove();
      return;
    }
    globalThis.__codexhostTabLeaseTimer = setTimeout(() => host?.remove(), leaseDurationMs);

    let shadow = host && host.shadowRoot;
    if (!host) {
      host = document.createElement("div");
      host.id = HOST_ID;
      host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
      shadow = host.attachShadow({ mode: "open" });
      shadow.innerHTML = \`
        <style>
          :host { --accent:#67adff; }
          :host([data-kind="awaiting_user"]) { --accent:#fbbf24; }
          :host([data-kind="user_control"]) { --accent:#34d399; }
          .frame { position:fixed; inset:0; pointer-events:none; box-shadow:inset 0 0 0 2px var(--accent), inset 0 0 12px var(--accent); opacity:.38; }
          .pill { position:fixed; top:12px; right:12px; pointer-events:none; display:flex; align-items:center; gap:8px; padding:5px 5px 5px 12px; border-radius:999px; background:rgba(18,20,24,.92); color:#f5f7fa; font:500 12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; box-shadow:0 4px 16px rgba(0,0,0,.18), inset 0 0 0 1px rgba(255,255,255,.14); backdrop-filter:blur(10px); max-width:min(calc(100vw - 24px),380px); box-sizing:border-box; }
          .dot { width:7px; height:7px; border-radius:50%; flex:none; background:var(--accent); }
          .label { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
          .btn { pointer-events:auto; border:0; border-radius:999px; padding:4px 10px; font:inherit; font-weight:600; cursor:pointer; background:#fff; color:#111827; flex:none; }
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
    const label = shadow.querySelector(".label");
    const btn = shadow.querySelector(".btn");
    if (!label || !btn) return;

    const isZh = String(navigator.language || "").toLowerCase().startsWith("zh");
    const name = nextState.agentLabel || "CodexHost Agent";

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
  private renewalTimer: ReturnType<typeof setInterval> | undefined;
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
    this.syncRenewal();
    void this.pushRender();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.renewalTimer);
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

  private syncRenewal(): void {
    if (this.lastState.kind === "idle") {
      clearInterval(this.renewalTimer);
      this.renewalTimer = undefined;
    } else if (this.renewalTimer === undefined) {
      this.renewalTimer = setInterval(() => void this.pushRender(), RENEWAL_INTERVAL_MS);
      this.renewalTimer.unref?.();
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
      // Ignore transient navigation or detach errors; the page lease expires independently.
    }
  }
}
