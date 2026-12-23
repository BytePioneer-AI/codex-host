import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron";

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

const ALLOWED_COMMANDS = new Set<string>(SHELL_IPC_COMMANDS);

function generateRandomHex(bytesLength: number): string {
  const bytes = new Uint8Array(bytesLength);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function isSupportedPreloadPage(config: PreloadBootstrapConfig): boolean {
  if (window.top !== window) {
    return false;
  }
  const currentOrigin = `${window.location.protocol}//${window.location.host}`;
  const isEmbedded =
    currentOrigin === config.appOrigin &&
    (window.location.pathname === config.onboarding || window.location.pathname === config.loading);
  const isMainWeb =
    (window.location.protocol === "http:" || window.location.protocol === "https:") &&
    (window.location.pathname === "/" ||
      window.location.pathname === "/index.html" ||
      window.location.pathname === "/extensions");
  return isEmbedded || isMainWeb;
}

function createIsolatedTransport(): PreloadBridgeTransport {
  const listeners = new Set<(event: MainWorldShellEvent) => void>();
  let ipcListenerBound = false;

  const ensureIpcListener = () => {
    if (ipcListenerBound) {
      return;
    }
    ipcListenerBound = true;
    ipcRenderer.on(SHELL_EVENT_CHANNEL, (_ipcEvent, payload: unknown) => {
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
      return ipcRenderer.invoke(`${IPC_CMD_PREFIX}${command as ShellIpcCommand}`, args);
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
        const resolved = webUtils.getPathForFile(file as File);
        return typeof resolved === "string" ? resolved : "";
      } catch {
        return "";
      }
    },
  });
}

function bootstrapPreload(): void {
  let config: PreloadBootstrapConfig | null = null;
  try {
    config = ipcRenderer.sendSync(IPC_PRELOAD_BOOTSTRAP) as PreloadBootstrapConfig | null;
  } catch {
    return;
  }
  if (!config || !isSupportedPreloadPage(config)) {
    return;
  }

  const transport = createIsolatedTransport();
  const claimGlobalKey = `__codexhostBridgeClaim_${generateRandomHex(8)}`;
  const claimToken = generateRandomHex(16);
  let claimed = false;

  contextBridge.exposeInMainWorld(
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
  void webFrame.executeJavaScript(script).catch((error) => {
    console.error("CodexHost: failed to initialize main-world desktop bridge:", error);
  });
}

bootstrapPreload();
