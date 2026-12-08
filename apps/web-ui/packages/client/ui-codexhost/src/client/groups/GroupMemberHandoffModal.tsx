/** In-group modal for handing off a Group Chat member's context to another Agent/Model and rebinding its seat. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { GroupMember } from "@codexhost/shared-contracts";
import type { ModelCatalog, ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  IconCheckOutlineRegular,
  Input,
  Modal,
  rankByName,
  StateDot,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import css from "./GroupMemberHandoffModal.module.css";

export interface GroupMemberHandoffSubmitInput {
  readonly roomId: string;
  readonly member: GroupMember;
  readonly targetHarnessId: string;
  readonly targetHarnessLabel: string;
  readonly targetModel?: string;
  readonly targetThinkingOptionId?: string;
}

export interface GroupMemberHandoffSubmitResult {
  readonly targetSessionId: string;
  readonly rebound: boolean;
  readonly rebindError?: string;
}

export interface GroupMemberHandoffPendingRebind {
  readonly targetSessionId: string;
  readonly targetHarnessLabel: string;
  readonly errorMessage: string;
}

export interface GroupMemberHandoffModalProps {
  readonly roomId: string;
  readonly member: GroupMember | null;
  readonly otherGroupTargets?: readonly string[] | undefined;
  readonly initialPendingRebind?: GroupMemberHandoffPendingRebind | null | undefined;
  readonly loadModelCatalog: () => Promise<ModelCatalog>;
  readonly onSubmit: (
    input: GroupMemberHandoffSubmitInput,
  ) => Promise<GroupMemberHandoffSubmitResult>;
  readonly onRetryRebind?:
    ((targetSessionId: string, targetHarnessLabel: string) => Promise<void>) | undefined;
  readonly onOpenTargetSession?: ((targetSessionId: string) => void) | undefined;
  readonly onClose: () => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

function defaultModelIdForGroup(
  catalog: ModelCatalog,
  group: ModelProviderGroup | undefined,
): string | undefined {
  if (group === undefined || group.models.length === 0) return undefined;
  const remembered = catalog.rememberedSelections?.[group.id]?.model;
  if (remembered !== undefined && group.models.some((model) => model.id === remembered)) {
    return remembered;
  }
  if (
    catalog.default?.provider === group.id &&
    group.models.some((model) => model.id === catalog.default?.model)
  ) {
    return catalog.default.model;
  }
  return group.models[0]?.id;
}

function defaultThinkingForSelection(
  catalog: ModelCatalog | null,
  group: ModelProviderGroup | undefined,
  modelId: string | undefined,
): string | undefined {
  if (catalog === null || group === undefined || modelId === undefined) return undefined;
  const model = group.models.find((candidate) => candidate.id === modelId);
  const efforts = model?.reasoning?.efforts;
  if (efforts === undefined || efforts.length === 0) return undefined;
  const remembered = catalog.rememberedSelections?.[group.id];
  if (
    remembered?.model === modelId &&
    remembered.reasoningEffort !== undefined &&
    efforts.some((effort) => effort.id === remembered.reasoningEffort)
  ) {
    return remembered.reasoningEffort;
  }
  if (
    model?.reasoning?.defaultEffort !== undefined &&
    efforts.some((effort) => effort.id === model.reasoning?.defaultEffort)
  ) {
    return model.reasoning.defaultEffort;
  }
  return undefined;
}

function orderedHarnesses(catalog: ModelCatalog | null): readonly ModelProviderGroup[] {
  if (catalog === null) return [];
  const order = catalog.harnessOrder ?? [];
  return [...catalog.groups].sort((left, right) => {
    const leftRank = order.indexOf(left.id);
    const rightRank = order.indexOf(right.id);
    return (leftRank < 0 ? Infinity : leftRank) - (rightRank < 0 ? Infinity : rightRank);
  });
}

export function GroupMemberHandoffModal({
  roomId,
  member,
  otherGroupTargets,
  initialPendingRebind = null,
  loadModelCatalog,
  onSubmit,
  onRetryRebind,
  onOpenTargetSession,
  onClose,
  t,
}: GroupMemberHandoffModalProps): ReactNode {
  const open = member !== null;
  const currentHarnessId = member?.harnessId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [catalogStatus, setCatalogStatus] = useState<"idle" | "loading" | "ready" | "error">(
    "idle",
  );
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [selectedHarnessId, setSelectedHarnessId] = useState<string | null>(null);
  const [selectedModelId, setSelectedModelId] = useState<string | undefined>(undefined);
  const [modelQuery, setModelQuery] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pendingRebind, setPendingRebind] = useState<{
    readonly targetSessionId: string;
    readonly targetHarnessLabel: string;
    readonly errorMessage: string;
  } | null>(null);
  const [retryingRebind, setRetryingRebind] = useState(false);

  const loadCatalog = useCallback(() => {
    let active = true;
    setCatalogStatus("loading");
    setCatalogError(null);
    void loadModelCatalog().then(
      (value) => {
        if (!active) return;
        const groups = orderedHarnesses(value);
        const initial = groups.find((group) => group.id !== currentHarnessId) ?? groups[0];
        setCatalog(value);
        setCatalogStatus("ready");
        setSelectedHarnessId(initial?.id ?? null);
        setSelectedModelId(defaultModelIdForGroup(value, initial));
      },
      (error: unknown) => {
        if (!active) return;
        setCatalogStatus("error");
        setCatalogError(error instanceof Error ? error.message : String(error));
      },
    );
    return () => {
      active = false;
    };
  }, [currentHarnessId, loadModelCatalog]);

  useEffect(() => {
    if (!open) return;
    setSubmitError(null);
    setPendingRebind(initialPendingRebind);
    setRetryingRebind(false);
    setModelQuery("");
    if (initialPendingRebind !== null) {
      return undefined;
    }
    return loadCatalog();
  }, [open, loadCatalog, initialPendingRebind]);

  const harnesses = useMemo(() => orderedHarnesses(catalog), [catalog]);
  const selectedGroup = useMemo(
    () => harnesses.find((group) => group.id === selectedHarnessId),
    [harnesses, selectedHarnessId],
  );
  const defaultModelId = useMemo(
    () => (catalog === null ? undefined : defaultModelIdForGroup(catalog, selectedGroup)),
    [catalog, selectedGroup],
  );
  const showSearch = (selectedGroup?.models.length ?? 0) > 6;
  const visibleModels = useMemo(() => {
    const models = selectedGroup?.models ?? [];
    if (!showSearch || modelQuery.trim() === "") return models;
    return rankByName(models, modelQuery.trim());
  }, [modelQuery, selectedGroup?.models, showSearch]);

  const selectHarness = (group: ModelProviderGroup) => {
    if (submitting) return;
    setSelectedHarnessId(group.id);
    setSelectedModelId(
      catalog === null ? group.models[0]?.id : defaultModelIdForGroup(catalog, group),
    );
    setModelQuery("");
    setSubmitError(null);
  };

  const handleConfirm = () => {
    if (submitting || pendingRebind !== null || member === null || selectedHarnessId === null) {
      return;
    }
    const thinkingOptionId = defaultThinkingForSelection(catalog, selectedGroup, selectedModelId);
    const normalizedTargetModel =
      selectedModelId === undefined || selectedModelId === "harness" ? undefined : selectedModelId;
    setSubmitting(true);
    setSubmitError(null);
    const targetHarnessLabel = selectedGroup?.name ?? selectedHarnessId;
    void onSubmit({
      roomId,
      member,
      targetHarnessId: selectedHarnessId,
      targetHarnessLabel,
      ...(normalizedTargetModel === undefined ? {} : { targetModel: normalizedTargetModel }),
      ...(thinkingOptionId === undefined ? {} : { targetThinkingOptionId: thinkingOptionId }),
    }).then(
      (result) => {
        if (!mountedRef.current) return;
        setSubmitting(false);
        if (result.rebound) {
          onClose();
          return;
        }
        setPendingRebind({
          targetSessionId: result.targetSessionId,
          targetHarnessLabel,
          errorMessage:
            result.rebindError ?? "Group seat was not updated after creating the target session.",
        });
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        setSubmitting(false);
        setSubmitError(error instanceof Error ? error.message : String(error));
      },
    );
  };

  const handleRetryRebind = () => {
    if (pendingRebind === null || retryingRebind || onRetryRebind === undefined) return;
    setRetryingRebind(true);
    setSubmitError(null);
    void onRetryRebind(pendingRebind.targetSessionId, pendingRebind.targetHarnessLabel).then(
      () => {
        if (!mountedRef.current) return;
        setRetryingRebind(false);
        onClose();
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        setRetryingRebind(false);
        const message = error instanceof Error ? error.message : String(error);
        setPendingRebind((prev) => (prev === null ? null : { ...prev, errorMessage: message }));
      },
    );
  };

  const busy = submitting || retryingRebind;
  const canConfirm = !busy && catalogStatus === "ready" && selectedHarnessId !== null;
  const otherGroupsLabel =
    otherGroupTargets !== undefined && otherGroupTargets.length > 0
      ? otherGroupTargets.join(", ")
      : null;

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      closeLabel={t("close")}
      title={member ? t("member.handoffTitle", { name: member.displayName }) : ""}
      description={member ? t("member.handoffDesc", { name: member.displayName }) : undefined}
      className={css.dialog}
      footer={
        pendingRebind !== null ? (
          <>
            <Button variant="outline" className={css.modalAction} disabled={busy} onClick={onClose}>
              {t("close")}
            </Button>
            {onOpenTargetSession !== undefined && (
              <Button
                variant="outline"
                className={css.modalAction}
                disabled={busy}
                onClick={() => {
                  onOpenTargetSession(pendingRebind.targetSessionId);
                  onClose();
                }}
              >
                {t("member.handoffOpenTarget")}
              </Button>
            )}
            {onRetryRebind !== undefined && (
              <Button
                variant="primary"
                className={css.modalAction}
                disabled={busy}
                onClick={handleRetryRebind}
              >
                {retryingRebind ? (
                  <span className={css.submittingContent}>
                    <StateDot state="ongoing" />
                    <span>{t("member.handoffRetryingRebind")}</span>
                  </span>
                ) : (
                  t("member.handoffRetryRebind")
                )}
              </Button>
            )}
          </>
        ) : (
          <>
            <Button variant="outline" className={css.modalAction} disabled={busy} onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              className={css.modalAction}
              disabled={!canConfirm}
              onClick={handleConfirm}
            >
              {submitting ? (
                <span className={css.submittingContent}>
                  <StateDot state="ongoing" />
                  <span>{t("member.handoffSubmitting")}</span>
                </span>
              ) : (
                t("member.handoffConfirm")
              )}
            </Button>
          </>
        )
      }
    >
      <div className={css.sections} data-group-member-handoff-modal="">
        {pendingRebind !== null ? (
          <div className={css.partialBox} role="alert" data-handoff-partial-rebind="">
            <span className={css.partialTitle}>{t("member.handoffPartialTitle")}</span>
            <span className={css.partialDesc}>
              {t("member.handoffPartialDesc", { message: pendingRebind.errorMessage })}
            </span>
          </div>
        ) : (
          <>
            {otherGroupsLabel !== null && (
              <div className={css.infoBanner}>
                {t("member.handoffMultiGroupNote", { targets: otherGroupsLabel })}
              </div>
            )}
            {catalogStatus === "loading" && catalog === null && (
              <div className={css.status} role="status">
                <StateDot state="ongoing" />
                <span>{t("member.handoffLoadingCatalog")}</span>
              </div>
            )}

            {catalogStatus === "error" && catalogError !== null && (
              <div className={css.errorBox} role="alert">
                <span className={css.errorText}>
                  {t("member.handoffCatalogError", { message: catalogError })}
                </span>
                <Button variant="outline" size="sm" onClick={() => void loadCatalog()}>
                  {t("retry")}
                </Button>
              </div>
            )}

            {catalog !== null && harnesses.length === 0 && (
              <div className={css.empty}>{t("member.handoffNoHarnesses")}</div>
            )}

            {harnesses.length > 0 && (
              <>
                <div className={css.section}>
                  <span className={css.sectionLabel}>{t("member.handoffTargetHarness")}</span>
                  <div
                    className={css.harnessGrid}
                    role="radiogroup"
                    aria-label={t("member.handoffTargetHarness")}
                  >
                    {harnesses.map((group) => {
                      const selected = group.id === selectedHarnessId;
                      return (
                        <button
                          key={group.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          data-selected={selected || undefined}
                          disabled={submitting}
                          className={css.harnessOption}
                          onClick={() => selectHarness(group)}
                        >
                          <RoleHarnessIcon harnessId={group.id} size={16} />
                          <span className={css.harnessName}>{group.name}</span>
                          {selected && (
                            <IconCheckOutlineRegular size={14} className={css.checkIcon} />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {selectedGroup !== undefined && (
                  <div className={css.section}>
                    <span className={css.sectionLabel}>{t("member.handoffTargetModel")}</span>
                    {showSearch && (
                      <Input
                        className={css.searchInput}
                        type="text"
                        role="searchbox"
                        placeholder={t("member.handoffSearchModels")}
                        aria-label={t("member.handoffSearchModels")}
                        value={modelQuery}
                        disabled={submitting}
                        onChange={(event) => {
                          setModelQuery(event.target.value);
                        }}
                      />
                    )}
                    {selectedGroup.models.length === 0 ? (
                      <div className={css.empty}>{t("member.handoffNoModels")}</div>
                    ) : (
                      <div
                        className={css.modelList}
                        role="radiogroup"
                        aria-label={t("member.handoffTargetModel")}
                      >
                        {visibleModels.length === 0 ? (
                          <div className={css.empty}>{t("member.handoffNoMatchingModels")}</div>
                        ) : (
                          visibleModels.map((model) => {
                            const selected = model.id === selectedModelId;
                            const isDefault = model.id === defaultModelId;
                            return (
                              <button
                                key={model.id}
                                type="button"
                                role="radio"
                                aria-checked={selected}
                                data-selected={selected || undefined}
                                disabled={submitting}
                                className={css.modelOption}
                                onClick={() => {
                                  setSelectedModelId(model.id);
                                  setSubmitError(null);
                                }}
                              >
                                <span className={css.modelInfo}>
                                  <span className={css.modelTitleRow}>
                                    <span className={css.modelName}>{model.name}</span>
                                    {isDefault && (
                                      <span className={css.defaultBadge}>
                                        {t("member.handoffDefaultBadge")}
                                      </span>
                                    )}
                                  </span>
                                  {model.description !== undefined && model.description !== "" && (
                                    <span className={css.modelDesc}>{model.description}</span>
                                  )}
                                </span>
                                {selected && (
                                  <IconCheckOutlineRegular size={14} className={css.checkIcon} />
                                )}
                              </button>
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            {submitError !== null && (
              <div className={css.errorBox} role="alert">
                <span className={css.errorText}>
                  {t("member.handoffFailed", { message: submitError })}
                </span>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
