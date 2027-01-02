/** Main-column Roles gallery page with My Roles, Discover catalog, create/edit drawer, and Start chat. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { ROLE_LIKES_MAX_PER_ROLE } from "@codexhost/shared-contracts/roles";
import {
  roleModelToSelectionKey,
  type AgentRole,
  type LocalizedRoleText,
  type RoleCatalogEntry,
  type RolesCatalogResult,
  type RolesLikeResult,
  type SaveAgentRoleInput,
} from "@codexhost/shared-contracts";
import type { ModelCatalog, ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import type { HostObservable, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  IconAgentPresetOutlineRegular,
  IconPlusOutlineRegular,
  IconSettingsOutlineRegular,
  IconWarningOutlineRegular,
  Modal,
  SlidingTabs,
  StateDot,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleBadgeCard } from "./RoleBadgeCard.tsx";
import { PanelCloseButton, PanelIconButton } from "../PanelCloseButton.tsx";
import { RoleCatalogCard } from "./RoleCatalogCard.tsx";
import { RoleCatalogPreviewModal } from "./RoleCatalogPreviewModal.tsx";
import { RoleEditorDrawer, type RoleEditorTarget } from "./RoleEditorDrawer.tsx";
import { RolePromptPopover } from "./RolePromptPopover.tsx";
import { RoleSubmitModal } from "./RoleSubmitModal.tsx";
import { compareCatalogRole } from "./role-diff.ts";
import { roleModelDisplayLabel } from "./role-model-speed.ts";
import {
  formatRoleThinkingEffortLabel,
  resolveDefaultRoleModelLabel,
  resolveRoleThinkingEfforts,
} from "./role-thinking.ts";
import css from "./RolesPage.module.css";

export interface RolesPageStoreState {
  readonly roles: readonly AgentRole[];
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly error: string | null;
}

export interface RolesPageCatalogState {
  readonly value: ModelCatalog | null;
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly error: string | null;
}

export interface RolesPageLocaleSource {
  readonly get: () => string;
  readonly subscribe: (listener: () => void) => () => void;
}

export interface RolesPageFace {
  readonly rolesStore: HostObservable<RolesPageStoreState>;
  readonly loadRoles: () => Promise<readonly AgentRole[]>;
  readonly refreshRoles: () => Promise<readonly AgentRole[]>;
  readonly loadRoleCatalog: (refresh?: boolean) => Promise<RolesCatalogResult>;
  readonly likeRoleCatalog: (slug: string) => Promise<RolesLikeResult>;
  readonly saveRole: (input: SaveAgentRoleInput) => Promise<AgentRole>;
  readonly deleteRole: (slug: string) => Promise<void>;
  readonly harnessCatalog: HostObservable<RolesPageCatalogState>;
  readonly locale: RolesPageLocaleSource;
  readonly startChatWithRole: (role: AgentRole) => Promise<void>;
  readonly onClose?: (() => void) | undefined;
  /** Opens the CodexHost settings shell; provided by the Codex Desktop host only. */
  readonly onOpenSettings?: (() => void) | undefined;
}

export type RolesPageProps = RolesPageFace & PropsLocale<"codexhostRoles">;

type RolesTab = "mine" | "discover";

