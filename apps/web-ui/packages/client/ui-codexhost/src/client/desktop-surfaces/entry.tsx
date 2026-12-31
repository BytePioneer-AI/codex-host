/**
 * Single-source React mount entry for Codex Desktop Group Chats & Roles surfaces.
 * Shares one live DesktopStores instance across the Codex Thread sidebar (`群聊` section)
 * and the Main conversation pane (`GroupChatPage`, `GroupOverlays`, `RolesPage`).
 */
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import clsx from "clsx";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { GroupRoom } from "@codexhost/shared-contracts";
import {
  IconChevronDownOutlineRegular,
  IconPlusOutlineRegular,
  PortalContainerProvider,
  Toast,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { GroupChatPage } from "../groups/GroupChatPage.tsx";
import { GroupOverlays } from "../groups/GroupOverlays.tsx";
import { GroupSidebarRowView } from "../groups/GroupSidebarRow.tsx";
import sidebarCss from "../groups/GroupSidebar.module.css";
import type { GroupsLocaleKey } from "../groups/locales.ts";
import groupsDe from "../groups/locales/de.json";
import groupsEn from "../groups/locales/en.json";
import groupsEs from "../groups/locales/es.json";
import groupsFr from "../groups/locales/fr.json";
import groupsJa from "../groups/locales/ja.json";
import groupsKo from "../groups/locales/ko.json";
import groupsPtBR from "../groups/locales/pt-BR.json";
import groupsRu from "../groups/locales/ru.json";
import groupsZh from "../groups/locales/zh.json";
import groupsZhTW from "../groups/locales/zh-TW.json";
import { RolesPage } from "../roles/RolesPage.tsx";
import type { RolesLocaleKey } from "../roles/locales.ts";
import rolesDe from "../roles/locales/de.json";
import rolesEn from "../roles/locales/en.json";
import rolesEs from "../roles/locales/es.json";
import rolesFr from "../roles/locales/fr.json";
import rolesJa from "../roles/locales/ja.json";
import rolesKo from "../roles/locales/ko.json";
import rolesPtBR from "../roles/locales/pt-BR.json";
import rolesRu from "../roles/locales/ru.json";
import rolesZh from "../roles/locales/zh.json";
import rolesZhTW from "../roles/locales/zh-TW.json";
import type { ImportLocaleKey } from "../locales.ts";
import importCoreDe from "../locales/de.json";
import importCoreEn from "../locales/en.json";
import importCoreEs from "../locales/es.json";
import importCoreFr from "../locales/fr.json";
import importCoreJa from "../locales/ja.json";
import importCoreKo from "../locales/ko.json";
import importCorePtBR from "../locales/pt-BR.json";
import importCoreRu from "../locales/ru.json";
import importCoreZh from "../locales/zh.json";
import importCoreZhTW from "../locales/zh-TW.json";
import importSettingsDe from "../settings-locales/de.json";
import importSettingsEn from "../settings-locales/en.json";
import importSettingsEs from "../settings-locales/es.json";
import importSettingsFr from "../settings-locales/fr.json";
import importSettingsJa from "../settings-locales/ja.json";
import importSettingsKo from "../settings-locales/ko.json";
import importSettingsPtBR from "../settings-locales/pt-BR.json";
import importSettingsRu from "../settings-locales/ru.json";
import importSettingsZh from "../settings-locales/zh.json";
import importSettingsZhTW from "../settings-locales/zh-TW.json";
import { ConnectDevicesSection } from "../ConnectDevicesSection.tsx";
import { createDesktopConnectDevicesHostAdapter } from "../connect-devices-host-adapter.ts";
import { ImportPage } from "../ImportPage.tsx";
import { WebExtensionsSection, type ContentLocalePreference } from "../WebExtensionsSection.tsx";
import {
  DESKTOP_CONTENT_LOCALE_STORAGE_KEY,
  WEB_CONTENT_LOCALE_STORAGE_KEY,
  readStoredContentLocalePreference,
  writeStoredContentLocalePreference,
} from "../extensions-host-adapter.ts";
import { toExtensionLocale } from "../web-extensions-helpers.ts";
import { GroupSidebarMemberRows, useSnapshot } from "../groups/GroupSidebarMemberRows.tsx";
import {
  deriveActiveMemberRoomId,
  deriveHideableMemberThreadIds,
  deriveSidebarGroupMembers,
} from "../groups/group-members.ts";
import { createDesktopStores, resolveBuiltinRoleAvatarUrl, type DesktopStores } from "./stores.ts";
import type {
  DesktopExtensionsSurfaceAdapter,
  DesktopMobileWebSurfaceAdapter,
  DesktopSessionImportSurfaceAdapter,
  DesktopSettingsSurfaceAdapterMap,
  DesktopSettingsSurfaceHandle,
  DesktopSettingsSurfaceKind,
  DesktopSurfaceHandle,
  DesktopSurfaceKind,
  DesktopSurfacesAdapter,
  DesktopSurfacesRuntime,
} from "./types.ts";
import css from "./DesktopSurfaces.module.css";

declare const __DESKTOP_SURFACES_CSS__: string;
declare const __DESKTOP_SURFACES_DOCUMENT_CSS__: string;

const GROUP_PANEL_ID = "codexhost-group-chat";

type DesktopLocaleId = "zh-TW" | "zh" | "ja" | "ko" | "ru" | "es" | "pt-BR" | "fr" | "de" | "en";

interface DesktopLocaleBundle<K extends string> {
  readonly en: Readonly<Record<K, string>>;
  readonly zh: Readonly<Partial<Record<K, string>>>;
  readonly "zh-TW"?: Readonly<Partial<Record<K, string>>>;
  readonly ja?: Readonly<Partial<Record<K, string>>>;
  readonly ko?: Readonly<Partial<Record<K, string>>>;
  readonly ru?: Readonly<Partial<Record<K, string>>>;
  readonly es?: Readonly<Partial<Record<K, string>>>;
  readonly "pt-BR"?: Readonly<Partial<Record<K, string>>>;
  readonly fr?: Readonly<Partial<Record<K, string>>>;
  readonly de?: Readonly<Partial<Record<K, string>>>;
}

const GROUPS_BUNDLE: DesktopLocaleBundle<GroupsLocaleKey> = {
  en: groupsEn,
  zh: groupsZh,
  "zh-TW": groupsZhTW,
  ja: groupsJa,
  ko: groupsKo,
  ru: groupsRu,
  es: groupsEs,
  "pt-BR": groupsPtBR,
  fr: groupsFr,
  de: groupsDe,
};

const ROLES_BUNDLE: DesktopLocaleBundle<RolesLocaleKey> = {
  en: rolesEn,
  zh: rolesZh,
  "zh-TW": rolesZhTW,
  ja: rolesJa,
  ko: rolesKo,
  ru: rolesRu,
  es: rolesEs,
  "pt-BR": rolesPtBR,
  fr: rolesFr,
  de: rolesDe,
};

const IMPORT_BUNDLE: DesktopLocaleBundle<ImportLocaleKey> = {
  en: { ...importCoreEn, ...importSettingsEn },
  zh: { ...importCoreZh, ...importSettingsZh },
  "zh-TW": { ...importCoreZhTW, ...importSettingsZhTW },
  ja: { ...importCoreJa, ...importSettingsJa },
  ko: { ...importCoreKo, ...importSettingsKo },
  ru: { ...importCoreRu, ...importSettingsRu },
  es: { ...importCoreEs, ...importSettingsEs },
  "pt-BR": { ...importCorePtBR, ...importSettingsPtBR },
  fr: { ...importCoreFr, ...importSettingsFr },
  de: { ...importCoreDe, ...importSettingsDe },
};

function resolveDesktopLocaleChain(locale: string): readonly DesktopLocaleId[] {
  const normalized = locale.trim().toLowerCase();
  if (normalized === "zh-tw" || /^zh-(?:hant|hk|mo)(?:-|$)/u.test(normalized)) {
    return ["zh-TW", "zh", "en"];
  }
  if (normalized === "zh" || normalized.startsWith("zh-")) {
    return ["zh", "en"];
  }
  if (normalized === "ja" || normalized.startsWith("ja-")) {
    return ["ja", "en"];
  }
  if (normalized === "ko" || normalized.startsWith("ko-")) {
    return ["ko", "en"];
  }
  if (normalized === "ru" || normalized.startsWith("ru-")) {
    return ["ru", "en"];
  }
  if (normalized === "es" || normalized.startsWith("es-")) {
    return ["es", "en"];
  }
  if (normalized === "pt" || normalized.startsWith("pt-")) {
    return ["pt-BR", "en"];
  }
  if (normalized === "fr" || normalized.startsWith("fr-")) {
    return ["fr", "en"];
  }
  if (normalized === "de" || normalized.startsWith("de-")) {
    return ["de", "en"];
  }
  return ["en"];
}

function createTranslator<K extends string>(
  bundle: DesktopLocaleBundle<K>,
  locale: string,
): (key: K, params?: Record<string, string | number>) => string {
  const chain = resolveDesktopLocaleChain(locale);
  return (key, params) => {
    let raw: string | undefined;
    for (const lang of chain) {
      const candidate = bundle[lang]?.[key];
      if (candidate !== undefined) {
        raw = candidate;
        break;
      }
    }
    const resolved = raw ?? String(key);
    if (!params) return resolved;
    return resolved.replace(/\{([a-zA-Z0-9_]+)\}/gu, (_match, name: string) =>
      Object.hasOwn(params, name) ? String(params[name]) : `{${name}}`,
    );
  };
}

function useAdapterLocale(
  adapter: Pick<DesktopSurfacesAdapter, "locale" | "subscribeLocale">,
): string {
  const [locale, setLocale] = useState(adapter.locale);
  useEffect(() => adapter.subscribeLocale(setLocale), [adapter]);
  return locale;
}

function EyeOffIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.2 2.2L13.8 13.8M6.53 6.53a2.1 2.1 0 0 0 2.94 2.94M4.3 4.35C2.96 5.28 1.98 6.62 1.5 8c1.1 3.05 3.68 4.75 6.5 4.75 1.15 0 2.23-.28 3.2-.78M7.34 3.3c.22-.03.44-.05.66-.05 2.82 0 5.4 1.7 6.5 4.75-.38 1.05-1 2-1.82 2.75"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const noActiveThread = () => null;
const noThreadSubscription = () => () => {};

/** One Group Chat row with its nested member rows. */
const DesktopGroupRow = memo(function DesktopGroupRow({
  room,
  stores,
  roomSelected,
  membersExpanded,
  activeMemberThreadId,
  toggleMembers,
  t,
}: {
  readonly room: GroupRoom;
  readonly stores: DesktopStores;
  /** Whether the Main pane shows this group's own conversation. */
  readonly roomSelected: boolean;
  readonly membersExpanded: boolean;
  /** The active native Thread when it belongs to this group, else `null`. */
  readonly activeMemberThreadId: string | null;
  readonly toggleMembers: (roomId: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const members = useMemo(() => deriveSidebarGroupMembers(room), [room]);
  const onCollapse = useCallback(() => toggleMembers(room.roomId), [toggleMembers, room.roomId]);
  const hasMembers = members.length > 0;
  // An expanded member tree moves the highlight from the group row to the member row.
  const selected =
    roomSelected || (activeMemberThreadId !== null && !(membersExpanded && hasMembers));
  const memberExpand = useMemo(
    () => ({ expanded: membersExpanded, hasMembers, onToggle: onCollapse }),
    [membersExpanded, hasMembers, onCollapse],
  );
  return (
    <>
      <GroupSidebarRowView
        room={room}
        rowKey={`group:${room.roomId}`}
        placement={room.pinned ? "pinned" : "section"}
        showHost={false}
        memberExpand={memberExpand}
        selected={selected}
        groupStore={stores.groupStore}
        sessionsList={stores.sessionsList}
        sessionStatus={stores.sessionStatus}
        workspacesList={stores.workspacesList}
        groupPanelId={GROUP_PANEL_ID}
        t={t}
      />
      {membersExpanded && hasMembers && (
        <GroupSidebarMemberRows
          room={room}
          members={members}
          groupStore={stores.groupStore}
          sessionsList={stores.sessionsList}
          sessionStatus={stores.sessionStatus}
          workspacesList={stores.workspacesList}
          selectedThreadId={activeMemberThreadId}
          onCollapse={onCollapse}
          t={t}
        />
      )}
    </>
  );
});

/** Embedded `群聊` collapsible section inside Codex Desktop's native Thread sidebar. */
function DesktopGroupsSidebarApp({
  stores,
  adapter,
  activeSource,
}: {
  readonly stores: DesktopStores;
  readonly adapter: DesktopSurfacesAdapter;
  readonly activeSource: {
    get(): boolean;
    subscribe(listener: () => void): () => void;
  };
}): ReactNode {
  const locale = useAdapterLocale(adapter);
  const t = useMemo(
    () =>
      createTranslator<GroupsLocaleKey>(GROUPS_BUNDLE, locale) as TranslateNS<"codexhostGroups">,
    [locale],
  );
  const [expanded, setExpanded] = useState(true);
  const isGroupMainActive = useSyncExternalStore(activeSource.subscribe, activeSource.get);
  const state = useSnapshot(stores.groupStore.store);
  const sessionsList = useSnapshot(stores.sessionsList);

  const activeThreadId = useSyncExternalStore(
    adapter.subscribeActiveThread ?? noThreadSubscription,
    adapter.getActiveThreadId ?? noActiveThread,
  );
  const [expandedMemberRooms, setExpandedMemberRooms] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const activeMemberRoomId = useMemo(
    () =>
      state.showInSidebar && !isGroupMainActive
        ? deriveActiveMemberRoomId(
            state.rooms,
            activeThreadId,
            state.returnToGroupThreadId === activeThreadId ? state.returnToGroupRoomId : null,
            sessionsList,
          )
        : null,
    [
      state.showInSidebar,
      state.rooms,
      sessionsList,
      activeThreadId,
      state.returnToGroupRoomId,
      state.returnToGroupThreadId,
      isGroupMainActive,
    ],
  );

  const hideableThreadIds = useMemo(
    () => deriveHideableMemberThreadIds(state.rooms, sessionsList),
    [state.rooms, sessionsList],
  );
  useEffect(
    () => () => {
      adapter.setGroupMemberProjectExclusions?.([]);
    },
    [adapter],
  );
  useEffect(() => {
    adapter.setGroupMemberProjectExclusions?.(hideableThreadIds);
  }, [adapter, hideableThreadIds]);

  const toggleMembers = useCallback((roomId: string): void => {
    setExpandedMemberRooms((prev) => {
      const next = new Set(prev);
      if (!next.delete(roomId)) next.add(roomId);
      return next;
    });
  }, []);
  const moveRowFocus = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = [
      ...event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"][tabindex="0"]'),
    ];
    const index = rows.findIndex((row) => row.contains(event.target as Node));
    if (index < 0) return;
    const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
    event.preventDefault();
    event.stopPropagation();
    next?.focus();
  };

  const orderedRooms = useMemo(() => {
    const pinned = state.rooms.filter((r) => r.pinned);
    const unpinned = state.rooms.filter((r) => !r.pinned);
    return [...pinned, ...unpinned];
  }, [state.rooms]);

  return (
    <>
      {state.showInSidebar && (
        <div
          role="group"
          aria-label={t("section.title")}
          className={clsx(css.sidebarHost, sidebarCss.section)}
          data-sidebar-group-chats=""
          data-uncoordinated-hover="true"
        >
          <div
            role="treeitem"
            tabIndex={-1}
            aria-label={t("section.title")}
            aria-expanded={expanded}
            className={clsx(sidebarCss.heading, css.sidebarHeading)}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <span className={sidebarCss.headingTitle}>{t("section.title")}</span>
            <IconChevronDownOutlineRegular
              size={11}
              className={clsx(
                sidebarCss.chevron,
                css.sidebarChevron,
                !expanded && sidebarCss.chevronCollapsed,
                !expanded && css.sidebarChevronCollapsed,
              )}
            />
            <span className={sidebarCss.headingActions}>
              <Tooltip label={t("section.hide")} portal>
                <button
                  type="button"
                  className={sidebarCss.addButton}
                  aria-label={t("section.hide")}
                  onClick={(event) => {
                    event.stopPropagation();
                    stores.groupStore.setShowInSidebar(false, { notify: true });
                  }}
                >
                  <EyeOffIcon />
                </button>
              </Tooltip>
              <Tooltip label={t("section.new")} portal>
                <button
                  type="button"
                  className={sidebarCss.addButton}
                  aria-label={t("section.new")}
                  onClick={(event) => {
                    event.stopPropagation();
                    stores.groupStore.openCreateModal();
                  }}
                >
                  <IconPlusOutlineRegular size={14} />
                </button>
              </Tooltip>
            </span>
          </div>
          {expanded && (
            <div className={clsx(sidebarCss.rows, css.sidebarRows)} onKeyDown={moveRowFocus}>
              {state.listStatus === "error" && (
                <button
                  type="button"
                  className={sidebarCss.emptyAction}
                  onClick={() => void stores.groupStore.refreshRooms().catch(() => undefined)}
                >
                  {t("list.retry")}
                </button>
              )}
              {orderedRooms.length === 0 && state.listStatus === "ready" && (
                <button
                  type="button"
                  className={sidebarCss.emptyAction}
                  onClick={() => stores.groupStore.openCreateModal()}
                >
                  <IconPlusOutlineRegular size={13} />
                  <span>{t("section.createHint")}</span>
                </button>
              )}
              {orderedRooms.map((room) => (
                <DesktopGroupRow
                  key={room.roomId}
                  room={room}
                  stores={stores}
                  roomSelected={isGroupMainActive && state.activeRoomId === room.roomId}
                  membersExpanded={expandedMemberRooms.has(room.roomId)}
                  activeMemberThreadId={activeMemberRoomId === room.roomId ? activeThreadId : null}
                  toggleMembers={toggleMembers}
                  t={t}
                />
              ))}
            </div>
          )}
        </div>
      )}
      {state.hideToastSeq !== null && (
        <Toast
          key={state.hideToastSeq}
          text={t("section.hiddenToast")}
          holdMs={5500}
          actions={[
            {
              label: t("section.hiddenToastUndo"),
              onClick: () => stores.groupStore.setShowInSidebar(true),
            },
          ]}
          onDone={() => stores.groupStore.clearHideToast()}
        />
      )}
    </>
  );
}

/** Main-pane-only Group Chat surface (sidebar lives inside Codex Desktop's Thread list). */
function DesktopGroupsMainApp({
  stores,
  adapter,
  initialRoomId,
  modalOnly = false,
}: {
  readonly stores: DesktopStores;
  readonly adapter: DesktopSurfacesAdapter;
  readonly initialRoomId?: string | undefined;
  readonly modalOnly?: boolean | undefined;
}): ReactNode {
  const locale = useAdapterLocale(adapter);
  const t = useMemo(
    () =>
      createTranslator<GroupsLocaleKey>(GROUPS_BUNDLE, locale) as TranslateNS<"codexhostGroups">,
    [locale],
  );
  const state = useSyncExternalStore(
    (fn) => stores.groupStore.store.subscribe(fn),
    () => stores.groupStore.store.getSnapshot(),
  );

  useEffect(() => stores.enterInteractiveSurface(), [stores]);

  useEffect(() => {
    if (modalOnly) return;
    void stores.groupStore.loadRooms().then((rooms) => {
      if (initialRoomId && rooms.some((r) => r.roomId === initialRoomId)) {
        stores.groupStore.openRoom(initialRoomId);
      } else if (!stores.groupStore.store.getSnapshot().activeRoomId && rooms[0]) {
        stores.groupStore.openRoom(rooms[0].roomId);
      }
    });
  }, [stores, initialRoomId, modalOnly]);

  // In modal-only mode (opened from sidebar '+' / Rename / Delete over a native Thread),
  // close the transparent overlay once all modals dismiss.
  useEffect(() => {
    if (!modalOnly) return;
    const anyModal =
      state.createModalOpen || state.renameRoomId !== null || state.deleteRoomId !== null;
    if (!anyModal) {
      adapter.onClose?.();
    }
  }, [modalOnly, state.createModalOpen, state.renameRoomId, state.deleteRoomId, adapter]);

  return (
    <div className={modalOnly ? css.transparentShell : css.shell}>
      {!modalOnly && (
        <main className={css.mainPane}>
          <GroupChatPage
            groupStore={stores.groupStore}
            stopMemberTurn={stores.stopMemberTurn}
            sessionsList={stores.sessionsList}
            sessionStatus={stores.sessionStatus}
            workspacesList={stores.workspacesList}
            rolesStore={stores.rolesStore}
            loadRoles={stores.loadRoles}
            harnessCatalog={stores.harnessCatalog}
            loadModelCatalog={stores.loadModelCatalog}
            handoffMember={stores.handoffMember}
            openFile={stores.openFile}
            supportsMemberSidebarVisibility
            t={t}
          />
        </main>
      )}
      <GroupOverlays
        groupStore={stores.groupStore}
        rolesStore={stores.rolesStore}
        loadRoles={stores.loadRoles}
        harnessCatalog={stores.harnessCatalog}
        workspacesList={stores.workspacesList}
        sessionsList={stores.sessionsList}
        t={t}
      />
    </div>
  );
}

function DesktopRolesApp({
  stores,
  adapter,
}: {
  readonly stores: DesktopStores;
  readonly adapter: DesktopSurfacesAdapter;
}): ReactNode {
  const locale = useAdapterLocale(adapter);
  const t = useMemo(
    () => createTranslator<RolesLocaleKey>(ROLES_BUNDLE, locale) as TranslateNS<"codexhostRoles">,
    [locale],
  );
  const localeSource = useMemo(
    () => ({
      get: () => adapter.locale,
      subscribe: (listener: () => void) => adapter.subscribeLocale(() => listener()),
    }),
    [adapter],
  );

  return (
    <div className={css.shell}>
      <div className={css.rolesScroll}>
        <RolesPage
          rolesStore={stores.rolesStore}
          loadRoles={stores.loadRoles}
          refreshRoles={stores.refreshRoles}
          loadRoleCatalog={stores.loadRoleCatalog}
          likeRoleCatalog={stores.likeRoleCatalog}
          saveRole={stores.saveRole}
          deleteRole={stores.deleteRole}
          harnessCatalog={stores.harnessCatalog}
          locale={localeSource}
          startChatWithRole={async (role) => {
            try {
              await adapter.openRoleDraft(role);
            } catch (error) {
              if (!(error instanceof DOMException && error.name === "AbortError")) throw error;
            }
          }}
          onClose={adapter.onClose}
          onOpenSettings={adapter.onOpenSettings}
          t={t}
        />
      </div>
    </div>
  );
}

function DesktopExtensionsSettingsApp({
  adapter,
}: {
  readonly adapter: DesktopExtensionsSurfaceAdapter;
}): ReactNode {
  const locale = useAdapterLocale(adapter);
  const t = useMemo(
    () =>
      createTranslator<ImportLocaleKey>(IMPORT_BUNDLE, locale) as TranslateNS<"codexhostImport">,
    [locale],
  );
  const localeSource = useMemo(
    () => ({
      get: () => adapter.locale,
      subscribe: (listener: () => void) => adapter.subscribeLocale(() => listener()),
    }),
    [adapter],
  );
  const colorSchemeSource = useMemo(
    () => ({
      get: () => adapter.colorScheme,
      subscribe: (listener: () => void) => adapter.subscribeColorScheme(() => listener()),
    }),
    [adapter],
  );

  const storageKey =
    adapter.extensions.contentLocaleStorageKey ?? DESKTOP_CONTENT_LOCALE_STORAGE_KEY;
  const fallbackKeys = adapter.extensions.fallbackContentLocaleStorageKeys ?? [
    WEB_CONTENT_LOCALE_STORAGE_KEY,
  ];
  const systemLocale = toExtensionLocale(locale);
  const [contentLocalePref, setContentLocalePref] = useState<ContentLocalePreference>(() =>
    readStoredContentLocalePreference(storageKey, fallbackKeys),
  );
  const contentLocale = contentLocalePref === "system" ? systemLocale : contentLocalePref;
  const selectContentLocale = (next: ContentLocalePreference) => {
    setContentLocalePref(next);
    writeStoredContentLocalePreference(storageKey, next);
    const resolved = next === "system" ? systemLocale : next;
    adapter.extensions.onContentLocaleChange?.(resolved, next);
  };

  return (
    <div className={css.settingsSurface} data-desktop-settings-surface="extensions">
      <WebExtensionsSection
        t={t}
        adapter={adapter.extensions}
        locale={localeSource}
        colorScheme={colorSchemeSource}
        contentLocale={contentLocale}
        contentLocalePref={contentLocalePref}
        selectContentLocale={selectContentLocale}
      />
    </div>
  );
}

function DesktopMobileWebSettingsApp({
  adapter,
}: {
  readonly adapter: DesktopMobileWebSurfaceAdapter;
}): ReactNode {
  const locale = useAdapterLocale(adapter);
  const t = useMemo(
    () =>
      createTranslator<ImportLocaleKey>(IMPORT_BUNDLE, locale) as TranslateNS<"codexhostImport">,
    [locale],
  );
  const connectDevicesAdapter = useMemo(
    () => createDesktopConnectDevicesHostAdapter(adapter.connectDevices),
    [adapter.connectDevices],
  );

  return (
    <div className={css.settingsSurface} data-desktop-settings-surface="mobile-web">
      <ConnectDevicesSection t={t} adapter={connectDevicesAdapter} />
    </div>
  );
}

function DesktopSessionImportSettingsApp({
  adapter,
}: {
  readonly adapter: DesktopSessionImportSurfaceAdapter;
}): ReactNode {
  const locale = useAdapterLocale(adapter);
  const t = useMemo(
    () =>
      createTranslator<ImportLocaleKey>(IMPORT_BUNDLE, locale) as TranslateNS<"codexhostImport">,
    [locale],
  );

  return (
    <div className={css.settingsSurface} data-desktop-settings-surface="session-import">
      <ImportPage adapter={adapter.sessionImport} t={t} />
    </div>
  );
}

const DOCUMENT_FONT_STYLE_ATTRIBUTE = "data-codexhost-desktop-surfaces-fonts";

function ensureDocumentFontStyles(doc: Document): void {
  const fontCss =
    typeof __DESKTOP_SURFACES_DOCUMENT_CSS__ === "string" ? __DESKTOP_SURFACES_DOCUMENT_CSS__ : "";
  if (!fontCss) return;
  const host = doc.head ?? doc.documentElement;
  if (!host || host.querySelector(`style[${DOCUMENT_FONT_STYLE_ATTRIBUTE}]`)) return;
  const style = doc.createElement("style");
  style.setAttribute(DOCUMENT_FONT_STYLE_ATTRIBUTE, "");
  style.textContent = fontCss;
  host.append(style);
}

let cachedSheet: CSSStyleSheet | undefined;
function installShadowStyles(shadowRoot: ShadowRoot, transparentHost = false): void {
  ensureDocumentFontStyles(shadowRoot.ownerDocument);
  const cssText = typeof __DESKTOP_SURFACES_CSS__ === "string" ? __DESKTOP_SURFACES_CSS__ : "";
  if (!cssText) return;
  const Sheet = shadowRoot.ownerDocument.defaultView?.CSSStyleSheet;
  const extraSheetCss = transparentHost ? ":host { background: transparent !important; }" : "";
  if (Sheet && "adoptedStyleSheets" in shadowRoot) {
    try {
      if (!cachedSheet) {
        cachedSheet = new Sheet();
        cachedSheet.replaceSync(cssText);
      }
      if (extraSheetCss) {
        const extra = new Sheet();
        extra.replaceSync(extraSheetCss);
        shadowRoot.adoptedStyleSheets = [cachedSheet, extra];
      } else {
        shadowRoot.adoptedStyleSheets = [cachedSheet];
      }
      return;
    } catch {
      // Fallback to inline <style> element below.
    }
  }
  const style = shadowRoot.ownerDocument.createElement("style");
  style.textContent = extraSheetCss ? `${cssText}\n${extraSheetCss}` : cssText;
  shadowRoot.append(style);
}

// Reference-counted shared DesktopStores per adapter instance so the sidebar `群聊` list
// and the Main pane (`GroupChatPage` / `GroupOverlays` / `RolesPage`) share one live store.
const sharedStoresByAdapter = new WeakMap<
  DesktopSurfacesAdapter,
  { stores: DesktopStores; refs: number }
>();

function acquireSharedStores(
  adapter: DesktopSurfacesAdapter,
  isGroupPanelActive?: () => boolean,
): { stores: DesktopStores; release: () => void } {
  let entry = sharedStoresByAdapter.get(adapter);
  if (!entry) {
    entry = {
      stores: createDesktopStores(adapter, { enablePolling: true, isGroupPanelActive }),
      refs: 0,
    };
    sharedStoresByAdapter.set(adapter, entry);
  }
  entry.refs += 1;
  let released = false;
  return {
    stores: entry.stores,
    release: () => {
      if (released) return;
      released = true;
      entry.refs -= 1;
      if (entry.refs <= 0) {
        entry.stores.dispose();
        sharedStoresByAdapter.delete(adapter);
      }
    },
  };
}

const DESKTOP_SURFACE_INHERIT_ATTRIBUTE = "data-codexhost-inherit-desktop-surface";

function attachSchemeSync(
  shadowRoot: ShadowRoot,
  adapter: Pick<DesktopSurfacesAdapter, "colorScheme" | "subscribeColorScheme">,
  inheritDesktopSurface = false,
): () => void {
  const hostEl = shadowRoot.host as HTMLElement;
  if (inheritDesktopSurface) {
    hostEl.setAttribute(DESKTOP_SURFACE_INHERIT_ATTRIBUTE, "");
  }
  const applyScheme = (scheme: "light" | "dark"): void => {
    hostEl.style.colorScheme = scheme;
    if (scheme === "dark") hostEl.setAttribute("data-ds-dark-theme", "");
    else hostEl.removeAttribute("data-ds-dark-theme");
  };
  applyScheme(adapter.colorScheme);
  const unsub = adapter.subscribeColorScheme(applyScheme);
  return () => {
    unsub();
    if (inheritDesktopSurface) {
      hostEl.removeAttribute(DESKTOP_SURFACE_INHERIT_ATTRIBUTE);
    }
  };
}

const runtime: DesktopSurfacesRuntime = {
  mount(
    kind: DesktopSurfaceKind,
    shadowRoot: ShadowRoot,
    adapter: DesktopSurfacesAdapter,
    options,
  ): DesktopSurfaceHandle {
    const doc = shadowRoot.ownerDocument;
    shadowRoot.replaceChildren();
    installShadowStyles(shadowRoot, kind === "group-modal");
    const unsubScheme = attachSchemeSync(shadowRoot, adapter, true);

    const mountNode = doc.createElement("div");
    mountNode.style.width = "100%";
    mountNode.style.height = "100%";
    mountNode.style.display = "flex";
    const portalNode = doc.createElement("div");
    portalNode.className = css.portalHost;
    shadowRoot.append(mountNode, portalNode);

    const { stores, release } = acquireSharedStores(adapter);
    const releaseHarnessCatalog = stores.retainHarnessCatalog();
    if (kind === "groups") {
      stores.setGroupPanelActive(true);
    }
    const root = createRoot(mountNode);
    root.render(
      <PortalContainerProvider container={portalNode}>
        {kind === "roles" ? (
          <DesktopRolesApp stores={stores} adapter={adapter} />
        ) : (
          <DesktopGroupsMainApp
            stores={stores}
            adapter={adapter}
            initialRoomId={options?.initialRoomId}
            modalOnly={kind === "group-modal"}
          />
        )}
      </PortalContainerProvider>,
    );

    return {
      openRoom(roomId: string): void {
        if (kind === "groups") {
          stores.setGroupPanelActive(true);
          stores.groupStore.openRoom(roomId);
        }
      },
      unmount(): void {
        if (kind === "groups") {
          stores.setGroupPanelActive(false);
        }
        unsubScheme();
        releaseHarnessCatalog();
        root.unmount();
        release();
        shadowRoot.replaceChildren();
      },
    };
  },

  mountGroupsSidebar(
    shadowRoot: ShadowRoot,
    adapter: DesktopSurfacesAdapter,
    options,
  ): DesktopSurfaceHandle {
    const doc = shadowRoot.ownerDocument;
    shadowRoot.replaceChildren();
    installShadowStyles(shadowRoot, true);
    const unsubScheme = attachSchemeSync(shadowRoot, adapter, true);

    let active = options?.isGroupMainActive?.() ?? false;
    const activeListeners = new Set<() => void>();
    const activeSource = {
      get: () => active,
      subscribe: (listener: () => void) => {
        activeListeners.add(listener);
        return () => activeListeners.delete(listener);
      },
    };

    const mountNode = doc.createElement("div");
    mountNode.style.width = "100%";
    shadowRoot.append(mountNode);

    // Mount the sidebar's portal layer directly on `document.body` so fixed-position menus,
    // tooltips, and toasts align to true viewport coordinates and escape Codex's scroll container
    // (which establishes a containing block offset from the top of the window).
    const portalHostEl = doc.createElement("div");
    portalHostEl.setAttribute("data-codexhost-sidebar-portal-host", "groups");
    portalHostEl.style.position = "fixed";
    portalHostEl.style.inset = "0";
    portalHostEl.style.pointerEvents = "none";
    portalHostEl.style.zIndex = "2147483100";
    const portalShadow = portalHostEl.attachShadow({ mode: "open" });
    installShadowStyles(portalShadow, true);
    const unsubPortalScheme = attachSchemeSync(portalShadow, adapter, true);
    const portalNode = doc.createElement("div");
    portalNode.className = css.portalHost;
    portalShadow.append(portalNode);
    doc.body.append(portalHostEl);

    const { stores, release } = acquireSharedStores(adapter, () => active);
    if (active) {
      stores.setGroupPanelActive(true);
    }
    const root = createRoot(mountNode);
    root.render(
      <PortalContainerProvider container={portalNode}>
        <DesktopGroupsSidebarApp stores={stores} adapter={adapter} activeSource={activeSource} />
      </PortalContainerProvider>,
    );

    return {
      setActive(next: boolean): void {
        if (next === active) return;
        active = next;
        stores.setGroupPanelActive(next);
        for (const listener of [...activeListeners]) listener();
      },
      unmount(): void {
        unsubScheme();
        unsubPortalScheme();
        root.unmount();
        release();
        shadowRoot.replaceChildren();
        portalHostEl.remove();
        activeListeners.clear();
      },
    };
  },

  mountSettingsSurface<K extends DesktopSettingsSurfaceKind>(
    kind: K,
    shadowRoot: ShadowRoot,
    adapter: DesktopSettingsSurfaceAdapterMap[K],
  ): DesktopSettingsSurfaceHandle {
    if (kind !== "extensions" && kind !== "mobile-web" && kind !== "session-import") {
      throw new Error(`Unsupported desktop settings surface: ${String(kind)}`);
    }
    const doc = shadowRoot.ownerDocument;
    shadowRoot.replaceChildren();
    installShadowStyles(shadowRoot, true);
    const unsubScheme = attachSchemeSync(shadowRoot, adapter);

    const mountNode = doc.createElement("div");
    mountNode.style.width = "100%";
    mountNode.style.minWidth = "0";
    const portalNode = doc.createElement("div");
    portalNode.className = css.portalHost;
    shadowRoot.append(mountNode, portalNode);

    const root = createRoot(mountNode);
    root.render(
      <PortalContainerProvider container={portalNode}>
        {kind === "extensions" ? (
          <DesktopExtensionsSettingsApp adapter={adapter as DesktopExtensionsSurfaceAdapter} />
        ) : kind === "mobile-web" ? (
          <DesktopMobileWebSettingsApp adapter={adapter as DesktopMobileWebSurfaceAdapter} />
        ) : (
          <DesktopSessionImportSettingsApp
            adapter={adapter as DesktopSessionImportSurfaceAdapter}
          />
        )}
      </PortalContainerProvider>,
    );

    const OVERLAY_SELECTOR =
      'dialog[open], [role="dialog"][aria-modal="true"], [role="menu"], [data-menu-popup]';

    return {
      hasOpenOverlay(): boolean {
        return Boolean(
          portalNode.querySelector(OVERLAY_SELECTOR) || shadowRoot.querySelector(OVERLAY_SELECTOR),
        );
      },
      unmount(): void {
        unsubScheme();
        root.unmount();
        shadowRoot.replaceChildren();
      },
    };
  },

  resolveRoleAvatarUrl(avatar: string): string {
    return resolveBuiltinRoleAvatarUrl(avatar);
  },
};

(
  window as unknown as {
    __codexhostDesktopSurfacesV1?: DesktopSurfacesRuntime;
    __codexhostDesktopRoleAvatarUrlV1?: (avatar: string) => string;
  }
).__codexhostDesktopSurfacesV1 = runtime;
(
  window as unknown as {
    __codexhostDesktopRoleAvatarUrlV1?: (avatar: string) => string;
  }
).__codexhostDesktopRoleAvatarUrlV1 ??= resolveBuiltinRoleAvatarUrl;
