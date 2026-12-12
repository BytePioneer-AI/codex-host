/** Type-safe access to the Tauri desktop shell's controlled sidebar child Webview bridge. */
import { isLocalBrowserHostname } from "../remote/port-forward.ts";

/** CSS viewport geometry synchronized from the right sidebar slot to the native child Webview. */
export interface TauriSidebarBrowserBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly visible: boolean;
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
}

export type TauriSidebarBrowserNavAction = "back" | "forward" | "reload";

export type TauriSidebarBrowserEvent =
  | {
      readonly tabId: string;
      readonly kind: "state";
      readonly url?: string;
      readonly title?: string;
      readonly loading?: boolean;
      readonly canGoBack?: boolean;
      readonly canGoForward?: boolean;
      readonly error?: string;
    }
  | {
      readonly tabId: string;
      readonly kind: "openTab";
      readonly url: string;
    }
  | {
      readonly tabId: string;
      readonly kind: "closed";
    };

/** Privileged bridge exposed only on the main CodexHost Web page by `init_script.js`. */
export interface TauriSidebarBrowserBridge {
  readonly version: number;
  ensure(tabId: string, bounds: TauriSidebarBrowserBounds, url?: string): Promise<void>;
  navigate(tabId: string, url: string): Promise<void>;
  setBounds(tabId: string, bounds: TauriSidebarBrowserBounds): Promise<void>;
  navAction(tabId: string, action: TauriSidebarBrowserNavAction): Promise<void>;
  close(tabId: string): Promise<void>;
  subscribe(listener: (event: TauriSidebarBrowserEvent) => void): () => void;
}

export interface CodexhostShellHost {
  readonly __codexhostShell?: {
    readonly sidebarBrowser?: Partial<TauriSidebarBrowserBridge>;
  };
  readonly __codexhostZoom?: {
    readonly subscribe?: (listener: (state: { readonly percent: number }) => void) => () => void;
  };
  readonly __codexhostWindowHidden?: boolean;
  readonly location?: { readonly hostname?: string };
}

/**
 * Return the Tauri sidebar child Webview bridge when running on a local loopback
 * main page inside a supported CodexHost Tauri desktop shell.
 */
export function getTauriSidebarBrowserBridge(
  host: CodexhostShellHost = globalThis as unknown as CodexhostShellHost,
): TauriSidebarBrowserBridge | undefined {
  const hostname = host.location?.hostname;
  if (typeof hostname === "string" && hostname !== "" && !isLocalBrowserHostname(hostname)) {
    return undefined;
  }
  const bridge = host.__codexhostShell?.sidebarBrowser;
  if (
    bridge === undefined ||
    typeof bridge.version !== "number" ||
    bridge.version < 1 ||
    typeof bridge.ensure !== "function" ||
    typeof bridge.navigate !== "function" ||
    typeof bridge.setBounds !== "function" ||
    typeof bridge.navAction !== "function" ||
    typeof bridge.close !== "function" ||
    typeof bridge.subscribe !== "function"
  ) {
    return undefined;
  }
  return bridge as TauriSidebarBrowserBridge;
}
