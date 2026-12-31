/**
 * One CodexHost settings page (connections, accounts, usage, updates, about),
 * rendered by the same page code as the console from `codexhost-settings.js`.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import css from "./HostSettingsSection.module.css";
import { sharedCliInstallationCache } from "./cli-installation-cache.ts";
import { subscribeHostExtensionEvents } from "./host-extensions-events";
import {
  LOAD_PAGES_TIMEOUT_MS,
  loadHostSettings,
  preloadHostSettings,
  registeredHostSettingsPages,
  scheduleHostSettingsMount,
  type HostSettingsSectionFace,
  type HostSettingsSource,
  type WebReleaseAnnouncementControl,
  type WebSettingsPages,
} from "./host-settings-loader.ts";

export {
  LOAD_PAGES_TIMEOUT_MS,
  loadHostSettings,
  preloadHostSettings,
  scheduleHostSettingsMount,
  type HostSettingsSectionFace,
  type HostSettingsSource,
  type WebReleaseAnnouncementControl,
  type WebSettingsPages,
};

const WEB_SETTINGS_THEME_BRIDGE_CSS = `:host {
  --settings-bg: transparent;
  --settings-sidebar: var(--dsw-specific-settings-nav-fill, var(--dsw-alias-bg-module-platform, light-dark(#f7f7f8, #191919)));
  --settings-panel: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, light-dark(#ffffff, #232323)));
  --settings-card-radius: var(--dsw-alias-settings-card-radius, 12px);
  --settings-card-shadow: var(
    --dsw-elevation-settings-card,
    0 0 0 0.5px light-dark(rgb(13 13 13 / 10%), rgb(255 255 255 / 10%)),
    0 1px 2px light-dark(rgb(0 0 0 / 4%), transparent)
  );
  --settings-control-fill: var(--dsw-alias-settings-control-fill, light-dark(#ffffff, #2c2c30));
  --settings-control-shadow: var(
    --dsw-elevation-settings-control,
    0 0 0 0.5px light-dark(rgb(13 13 13 / 14%), rgb(255 255 255 / 10%)),
    0 1px 1px light-dark(rgb(0 0 0 / 4%), transparent)
  );
  --settings-control-shadow-hover: var(
    --dsw-elevation-settings-control-hover,
    0 0 0 0.5px light-dark(rgb(13 13 13 / 24%), rgb(255 255 255 / 18%)),
    0 1px 1px light-dark(rgb(0 0 0 / 4%), transparent)
  );
  --settings-subpanel-fill: var(--dsw-alias-settings-subpanel-fill, light-dark(#fafafa, #1c1c1f));
  --settings-surface: var(--dsw-alias-bg-module-platform, light-dark(#f6f6f6, #292929));
  --settings-surface-hover: var(--dsw-alias-interactive-bg-hover, light-dark(#eeeeee, #303030));
  --settings-inset: var(--dsw-alias-settings-subpanel-fill, var(--dsw-alias-bg-module-platform, light-dark(#f3f3f3, #161616)));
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
  --settings-tinted-fill: var(--dsw-alias-button-tinted-fill, color-mix(in srgb, var(--settings-focus) 10%, transparent));
  --settings-tinted-hover: var(--dsw-alias-button-tinted-hover, color-mix(in srgb, var(--settings-focus) 16%, transparent));
  --settings-tinted-label: var(--dsw-alias-button-tinted-label, var(--settings-focus));
  --settings-skeleton: var(--dsw-alias-bg-skeleton, light-dark(rgb(0 0 0 / 6%), rgb(255 255 255 / 8%)));
  --settings-danger: var(--dsw-alias-state-error-primary, light-dark(#b42318, #f87171));
  --settings-danger-bg: color-mix(in srgb, var(--dsw-alias-state-error-primary, #b42318) 8%, transparent);
  --settings-danger-border: color-mix(in srgb, var(--dsw-alias-state-error-primary, #b42318) 24%, transparent);
  --settings-backdrop: var(--dsw-alias-bg-mask-1, light-dark(rgb(15 23 42 / 28%), rgb(0 0 0 / 56%)));
  --settings-modal-border: var(--dsw-alias-border-l3, light-dark(rgb(15 23 42 / 10%), rgb(255 255 255 / 11%)));
  font-family: inherit;
}

.codexhost-colored-brand__image {
  content: var(--dsh-app-icon-image, normal);
}

.settings-page__content {
  width: 100%;
  max-width: 660px;
  margin-inline: auto;
  padding: 8px 0 24px;
  box-sizing: border-box;
}

.settings-page__content[data-page="connections"],
.settings-page__content[data-page="accounts"],
.settings-page__content[data-page="usage-statistics"],
.settings-page__content[data-page="resources"],
.settings-page__content[data-page="delegation"],
.settings-page__content[data-page="about"] {
  max-width: 820px;
}

.settings-section-label,
.settings-account-header .settings-section-label,
.settings-delegation__head .settings-section-label,
.about-header .settings-section-label,
.console-usage-header .settings-section-label {
  margin: 0;
  padding: 0;
  font-size: var(--dsw-font-l-20-font-size, 20px);
  font-weight: 600;
  line-height: var(--dsw-font-l-20-line-height, 28px);
  letter-spacing: var(--dsw-tracking-heading, -0.02em);
}

.settings-page-description,
.settings-account-header .settings-page-description,
.settings-delegation__head .settings-page-description,
.about-header .settings-page-description {
  margin: 6px 0 28px;
  font-size: var(--dsw-font-xs-13-font-size, 13px);
  line-height: var(--dsw-font-xs-13-line-height, 20px);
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
  margin-bottom: 28px;
}

.about-header {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0;
  margin-bottom: 4px;
}

.settings-delegation__head {
  margin-bottom: 28px;
}

.settings-connection-page-header .settings-page-description,
.settings-account-header .settings-page-description,
.settings-delegation__head .settings-page-description,
.settings-update-header .settings-page-description,
.settings-about-header .settings-page-description,
.settings-resources-header .settings-page-description,
.about-header .settings-page-description {
  margin: 6px 0 0;
}

.settings-command-button,
.settings-update-link {
  min-height: 32px;
  padding: 0 12px;
  border-radius: var(--dsw-radius-sm, 8px);
  font-size: var(--dsw-font-xs-13-font-size, 13px);
  font-weight: 500;
}

@media (max-width: 640px) {
  :host {
    --settings-panel: var(
      --dsh-settings-mobile-surface,
      var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, light-dark(#ffffff, #232323)))
    );
  }

  .settings-page__content {
    padding: 0 0 12px;
  }

  .settings-section-label,
  .settings-account-header .settings-section-label,
  .settings-delegation__head .settings-section-label,
  .about-header .settings-section-label,
  .console-usage-header .settings-section-label {
    display: none;
  }

  .settings-page-description,
  .settings-account-header .settings-page-description,
  .settings-delegation__head .settings-page-description,
  .about-header .settings-page-description {
    margin: 0 0 16px;
  }

  .settings-connection-page-header,
  .settings-account-header,
  .settings-delegation__head,
  .settings-update-header,
  .settings-about-header,
  .settings-resources-header {
    margin-bottom: 16px;
  }

  .about-header {
    margin-bottom: 0;
  }

  .settings-connection-page-header .settings-page-description,
  .settings-account-header .settings-page-description,
  .settings-delegation__head .settings-page-description,
  .settings-update-header .settings-page-description,
  .settings-about-header .settings-page-description,
  .settings-resources-header .settings-page-description,
  .about-header .settings-page-description {
    margin: 0;
  }
}

@media (forced-colors: active) {
  :host {
    --settings-bg: Canvas;
    --settings-sidebar: Canvas;
    --settings-panel: Canvas;
    --settings-card-shadow: 0 0 0 1px ButtonBorder;
    --settings-control-fill: ButtonFace;
    --settings-control-shadow: 0 0 0 1px ButtonBorder;
    --settings-control-shadow-hover: 0 0 0 1px Highlight;
    --settings-subpanel-fill: Canvas;
    --settings-surface: Canvas;
    --settings-surface-hover: Highlight;
    --settings-inset: Canvas;
    --settings-text: CanvasText;
    --settings-muted: GrayText;
    --settings-subtle: GrayText;
    --settings-border: ButtonBorder;
    --settings-divider: ButtonBorder;
    --settings-hover: Highlight;
    --settings-active: Highlight;
    --settings-focus: Highlight;
    --settings-primary: ButtonFace;
    --settings-primary-hover: Highlight;
    --settings-primary-text: ButtonText;
    --settings-tinted-fill: ButtonFace;
    --settings-tinted-hover: Highlight;
    --settings-tinted-label: ButtonText;
    --settings-skeleton: Canvas;
    --settings-warning: CanvasText;
    --settings-warning-bg: Canvas;
    --settings-warning-border: ButtonBorder;
    --settings-danger: CanvasText;
    --settings-danger-bg: Canvas;
    --settings-danger-border: ButtonBorder;
    --settings-success: CanvasText;
    --settings-backdrop: Canvas;
    --settings-modal-border: ButtonBorder;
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

export function HostSettingsSkeleton({ label }: { readonly label: string }) {
  return (
    <div role="status" aria-busy="true" className={css.skeletonWrap}>
      <span className={css.srOnly}>{label}</span>
      <div className={css.skeletonHeader} aria-hidden="true">
        <span className={`${css.skeletonBlock} ${css.skeletonTitle}`} />
        <span className={`${css.skeletonBlock} ${css.skeletonDesc}`} />
      </div>
      <div className={css.skeletonCard} aria-hidden="true">
        <div className={css.skeletonRow}>
          <div className={css.skeletonRowText}>
            <span className={`${css.skeletonBlock} ${css.skeletonLine}`} />
            <span className={`${css.skeletonBlock} ${css.skeletonSubline}`} />
          </div>
          <span className={`${css.skeletonBlock} ${css.skeletonPill}`} />
        </div>
        <div className={css.skeletonRow}>
          <div className={css.skeletonRowText}>
            <span className={`${css.skeletonBlock} ${css.skeletonLine}`} />
            <span className={`${css.skeletonBlock} ${css.skeletonSubline}`} />
          </div>
          <span className={`${css.skeletonBlock} ${css.skeletonPill}`} />
        </div>
      </div>
    </div>
  );
}

export function HostSettingsSection({
  t,
  pageId,
  locale,
  colorScheme,
  shadowCss,
  navigateToPage,
}: HostSettingsSectionFace & PropsLocale<"codexhostImport">) {
  const host = useRef<HTMLDivElement>(null);
  const [waitingForPages, setWaitingForPages] = useState(
    () => registeredHostSettingsPages() === undefined,
  );
  const [error, setError] = useState("");
  const activeLocale = useSyncExternalStore(locale.subscribe, locale.get);
  const activeScheme = useSyncExternalStore(colorScheme.subscribe, colorScheme.get);
  useEffect(() => {
    setError("");
    setWaitingForPages(registeredHostSettingsPages() === undefined);
    return scheduleHostSettingsMount({
      load: loadHostSettings,
      getHost: () => host.current,
      mount: (pages, container) => {
        const scrollTarget =
          pageId === "about"
            ? document.documentElement.dataset.codexhostSettingsScrollTarget
            : undefined;
        if (scrollTarget === "sponsor") {
          delete document.documentElement.dataset.codexhostSettingsScrollTarget;
        }
        const unmount = pages.mount(scrollTarget === "sponsor" ? "sponsor" : pageId, container, {
          locale: activeLocale,
          colorScheme: activeScheme,
          installationCache: sharedCliInstallationCache,
          ...(navigateToPage ? { navigateToPage } : {}),
          subscribeInspectionChanged: (listener) =>
            subscribeHostExtensionEvents({
              document,
              onHarnessInspectionChanged: listener,
              onReconnect: () => listener(),
            }),
        });
        if (container.shadowRoot) {
          const extraSheets: CSSStyleSheet[] = [getBridgeSheet()];
          if (shadowCss) {
            const extraSheet = new CSSStyleSheet();
            extraSheet.replaceSync(shadowCss);
            extraSheets.push(extraSheet);
          }
          container.shadowRoot.adoptedStyleSheets = [
            ...container.shadowRoot.adoptedStyleSheets,
            ...extraSheets,
          ];
        }
        return unmount;
      },
      onMounted: () => setWaitingForPages(false),
      onError: (message) => {
        setWaitingForPages(false);
        setError(message);
      },
    });
  }, [pageId, activeLocale, activeScheme, shadowCss, navigateToPage]);
  useEffect(() => {
    if (pageId !== "about") return;
    const onScrollTarget = (): void => {
      if (document.documentElement.dataset.codexhostSettingsScrollTarget !== "sponsor") return;
      const target = host.current?.shadowRoot?.querySelector<HTMLElement>(
        "[data-about-sponsor-section]",
      );
      if (!target) return;
      delete document.documentElement.dataset.codexhostSettingsScrollTarget;
      target.scrollIntoView?.({ behavior: "smooth", block: "start" });
    };
    window.addEventListener("codexhost:settings-scroll-target", onScrollTarget);
    return () => {
      window.removeEventListener("codexhost:settings-scroll-target", onScrollTarget);
    };
  }, [pageId]);
  return (
    <>
      {error ? (
        <div className={css.error}>{t("settings.unavailable", { message: error })}</div>
      ) : waitingForPages ? (
        <HostSettingsSkeleton label={t("settings.loading")} />
      ) : null}
      <div ref={host} className={css.host} />
    </>
  );
}