interface CuratedCatalogState {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly roles: readonly RoleCatalogEntry[];
  readonly likes: Readonly<Record<string, number>>;
  readonly myLikes: Readonly<Record<string, number>>;
  readonly stale: boolean;
  readonly error: string | null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pickLocalizedText(text: LocalizedRoleText, locale: string): string {
  return locale.trim().toLowerCase().startsWith("zh") ? text["zh-CN"] : text.en;
}

export function RolesPage({
  rolesStore,
  loadRoles,
  refreshRoles,
  loadRoleCatalog,
  likeRoleCatalog,
  saveRole,
  deleteRole,
  harnessCatalog,
  locale,
  startChatWithRole,
  onClose,
  onOpenSettings,
  t,
}: RolesPageProps): ReactNode {
  const roleState = useSyncExternalStore(
    (fn) => rolesStore.subscribe(fn),
    () => rolesStore.getSnapshot(),
  );
  const catalogState = useSyncExternalStore(
    (fn) => harnessCatalog.subscribe(fn),
    () => harnessCatalog.getSnapshot(),
  );
  const activeLocale = useSyncExternalStore(locale.subscribe, locale.get);

  const [activeTab, setActiveTab] = useState<RolesTab>("mine");
  const [curatedCatalog, setCuratedCatalog] = useState<CuratedCatalogState>({
    status: "idle",
    roles: [],
    likes: {},
    myLikes: {},
    stale: false,
    error: null,
  });
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [previewEntry, setPreviewEntry] = useState<RoleCatalogEntry | null>(null);
  const [installingSlug, setInstallingSlug] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [editorTarget, setEditorTarget] = useState<RoleEditorTarget | null>(null);
  const [submitModalTarget, setSubmitModalTarget] = useState<{
    readonly open: boolean;
    readonly initialSlug: string | null;
  }>({ open: false, initialSlug: null });
  const [deleteTarget, setDeleteTarget] = useState<AgentRole | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [startingSlug, setStartingSlug] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [createPromptOpen, setCreatePromptOpen] = useState(false);
  const myLikesRef = useRef<Record<string, number>>({});
  const inflightLikesRef = useRef<Record<string, number>>({});

  useEffect(() => {
    void loadRoles().catch(() => {
      /* surfaced via roleState.error */
    });
  }, [loadRoles]);

  const fetchCuratedCatalog = useCallback(
    async (refresh = false) => {
      if (refresh) {
        setRefreshingCatalog(true);
      } else {
        setCuratedCatalog((prev) =>
          prev.status === "ready" ? prev : { ...prev, status: "loading", error: null },
        );
      }
      try {
        const result = await loadRoleCatalog(refresh);
        if (result.myLikes !== undefined) {
          const synced: Record<string, number> = { ...result.myLikes };
          for (const [slug, pending] of Object.entries(inflightLikesRef.current)) {
            if (pending > 0) {
              synced[slug] = Math.max(synced[slug] ?? 0, myLikesRef.current[slug] ?? 0);
            }
          }
          myLikesRef.current = synced;
        }
        const mergeMyLikes = (
          serverMyLikes: Readonly<Record<string, number>> | undefined,
          prevMyLikes: Readonly<Record<string, number>>,
        ): Record<string, number> => {
          const base = { ...(serverMyLikes ?? prevMyLikes) };
          for (const [slug, pending] of Object.entries(inflightLikesRef.current)) {
            if (pending > 0) {
              base[slug] = Math.max(base[slug] ?? 0, myLikesRef.current[slug] ?? 0);
            }
          }
          return base;
        };
        const mergeLikes = (
          serverLikes: Readonly<Record<string, number>> | undefined,
          prevLikes: Readonly<Record<string, number>>,
          mergedMyLikes: Readonly<Record<string, number>>,
        ): Record<string, number> => {
          const base = { ...(serverLikes ?? prevLikes) };
          for (const [slug, pending] of Object.entries(inflightLikesRef.current)) {
            if (pending > 0) {
              base[slug] = Math.max(
                base[slug] ?? 0,
                prevLikes[slug] ?? 0,
                mergedMyLikes[slug] ?? 0,
              );
            }
          }
          return base;
        };
        if (result.roles.length === 0 && result.error) {
          setCuratedCatalog((prev) => {
            const nextMyLikes = mergeMyLikes(result.myLikes, prev.myLikes);
            return {
              status: "error",
              roles: [],
              likes: mergeLikes(result.likes, prev.likes, nextMyLikes),
              myLikes: nextMyLikes,
              stale: false,
              error: result.error ?? null,
            };
          });
        } else {
          setCuratedCatalog((prev) => {
            const nextMyLikes = mergeMyLikes(result.myLikes, prev.myLikes);
            return {
              status: "ready",
              roles: result.roles,
              likes: mergeLikes(result.likes, prev.likes, nextMyLikes),
              myLikes: nextMyLikes,
              stale: result.stale === true,
              error: result.error ?? null,
            };
          });
        }
      } catch (error: unknown) {
        setCuratedCatalog((prev) => ({
          status: prev.roles.length > 0 ? "ready" : "error",
          roles: prev.roles,
          likes: prev.likes,
          myLikes: prev.myLikes,
          stale: prev.roles.length > 0,
          error: messageOf(error),
        }));
      } finally {
        setRefreshingCatalog(false);
      }
    },
    [loadRoleCatalog],
  );

  useEffect(() => {
    if (activeTab === "discover" && curatedCatalog.status === "idle") {
      void fetchCuratedCatalog(false);
    }
  }, [activeTab, curatedCatalog.status, fetchCuratedCatalog]);

  const localRolesBySlug = useMemo(
    () => new Map(roleState.roles.map((role) => [role.slug, role] as const)),
    [roleState.roles],
  );

  const harnesses: readonly ModelProviderGroup[] = catalogState.value?.groups ?? [];
  const installedHarnessIds = useMemo(
    () => new Set(harnesses.map((group) => group.id)),
    [harnesses],
  );
  const defaultHarnessId = useMemo(
    () => catalogState.value?.default?.provider ?? harnesses[0]?.id ?? "codex",
    [catalogState.value?.default?.provider, harnesses],
  );
  const resolveInstallHarnessId = (recommendedHarnessId: string | undefined): string =>
    recommendedHarnessId !== undefined && installedHarnessIds.has(recommendedHarnessId)
      ? recommendedHarnessId
      : defaultHarnessId;

  const harnessLabelOf = (harnessId: string): string =>
    harnesses.find((group) => group.id === harnessId)?.name ??
    catalogState.value?.failures?.find((item) => item.id === harnessId)?.name ??
    catalogState.value?.notInstalled?.find((item) => item.id === harnessId)?.name ??
    harnessId;

  const defaultModelLabelOf = (harnessId: string): string | undefined => {
    const group = harnesses.find((item) => item.id === harnessId);
    return resolveDefaultRoleModelLabel(group, catalogState.value);
  };

  const modelLabelOf = (harnessId: string, modelId: string | undefined): string | undefined => {
    if (modelId === undefined) return defaultModelLabelOf(harnessId);
    const group = harnesses.find((item) => item.id === harnessId);
    let key = modelId;
    try {
      key = roleModelToSelectionKey(modelId);
    } catch {
      /* display raw modelId when unparseable */
    }
    return roleModelDisplayLabel(group?.models ?? [], key) ?? modelId;
  };

  const thinkingLabelOf = (
    harnessId: string,
    modelId: string | undefined,
    thinkingOptionId: string | undefined,
  ): string | undefined => {
    if (!thinkingOptionId?.trim()) return undefined;
    const group = harnesses.find((item) => item.id === harnessId);
    let key = "";
    if (modelId !== undefined && modelId.length > 0) {
      try {
        key = roleModelToSelectionKey(modelId);
      } catch {
        key = modelId;
      }
    }
    const efforts = resolveRoleThinkingEfforts(group?.models ?? [], key, group?.defaultModelId);
    const matched = efforts.find((effort) => effort.id === thinkingOptionId);
    return formatRoleThinkingEffortLabel(thinkingOptionId, matched?.name, t);
  };

  const handleStartChat = async (role: AgentRole) => {
    if (startingSlug !== null) return;
    setActionError(null);
    setNotice(null);
    setStartingSlug(role.slug);
    try {
      await startChatWithRole(role);
    } catch (error: unknown) {
      setActionError(t("start.failed", { message: messageOf(error) }));
    } finally {
      setStartingSlug(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (deleteTarget === null || deleting) return;
    setActionError(null);
    setNotice(null);
    setDeleting(true);
    try {
      await deleteRole(deleteTarget.slug);
      setDeleteTarget(null);
    } catch (error: unknown) {
      setActionError(t("delete.failed", { message: messageOf(error) }));
      setDeleteTarget(null);
    } finally {
      setDeleting(false);
    }
  };

  const handleDuplicate = (role: AgentRole) => {
    setActionError(null);
    setNotice(null);
    setEditorTarget({
      mode: "create",
      seed: {
        name: t("copyName", { name: role.name }),
        description: role.description,
        harnessId: role.harnessId,
        ...(role.model === undefined ? {} : { model: role.model }),
        ...(role.thinkingOptionId === undefined ? {} : { thinkingOptionId: role.thinkingOptionId }),
        avatar: role.avatar,
        accentColor: role.accentColor,
        instructions: role.instructions,
      },
    });
  };

  const handleInstallCatalogRole = async (entry: RoleCatalogEntry) => {
    if (installingSlug !== null) return;
    const existing = localRolesBySlug.get(entry.slug);
    const name = pickLocalizedText(entry.name, activeLocale);
    const description = pickLocalizedText(entry.description, activeLocale);
    setActionError(null);
    setNotice(null);
    setInstallingSlug(entry.slug);
    try {
      await saveRole({
        slug: entry.slug,
        name,
        description,
        avatar: entry.avatar,
        accentColor: entry.accentColor,
        harnessId: existing?.harnessId ?? resolveInstallHarnessId(entry.recommendedHarnessId),
        ...(existing?.model === undefined ? {} : { model: existing.model }),
        ...(existing?.thinkingOptionId === undefined
          ? {}
          : { thinkingOptionId: existing.thinkingOptionId }),
        instructions: entry.instructions,
      });
      setPreviewEntry(null);
      setNotice(
        existing === undefined
          ? t("catalog.installedNotice", { name })
          : t("catalog.updatedNotice", { name }),
      );
    } catch (error: unknown) {
      setActionError(t("catalog.installFailed", { message: messageOf(error) }));
    } finally {
      setInstallingSlug(null);
    }
  };

  const handleCustomizeCatalogRole = (entry: RoleCatalogEntry) => {
    setActionError(null);
    setNotice(null);
    setPreviewEntry(null);
    setEditorTarget({
      mode: "create",
      seed: {
        name: pickLocalizedText(entry.name, activeLocale),
        description: pickLocalizedText(entry.description, activeLocale),
        avatar: entry.avatar,
        accentColor: entry.accentColor,
        harnessId: resolveInstallHarnessId(entry.recommendedHarnessId),
        instructions: entry.instructions,
      },
    });
  };

  const handleLikeCatalogRole = useCallback(
    (slug: string) => {
      const currentMy = myLikesRef.current[slug] ?? 0;
      if (currentMy >= ROLE_LIKES_MAX_PER_ROLE) return;
      const nextMy = currentMy + 1;
      myLikesRef.current = { ...myLikesRef.current, [slug]: nextMy };
      inflightLikesRef.current = {
        ...inflightLikesRef.current,
        [slug]: (inflightLikesRef.current[slug] ?? 0) + 1,
      };

      setCuratedCatalog((prev) => {
        const updatedMy = Math.min(
          ROLE_LIKES_MAX_PER_ROLE,
          Math.max((prev.myLikes[slug] ?? 0) + 1, nextMy),
        );
        return {
          ...prev,
          likes: {
            ...prev.likes,
            [slug]: Math.max((prev.likes[slug] ?? 0) + 1, updatedMy),
          },
          myLikes: {
            ...prev.myLikes,
            [slug]: updatedMy,
          },
        };
      });

      void likeRoleCatalog(slug)
        .then((res) => {
          const remaining = Math.max(0, (inflightLikesRef.current[slug] ?? 1) - 1);
          inflightLikesRef.current = { ...inflightLikesRef.current, [slug]: remaining };
          myLikesRef.current = {
            ...myLikesRef.current,
            [slug]:
              remaining === 0 ? res.myLikes : Math.max(myLikesRef.current[slug] ?? 0, res.myLikes),
          };
          setCuratedCatalog((prev) => ({
            ...prev,
            likes: {
              ...prev.likes,
              [slug]: remaining === 0 ? res.likes : Math.max(prev.likes[slug] ?? 0, res.likes),
            },
            myLikes: {
              ...prev.myLikes,
              [slug]:
                remaining === 0 ? res.myLikes : Math.max(prev.myLikes[slug] ?? 0, res.myLikes),
            },
          }));
        })
        .catch(() => {
          const remaining = Math.max(0, (inflightLikesRef.current[slug] ?? 1) - 1);
          inflightLikesRef.current = { ...inflightLikesRef.current, [slug]: remaining };
          myLikesRef.current = {
            ...myLikesRef.current,
            [slug]: Math.max(0, (myLikesRef.current[slug] ?? 1) - 1),
          };
          setCuratedCatalog((prev) => ({
            ...prev,
            likes: {
              ...prev.likes,
              [slug]: Math.max(0, (prev.likes[slug] ?? 1) - 1),
            },
            myLikes: {
              ...prev.myLikes,
              [slug]: Math.max(0, (prev.myLikes[slug] ?? 1) - 1),
            },
          }));
        });
    },
    [likeRoleCatalog],
  );

  const handleSaveCatalogRoleAsCopy = (entry: RoleCatalogEntry, existing: AgentRole) => {
    const localizedName = pickLocalizedText(entry.name, activeLocale);
    setActionError(null);
    setNotice(null);
    setPreviewEntry(null);
    setEditorTarget({
      mode: "create",
      seed: {
        name: t("copyName", { name: localizedName }),
        description: pickLocalizedText(entry.description, activeLocale),
        avatar: entry.avatar,
        accentColor: entry.accentColor,
        harnessId: existing.harnessId,
        ...(existing.model === undefined ? {} : { model: existing.model }),
        ...(existing.thinkingOptionId === undefined
          ? {}
          : { thinkingOptionId: existing.thinkingOptionId }),
        instructions: entry.instructions,
      },
    });
  };

  const [confirmedEditorRole, setConfirmedEditorRole] = useState<{
    readonly target: RoleEditorTarget;
    readonly role: AgentRole | null;
  } | null>(null);

  const readyEditorRole =
    editorTarget?.mode === "edit" && roleState.status === "ready"
      ? (localRolesBySlug.get(editorTarget.role.slug) ?? null)
      : undefined;

  if (editorTarget?.mode === "edit" && roleState.status === "ready") {
    const confirmed = readyEditorRole ?? null;
    if (
      confirmedEditorRole === null ||
      confirmedEditorRole.target !== editorTarget ||
      confirmedEditorRole.role !== confirmed
    ) {
      setConfirmedEditorRole({ target: editorTarget, role: confirmed });
    }
  } else if (editorTarget?.mode !== "edit" && confirmedEditorRole !== null) {
    setConfirmedEditorRole(null);
  }

  const liveEditorRole: AgentRole | null | undefined =
    editorTarget?.mode === "edit"
      ? roleState.status === "ready"
        ? readyEditorRole
        : confirmedEditorRole?.target === editorTarget
          ? confirmedEditorRole.role
          : undefined
      : undefined;

  const isLoading =
    (roleState.status === "idle" || roleState.status === "loading") && roleState.roles.length === 0;
  const isError = roleState.status === "error" && roleState.roles.length === 0;
  const isEmpty = roleState.status === "ready" && roleState.roles.length === 0;

  const catalogLoading =
    (curatedCatalog.status === "idle" || curatedCatalog.status === "loading") &&
    curatedCatalog.roles.length === 0;
  const catalogError = curatedCatalog.status === "error" && curatedCatalog.roles.length === 0;
  const catalogEmpty = curatedCatalog.status === "ready" && curatedCatalog.roles.length === 0;

  const rolesTabOptions = useMemo<SlidingTabOption<RolesTab>[]>(
    () => [
      {
        value: "mine",
        label: <span data-roles-tab="mine">{t("tabs.mine")}</span>,
        count: roleState.status === "ready" ? roleState.roles.length : undefined,
      },
      {
        value: "discover",
        label: <span data-roles-tab="discover">{t("tabs.discover")}</span>,
        count: curatedCatalog.status === "ready" ? curatedCatalog.roles.length : undefined,
      },
    ],
    [
      t,
      roleState.status,
      roleState.roles.length,
      curatedCatalog.status,
      curatedCatalog.roles.length,
    ],
  );

  return (
    <div className={css.page} data-roles-page="">
      <div className={css.inner}>
        <header className={css.header} data-window-drag>
          <div className={css.titleRow}>
            <h1 className={css.title}>{t("title")}</h1>
            {roleState.status === "ready" && (
              <span className={css.count}>
                {t("count", { count: String(roleState.roles.length) })}
              </span>
            )}
          </div>
          <p className={css.subtitle}>
            {activeTab === "discover" ? t("catalog.subtitle") : t("subtitle")}
          </p>
          <div className={css.headerActions}>
            <RolePromptPopover
              kind="create"
              open={createPromptOpen}
              onOpenChange={setCreatePromptOpen}
              triggerLabel={t("prompt.copyCreate")}
              triggerClassName={css.promptCopyButton}
              preferredSide="bottom"
              preferredAlign="end"
              guide={t("prompt.createGuide")}
              promptText={t("prompt.createTemplate")}
              copyLabel={t("prompt.copyAction")}
              copiedLabel={t("prompt.copied")}
              closeLabel={t("editor.close")}
              copyFailedLabel={t("prompt.copyFailed")}
              onCopyError={(message) => setActionError(message)}
            />
            <Button
              variant="primary"
              size="sm"
              className={css.newButton}
              icon={<IconPlusOutlineRegular size={14} />}
              onClick={() => {
                setCreatePromptOpen(false);
                setActionError(null);
                setNotice(null);
                setEditorTarget({ mode: "create" });
              }}
            >
              {t("new")}
            </Button>
          </div>
          {(onClose !== undefined || onOpenSettings !== undefined) && (
            <div className={css.closeSlot}>
              {onOpenSettings !== undefined && (
                <PanelIconButton
                  label={t("openSettings")}
                  icon={<IconSettingsOutlineRegular size={15} />}
                  onClick={onOpenSettings}
                />
              )}
              {onClose !== undefined && <PanelCloseButton label={t("close")} onClose={onClose} />}
            </div>
          )}
        </header>

        <div className={css.toolbar}>
          <SlidingTabs
            className={css.tabs}
            variant="tray"
            size="lg"
            kind="tabs"
            aria-label={t("tabs.label")}
            value={activeTab}
            options={rolesTabOptions}
            onChange={(nextTab) => {
              setActionError(null);
              setActiveTab(nextTab);
            }}
          />

          {activeTab === "discover" && (
            <div className={css.toolbarActions}>
              <button
                type="button"
                className={css.toolbarPill}
                disabled={refreshingCatalog || catalogLoading}
                onClick={() => {
                  setActionError(null);
                  setNotice(null);
                  void fetchCuratedCatalog(true);
                }}
              >
                {refreshingCatalog ? t("catalog.refreshing") : t("catalog.refresh")}
              </button>
              <button
                type="button"
                className={css.toolbarPill}
                data-role-submit-trigger="toolbar"
                onClick={() => {
                  setActionError(null);
                  setNotice(null);
                  setSubmitModalTarget({ open: true, initialSlug: null });
                }}
              >
                <span>{t("catalog.submit")}</span>
              </button>
            </div>
          )}
        </div>

        {notice !== null && (
          <div role="status" className={css.noticeBanner}>
            <span>{notice}</span>
            <button
              type="button"
              className={css.noticeDismiss}
              aria-label={t("editor.close")}
              onClick={() => setNotice(null)}
            >
              ×
            </button>
          </div>
        )}

        {actionError !== null && (
          <div role="alert" className={css.callout}>
            <IconWarningOutlineRegular size={16} className={css.calloutIcon} />
            <span>{actionError}</span>
          </div>
        )}

        {activeTab === "mine" && (
          <>
            {isError && (
              <div role="alert" className={css.errorState}>
                <div className={css.errorText}>
                  <IconWarningOutlineRegular size={16} className={css.calloutIcon} />
                  <span>{t("loadFailed", { message: roleState.error ?? "" })}</span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    void refreshRoles().catch(() => undefined);
                  }}
                >
                  {t("retry")}
                </Button>
              </div>
            )}

            {isLoading && (
              <div className={css.status}>
                <StateDot state="ongoing" />
                <span>{t("loading")}</span>
              </div>
            )}

            {isEmpty && (
              <div className={css.empty}>
                <span className={css.emptyIcon} aria-hidden="true">
                  <IconAgentPresetOutlineRegular size={28} />
                </span>
                <h2 className={css.emptyTitle}>{t("empty.title")}</h2>
                <p className={css.emptyBody}>{t("empty.body")}</p>
                <div className={css.emptyActions}>
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<IconPlusOutlineRegular size={14} />}
                    onClick={() => {
                      setActionError(null);
                      setNotice(null);
                      setEditorTarget({ mode: "create" });
                    }}
                  >
                    {t("new")}
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setActiveTab("discover")}>
                    {t("catalog.browse")}
                  </Button>
                </div>
              </div>
            )}

            {roleState.roles.length > 0 && (
              <div className={css.grid}>
                {roleState.roles.map((role) => (
                  <RoleBadgeCard
                    key={role.slug}
                    t={t}
                    busy={startingSlug === role.slug}
                    role={{
                      slug: role.slug,
                      name: role.name,
                      description: role.description,
                      avatar: role.avatar,
                      accentColor: role.accentColor,
                      harnessId: role.harnessId,
                      harnessLabel: harnessLabelOf(role.harnessId),
                      modelLabel: modelLabelOf(role.harnessId, role.model),
                      thinkingLabel: thinkingLabelOf(
                        role.harnessId,
                        role.model,
                        role.thinkingOptionId,
                      ),
                      instructions: role.instructions,
                    }}
                    onEdit={() => {
                      setActionError(null);
                      setNotice(null);
                      setEditorTarget({ mode: "edit", role });
                    }}
                    onDuplicate={() => handleDuplicate(role)}
                    onSubmit={() => {
                      setActionError(null);
                      setNotice(null);
                      setSubmitModalTarget({ open: true, initialSlug: role.slug });
                    }}
                    onDelete={() => {
                      setActionError(null);
                      setNotice(null);
                      setDeleteTarget(role);
                    }}
                    onStartChat={() => void handleStartChat(role)}
                  />
                ))}
              </div>
            )}
          </>
        )}

