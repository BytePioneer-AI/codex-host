import {
  WEB_CONNECT_DEVICES_METHOD,
  type WebConnectDevicesAllowedMethod,
  type WebConnectDevicesRequestParams,
  type WebConnectDevicesRequestResult,
  type WebOpenParams,
  type WebOpenResult,
} from "@codexhost/shared-contracts";
import { RendererMethodUnavailableError } from "../renderer-request-sender.js";
import type { RendererSettingsPageDefinition, RendererSettingsPageMountContext } from "./core.js";
import { createEl } from "./desktop-extensions-shared.js";
import type { RendererSettingsMessages } from "./localization.js";
import { remoteElement, remoteErrorMessage } from "./remote-connections-card.js";

export interface RendererMobileWebClient {
  openWeb?(input?: WebOpenParams): Promise<WebOpenResult | unknown>;
  requestWebConnectDevices?(
    input: WebConnectDevicesRequestParams,
  ): Promise<WebConnectDevicesRequestResult>;
}

export interface DesktopConnectDevicesBridge {
  request(
    method: WebConnectDevicesAllowedMethod,
    args?: Record<string, unknown>,
  ): Promise<WebConnectDevicesRequestResult>;
  startWebService?(): Promise<void>;
  openInBrowser?(): Promise<void>;
  copyText?(text: string): Promise<void>;
}

export interface DesktopMobileWebSurfaceAdapter {
  readonly locale: string;
  readonly colorScheme: "light" | "dark";
  subscribeLocale(listener: (locale: string) => void): () => void;
  subscribeColorScheme(listener: (scheme: "light" | "dark") => void): () => void;
  readonly connectDevices: DesktopConnectDevicesBridge;
}

function readColorScheme(doc: Document | undefined): "light" | "dark" {
  const root = doc?.documentElement;
  if (!root) return "light";
  const theme = root.getAttribute?.("data-theme");
  if (theme === "dark" || theme === "light") return theme;
  if (root.classList?.contains("dark")) return "dark";
  if (root.classList?.contains("light")) return "light";
  const computed = doc.defaultView?.getComputedStyle?.(root).colorScheme;
  if (computed === "dark" || computed === "light") return computed;
  return doc.defaultView?.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function unavailableMethod(method: string): RendererMethodUnavailableError {
  return new RendererMethodUnavailableError(method, `Method ${method} is unavailable`);
}

export function createDesktopConnectDevicesBridge(options: {
  readonly document?: Document | undefined;
  readonly getClient: () => RendererMobileWebClient | null;
}): DesktopConnectDevicesBridge {
  const { document: doc, getClient } = options;
  const ownerWindow = doc?.defaultView;
  const hasOpenWeb = typeof getClient()?.openWeb === "function";

  const copyText = async (text: string): Promise<void> => {
    const clipboard = ownerWindow?.navigator?.clipboard;
    if (clipboard) {
      await clipboard.writeText(text);
      return;
    }
    if (!doc?.body) throw new Error("Clipboard unavailable");
    const textarea = doc.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    doc.body.appendChild(textarea);
    try {
      textarea.select();
      textarea.setSelectionRange(0, text.length);
      if (!doc.execCommand("copy")) throw new Error("Clipboard copy rejected");
    } finally {
      textarea.remove();
    }
  };

  return {
    async request(method, args = {}) {
      const client = getClient();
      if (!client?.requestWebConnectDevices) {
        throw unavailableMethod(WEB_CONNECT_DEVICES_METHOD);
      }
      return client.requestWebConnectDevices({ method, args });
    },
    ...(hasOpenWeb
      ? {
          async startWebService(): Promise<void> {
            const client = getClient();
            if (!client?.openWeb) {
              throw new Error("The local Host is unavailable");
            }
            await client.openWeb({ backgroundOnly: true });
          },
          async openInBrowser(): Promise<void> {
            const client = getClient();
            if (!client?.openWeb) {
              throw new Error("The local Host is unavailable");
            }
            await client.openWeb({});
          },
        }
      : {}),
    copyText,
  };
}

function mountFallbackBrowserLauncher(
  context: RendererSettingsPageMountContext,
  messages: RendererSettingsMessages,
  getClient: () => RendererMobileWebClient | null,
): void {
  const zh = messages.locale === "zh-CN";
  const t = (cn: string, en: string, es: string): string =>
    zh ? cn : messages.locale === "es" ? es : en;
  const doc = context.content.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className = "",
    text = "",
  ): HTMLElementTagNameMap[K] => remoteElement(doc, tag, className, text);
  const root = el("div", "settings-remote");
  const header = el("div", "settings-remote__header");
  const copy = el("div");
  copy.append(
    el("h1", "settings-section-label", messages.pageLabels["mobile-web"]),
    el(
      "p",
      "settings-page-description",
      t(
        "在手机或其他设备的浏览器上使用这台电脑的 CodexHost，这台电脑需要保持开机和联网。",
        "Use this computer's CodexHost from a browser on your phone or another device. This computer must stay on and connected to the network.",
        "Usa el CodexHost de esta computadora desde un navegador en tu teléfono u otro dispositivo. Esta computadora debe permanecer encendida y conectada a la red.",
      ),
    ),
  );
  header.append(copy);
  const label = t(
    "在浏览器中打开连接设置",
    "Open connection settings in browser",
    "Abrir configuración de conexión en el navegador",
  );
  const button = el("button", "settings-command-button", "");
  button.type = "button";
  button.textContent = label;
  const status = el("div", "settings-remote__banner");
  status.setAttribute("role", "alert");
  status.hidden = true;
  const client = getClient();
  const openWeb = client?.openWeb?.bind(client);
  if (!openWeb) {
    button.disabled = true;
    status.textContent = t(
      "此窗口无法打开 Web。",
      "Web cannot be opened from this window.",
      "No se puede abrir la versión web desde esta ventana.",
    );
    status.hidden = false;
  }
  button.addEventListener("click", () => {
    if (!openWeb) return;
    button.disabled = true;
    status.hidden = true;
    void openWeb()
      .catch((error: unknown) => {
        status.textContent = `${t("Web 打开失败", "Web could not be opened", "No se pudo abrir la versión web")}: ${remoteErrorMessage(error)}`;
        status.hidden = false;
      })
      .finally(() => {
        button.disabled = false;
      });
  });
  const actions = el("div", "settings-remote__toolbar");
  actions.append(button);
  root.append(header, actions, status);
  context.content.append(root);
}

