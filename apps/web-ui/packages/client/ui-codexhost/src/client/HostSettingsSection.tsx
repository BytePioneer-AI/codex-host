/**
 * One CodexHost settings page (connections, accounts, usage, updates, about),
 * rendered by the same page code as the console from `codexhost-settings.js`.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReleaseAnnouncement } from "@codexhost/shared-contracts";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import css from "./HostSettingsSection.module.css";
import { subscribeHostExtensionEvents } from "./host-extensions-events";

export interface WebReleaseAnnouncementControl {
  setColorScheme(colorScheme: "light" | "dark"): void;
  dispose(): void;
}

export interface WebSettingsPages {
  mount(
    pageId: string,
    host: HTMLElement,
    options: {
      locale: string;
      colorScheme: "light" | "dark";
      subscribeInspectionChanged?: (listener: (harnessId?: string) => void) => () => void;
    },
  ): () => void;
  focusConnectionsAgent?(agentKey: string): void;
  openReleaseAnnouncement?(
    announcement: ReleaseAnnouncement,
    options: {
      locale: string;
      colorScheme: "light" | "dark";
      onClose?: () => void;
    },
  ): WebReleaseAnnouncementControl | null;
  promptExtensionAutoStar?(options: {
    locale: string;
    colorScheme: "light" | "dark";
    onClose?: () => void;
  }): Promise<WebReleaseAnnouncementControl | null>;
}

export interface HostSettingsSource<T> {
  get(): T;
  subscribe(listener: () => void): () => void;
}

export interface HostSettingsSectionFace {
  pageId: string;
  locale: HostSettingsSource<string>;
  colorScheme: HostSettingsSource<"light" | "dark">;
  shadowCss?: string;
}

const WEB_SETTINGS_THEME_BRIDGE_CSS = `:host {
  --settings-bg: transparent;
  --settings-sidebar: var(--dsw-alias-bg-module-platform, light-dark(#f7f7f8, #191919));
  --settings-panel: var(--dsw-alias-bg-layer-2, light-dark(#ffffff, #232323));
  --settings-surface: var(--dsw-alias-bg-module-platform, light-dark(#f6f6f6, #292929));
  --settings-surface-hover: var(--dsw-alias-interactive-bg-hover, light-dark(#eeeeee, #303030));
  --settings-inset: var(--dsw-alias-bg-module-platform, light-dark(#f3f3f3, #161616));
  --settings-text: var(--dsw-alias-label-primary, light-dark(#0d0d0d, #ececec));
  --settings-muted: var(--dsw-alias-label-secondary, light-dark(#676767, #a3a3a3));
  --settings-subtle: var(--dsw-alias-label-tertiary, light-dark(#8a8a8a, #777777));
  --settings-border: var(--dsw-alias-border-l2, light-dark(rgb(13 13 13 / 9%), rgb(255 255 255 / 9%)));
  --settings-divider: var(--dsw-alias-border-l1, light-dark(rgb(13 13 13 / 7%), rgb(255 255 255 / 7%)));
  --settings-hover: var(--dsw-alias-interactive-bg-hover, light-dark(rgb(13 13 13 / 5%), rgb(255 255 255 / 7%)));
  --settings-active: var(--dsw-alias-interactive-bg-active, light-dark(rgb(13 13 13 / 7%), rgb(255 255 255 / 9%)));
  --settings-focus: var(--dsw-alias-link, light-dark(#0b75d1, #66aaf9));
  --settings-primary: var(--dsw-alias-button-primary-fill, light-dark(#171717, #f4f4f4));
  --settings-primary-hover: var(--dsw-alias-button-primary-hover, light-dark(#2f2f2f, #ffffff));
  --settings-primary-text: var(--dsw-alias-label-primary-foreground, light-dark(#ffffff, #171717));
  --settings-skeleton: var(--dsw-alias-bg-skeleton, light-dark(rgb(0 0 0 / 6%), rgb(255 255 255 / 8%)));
  font-family: inherit;
}

.settings-section-label,
.settings-account-header .settings-section-label,
.settings-delegation__head .settings-section-label {
  font-size: 24px;
  font-weight: 600;
  line-height: 32px;
  letter-spacing: -0.02em;
  padding: 0;
}

.settings-page-description,
.settings-account-header .settings-page-description,
.settings-delegation__head .settings-page-description {
  margin: 6px 0 24px;
  font-size: 13px;
  line-height: 20px;
  color: var(--settings-muted);
}

.settings-connection-page-header,
.settings-account-header,
.settings-update-header,
.settings-about-header,
.settings-resources-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px 16px;
  margin-bottom: 24px;
}

.settings-delegation__head {
  margin-bottom: 24px;
}

.settings-connection-page-header .settings-page-description,
.settings-account-header .settings-page-description,
.settings-delegation__head .settings-page-description,
.settings-update-header .settings-page-description,
.settings-about-header .settings-page-description,
.settings-resources-header .settings-page-description {
  margin-bottom: 0;
}

.settings-command-button,
.settings-update-link {
  min-height: 32px;
  padding: 0 12px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 500;
}

@media (max-width: 640px) {
  .settings-section-label,
  .settings-account-header .settings-section-label,
  .settings-delegation__head .settings-section-label {
    font-size: 20px;
    line-height: 28px;
  }
}
`;

let sharedBridgeSheet: CSSStyleSheet | undefined;
function getBridgeSheet(): CSSStyleSheet {
  if (!sharedBridgeSheet) {
    sharedBridgeSheet = new CSSStyleSheet();
    sharedBridgeSheet.replaceSync(WEB_SETTINGS_THEME_BRIDGE_CSS);
  }
  return sharedBridgeSheet;
}

let loading: Promise<WebSettingsPages> | undefined;

function registeredPages(): WebSettingsPages | undefined {
  return (window as { __codexhostWebSettingsV1?: WebSettingsPages }).__codexhostWebSettingsV1;
}

function loadPages(): Promise<WebSettingsPages> {
  loading ??= new Promise<WebSettingsPages>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "codexhost-settings.js";
    script.onload = () => {
      const pages = registeredPages();
      if (pages) resolve(pages);
      else reject(new Error("codexhost-settings.js did not register its pages"));
    };
    script.onerror = () => {
      reject(new Error("codexhost-settings.js could not be loaded"));
    };
    document.head.append(script);
  }).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

export function loadHostSettings(): Promise<WebSettingsPages> {
  return loadPages();
}

export function preloadHostSettings(): void {
  void loadPages().catch(() => undefined);
}

export function HostSettingsSection({
  t,
  pageId,
  locale,
  colorScheme,
  shadowCss,
}: HostSettingsSectionFace & PropsLocale<"codexhostImport">) {
  const host = useRef<HTMLDivElement>(null);
  const [waitingForPages, setWaitingForPages] = useState(() => registeredPages() === undefined);
  const [error, setError] = useState("");
  const activeLocale = useSyncExternalStore(locale.subscribe, locale.get);
  const activeScheme = useSyncExternalStore(colorScheme.subscribe, colorScheme.get);
  useEffect(() => {
    let disposed = false;
    let frame = 0;
    let unmount: (() => void) | undefined;
    setError("");
    loadPages()
      .then((pages) => {
        if (disposed || !host.current) return;
        // Let the browser paint the active sidebar tab highlight before running synchronous page mount.
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (disposed || !host.current) return;
          unmount = pages.mount(pageId, host.current, {
            locale: activeLocale,
            colorScheme: activeScheme,
            subscribeInspectionChanged: (listener) =>
              subscribeHostExtensionEvents({
                document,
                onHarnessInspectionChanged: listener,
                onReconnect: () => listener(),
              }),
          });
          if (host.current.shadowRoot) {
            const extraSheets: CSSStyleSheet[] = [getBridgeSheet()];
            if (shadowCss) {
              const extraSheet = new CSSStyleSheet();
              extraSheet.replaceSync(shadowCss);
              extraSheets.push(extraSheet);
            }
            host.current.shadowRoot.adoptedStyleSheets = [
              ...host.current.shadowRoot.adoptedStyleSheets,
              ...extraSheets,
            ];
          }
          setWaitingForPages(false);
        });
      })
      .catch((cause: unknown) => {
        if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      disposed = true;
      if (frame !== 0) cancelAnimationFrame(frame);
      unmount?.();
    };
  }, [pageId, activeLocale, activeScheme, shadowCss]);
  return (
    <>
      {error ? (
        <div className={css.error}>{t("settings.unavailable", { message: error })}</div>
      ) : waitingForPages ? (
        <p role="status" className={css.loading}>
          {t("settings.loading")}
        </p>
      ) : null}
      <div ref={host} className={css.host} />
    </>
  );
}
