/** Main-column Roles badge gallery page with create/edit drawer, delete confirmation, and Start chat. */
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  roleModelToSelectionKey,
  type AgentRole,
  type SaveAgentRoleInput,
} from "@codexhost/shared-contracts";
import type { ModelCatalog, ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import type { HostObservable, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  IconAgentPresetOutlineRegular,
  IconPlusOutlineRegular,
  IconWarningOutlineRegular,
  Modal,
  StateDot,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleBadgeCard } from "./RoleBadgeCard.tsx";
import { RoleEditorDrawer, type RoleEditorTarget } from "./RoleEditorDrawer.tsx";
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

export interface RolesPageFace {
  readonly rolesStore: HostObservable<RolesPageStoreState>;
  readonly loadRoles: () => Promise<readonly AgentRole[]>;
  readonly refreshRoles: () => Promise<readonly AgentRole[]>;
  readonly saveRole: (input: SaveAgentRoleInput) => Promise<AgentRole>;
  readonly deleteRole: (slug: string) => Promise<void>;
  readonly harnessCatalog: HostObservable<RolesPageCatalogState>;
  readonly startChatWithRole: (role: AgentRole) => Promise<void>;
}

export type RolesPageProps = RolesPageFace & PropsLocale<"codexhostRoles">;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function RolesPage({
  rolesStore,
  loadRoles,
  refreshRoles,
  saveRole,
  deleteRole,
  harnessCatalog,
  startChatWithRole,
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

  const [editorTarget, setEditorTarget] = useState<RoleEditorTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AgentRole | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [startingSlug, setStartingSlug] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    void loadRoles().catch(() => {
      /* surfaced via roleState.error */
    });
  }, [loadRoles]);

  const harnesses: readonly ModelProviderGroup[] = catalogState.value?.groups ?? [];
  const defaultHarnessId = useMemo(
    () => catalogState.value?.default?.provider ?? harnesses[0]?.id ?? "codex",
    [catalogState.value?.default?.provider, harnesses],
  );

  const harnessLabelOf = (harnessId: string): string =>
    harnesses.find((group) => group.id === harnessId)?.name ??
    catalogState.value?.failures?.find((item) => item.id === harnessId)?.name ??
    catalogState.value?.notInstalled?.find((item) => item.id === harnessId)?.name ??
    harnessId;

  const defaultModelLabelOf = (harnessId: string): string | undefined => {
    const group = harnesses.find((item) => item.id === harnessId);
    if (group === undefined || group.models.length === 0) return undefined;
    const rememberedId = catalogState.value?.rememberedSelections?.[harnessId]?.model;
    if (rememberedId !== undefined) {
      const remembered = group.models.find((item) => item.id === rememberedId);
      if (remembered !== undefined) return remembered.name;
    }
    if (catalogState.value?.default?.provider === harnessId) {
      const catalogDefault = group.models.find(
        (item) => item.id === catalogState.value?.default?.model,
      );
      if (catalogDefault !== undefined) return catalogDefault.name;
    }
    return group.models[0]?.name;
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
    return group?.models.find((item) => item.id === key)?.name ?? modelId;
  };

  const handleStartChat = async (role: AgentRole) => {
    if (startingSlug !== null) return;
    setActionError(null);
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

  const isLoading =
    (roleState.status === "idle" || roleState.status === "loading") && roleState.roles.length === 0;
  const isError = roleState.status === "error" && roleState.roles.length === 0;
  const isEmpty = roleState.status === "ready" && roleState.roles.length === 0;

  return (
    <div className={css.page} data-roles-page="">
      <div className={css.inner}>
        <header className={css.header} data-window-drag>
          <div className={css.heading}>
            <div className={css.titleRow}>
              <h1 className={css.title}>{t("title")}</h1>
              {roleState.status === "ready" && (
                <span className={css.count}>
                  {t("count", { count: String(roleState.roles.length) })}
                </span>
              )}
            </div>
            <p className={css.subtitle}>{t("subtitle")}</p>
          </div>
          <Button
            variant="primary"
            size="sm"
            className={css.newButton}
            icon={<IconPlusOutlineRegular size={14} />}
            onClick={() => {
              setActionError(null);
              setEditorTarget({ mode: "create" });
            }}
          >
            {t("new")}
          </Button>
        </header>

        {actionError !== null && (
          <div role="alert" className={css.callout}>
            <IconWarningOutlineRegular size={16} className={css.calloutIcon} />
            <span>{actionError}</span>
          </div>
        )}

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
            <Button
              variant="primary"
              size="sm"
              icon={<IconPlusOutlineRegular size={14} />}
              onClick={() => {
                setActionError(null);
                setEditorTarget({ mode: "create" });
              }}
            >
              {t("new")}
            </Button>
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
                  instructions: role.instructions,
                }}
                onEdit={() => {
                  setActionError(null);
                  setEditorTarget({ mode: "edit", role });
                }}
                onDuplicate={() => handleDuplicate(role)}
                onDelete={() => {
                  setActionError(null);
                  setDeleteTarget(role);
                }}
                onStartChat={() => void handleStartChat(role)}
              />
            ))}
          </div>
        )}
      </div>

      <RoleEditorDrawer
        target={editorTarget}
        harnesses={harnesses}
        defaultHarnessId={defaultHarnessId}
        defaultModelLabelOf={defaultModelLabelOf}
        onSave={saveRole}
        onClose={() => setEditorTarget(null)}
        t={t}
      />

      <Modal
        open={deleteTarget !== null}
        onClose={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        title={deleteTarget === null ? "" : t("delete.title", { name: deleteTarget.name })}
        closeLabel={t("editor.close")}
        description={t("delete.body")}
        footer={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={deleting}
              onClick={() => setDeleteTarget(null)}
            >
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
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