        {activeTab === "discover" && (
          <>
            {curatedCatalog.stale && curatedCatalog.roles.length > 0 && (
              <div role="status" className={css.staleBanner}>
                <span>{t("catalog.staleNotice")}</span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={refreshingCatalog}
                  onClick={() => void fetchCuratedCatalog(true)}
                >
                  {t("retry")}
                </Button>
              </div>
            )}

            {catalogError && (
              <div role="alert" className={css.errorState}>
                <div className={css.errorText}>
                  <IconWarningOutlineRegular size={16} className={css.calloutIcon} />
                  <span>{t("catalog.loadFailed", { message: curatedCatalog.error ?? "" })}</span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={refreshingCatalog}
                  onClick={() => void fetchCuratedCatalog(true)}
                >
                  {t("retry")}
                </Button>
              </div>
            )}

            {catalogLoading && (
              <div className={css.status}>
                <StateDot state="ongoing" />
                <span>{t("catalog.loading")}</span>
              </div>
            )}

            {catalogEmpty && (
              <div className={css.empty}>
                <span className={css.emptyIcon} aria-hidden="true">
                  <IconAgentPresetOutlineRegular size={28} />
                </span>
                <h2 className={css.emptyTitle}>{t("catalog.emptyTitle")}</h2>
                <p className={css.emptyBody}>{t("catalog.emptyBody")}</p>
              </div>
            )}

            {curatedCatalog.roles.length > 0 && (
              <div className={css.grid} data-role-catalog-grid="">
                {curatedCatalog.roles.map((entry) => {
                  const localizedName = pickLocalizedText(entry.name, activeLocale);
                  const localizedDescription = pickLocalizedText(entry.description, activeLocale);
                  const comparison = compareCatalogRole(
                    entry,
                    localRolesBySlug.get(entry.slug),
                    localizedName,
                    localizedDescription,
                  );
                  return (
                    <RoleCatalogCard
                      key={entry.slug}
                      entry={entry}
                      name={localizedName}
                      description={localizedDescription}
                      installState={comparison.status}
                      recommendedHarnessLabel={
                        entry.recommendedHarnessId
                          ? harnessLabelOf(entry.recommendedHarnessId)
                          : undefined
                      }
                      likes={curatedCatalog.likes[entry.slug] ?? 0}
                      myLikes={curatedCatalog.myLikes[entry.slug] ?? 0}
                      busy={installingSlug === entry.slug}
                      onPreview={() => {
                        setActionError(null);
                        setPreviewEntry(entry);
                      }}
                      onQuickAdd={() => void handleInstallCatalogRole(entry)}
                      onLike={() => handleLikeCatalogRole(entry.slug)}
                      t={t}
                    />
                  );
                })}
              </div>
            )}

            {curatedCatalog.roles.length > 0 && (
              <footer className={css.catalogFooterNote}>
                <span>{t("catalog.footerInvite")}</span>
                <button
                  type="button"
                  className={css.catalogFooterLink}
                  data-role-submit-trigger="footer"
                  onClick={() => {
                    setActionError(null);
                    setNotice(null);
                    setSubmitModalTarget({ open: true, initialSlug: null });
                  }}
                >
                  {t("catalog.submit")} →
                </button>
              </footer>
            )}
          </>
        )}
      </div>

