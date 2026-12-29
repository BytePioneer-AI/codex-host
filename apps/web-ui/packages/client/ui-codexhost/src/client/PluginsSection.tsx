import { useId, useMemo, useState, useSyncExternalStore } from "react";
import { SlidingTabs, type SlidingTabOption } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { PluginsIcon } from "./PluginsIcon.tsx";
import { PanelCloseButton } from "./PanelCloseButton.tsx";
import {
  WebExtensionsSection,
  type ContentLocalePreference,
  type WebExtensionsFace,
} from "./WebExtensionsSection.tsx";
import { HostExtensionPageView } from "./HostExtensionPageView.tsx";
import { ExtensionIcon, IconLoadsPaused } from "./WebExtensionCard.tsx";
import {
  DESKTOP_CONTENT_LOCALE_STORAGE_KEY,
  WEB_CONTENT_LOCALE_STORAGE_KEY,
  createWebExtensionsHostAdapter,
  readStoredContentLocalePreference,
  writeStoredContentLocalePreference,
} from "./extensions-host-adapter.ts";
import type { PluginsNavigation } from "./plugins-navigation.ts";
import { pluginPageKey, usePluginPageSwitch } from "./use-plugin-page-switch.ts";
import {
  extensionPageIconUrl,
  extensionPageTitle,
  toExtensionLocale,
} from "./web-extensions-helpers.ts";
import css from "./PluginsSection.module.css";

const CENTER_TAB_VALUE = "__center__";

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
  const { shownPage, pendingPage, showPage } = usePluginPageSwitch(selectedPage, pages);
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
  const hasTabs = pages.length > 0;
  const activeTabValue = selectedPage?.id ?? CENTER_TAB_VALUE;
  const activeTabLabel =
    selectedPage === null
      ? t("extensions.centerTab")
      : extensionPageTitle(selectedPage.manifest, contentLocale);

  const tabOptions = useMemo<readonly SlidingTabOption<string>[]>(
    () => [
      {
        value: CENTER_TAB_VALUE,
        label: t("extensions.centerTab"),
        icon: <PluginsIcon size={16} updateAvailable={hasUpdates} />,
        title: t("extensions.centerTab"),
        controls: panelId,
      },
      ...pages.map((page) => {
        const title = extensionPageTitle(page.manifest, contentLocale);
        return {
          value: page.id,
          label: title,
          icon: <ExtensionIcon src={extensionPageIconUrl(page)} size="sidebar" />,
          title,
          controls: panelId,
        };
      }),
    ],
    [contentLocale, hasUpdates, pages, panelId, t],
  );

  return (
    <div
      className={css.root}
      data-plugins-section
      data-standalone={shownPage !== null || undefined}
    >
      {/* The head row owns the window drag over its own box: the strip above the
          content, plus the page tabs when there are any. */}
      <div className={css.head} data-window-drag>
        {hasTabs && (
          <div className={css.tabBar}>
            <SlidingTabs
              className={css.pageTabs}
              variant="underline"
              size="md"
              kind="tabs"
              itemMaxWidth={240}
              aria-label={t("extensions.pageTabsLabel")}
              value={activeTabValue}
              options={tabOptions}
              onChange={(nextValue) => {
                if (nextValue === CENTER_TAB_VALUE) {
                  navigation.selectPage(null);
                  return;
                }
                const target = pages.find((page) => page.id === nextValue) ?? null;
                navigation.selectPage(target);
              }}
            />
            {onClose !== undefined && (
              <PanelCloseButton className={css.closeButton} label={t("close")} onClose={onClose} />
            )}
          </div>
        )}
      </div>
      <div
        className={css.panel}
        id={hasTabs ? panelId : undefined}
        role={hasTabs ? "tabpanel" : undefined}
        aria-label={hasTabs ? activeTabLabel : undefined}
        tabIndex={hasTabs ? 0 : undefined}
      >
        <IconLoadsPaused.Provider value={pendingPage !== null}>
          <WebExtensionsSection
            t={t}
            adapter={webAdapter}
            locale={locale}
            colorScheme={colorScheme}
            contentLocale={contentLocale}
            contentLocalePref={contentLocalePref}
            selectContentLocale={selectContentLocale}
            selectedPage={shownPage}
            selectPage={navigation.selectPage}
            renderStandalonePages={(catalogIcon) =>
              [shownPage, pendingPage].map(
                (page) =>
                  page && (
                    <div
                      key={pluginPageKey(page)}
                      className={css.standalone}
                      data-web-extensions
                      data-page-open={page.id}
                      data-pending={page === pendingPage || undefined}
                    >
                      <HostExtensionPageView
                        item={page}
                        pending={page === pendingPage}
                        catalogIcon={catalogIcon(page.id)}
                        locale={locale}
                        colorScheme={colorScheme}
                        contentLocale={contentLocale}
                        onMounted={showPage}
                        t={t}
                      />
                    </div>
                  ),
              )
            }
            hasPageTabs={hasTabs}
            onClose={hasTabs ? undefined : onClose}
            onUpdatesChange={navigation.setHasUpdates}
          />
        </IconLoadsPaused.Provider>
      </div>
    </div>
  );
}
