import {
  BrowserAnnotateCdpController,
  type BrowserCdpTransport,
} from "@codexhost/shared-contracts/browser-annotation-engine";
import type { BrowserWindow, Debugger, WebContents } from "electron";

import type { SidebarBrowserEvent } from "../../shared/contracts.js";

interface AnnotateOptions {
  tabId: string;
  webContents: WebContents;
  host: BrowserWindow;
  canEnable(): boolean;
  emit(event: SidebarBrowserEvent): void;
}

export class SidebarBrowserAnnotateHandle {
  private readonly controller: BrowserAnnotateCdpController;
  private connection: Debugger | null = null;
  private ownedDebugger = false;
  private generation = 0;
  private stopping?: Promise<void>;

  constructor(private readonly options: AnnotateOptions) {
    const { tabId, webContents, host, canEnable, emit } = options;
    const transport: BrowserCdpTransport = {
      send: (method, params) => webContents.debugger.sendCommand(method, params),
      onBindingCalled: (listener) => {
        const debug = webContents.debugger;
        const message = (
          _event: unknown,
          method: string,
          params: { name: string; payload: string },
        ) => {
          if (method !== "Runtime.bindingCalled") return;
          const wasActive = this.controller.active;
          listener(params.name, params.payload);
          // Escape cleans up inside the isolated world and exits through the binding.
          if (wasActive && !this.controller.active) void this.disable(false);
        };
        debug.on("message", message);
        return () => debug.off("message", message);
      },
      isAlive: () =>
        !webContents.isDestroyed() && !webContents.isCrashed() && webContents.debugger.isAttached(),
      getPageMeta: () => ({
        url: webContents.getURL() || null,
        title: webContents.getTitle() || null,
      }),
    };
    this.controller = new BrowserAnnotateCdpController({
      tabId,
      transport,
      canEnable,
      onStateChange: (active) => emit({ tabId, kind: "annotateState", active }),
      onAnnotated: (annotation) => {
        if (!host.isDestroyed() && !host.webContents.isDestroyed()) host.webContents.focus();
        emit({ tabId, kind: "annotated", annotation });
      },
    });
  }

  private readonly onDetach = () => {
    this.ownedDebugger = false;
    void this.disable(false);
  };

  private release() {
    const debug = this.connection;
    if (!debug) return;
    this.connection = null;
    debug.off("detach", this.onDetach);
    const owned = this.ownedDebugger;
    this.ownedDebugger = false;
    try {
      if (owned && !this.options.webContents.isDestroyed() && debug.isAttached()) debug.detach();
    } catch {
      // The target may have closed while the isolated world was being removed.
    }
  }

  async enable(previous: Promise<void>[] = []): Promise<boolean> {
    // Navigation or another tab can cancel this request while the old picker tears down.
    const generation = ++this.generation;
    if (previous.length) await Promise.all(previous);
    if (this.stopping) await this.stopping;
    if (generation !== this.generation) return false;
    if (!this.options.canEnable()) {
      await this.disable();
      return false;
    }
    if (!this.connection) {
      const debug = this.options.webContents.debugger;
      try {
        if (!debug.isAttached()) {
          debug.attach("1.3");
          this.ownedDebugger = true;
        }
      } catch {
        return false;
      }
      this.connection = debug;
      debug.on("detach", this.onDetach);
    }
    const enabled = await this.controller.enable();
    if (generation !== this.generation) return false;
    if (!enabled) this.release();
    return enabled;
  }

  async disable(teardown = true): Promise<void> {
    ++this.generation;
    if (this.stopping) return this.stopping;
    if (!this.connection) return;
    this.stopping = this.controller.disable(teardown).finally(() => {
      this.release();
      this.stopping = undefined;
    });
    return this.stopping;
  }
}