      <RoleEditorDrawer
        target={editorTarget}
        liveRole={liveEditorRole}
        harnesses={harnesses}
        defaultHarnessId={defaultHarnessId}
        defaultModelLabelOf={defaultModelLabelOf}
        onSave={saveRole}
        onSaveAndSubmit={(savedRole) => {
          setActionError(null);
          setNotice(null);
          setSubmitModalTarget({ open: true, initialSlug: savedRole.slug });
        }}
        onClose={() => setEditorTarget(null)}
        t={t}
      />

      <RoleCatalogPreviewModal
        entry={previewEntry}
        name={previewEntry === null ? "" : pickLocalizedText(previewEntry.name, activeLocale)}
        description={
          previewEntry === null ? "" : pickLocalizedText(previewEntry.description, activeLocale)
        }
        existingRole={previewEntry === null ? undefined : localRolesBySlug.get(previewEntry.slug)}
        comparison={
          previewEntry === null
            ? null
            : compareCatalogRole(
                previewEntry,
                localRolesBySlug.get(previewEntry.slug),
                pickLocalizedText(previewEntry.name, activeLocale),
                pickLocalizedText(previewEntry.description, activeLocale),
              )
        }
        recommendedHarnessLabel={
          previewEntry?.recommendedHarnessId
            ? harnessLabelOf(previewEntry.recommendedHarnessId)
            : undefined
        }
        recommendedHarnessInstalled={
          previewEntry?.recommendedHarnessId === undefined
            ? true
            : installedHarnessIds.has(previewEntry.recommendedHarnessId)
        }
        fallbackHarnessLabel={harnessLabelOf(defaultHarnessId)}
        likes={previewEntry === null ? 0 : (curatedCatalog.likes[previewEntry.slug] ?? 0)}
        myLikes={previewEntry === null ? 0 : (curatedCatalog.myLikes[previewEntry.slug] ?? 0)}
        busy={previewEntry !== null && installingSlug === previewEntry.slug}
        onClose={() => setPreviewEntry(null)}
        onInstall={(entry) => void handleInstallCatalogRole(entry)}
        onCustomize={handleCustomizeCatalogRole}
        onSaveAsCopy={handleSaveCatalogRoleAsCopy}
        onLike={handleLikeCatalogRole}
        t={t}
      />

      <RoleSubmitModal
        open={submitModalTarget.open}
        roles={roleState.roles}
        initialSlug={submitModalTarget.initialSlug}
        harnessLabelOf={harnessLabelOf}
        onClose={() => setSubmitModalTarget({ open: false, initialSlug: null })}
        t={t}
      />

      <Modal
        open={deleteTarget !== null}
        dismissible={!deleting}
        onClose={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        title={deleteTarget === null ? "" : t("delete.title", { name: deleteTarget.name })}
        closeLabel={t("editor.close")}
        description={t("delete.body")}
        footer={
          <>
            <Button variant="outline" disabled={deleting} onClick={() => setDeleteTarget(null)}>
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              className={css.deleteConfirmButton}
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
            >
              {t("delete.confirm")}
            </Button>
          </>
        }
      />
    </div>
  );
}
