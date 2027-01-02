import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { AgentRole } from "@codexhost/shared-contracts";
import type { ModelCatalog, ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import {
  Button,
  IconCheckOutlineRegular,
  Input,
  Modal,
  rankByName,
  RoleAvatar,
  RoleBadgeGlyph,
  SegmentedControl,
  StateDot,
  Switch,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  ChatHandoffGroupBinding,
  ChatHandoffGroupBindingsState,
  ChatHandoffInput,
  ChatViewSlotProps,
} from "../contract/slots.ts";
import { HandoffHarnessIcon } from "./handoff-utils.tsx";
import css from "./HandoffModal.module.css";

export interface HandoffModalProps {
  readonly open: boolean;
  readonly atSeq?: number | undefined;
  readonly currentHarnessId?: string | undefined;
  readonly initialHarnessId?: string | undefined;
  readonly groupBindingsState?: ChatHandoffGroupBindingsState | undefined;
  readonly loadGroupBindings?: (() => Promise<readonly ChatHandoffGroupBinding[]>) | undefined;
  readonly loadModelCatalog: () => Promise<ModelCatalog>;
  /** Configured Roles offered as targets; the Role tab is hidden when omitted or empty. */
  readonly loadRoles?: (() => Promise<readonly AgentRole[]>) | undefined;
  readonly onSubmit: (input: ChatHandoffInput) => Promise<void>;
  readonly onClose: () => void;
  readonly t: ChatViewSlotProps["t"];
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

function pickInitialHarness(
  groups: readonly ModelProviderGroup[],
  currentHarnessId: string | undefined,
  initialHarnessId: string | undefined,
): ModelProviderGroup | undefined {
  if (groups.length === 0) return undefined;
  if (initialHarnessId !== undefined) {
    const explicit = groups.find((group) => group.id === initialHarnessId);
    if (explicit !== undefined) return explicit;
  }
  return groups.find((group) => group.id !== currentHarnessId) ?? groups[0];
}

type HandoffTargetKind = "agent" | "role";

type RolesState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly roles: readonly AgentRole[] }
  | { readonly status: "error"; readonly message: string };

function harnessNameOf(catalog: ModelCatalog | null, harnessId: string): string {
  return (
    catalog?.groups.find((group) => group.id === harnessId)?.name ??
    catalog?.failures?.find((item) => item.id === harnessId)?.name ??
    catalog?.notInstalled?.find((item) => item.id === harnessId)?.name ??
    harnessId
  );
}

/** Modal picker for choosing the target Harness and Model, or a configured Role, for context handoff. */
export function HandoffModal({
  open,
  atSeq,
  currentHarnessId,
  initialHarnessId,
  groupBindingsState,
  loadGroupBindings,
  loadModelCatalog,
  loadRoles,
  onSubmit,
  onClose,
  t,
}: HandoffModalProps) {
  const targetKindId = useId();
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [catalogStatus, setCatalogStatus] = useState<"idle" | "loading" | "ready" | "error">(
    "idle",
  );
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [selectedHarnessId, setSelectedHarnessId] = useState<string | null>(null);
  const [selectedModelId, setSelectedModelId] = useState<string | undefined>(undefined);
  const [modelQuery, setModelQuery] = useState("");
  const [rebindGroupMembers, setRebindGroupMembers] = useState(true);
  const [resolvedGroupState, setResolvedGroupState] = useState<ChatHandoffGroupBindingsState>(
    () => groupBindingsState ?? { status: "ready", bindings: [] },
  );
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [targetKind, setTargetKind] = useState<HandoffTargetKind>("agent");
  const [rolesState, setRolesState] = useState<RolesState>({ status: "loading" });
  const [selectedRoleSlug, setSelectedRoleSlug] = useState<string | null>(null);

  const refreshRoles = useCallback(() => {
    if (loadRoles === undefined) return () => {};
    let active = true;
    setRolesState({ status: "loading" });
    void loadRoles().then(
      (roles) => {
        if (active) setRolesState({ status: "ready", roles });
      },
      (error: unknown) => {
        if (active) {
          setRolesState({
            status: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      },
    );
    return () => {
      active = false;
    };
  }, [loadRoles]);

  const loadCatalog = useCallback(() => {
    let active = true;
    setCatalogStatus("loading");
    setCatalogError(null);
    void loadModelCatalog().then(
      (value) => {
        if (!active) return;
        const groups = orderedHarnesses(value);
        const initial = pickInitialHarness(groups, currentHarnessId, initialHarnessId);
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
  }, [currentHarnessId, initialHarnessId, loadModelCatalog]);

  const groupBindingsSeqRef = useRef(0);

  const refreshGroupBindings = useCallback(() => {
    if (loadGroupBindings === undefined) return () => {};
    const seq = ++groupBindingsSeqRef.current;
    setResolvedGroupState({ status: "loading" });
    void loadGroupBindings().then(
      (bindings) => {
        if (groupBindingsSeqRef.current !== seq) return;
        setResolvedGroupState({ status: "ready", bindings });
      },
      (error: unknown) => {
        if (groupBindingsSeqRef.current !== seq) return;
        setResolvedGroupState({
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return () => {
      if (groupBindingsSeqRef.current === seq) {
        groupBindingsSeqRef.current++;
      }
    };
  }, [loadGroupBindings]);

  const incomingGroupSignature = useMemo(() => {
    const state = groupBindingsState ?? { status: "ready", bindings: [] };
    if (state.status === "ready") {
      return `ready:${state.bindings
        .map(
          (binding) =>
            `${binding.roomId}:${binding.memberId}:${binding.roomTitle}:${binding.displayName}`,
        )
        .join("|")}`;
    }
    if (state.status === "error") {
      return `error:${state.message ?? ""}`;
    }
    return "loading";
  }, [groupBindingsState]);

  const latestGroupBindingsStateRef = useRef<ChatHandoffGroupBindingsState>(
    groupBindingsState ?? { status: "ready", bindings: [] },
  );
  latestGroupBindingsStateRef.current = groupBindingsState ?? { status: "ready", bindings: [] };
  const incomingGroupSignatureRef = useRef(incomingGroupSignature);
  incomingGroupSignatureRef.current = incomingGroupSignature;
  const syncedGroupSignatureRef = useRef<string | null>(null);
  const refreshGroupBindingsRef = useRef(refreshGroupBindings);
  refreshGroupBindingsRef.current = refreshGroupBindings;

  useEffect(() => {
    if (!open) return;
    groupBindingsSeqRef.current++;
    syncedGroupSignatureRef.current = incomingGroupSignatureRef.current;
    setSubmitError(null);
    setModelQuery("");
    setRebindGroupMembers(true);
    setTargetKind("agent");
    setSelectedRoleSlug(null);
    const initial = latestGroupBindingsStateRef.current;
    setResolvedGroupState(initial);
    const cancelCatalog = loadCatalog();
    const cancelRoles = refreshRoles();
    const cancelGroupBindings =
      initial.status !== "ready" ? refreshGroupBindingsRef.current() : undefined;
    return () => {
      cancelCatalog();
      cancelRoles();
      cancelGroupBindings?.();
      groupBindingsSeqRef.current++;
      syncedGroupSignatureRef.current = null;
    };
  }, [open, loadCatalog, refreshRoles]);

  useEffect(() => {
    if (!open) return;
    if (syncedGroupSignatureRef.current === incomingGroupSignature) return;
    syncedGroupSignatureRef.current = incomingGroupSignature;
    groupBindingsSeqRef.current++;
    setResolvedGroupState(latestGroupBindingsStateRef.current);
  }, [open, incomingGroupSignature]);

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

  const availableHarnessIds = useMemo(
    () => new Set(catalog?.groups.map((group) => group.id) ?? []),
    [catalog],
  );
  const roles = rolesState.status === "ready" ? rolesState.roles : [];
  const showRoleTab =
    loadRoles !== undefined && (rolesState.status !== "ready" || rolesState.roles.length > 0);
  const roleMode = showRoleTab && targetKind === "role";
  const selectedRole =
    roleMode && catalogStatus === "ready"
      ? roles.find(
          (role) => role.slug === selectedRoleSlug && availableHarnessIds.has(role.harnessId),
        )
      : undefined;

  const selectRole = (role: AgentRole) => {
    if (submitting || !availableHarnessIds.has(role.harnessId)) return;
    setSelectedRoleSlug(role.slug);
    setSubmitError(null);
  };

  const showGroupRebindToggle =
    resolvedGroupState.status !== "ready" || resolvedGroupState.bindings.length > 0;
  const groupBindingsLabel = useMemo(
    () =>
      resolvedGroupState.status === "ready"
        ? resolvedGroupState.bindings
            .map((binding) => `${binding.roomTitle} · @${binding.displayName}`)
            .join(", ")
        : "",
    [resolvedGroupState],
  );

  const submit = (input: ChatHandoffInput) => {
    setSubmitting(true);
    setSubmitError(null);
    void onSubmit(input).then(
      () => {
        setSubmitting(false);
        onClose();
      },
      (error: unknown) => {
        setSubmitting(false);
        setSubmitError(error instanceof Error ? error.message : String(error));
      },
    );
  };

  const handleConfirm = () => {
    if (submitting) return;
    if (roleMode) {
      if (selectedRole === undefined) return;
      // The Host applies the Role's Model and Thinking option; Group seats keep their own Role.
      submit({
        ...(atSeq === undefined ? {} : { atSeq }),
        targetHarnessId: selectedRole.harnessId,
        targetRoleSlug: selectedRole.slug,
        rebindGroupMembers: false,
      });
      return;
    }
    if (selectedHarnessId === null) return;
    const thinkingOptionId = defaultThinkingForSelection(catalog, selectedGroup, selectedModelId);
    const normalizedTargetModel =
      selectedModelId === undefined || selectedModelId === "harness" ? undefined : selectedModelId;
    submit({
      ...(atSeq === undefined ? {} : { atSeq }),
      targetHarnessId: selectedHarnessId,
      ...(normalizedTargetModel === undefined ? {} : { targetModel: normalizedTargetModel }),
      ...(thinkingOptionId === undefined ? {} : { targetThinkingOptionId: thinkingOptionId }),
      rebindGroupMembers,
    });
  };

  const canConfirm =
    !submitting &&
    catalogStatus === "ready" &&
    (roleMode ? selectedRole !== undefined : selectedHarnessId !== null);

  return (
    <Modal
      open={open}
      dismissible={!submitting}
      onClose={submitting ? () => {} : onClose}
      closeLabel={t("close")}
      title={t("handoff.modal.title")}
      description={t("handoff.modal.description")}
      className={css.dialog}
      footer={
        <>
          <Button
            variant="outline"
            className={css.modalAction}
            disabled={submitting}
            onClick={onClose}
          >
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
                <span>{t("handoff.modal.submitting")}</span>
              </span>
            ) : (
              t("handoff.modal.confirm")
            )}
          </Button>
        </>
      }
    >
      <div className={css.sections} data-handoff-modal="">
        {catalogStatus === "loading" && catalog === null && (
          <div className={css.status} role="status">
            <StateDot state="ongoing" />
            <span>{t("handoff.modal.loadingCatalog")}</span>
          </div>
        )}

        {catalogStatus === "error" && catalogError !== null && (
          <div className={css.errorBox} role="alert">
            <span className={css.errorText}>
              {t("handoff.modal.catalogError", { message: catalogError })}
            </span>
            <Button variant="outline" size="sm" onClick={() => void loadCatalog()}>
              {t("retry")}
            </Button>
          </div>
        )}

        {catalog !== null && harnesses.length === 0 && (
          <div className={css.empty}>{t("handoff.modal.noHarnesses")}</div>
        )}

        {showRoleTab && catalog !== null && (
          <SegmentedControl<HandoffTargetKind>
            id={targetKindId}
            label={t("handoff.modal.targetKind")}
            value={targetKind}
            disabled={submitting}
            options={[
              { value: "agent", label: t("handoff.modal.targetKindAgent") },
              { value: "role", label: t("handoff.modal.targetKindRole") },
            ]}
            onChange={(value) => {
              setTargetKind(value);
              setSubmitError(null);
            }}
          />
        )}

        {roleMode && catalog !== null && (
          <div
            id={`${targetKindId}-role-panel`}
            role="tabpanel"
            aria-labelledby={`${targetKindId}-role`}
            className={css.section}
          >
            {rolesState.status === "loading" && (
              <div className={css.status} role="status">
                <StateDot state="ongoing" />
                <span>{t("handoff.modal.loadingRoles")}</span>
              </div>
            )}
            {rolesState.status === "error" && (
              <div className={css.errorBox} role="alert">
                <span className={css.errorText}>
                  {t("handoff.modal.rolesError", { message: rolesState.message })}
                </span>
                <Button variant="outline" size="sm" onClick={() => void refreshRoles()}>
                  {t("retry")}
                </Button>
              </div>
            )}
            {rolesState.status === "ready" && (
              <div
                className={css.modelList}
                role="radiogroup"
                aria-label={t("handoff.modal.targetKindRole")}
              >
                {rolesState.roles.map((role) => {
                  const available = availableHarnessIds.has(role.harnessId);
                  const selected = available && role.slug === selectedRole?.slug;
                  const harnessName = harnessNameOf(catalog, role.harnessId);
                  // A probe failure (for example a timeout) is not the same as a missing Harness.
                  const harnessFailed =
                    catalog?.failures?.some((item) => item.id === role.harnessId) === true;
                  return (
                    <button
                      key={role.slug}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-selected={selected || undefined}
                      data-handoff-role={role.slug}
                      disabled={submitting || !available}
                      className={css.modelOption}
                      onClick={() => selectRole(role)}
                    >
                      <RoleAvatar
                        avatar={role.avatar}
                        accentColor={role.accentColor}
                        size={28}
                        fallback={<RoleBadgeGlyph size={16} />}
                      />
                      <span className={css.modelInfo}>
                        <span className={css.modelName}>{role.name}</span>
                        <span className={css.modelDesc}>
                          {available
                            ? harnessName
                            : t(
                                harnessFailed
                                  ? "handoff.modal.roleHarnessFailed"
                                  : "handoff.modal.roleHarnessUnavailable",
                                { harness: harnessName },
                              )}
                        </span>
                      </span>
                      {selected && <IconCheckOutlineRegular size={14} className={css.checkIcon} />}
                    </button>
                  );
                })}
              </div>
            )}
            {showGroupRebindToggle && (
              <span className={css.groupRebindDesc}>{t("handoff.modal.roleKeepsGroupSeat")}</span>
            )}
          </div>
        )}

        {!roleMode && harnesses.length > 0 && (
          <div
            className={css.sections}
            {...(showRoleTab
              ? {
                  id: `${targetKindId}-agent-panel`,
                  role: "tabpanel",
                  "aria-labelledby": `${targetKindId}-agent`,
                }
              : {})}
          >
            {showGroupRebindToggle && (
              <div className={css.groupRebindRow} data-handoff-group-rebind="">
                <div className={css.groupRebindText}>
                  <span className={css.groupRebindTitle}>
                    {t("handoff.modal.rebindGroupTitle")}
                  </span>
                  <span className={css.groupRebindDesc}>
                    {resolvedGroupState.status === "ready"
                      ? t("handoff.modal.rebindGroupDesc", { targets: groupBindingsLabel })
                      : resolvedGroupState.status === "loading"
                        ? t("handoff.modal.rebindGroupLoadingDesc")
                        : t("handoff.modal.rebindGroupUnknownDesc")}
                  </span>
                  {resolvedGroupState.status === "error" && loadGroupBindings !== undefined && (
                    <div>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={submitting}
                        onClick={() => void refreshGroupBindings()}
                      >
                        {t("retry")}
                      </Button>
                    </div>
                  )}
                </div>
                <Switch
                  checked={rebindGroupMembers}
                  disabled={submitting}
                  label={t("handoff.modal.rebindGroupTitle")}
                  onChange={setRebindGroupMembers}
                />
              </div>
            )}

            <div className={css.section}>
              <span className={css.sectionLabel}>{t("handoff.modal.targetHarness")}</span>
              <div
                className={css.harnessGrid}
                role="radiogroup"
                aria-label={t("handoff.modal.targetHarness")}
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
                      <HandoffHarnessIcon harnessId={group.id} label={group.name} size={16} />
                      <span className={css.harnessName}>{group.name}</span>
                      {selected && <IconCheckOutlineRegular size={14} className={css.checkIcon} />}
                    </button>
                  );
                })}
              </div>
            </div>

            {selectedGroup !== undefined && (
              <div className={css.section}>
                <span className={css.sectionLabel}>{t("handoff.modal.targetModel")}</span>
                {showSearch && (
                  <Input
                    className={css.searchInput}
                    type="text"
                    role="searchbox"
                    placeholder={t("handoff.modal.searchModels")}
                    aria-label={t("handoff.modal.searchModels")}
                    value={modelQuery}
                    disabled={submitting}
                    onChange={(event) => {
                      setModelQuery(event.target.value);
                    }}
                  />
                )}
                {selectedGroup.models.length === 0 ? (
                  <div className={css.empty}>{t("handoff.modal.noModels")}</div>
                ) : (
                  <div
                    className={css.modelList}
                    role="radiogroup"
                    aria-label={t("handoff.modal.targetModel")}
                  >
                    {visibleModels.length === 0 ? (
                      <div className={css.empty}>{t("handoff.modal.noMatchingModels")}</div>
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
                                    {t("handoff.modal.defaultBadge")}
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
          </div>
        )}

        {submitError !== null && (
          <div className={css.errorBox} role="alert">
            <span className={css.errorText}>
              {t("handoff.modal.failed", { message: submitError })}
            </span>
          </div>
        )}
      </div>
    </Modal>
  );
}
