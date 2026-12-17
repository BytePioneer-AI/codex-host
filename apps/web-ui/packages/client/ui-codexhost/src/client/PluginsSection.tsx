import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { PluginsIcon } from "./PluginsIcon.tsx";
import { PanelCloseButton } from "./PanelCloseButton.tsx";
import {
  WebExtensionsSection,
  type ContentLocalePreference,
  type WebExtensionsFace,
} from "./WebExtensionsSection.tsx";
import { HostExtensionPageView } from "./HostExtensionPageView.tsx";
import { ExtensionIcon } from "./WebExtensionCard.tsx";
import {
  DESKTOP_CONTENT_LOCALE_STORAGE_KEY,
  WEB_CONTENT_LOCALE_STORAGE_KEY,
  createWebExtensionsHostAdapter,
  readStoredContentLocalePreference,
  writeStoredContentLocalePreference,
} from "./extensions-host-adapter.ts";
import type { PluginsNavigation } from "./plugins-navigation.ts";
import {
  extensionPageIconUrl,
  extensionPageTitle,
  toExtensionLocale,
} from "./web-extensions-helpers.ts";
import css from "./PluginsSection.module.css";

export interface PluginsSectionFace extends Pick<WebExtensionsFace, "locale" | "colorScheme"> {
  navigation: PluginsNavigation;
  onClose?: (() => void) | undefined;
}

function readContentLocalePreference(): ContentLocalePreference {
  return readStoredContentLocalePreference(WEB_CONTENT_LOCALE_STORAGE_KEY, [
    DESKTOP_CONTENT_LOCALE_STORAGE_KEY,
  ]);
}

/** The plugin center and standalone pages occupy the same main panel. */
export function PluginsSection({
  navigation,
  locale,
  colorScheme,
  onClose,
  t,
}: PropsLocale<"codexhostImport"> & PluginsSectionFace) {
  const { pages, selectedPage, hasUpdates } = useSyncExternalStore(
    navigation.store.subscribe,
    navigation.store.getSnapshot,
  );
  const systemLocale = toExtensionLocale(useSyncExternalStore(locale.subscribe, locale.get));
  const [contentLocalePref, setContentLocalePref] = useState(readContentLocalePreference);
  const contentLocale = contentLocalePref === "system" ? systemLocale : contentLocalePref;
  const selectContentLocale = (next: ContentLocalePreference) => {
    setContentLocalePref(next);
    writeStoredContentLocalePreference(WEB_CONTENT_LOCALE_STORAGE_KEY, next);
  };
  const webAdapter = useMemo(
    () =>
      createWebExtensionsHostAdapter({
        t,
        openPage: (page) => navigation.selectPage(page),
      }),
    [t, navigation],
  );

  const id = useId();
  const panelId = `${id}-panel`;
  const tabId = (pageId?: string) =>
    pageId === undefined ? `${id}-center` : `${id}-page-${pageId}`;
  const selectedTabId = tabId(selectedPage?.id);
  const activeTab = useRef<HTMLButtonElement>(null);
  const hasTabs = pages.length > 0;
  useEffect(() => {
    if (hasTabs) activeTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [hasTabs, selectedTabId]);

  const tabs = [null, ...pages];
  const moveTab = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
        next = (index + tabs.length - 1) % tabs.length;
        break;
      case "ArrowRight":
        next = (index + 1) % tabs.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = tabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
      .item(next)
      ?.focus({ preventScroll: true });
    navigation.selectPage(tabs[next] ?? null);
  };

  return (
    <div
      className={css.root}
      data-plugins-section
      data-standalone={selectedPage !== null || undefined}
    >
      {/* The head row owns the window drag over its own box: the strip above the
          content, plus the page tabs when there are any. */}
      <div className={css.head} data-window-drag>
        {hasTabs && (
          <div className={css.tabBar}>
            <div className={css.tabList} role="tablist" aria-label={t("extensions.pageTabsLabel")}>
              {tabs.map((page, index) => {
                const selected = page?.id === selectedPage?.id;
                const title =
                  page === null
                    ? t("extensions.centerTab")
                    : extensionPageTitle(page.manifest, contentLocale);
                return (
                  <button
                    key={tabId(page?.id)}
                    id={tabId(page?.id)}
                    ref={selected ? activeTab : undefined}
                    type="button"
                    className={css.tab}
                    role="tab"
                    aria-selected={selected}
                    aria-controls={panelId}
                    tabIndex={selected ? 0 : -1}
                    title={title}
                    onClick={() => navigation.selectPage(page)}
                    onKeyDown={(event) => moveTab(event, index)}
                  >
                    <span className={css.tabIcon} aria-hidden="true">
                      {page === null ? (
                        <PluginsIcon size={16} updateAvailable={hasUpdates} />
                      ) : (
                        <ExtensionIcon src={extensionPageIconUrl(page)} size="sidebar" />
                      )}
                    </span>
                    <span className={css.tabLabel}>{title}</span>
                  </button>
                );
              })}
            </div>
            {onClose !== undefined && <PanelCloseButton label={t("close")} onClose={onClose} />}
          </div>
        )}
      </div>
      <div
        className={css.panel}
        id={hasTabs ? panelId : undefined}
        role={hasTabs ? "tabpanel" : undefined}
        aria-labelledby={hasTabs ? selectedTabId : undefined}
        tabIndex={hasTabs ? 0 : undefined}
      >
        <WebExtensionsSection
          t={t}
          adapter={webAdapter}
          locale={locale}
          colorScheme={colorScheme}
          contentLocale={contentLocale}
          contentLocalePref={contentLocalePref}
          selectContentLocale={selectContentLocale}
          selectedPage={selectedPage}
          selectPage={navigation.selectPage}
          renderStandalonePage={(page, catalogIcon) => (
            <HostExtensionPageView
              key={`${page.id}:${page.activationId}:${page.digest}`}
              item={page}
              catalogIcon={catalogIcon}
              locale={locale}
              colorScheme={colorScheme}
              contentLocale={contentLocale}
              t={t}
            />
          )}
          hasPageTabs={hasTabs}
          onClose={hasTabs ? undefined : onClose}
          onUpdatesChange={navigation.setHasUpdates}
        />
      </div>
    </div>
  );
}