/**
 * Phones and other devices reach this computer through the background Web.
 * Renders the unified React `ConnectDevicesSection` inside a nested ShadowRoot when the
 * `desktop-surfaces` runtime is loaded, falling back to a direct browser-open button otherwise.
 */
export function createMobileWebPage(
  messages: RendererSettingsMessages,
  getClient: () => RendererMobileWebClient | null = () => null,
): RendererSettingsPageDefinition {
  return Object.freeze<RendererSettingsPageDefinition>({
    id: "mobile-web",
    label: messages.pageLabels["mobile-web"],
    icon: "mobile",
    mount(context: RendererSettingsPageMountContext) {
      const doc = context.content.ownerDocument;
      const ownerWindow = doc.defaultView;
      const mountSettingsSurface = ownerWindow?.__codexhostDesktopSurfacesV1?.mountSettingsSurface;
      if (typeof mountSettingsSurface !== "function") {
        mountFallbackBrowserLauncher(context, messages, getClient);
        return;
      }

      const root = createEl(doc, "div", "settings-mobile-web");
      const surfaceHost = createEl(doc, "div", "settings-mobile-web__surface-host");
      root.append(surfaceHost);
      context.content.append(root);

      let currentScheme = readColorScheme(doc);
      const schemeListeners = new Set<(scheme: "light" | "dark") => void>();
      const syncScheme = () => {
        const next = readColorScheme(doc);
        if (next === currentScheme) return;
        currentScheme = next;
        for (const listener of [...schemeListeners]) listener(next);
      };
      const mediaQuery = ownerWindow?.matchMedia?.("(prefers-color-scheme: dark)");
      mediaQuery?.addEventListener?.("change", syncScheme);
      const ObserverCtor = (ownerWindow as (Window & typeof globalThis) | null)?.MutationObserver;
      const themeObserver = ObserverCtor ? new ObserverCtor(syncScheme) : null;
      if (doc.documentElement) {
        themeObserver?.observe(doc.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme", "class", "style"],
        });
      }

      const connectDevices = createDesktopConnectDevicesBridge({
        document: doc,
        getClient,
      });

      const shadowRoot = surfaceHost.attachShadow({ mode: "open" });
      const surfaceHandle = mountSettingsSurface("mobile-web", shadowRoot, {
        get locale() {
          return messages.locale;
        },
        get colorScheme() {
          return currentScheme;
        },
        subscribeLocale: () => () => {},
        subscribeColorScheme: (listener: (scheme: "light" | "dark") => void) => {
          schemeListeners.add(listener);
          return () => schemeListeners.delete(listener);
        },
        connectDevices,
      } satisfies DesktopMobileWebSurfaceAdapter);

      context.registerOverlayDetector?.(() => surfaceHandle.hasOpenOverlay());

      return () => {
        themeObserver?.disconnect();
        mediaQuery?.removeEventListener?.("change", syncScheme);
        schemeListeners.clear();
        surfaceHandle.unmount();
        root.remove();
      };
    },
  });
}
