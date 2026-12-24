import { SHELL_IPC_COMMANDS, type ShellIpcCommand } from "../shared/contracts.js";
import type { PreloadBootstrapConfig } from "../main/core/types.js";
import {
  buildMainWorldBootstrapScript,
  type MainWorldShellEvent,
  type PreloadBridgeTransport,
} from "./main-world-bridge.js";

const IPC_CMD_PREFIX = "codexhost:cmd:";
const IPC_PRELOAD_BOOTSTRAP = "codexhost:preload-bootstrap";
const SHELL_EVENT_CHANNEL = "codexhost:shell-event";
const MAX_DROPPED_FOLDER_PATH_UNITS = 4096;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

const ALLOWED_COMMANDS = new Set<string>(SHELL_IPC_COMMANDS);

export type PreloadPageKind = "embedded" | "main-web" | null;

export interface MainPreloadElectronDeps {
  contextBridge: {
    exposeInMainWorld(apiKey: string, api: unknown): void;
  };
  ipcRenderer: {
    sendSync(channel: string): unknown;
    invoke(channel: string, ...args: unknown[]): Promise<unknown>;
    on(channel: string, listener: (event: unknown, payload: unknown) => void): void;
  };
  webFrame: {
    executeJavaScript(code: string): Promise<unknown>;
  };
  webUtils: {
    getPathForFile(file: File): string;
  };
}

export interface MainPreloadLocationLike {
  protocol: string;
  host: string;
  pathname: string;
}

export interface MainPreloadWindowLike {
  readonly top: unknown;
  readonly location: MainPreloadLocationLike;
}

function generateRandomHex(bytesLength: number): string {
  const bytes = new Uint8Array(bytesLength);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Sanitizes a dropped file/folder path returned by `webUtils.getPathForFile`:
 * rejects non-strings, empty strings, paths exceeding 4096 UTF-16 code units,
 * and paths containing C0 control characters or DEL.
 */
export function sanitizeDroppedFolderPath(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  if (
    raw.length === 0 ||
    raw.length > MAX_DROPPED_FOLDER_PATH_UNITS ||
    CONTROL_CHAR_PATTERN.test(raw)
  ) {
    return "";
  }
  return raw;
}

export function classifyPreloadPage(
  targetWindow: MainPreloadWindowLike,
  config: PreloadBootstrapConfig,
): PreloadPageKind {
  if (targetWindow.top !== targetWindow) {
    return null;
  }
  const currentOrigin = `${targetWindow.location.protocol}//${targetWindow.location.host}`;
  if (
    currentOrigin === config.appOrigin &&
    (targetWindow.location.pathname === config.onboarding ||
      targetWindow.location.pathname === config.loading)
  ) {
    return "embedded";
  }
  if (
    (targetWindow.location.protocol === "http:" || targetWindow.location.protocol === "https:") &&
    (targetWindow.location.pathname === "/" ||
      targetWindow.location.pathname === "/index.html" ||
      targetWindow.location.pathname === "/extensions")
  ) {
    return "main-web";
  }
  return null;
}

export function createIsolatedTransport(
  deps: Pick<MainPreloadElectronDeps, "ipcRenderer" | "webUtils">,
): PreloadBridgeTransport {
  const listeners = new Set<(event: MainWorldShellEvent) => void>();
  let ipcListenerBound = false;

  const ensureIpcListener = () => {
    if (ipcListenerBound) {
      return;
    }
    ipcListenerBound = true;
    deps.ipcRenderer.on(SHELL_EVENT_CHANNEL, (_ipcEvent, payload: unknown) => {
      if (!payload || typeof payload !== "object") {
        return;
      }
      const event = payload as MainWorldShellEvent;
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          // isolate listener errors
        }
      }
    });
  };

  return Object.freeze({
    invoke(command: string, args?: Record<string, unknown>): Promise<unknown> {
      if (!ALLOWED_COMMANDS.has(command)) {
        return Promise.reject(new Error(`Blocked unknown desktop shell command: ${command}`));
      }
      return deps.ipcRenderer.invoke(`${IPC_CMD_PREFIX}${command as ShellIpcCommand}`, args);
    },
    subscribe(listener: (event: MainWorldShellEvent) => void): () => void {
      if (typeof listener !== "function") {
        return () => {};
      }
      ensureIpcListener();
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getFolderPath(file: unknown): string {
      if (!file || typeof file !== "object") {
        return "";
      }
      try {
        return sanitizeDroppedFolderPath(deps.webUtils.getPathForFile(file as File));
      } catch {
        return "";
      }
    },
  });
}

function createEmbeddedShellBridge(invoke: PreloadBridgeTransport["invoke"]) {
  return Object.freeze({
    chooseSurface: (surface: string, remember?: boolean) =>
      invoke("choose_surface", { surface, remember: Boolean(remember) }),
    retry: () => invoke("retry"),
    openConsole: () => invoke("open_console"),
    getState: () => invoke("get_state"),
    ensureWebAccess: () => invoke("ensure_web_access"),
    openWebBrowser: () => invoke("open_web_browser"),
  });
}

export function bootstrapPreload(
  deps: MainPreloadElectronDeps,
  targetWindow: MainPreloadWindowLike,
): void {
  let config: PreloadBootstrapConfig | null = null;
  try {
    config = deps.ipcRenderer.sendSync(IPC_PRELOAD_BOOTSTRAP) as PreloadBootstrapConfig | null;
  } catch {
    return;
  }
  if (!config) {
    return;
  }
  const pageKind = classifyPreloadPage(targetWindow, config);
  if (!pageKind) {
    return;
  }

  const transport = createIsolatedTransport(deps);

  // Embedded pages (`loading.html` / `onboarding.html`) read `window.__codexhostShell`
  // synchronously from their `<script>` tags before `webFrame.executeJavaScript` settles.
  if (pageKind === "embedded") {
    deps.contextBridge.exposeInMainWorld(
      "__codexhostShell",
      createEmbeddedShellBridge(transport.invoke),
    );
  }

  const claimGlobalKey = `__codexhostBridgeClaim_${generateRandomHex(8)}`;
  const claimToken = generateRandomHex(16);
  let claimed = false;

  deps.contextBridge.exposeInMainWorld(
    claimGlobalKey,
    Object.freeze({
      claim(token: unknown) {
        if (claimed || token !== claimToken) {
          return null;
        }
        claimed = true;
        return transport;
      },
    }),
  );

  const script = buildMainWorldBootstrapScript(claimGlobalKey, claimToken, config);
  void deps.webFrame.executeJavaScript(script).catch((error) => {
    console.error("CodexHost: failed to initialize main-world desktop bridge:", error);
  });
}

if (typeof window !== "undefined" && typeof require === "function") {
  try {
    const electron = require("electron") as Partial<MainPreloadElectronDeps>;
    if (
      electron?.contextBridge &&
      electron?.ipcRenderer &&
      electron?.webFrame &&
      electron?.webUtils
    ) {
      bootstrapPreload(
        {
          contextBridge: electron.contextBridge,
          ipcRenderer: electron.ipcRenderer,
          webFrame: electron.webFrame,
          webUtils: electron.webUtils,
        },
        window,
      );
    }
  } catch {
    // Outside Electron preload runtime (for example, unit tests).
  }
}
