/** Browser command service, with one keyboard adapter per plugin lifetime. */
import { Service } from "@deepseek-ai/cordis";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import { modalSelector } from "@deepseek-ai/dsh-client-ui-primitives";
import { ShortcutRegistry } from "./registry.ts";
import { detectEnvironment, installKeyboard } from "./dom.ts";
import { initialShortcutConfig } from "../protocol.ts";
import type {
  DesktopKeyboardApi,
  DesktopShortcutsApi,
  ShortcutCommandId,
  ShortcutSaveResult,
} from "../protocol.ts";
import { desktopShortcutStorage, webShortcutStorage } from "./storage.ts";
import type { ShortcutContext, Shortcuts } from "./types.ts";
import type { ShortcutFixedInput } from "./types.ts";
import { installNativeKeyboard } from "./native.ts";
import { Config } from "../config.ts";

export type {
  ShortcutCatalogEntry,
  ShortcutCommand,
  ShortcutContext,
  ShortcutGesture,
  Shortcuts,
} from "./types.ts";
export type {
  ShortcutFixedInput,
  ShortcutFixedCommand,
  ShortcutFixedCatalogEntry,
} from "./types.ts";
export type {
  ShortcutBinding,
  ShortcutCommandId,
  ShortcutPlatform,
  ShortcutRuntime,
} from "../protocol.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Window-local application commands and effective keycap catalog. */
    shortcuts: Shortcuts;
  }
}

/** Cordis keyboard provider; Desktop startup requires its native keyboard bridge. */
export default class ShortcutsService extends Service implements Shortcuts {
  static inject = ["locale"];
  readonly runtime: Shortcuts["runtime"];
  readonly platform: Shortcuts["platform"];
  readonly catalog: Shortcuts["catalog"];
  readonly config: Shortcuts["config"];
  readonly fixedCatalog: Shortcuts["fixedCatalog"];
  readonly stopSequenceMs: number;
  private readonly fixedListeners = new Set<(input: ShortcutFixedInput) => void>();
  private readonly adapter: DesktopShortcutsApi | undefined;
  private readonly keyboard: DesktopKeyboardApi | undefined;
  private active = true;
  private connected = false;
  private readonly registry: ShortcutRegistry;

  constructor(ctx: Context) {
    const environment = detectEnvironment(document, navigator);
    const keyboard =
      environment.runtime === "desktop"
        ? (window as Window & { dshDesktop?: { keyboard?: DesktopKeyboardApi } }).dshDesktop
            ?.keyboard
        : undefined;
    if (environment.runtime === "desktop" && keyboard === undefined)
      throw new Error("Desktop keyboard bridge unavailable");
    super(ctx, "shortcuts");
    this.keyboard = keyboard;
    this.runtime = environment.runtime;
    this.platform = environment.platform;
    const config = Config(
      (globalThis as { __DSH_SHORTCUTS_CONFIG__?: unknown }).__DSH_SHORTCUTS_CONFIG__ ?? {},
    );
    this.stopSequenceMs = config.stopSequenceMs;
    this.registry = new ShortcutRegistry(this.runtime, this.platform, initialShortcutConfig());
    this.catalog = this.registry.catalog;
    this.config = this.registry.config;
    this.fixedCatalog = this.registry.fixedCatalog;
    const publish = (snapshot: ReturnType<Shortcuts["config"]["getSnapshot"]>): void => {
      if (this.active && this.connected && snapshot.sequence >= this.config.getSnapshot().sequence)
        this.registry.configure(snapshot);
    };
    const web =
      this.runtime === "web" ? webShortcutStorage(window, this.platform, publish) : undefined;
    this.adapter = web ?? desktopShortcutStorage(window);
    if (keyboard !== undefined)
      ctx.effect(
        () =>
          installNativeKeyboard(
            window,
            keyboard,
            this.registry,
            () => this.config.getSnapshot(),
            () => {
              this.fixedInput({ type: "reset" });
            },
          ),
        "shortcuts: native keyboard",
      );
    ctx.effect(() => {
      const off = this.adapter?.subscribe(publish);
      return () => {
        this.active = false;
        off?.();
        web?.dispose();
      };
    }, "shortcuts: preferences");
    this.syncDefinitions();
    ctx.effect(() => {
      const off = installKeyboard(
        window,
        this.registry,
        (input) => {
          this.fixedInput(input);
        },
        keyboard !== undefined && (this.platform === "macos" || this.platform === "windows"),
      );
      return () => {
        off();
        this.fixedListeners.clear();
      };
    }, "shortcuts: keyboard");
    ctx.effect(
      () =>
        ctx.locale.subscribe(() => {
          this.registry.refreshLabels();
        }),
      "shortcuts: locale",
    );
  }

  register(command: Parameters<Shortcuts["register"]>[0]): () => void {
    const off = this.registry.register(command);
    this.syncDefinitions();
    return () => {
      off();
      this.syncDefinitions();
    };
  }

  registerFixed(command: Parameters<Shortcuts["registerFixed"]>[0]): () => void {
    const off = this.registry.registerFixed(command);
    this.syncDefinitions();
    return () => {
      off();
      this.syncDefinitions();
    };
  }

  observeFixedInput(listener: (input: ShortcutFixedInput) => void): () => void {
    this.fixedListeners.add(listener);
    return () => {
      this.fixedListeners.delete(listener);
    };
  }

  private fixedInput(input: ShortcutFixedInput): void {
    let consumed = false;
    for (const listener of [...this.fixedListeners]) {
      if (!this.fixedListeners.has(listener)) continue;
      try {
        listener(
          input.type === "reset"
            ? input
            : {
                ...input,
                gesture: {
                  ...input.gesture,
                  defaultPrevented: input.gesture.defaultPrevented || consumed,
                },
                consume: () => {
                  consumed = true;
                  input.consume();
                },
              },
        );
      } catch (error) {
        console.error("Fixed shortcut handler failed", error);
      }
    }
  }

  describeBinding(
    binding: Parameters<Shortcuts["describeBinding"]>[0],
  ): ReturnType<Shortcuts["describeBinding"]> {
    return this.registry.describeBinding(binding);
  }

  private syncDefinitions(): void {
    if (!this.active) return;
    if (this.adapter === undefined) {
      this.failRead();
      return;
    }
    void this.adapter.get(this.registry.definitions()).then(
      (snapshot) => {
        this.connected = true;
        if (this.active && snapshot.sequence >= this.config.getSnapshot().sequence)
          this.registry.configure(snapshot);
      },
      () => {
        this.failRead();
      },
    );
  }

  private failRead(): void {
    if (this.active)
      this.registry.configure({
        ...this.config.getSnapshot(),
        status: "unreadable",
        error: "read",
      });
  }

  /**
   * Persist one reviewed operation while retaining accepted bindings on failure.
   * @param args - edit and expected revision supplied by the editor.
   * @returns classified save outcome and accepted snapshot.
   */
  async edit(...args: Parameters<Shortcuts["edit"]>): ReturnType<Shortcuts["edit"]> {
    if (this.adapter === undefined)
      return { status: "unreadable", snapshot: this.config.getSnapshot() };
    let result: ShortcutSaveResult;
    try {
      result = await this.adapter.edit(...args);
    } catch (error) {
      if (this.active) console.error("Shortcut preference save failed", error);
      return { status: "write-failed", snapshot: this.config.getSnapshot() };
    }
    if (this.active && result.snapshot.sequence >= this.config.getSnapshot().sequence)
      this.registry.configure(result.snapshot);
    return result;
  }

  async recording(active: boolean): Promise<void> {
    if (this.adapter === undefined) throw new Error("Desktop shortcuts bridge unavailable");
    await this.adapter.recording(active);
  }

  async closeWindow(): Promise<void> {
    if (this.keyboard === undefined) throw new Error("Desktop keyboard bridge unavailable");
    await this.keyboard.closeWindow(this.config.getSnapshot().revision);
  }

  invokeCommand(commandId: ShortcutCommandId): void {
    this.registry.invoke(commandId, resolveMenuContext(window));
  }
}

/** Resolve the live focus, input region, and topmost modal for a menu action. */
function resolveMenuContext(window: Window): ShortcutContext {
  let target = window.document.activeElement;
  while (
    target?.shadowRoot?.activeElement != null &&
    !target.matches("webview[data-sidebar-browser-frame]")
  ) {
    target = target.shadowRoot.activeElement;
  }
  const top = [...window.document.querySelectorAll<HTMLElement>(modalSelector)].at(-1);
  const region = target?.closest(".xterm")
    ? ("terminal" as const)
    : target?.matches('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
      ? ("editable" as const)
      : ("page" as const);
  return {
    target,
    region,
    modal: top?.dataset.shortcutModal ?? (top === undefined ? null : "other"),
  };
}
