/** Two-pane Collectible Studio Role editor drawer (left: interactive 3D spotlight showcase + portrait grid + glossy accent orbs; right: elevated section cards). */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  BUILTIN_ROLE_AVATAR_IDS,
  type RoleAccentColor,
  type SaveRoleAvatar,
} from "@codexhost/shared-contracts/roles";
import {
  harnessIdSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  localizeHarnessPresentation,
  roleAccentColorSchema,
  roleModelToSelectionKey,
  selectionKeyToRoleModel,
  type AgentRole,
  type SaveAgentRoleInput,
} from "@codexhost/shared-contracts";
import type { ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import {
  Button,
  IconCloseOutlineRegular,
  IconPlusOutlineRegular,
  IconWarningOutlineRegular,
  ROLE_ACCENT_SWATCHES,
  RoleAvatar,
  RoleBadgeGlyph,
  StateDot,
  useModalLayer,
  usePortalContainer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { SelectField } from "../SelectField.tsx";
import { useGroupMemberPermissionModes } from "../groups/use-group-member-permission-modes.ts";
import { RoleBadgeCard } from "./RoleBadgeCard.tsx";
import { RoleHarnessIcon } from "./RoleHarnessIcon.tsx";
import { RolePromptPopover } from "./RolePromptPopover.tsx";
import { isRoleAvatarUploadEnabled, RoleAvatarUploadError, uploadRoleAvatar } from "./api.ts";
import {
  composeRoleModelKey,
  roleBaseModels,
  roleModelDisplayLabel,
  roleModelSpeedLabel,
  roleModelSpeedOptions,
  splitRoleModelKey,
  type RoleModelSpeed,
} from "./role-model-speed.ts";
import {
  formatRoleThinkingEffortLabel,
  nextThinkingOptionIdForModelChange,
  resolveDefaultRoleModel,
  resolveRoleThinkingEfforts,
} from "./role-thinking.ts";
import css from "./RoleEditorDrawer.module.css";

export { resolveRoleThinkingEfforts } from "./role-thinking.ts";

const ACCENT_COLORS: readonly RoleAccentColor[] = roleAccentColorSchema.options;

export type RoleEditorTarget =
  | { readonly mode: "create"; readonly seed?: Partial<SaveAgentRoleInput> }
  | { readonly mode: "edit"; readonly role: AgentRole };

export interface RoleEditorDrawerProps {
  readonly target: RoleEditorTarget | null;
  /** Live Role from the store in edit mode (`null` means deleted on disk). */
  readonly liveRole?: AgentRole | null | undefined;
  readonly harnesses: readonly ModelProviderGroup[];
  readonly defaultHarnessId: string;
  readonly defaultModelLabelOf?: ((harnessId: string) => string | undefined) | undefined;
  readonly onSave: (input: SaveAgentRoleInput) => Promise<AgentRole>;
  readonly onSaveAndSubmit?: ((role: AgentRole) => void) | undefined;
  readonly onClose: () => void;
  readonly t: TranslateNS<"codexhostRoles">;
}

function SubmitUpIcon({ size = 13 }: { size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.45}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 10.5V2.75" />
      <path d="M5.25 5.25 8 2.5l2.75 2.75" />
      <path d="M3 9.75v2.5A1.25 1.25 0 0 0 4.25 13.5h7.5A1.25 1.25 0 0 0 13 12.25v-2.5" />
    </svg>
  );
}

function ExpandIcon({ expanded }: { expanded: boolean }): ReactNode {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {expanded ? (
        <>
          <path d="M6 2.5V6H2.5" />
          <path d="M10 13.5V10H13.5" />
          <path d="M2.5 2.5L6 6" />
          <path d="M13.5 13.5L10 10" />
        </>
      ) : (
        <>
          <path d="M9.5 2.5H13.5V6.5" />
          <path d="M6.5 13.5H2.5V9.5" />
          <path d="M13.5 2.5L9.25 6.75" />
          <path d="M2.5 13.5L6.75 9.25" />
        </>
      )}
    </svg>
  );
}

function defaultAvatar(): RoleAvatarRef {
  return `builtin:${BUILTIN_ROLE_AVATAR_IDS[0]}`;
}

function toEditorModelKey(model: string | undefined): string {
  if (model === undefined || model.length === 0) return "";
  try {
    return roleModelToSelectionKey(model);
  } catch {
    return model;
  }
}

function sameRoleContent(left: AgentRole, right: AgentRole): boolean {
  return (
    left.name === right.name &&
    left.description === right.description &&
    left.harnessId === right.harnessId &&
    (left.model ?? "") === (right.model ?? "") &&
    (left.thinkingOptionId ?? "") === (right.thinkingOptionId ?? "") &&
    (left.permissionModeId ?? "") === (right.permissionModeId ?? "") &&
    left.avatar === right.avatar &&
    left.accentColor === right.accentColor &&
    left.instructions === right.instructions
  );
}

interface RoleFormValues {
  readonly name: string;
  readonly description: string;
  readonly harnessId: string;
  readonly model: string;
  readonly thinkingOptionId: string;
  readonly permissionModeId: string;
  readonly avatar: SaveRoleAvatar;
  readonly accentColor: RoleAccentColor;
  readonly instructions: string;
}

function formMatchesRole(role: AgentRole, form: RoleFormValues): boolean {
  return (
    role.name === form.name &&
    role.description === form.description &&
    role.harnessId === form.harnessId &&
    toEditorModelKey(role.model) === form.model &&
    (role.thinkingOptionId ?? "") === form.thinkingOptionId &&
    (role.permissionModeId ?? "") === form.permissionModeId &&
    role.avatar === form.avatar &&
    role.accentColor === form.accentColor &&
    role.instructions === form.instructions
  );
}

export function RoleEditorDrawer({
  target,
  liveRole,
  harnesses,
  defaultHarnessId,
  defaultModelLabelOf,
  onSave,
  onSaveAndSubmit,
  onClose,
  t,
}: RoleEditorDrawerProps): ReactNode {
  const open = target !== null;
  const portalContainer = usePortalContainer();
  const canUploadAvatar = isRoleAvatarUploadEnabled();
  const dialogRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const defaultHarnessIdRef = useRef(defaultHarnessId);
  defaultHarnessIdRef.current = defaultHarnessId;
  const editSessionRef = useRef(0);
  const nameInputId = useId();
  const descInputId = useId();
  const harnessSelectId = useId();
  const modelSelectId = useId();
  const thinkingSelectId = useId();
  const speedSelectId = useId();
  const permissionSelectId = useId();
  const instructionsInputId = useId();

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [harnessId, setHarnessId] = useState(defaultHarnessId);
  const [model, setModel] = useState("");
  const [thinkingOptionId, setThinkingOptionId] = useState("");
  const [permissionModeId, setPermissionModeId] = useState("");
  const [avatar, setAvatar] = useState<SaveRoleAvatar>(defaultAvatar());
  const [customAvatar, setCustomAvatar] = useState<SaveRoleAvatar | null>(null);
  const [accentColor, setAccentColor] = useState<RoleAccentColor>("stone");
  const [instructions, setInstructions] = useState("");
  const [expandedInstructions, setExpandedInstructions] = useState(false);

  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [harnessError, setHarnessError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [baselineRole, setBaselineRole] = useState<AgentRole | null>(null);
  const [externalConflictRole, setExternalConflictRole] = useState<AgentRole | null>(null);
  const [optimizePopoverOpen, setOptimizePopoverOpen] = useState(false);

  const applyRoleToForm = (role: AgentRole) => {
    setName(role.name);
    setDescription(role.description);
    setHarnessId(role.harnessId);
    setModel(toEditorModelKey(role.model));
    setThinkingOptionId(role.thinkingOptionId ?? "");
    setPermissionModeId(role.permissionModeId ?? "");
    setAvatar(role.avatar);
    setCustomAvatar(role.avatar.startsWith("custom:") ? role.avatar : null);
    setAccentColor(role.accentColor);
    setInstructions(role.instructions);
    setBaselineRole(role);
    setExternalConflictRole(null);
    setNameError(null);
    setHarnessError(null);
    setSaveError(null);
  };

  useEffect(() => {
    editSessionRef.current += 1;
    setOptimizePopoverOpen(false);
    if (target === null) {
      setBaselineRole(null);
      setExternalConflictRole(null);
      return;
    }
    setExpandedInstructions(false);
    setUploading(false);
    setUploadError(null);
    setNameError(null);
    setHarnessError(null);
    setSaving(false);
    setSaveError(null);
    setExternalConflictRole(null);
    if (target.mode === "edit") {
      applyRoleToForm(target.role);
      return;
    }
    setBaselineRole(null);
    const seed = target.seed;
    const seededAvatar = seed?.avatar ?? defaultAvatar();
    setName(seed?.name ?? "");
    setDescription(seed?.description ?? "");
    setHarnessId(seed?.harnessId ?? defaultHarnessIdRef.current);
    setModel(toEditorModelKey(seed?.model));
    setThinkingOptionId(seed?.thinkingOptionId ?? "");
    setPermissionModeId(seed?.permissionModeId ?? "");
    setAvatar(seededAvatar);
    setCustomAvatar(
      seededAvatar.startsWith("custom:") || seededAvatar.startsWith("catalog:")
        ? seededAvatar
        : null,
    );
    setAccentColor(seed?.accentColor ?? "stone");
    setInstructions(seed?.instructions ?? "");
  }, [target]);

  useEffect(() => {
    if (target?.mode !== "edit") return;
    if (liveRole === null) {
      setOptimizePopoverOpen(false);
      setExternalConflictRole(null);
      return;
    }
    if (liveRole === undefined) {
      setExternalConflictRole(null);
      return;
    }
    if (baselineRole === null || baselineRole.slug !== liveRole.slug) return;
    if (sameRoleContent(baselineRole, liveRole)) {
      setExternalConflictRole(null);
      return;
    }
    const dirty = !formMatchesRole(baselineRole, {
      name,
      description,
      harnessId,
      model,
      thinkingOptionId,
      permissionModeId,
      avatar,
      accentColor,
      instructions,
    });
    if (!dirty) {
      applyRoleToForm(liveRole);
    } else {
      setExternalConflictRole(liveRole);
    }
  }, [
    target,
    liveRole,
    baselineRole,
    name,
    description,
    harnessId,
    model,
    thinkingOptionId,
    permissionModeId,
    avatar,
    accentColor,
    instructions,
  ]);

  const handleRequestClose = () => {
    if (saving) return;
    if (optimizePopoverOpen) {
      setOptimizePopoverOpen(false);
      return;
    }
    if (expandedInstructions) {
      setExpandedInstructions(false);
      return;
    }
    onClose();
  };

  useModalLayer(dialogRef, open, handleRequestClose);

  const selectedHarness = useMemo(
    () => harnesses.find((group) => group.id === harnessId),
    [harnesses, harnessId],
  );
  const harnessUnavailable = harnessId.length > 0 && selectedHarness === undefined;
  const availableModels = useMemo(() => selectedHarness?.models ?? [], [selectedHarness]);
  const baseModels = useMemo(() => roleBaseModels(availableModels), [availableModels]);
  const { baseKey: baseModelKey, speed } = useMemo(
    () => splitRoleModelKey(availableModels, model),
    [availableModels, model],
  );
  const defaultModel = useMemo(
    () => resolveDefaultRoleModel(availableModels, selectedHarness?.defaultModelId),
    [availableModels, selectedHarness?.defaultModelId],
  );
  const selectedModel = useMemo(
    () =>
      baseModelKey.length > 0
        ? availableModels.find((candidate) => candidate.id === baseModelKey)
        : defaultModel,
    [availableModels, baseModelKey, defaultModel],
  );
  const modelUnavailable =
    baseModelKey.length > 0 && !availableModels.some((candidate) => candidate.id === baseModelKey);
  const thinkingEfforts = useMemo(
    () =>
      resolveRoleThinkingEfforts(availableModels, baseModelKey, selectedHarness?.defaultModelId),
    [availableModels, baseModelKey, selectedHarness?.defaultModelId],
  );
  const showThinking = thinkingEfforts.length > 0 || thinkingOptionId.length > 0;
  const supportedSpeeds =
    baseModelKey.length > 0 && !modelUnavailable ? roleModelSpeedOptions(selectedModel) : [];
  // A saved speed the catalog no longer offers stays visible, marked unavailable, so the
  // Role is never rewritten silently and Standard remains a way back.
  const savedSpeedUnsupported = speed !== "standard" && !supportedSpeeds.includes(speed);
  const speedOptions: RoleModelSpeed[] = [
    "standard",
    ...supportedSpeeds,
    ...(savedSpeedUnsupported ? [speed] : []),
  ];
  const harnessSupportsSpeed = baseModels.some(
    (candidate) => roleModelSpeedOptions(candidate).length > 0,
  );
  const speedHint =
    supportedSpeeds.length > 0
      ? savedSpeedUnsupported
        ? "editor.speedSavedUnsupported"
        : undefined
      : !harnessSupportsSpeed
        ? "editor.speedHarnessUnsupported"
        : baseModelKey.length === 0
          ? "editor.speedNeedsModel"
          : "editor.speedUnsupported";
  const speedLocked = supportedSpeeds.length === 0 && !savedSpeedUnsupported;
  // Same catalog the new-group dialog uses: the Harness's declared Permission Modes.
  const { permissionModes: permissionModesByHarness } = useGroupMemberPermissionModes(
    "",
    open && harnessId.length > 0 ? [harnessId] : [],
  );
  const permissionModes = permissionModesByHarness.get(harnessId);
  const permissionModeUnavailable =
    permissionModeId.length > 0 &&
    Array.isArray(permissionModes) &&
    !permissionModes.some(({ id }) => id === permissionModeId);
  const permissionHint =
    permissionModes === null
      ? "editor.permissionLoadFailed"
      : permissionModeUnavailable
        ? "editor.permissionSavedUnavailable"
        : permissionModes?.length === 0
          ? "editor.permissionHarnessUnsupported"
          : "editor.permissionHint";

  if (!open || target === null) return null;

  const isEdit = target.mode === "edit";
  const externallyDeleted = isEdit && liveRole === null;
  const effectiveEditRole = isEdit ? (liveRole ?? baselineRole ?? target.role) : null;
  const harnessDisplayName = selectedHarness?.name ?? harnessId;
  const fallbackModelLabel =
    baseModelKey.length > 0
      ? (() => {
          try {
            return selectionKeyToRoleModel(baseModelKey);
          } catch {
            return baseModelKey;
          }
        })()
      : undefined;
  const modelDisplayName =
    model.length > 0
      ? (roleModelDisplayLabel(availableModels, model) ??
        (speed === "standard" || fallbackModelLabel === undefined
          ? fallbackModelLabel
          : `${fallbackModelLabel} · ${roleModelSpeedLabel(speed)}`))
      : (defaultModelLabelOf?.(harnessId) ??
        selectedHarness?.defaultModelLabel ??
        defaultModel?.name);
  const thinkingDisplayName =
    thinkingOptionId.length > 0
      ? formatRoleThinkingEffortLabel(
          thinkingOptionId,
          thinkingEfforts.find((effort) => effort.id === thinkingOptionId)?.name,
          t,
        )
      : undefined;
  const stageAccent = ROLE_ACCENT_SWATCHES[accentColor];

  const handleHarnessChange = (nextHarnessId: string) => {
    setHarnessId(nextHarnessId);
    setHarnessError(null);
    setModel("");
    setThinkingOptionId("");
    setPermissionModeId("");
  };

  const handleModelChange = (nextModelId: string) => {
    const nextThinking = nextThinkingOptionIdForModelChange(
      availableModels,
      nextModelId,
      thinkingOptionId,
      selectedHarness?.defaultModelId,
    );
    if (nextModelId.length === 0) {
      setModel("");
      if (nextThinking !== thinkingOptionId) setThinkingOptionId(nextThinking);
      return;
    }
    const nextModel = availableModels.find((candidate) => candidate.id === nextModelId);
    const nextSpeed =
      speed !== "standard" && roleModelSpeedOptions(nextModel).includes(speed) ? speed : "standard";
    setModel(composeRoleModelKey(availableModels, { baseKey: nextModelId, speed: nextSpeed }));
    if (nextThinking !== thinkingOptionId) {
      setThinkingOptionId(nextThinking);
    }
  };

  const handleSpeedChange = (nextSpeed: RoleModelSpeed) => {
    setModel(composeRoleModelKey(availableModels, { baseKey: baseModelKey, speed: nextSpeed }));
  };

  const handleFileSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const session = editSessionRef.current;
    setUploadError(null);
    setUploading(true);
    try {
      const uploaded = await uploadRoleAvatar(file);
      if (editSessionRef.current !== session) return;
      setCustomAvatar(uploaded.avatar);
      setAvatar(uploaded.avatar);
    } catch (error: unknown) {
      if (editSessionRef.current !== session) return;
      if (error instanceof RoleAvatarUploadError) {
        if (error.code === "too-large") setUploadError(t("editor.uploadTooLarge"));
        else if (error.code === "invalid-type") setUploadError(t("editor.uploadType"));
        else setUploadError(t("editor.uploadFailed", { message: error.message }));
      } else {
        setUploadError(
          t("editor.uploadFailed", {
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    } finally {
      if (editSessionRef.current === session) setUploading(false);
    }
  };

  const handleSubmit = async (submitAfterSave = false) => {
    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
      setNameError(t("editor.nameRequired"));
      return;
    }
    const parsedHarness = harnessIdSchema.safeParse(harnessId.trim());
    if (!parsedHarness.success) {
      setHarnessError(t("editor.harnessRequired"));
      return;
    }
    setNameError(null);
    setHarnessError(null);
    setSaveError(null);
    setSaving(true);
    try {
      const trimmedModel = model.trim();
      const trimmedThinking = thinkingOptionId.trim();
      const parsedThinking =
        trimmedThinking.length > 0
          ? harnessThinkingOptionIdSchema.parse(trimmedThinking)
          : undefined;
      const parsedPermission =
        permissionModeId.length > 0
          ? harnessPermissionModeIdSchema.parse(permissionModeId)
          : undefined;
      const payload: SaveAgentRoleInput = {
        ...(isEdit && !externallyDeleted ? { slug: target.role.slug } : {}),
        name: trimmedName,
        description: description.trim(),
        harnessId: parsedHarness.data,
        ...(trimmedModel.length > 0 ? { model: selectionKeyToRoleModel(trimmedModel) } : {}),
        ...(parsedThinking !== undefined ? { thinkingOptionId: parsedThinking } : {}),
        ...(parsedPermission !== undefined ? { permissionModeId: parsedPermission } : {}),
        avatar,
        accentColor,
        instructions,
      };
      const saved = await onSave(payload);
      onClose();
      if (submitAfterSave) {
        onSaveAndSubmit?.(saved);
      }
    } catch (error: unknown) {
      setSaveError(
        t("editor.saveFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div className={css.root} role="presentation">
      <div className={css.mask} aria-hidden="true" onClick={handleRequestClose} />
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={clsx(css.drawer, expandedInstructions && css.drawerExpanded)}
        style={{ ["--stage-accent" as string]: stageAccent }}
        role="dialog"
        aria-modal="true"
        aria-label={isEdit ? t("editor.editTitle") : t("editor.createTitle")}
        data-role-editor=""
      >
        <header className={css.header}>
          <div className={css.headerTitleGroup}>
            <span className={css.headerOrb} aria-hidden="true" />
            <h2 className={css.title}>
              {isEdit ? t("editor.editTitle") : t("editor.createTitle")}
            </h2>
          </div>
          <button
            type="button"
            className={css.closeButton}
            aria-label={t("editor.close")}
            disabled={saving}
            onClick={handleRequestClose}
          >
            <IconCloseOutlineRegular size={14} />
          </button>
        </header>

        {externallyDeleted && (
          <div
            role="alert"
            className={clsx(css.externalBanner, css.externalBannerWarning)}
            data-role-editor-external-deleted=""
          >
            <IconWarningOutlineRegular size={15} className={css.externalBannerIcon} />
            <span className={css.externalBannerText}>{t("editor.externalDeleted")}</span>
          </div>
        )}

        {!externallyDeleted && externalConflictRole !== null && (
          <div role="status" className={css.externalBanner} data-role-editor-external-updated="">
            <IconWarningOutlineRegular size={15} className={css.externalBannerIcon} />
            <span className={css.externalBannerText}>{t("editor.externalUpdated")}</span>
            <button
              type="button"
              className={css.externalReloadButton}
              onClick={() => applyRoleToForm(externalConflictRole)}
            >
              {t("editor.reloadExternal")}
            </button>
          </div>
        )}

        {expandedInstructions ? (
          <div className={css.expandedBody}>
            <div className={css.expandedToolbar}>
              <div className={css.sectionHeading}>
                <div className={css.titleWithPill}>
                  <label htmlFor={instructionsInputId} className={css.sectionTitle}>
                    {t("editor.instructions")}
                  </label>
                  <span className={css.markdownPill}>{t("card.markdownBadge")}</span>
                </div>
                <span className={css.hint}>{t("editor.instructionsHint")}</span>
              </div>
              <button
                type="button"
                className={css.expandToggle}
                onClick={() => setExpandedInstructions(false)}
              >
                <ExpandIcon expanded />
                <span>{t("editor.collapse")}</span>
              </button>
            </div>
            <textarea
              id={instructionsInputId}
              className={clsx(css.textarea, css.expandedTextarea)}
              value={instructions}
              placeholder={t("editor.instructionsPlaceholder")}
              disabled={saving}
              spellCheck={false}
              onChange={(event) => setInstructions(event.target.value)}
            />
          </div>
        ) : (
          <div className={css.panes}>
            {/* Left Showcase Stage: animated aura + live interactive 3D card + 4x4 portraits + 6 glossy orbs */}
            <aside className={css.leftPane}>
              <div className={css.showcaseStage}>
                <div className={css.stageGlow} aria-hidden="true" />
                <div className={css.previewCardSlot}>
                  <RoleBadgeCard
                    preview
                    t={t}
                    role={{
                      ...(isEdit ? { slug: target.role.slug } : {}),
                      name,
                      description,
                      avatar,
                      accentColor,
                      harnessId,
                      harnessLabel: harnessDisplayName || t("editor.harness"),
                      modelLabel: modelDisplayName,
                      thinkingLabel: thinkingDisplayName,
                      instructions,
                    }}
                  />
                </div>
              </div>

              <section className={css.pickerBlock}>
                <div className={css.pickerHeader}>
                  <span className={css.pickerLabel}>{t("editor.portrait")}</span>
                  {canUploadAvatar && (
                    <>
                      <button
                        type="button"
                        className={css.uploadInline}
                        aria-label={t("editor.uploadAria")}
                        disabled={uploading || saving}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        {uploading ? (
                          <>
                            <StateDot state="ongoing" />
                            <span>{t("editor.uploading")}</span>
                          </>
                        ) : (
                          <>
                            <IconPlusOutlineRegular size={11} />
                            <span>{t("editor.upload")}</span>
                          </>
                        )}
                      </button>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        className={css.fileInput}
                        onChange={(event) => void handleFileSelected(event)}
                      />
                    </>
                  )}
                </div>

                {customAvatar !== null && (
                  <div className={css.customRow}>
                    <button
                      type="button"
                      className={clsx(
                        css.customAvatarTile,
                        avatar === customAvatar && css.avatarSelected,
                      )}
                      aria-pressed={avatar === customAvatar}
                      onClick={() => setAvatar(customAvatar)}
                    >
                      <RoleAvatar
                        avatar={customAvatar}
                        accentColor={accentColor}
                        size={32}
                        shape="squircle"
                        fallback={<RoleBadgeGlyph size={16} />}
                      />
                      <span className={css.customAvatarLabel}>{t("editor.customAvatar")}</span>
                    </button>
                  </div>
                )}

                <div className={css.avatarGrid} role="radiogroup" aria-label={t("editor.portrait")}>
                  {BUILTIN_ROLE_AVATAR_IDS.map((id, index) => {
                    const ref: RoleAvatarRef = `builtin:${id}`;
                    const selected = avatar === ref;
                    return (
                      <button
                        key={id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={t("editor.builtinAvatar", { index: String(index + 1) })}
                        className={clsx(css.avatarTile, selected && css.avatarSelected)}
                        disabled={saving}
                        onClick={() => setAvatar(ref)}
                      >
                        <RoleAvatar
                          avatar={ref}
                          accentColor={selected ? accentColor : undefined}
                          size={38}
                          shape="squircle"
                        />
                      </button>
                    );
                  })}
                </div>

                {uploadError !== null && (
                  <p role="alert" className={css.fieldError}>
                    {uploadError}
                  </p>
                )}
              </section>

              <section className={css.pickerBlock}>
                <span className={css.pickerLabel}>{t("editor.accent")}</span>
                <div className={css.accentRow} role="radiogroup" aria-label={t("editor.accent")}>
                  {ACCENT_COLORS.map((color) => {
                    const selected = accentColor === color;
                    const labelKey = `accent.${color}` as const;
                    return (
                      <button
                        key={color}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={t(labelKey)}
                        title={t(labelKey)}
                        className={clsx(css.accentOrb, selected && css.accentSelected)}
                        style={{ ["--swatch" as string]: ROLE_ACCENT_SWATCHES[color] }}
                        disabled={saving}
                        onClick={() => setAccentColor(color)}
                      />
                    );
                  })}
                </div>
              </section>
            </aside>

            {/* Right Studio Panel: Translucent elevated cards for Identity / Engine / Instructions */}
            <div className={css.rightPane}>
              <section className={css.sectionCard}>
                <h3 className={css.sectionTitle}>{t("editor.identity")}</h3>
                <div className={css.field}>
                  <label htmlFor={nameInputId} className={css.label}>
                    {t("editor.name")}
                  </label>
                  <input
                    id={nameInputId}
                    type="text"
                    className={clsx(css.input, nameError !== null && css.inputError)}
                    value={name}
                    placeholder={t("editor.namePlaceholder")}
                    disabled={saving}
                    data-modal-autofocus={!isEdit ? "" : undefined}
                    onChange={(event) => {
                      setName(event.target.value);
                      if (nameError !== null) setNameError(null);
                    }}
                  />
                  {nameError !== null && (
                    <p role="alert" className={css.fieldError}>
                      {nameError}
                    </p>
                  )}
                </div>

                <div className={css.field}>
                  <label htmlFor={descInputId} className={css.label}>
                    {t("editor.description")}
                  </label>
                  <textarea
                    id={descInputId}
                    rows={2}
                    className={clsx(css.textarea, css.descriptionTextarea)}
                    value={description}
                    placeholder={t("editor.descriptionPlaceholder")}
                    disabled={saving}
                    onChange={(event) => setDescription(event.target.value)}
                  />
                </div>
              </section>

              <section className={css.sectionCard}>
                <h3 className={css.sectionTitle}>{t("editor.engine")}</h3>
                <div className={css.engineGrid}>
                  <div className={css.field}>
                    <label htmlFor={harnessSelectId} className={css.label}>
                      {t("editor.harness")}
                    </label>
                    <SelectField
                      id={harnessSelectId}
                      value={harnessId}
                      disabled={saving}
                      invalid={harnessError !== null}
                      leadingIcon={<RoleHarnessIcon harnessId={harnessId} size={14} />}
                      options={[
                        ...(harnessUnavailable
                          ? [
                              {
                                value: harnessId,
                                label: t("editor.harnessUnavailable", { harness: harnessId }),
                                icon: <RoleHarnessIcon harnessId={harnessId} size={14} />,
                              },
                            ]
                          : []),
                        ...harnesses.map((group) => ({
                          value: group.id,
                          label: group.name,
                          icon: <RoleHarnessIcon harnessId={group.id} size={14} />,
                        })),
                      ]}
                      onChange={handleHarnessChange}
                    />
                    {harnessError !== null && (
                      <p role="alert" className={css.fieldError}>
                        {harnessError}
                      </p>
                    )}
                  </div>

                  <div className={css.field}>
                    <label htmlFor={modelSelectId} className={css.label}>
                      {t("editor.model")}
                    </label>
                    <SelectField
                      id={modelSelectId}
                      value={baseModelKey}
                      disabled={saving}
                      options={[
                        { value: "", label: t("editor.default") },
                        ...(modelUnavailable
                          ? [{ value: baseModelKey, label: fallbackModelLabel ?? baseModelKey }]
                          : []),
                        ...baseModels.map((candidate) => ({
                          value: candidate.id,
                          label: candidate.name,
                        })),
                      ]}
                      onChange={handleModelChange}
                    />
                  </div>

                  {showThinking && (
                    <div className={css.field}>
                      <label htmlFor={thinkingSelectId} className={css.label}>
                        {t("editor.thinking")}
                      </label>
                      <SelectField
                        id={thinkingSelectId}
                        value={thinkingOptionId}
                        disabled={saving}
                        options={[
                          { value: "", label: t("editor.default") },
                          ...(thinkingOptionId.length > 0 &&
                          !thinkingEfforts.some((effort) => effort.id === thinkingOptionId)
                            ? [
                                {
                                  value: thinkingOptionId,
                                  label: formatRoleThinkingEffortLabel(
                                    thinkingOptionId,
                                    undefined,
                                    t,
                                  ),
                                },
                              ]
                            : []),
                          ...thinkingEfforts.map((effort) => ({
                            value: effort.id,
                            label: formatRoleThinkingEffortLabel(effort.id, effort.name, t),
                          })),
                        ]}
                        onChange={setThinkingOptionId}
                      />
                    </div>
                  )}

                  <div className={css.field}>
                    <label htmlFor={speedSelectId} className={css.label}>
                      {t("editor.speed")}
                    </label>
                    <SelectField<RoleModelSpeed>
                      id={speedSelectId}
                      value={speed}
                      disabled={saving || speedLocked}
                      options={speedOptions.map((option) => ({
                        value: option,
                        label:
                          option === "standard"
                            ? t("editor.speedStandard")
                            : supportedSpeeds.includes(option)
                              ? roleModelSpeedLabel(option)
                              : t("editor.speedUnavailable", {
                                  speed: roleModelSpeedLabel(option),
                                }),
                      }))}
                      onChange={handleSpeedChange}
                    />
                    {speedHint !== undefined && <p className={css.hint}>{t(speedHint)}</p>}
                  </div>

                  <div className={css.field}>
                    <label htmlFor={permissionSelectId} className={css.label}>
                      {t("editor.permission")}
                    </label>
                    <SelectField
                      id={permissionSelectId}
                      value={permissionModeId}
                      disabled={
                        saving || (!Array.isArray(permissionModes) && permissionModeId === "")
                      }
                      invalid={permissionModeUnavailable}
                      options={[
                        { value: "", label: t("editor.permissionDefault") },
                        ...(permissionModeId.length > 0 &&
                        !(permissionModes ?? []).some(({ id }) => id === permissionModeId)
                          ? [
                              {
                                value: permissionModeId,
                                // Before the modes load, show the saved ID without a verdict.
                                label: permissionModeUnavailable
                                  ? t("editor.permissionUnavailable", { mode: permissionModeId })
                                  : permissionModeId,
                              },
                            ]
                          : []),
                        ...(permissionModes ?? []).map((mode) => {
                          const { label, description } = localizeHarnessPresentation(
                            mode,
                            document.documentElement.lang || "en",
                          );
                          return {
                            value: mode.id,
                            label,
                            ...(description !== undefined ? { description } : {}),
                          };
                        }),
                      ]}
                      onChange={setPermissionModeId}
                    />
                    <p className={css.hint}>{t(permissionHint)}</p>
                  </div>
                </div>
              </section>

              <section className={clsx(css.sectionCard, css.instructionsSection)}>
                <div className={css.labelRow}>
                  <div className={css.sectionHeading}>
                    <div className={css.titleWithPill}>
                      <label htmlFor={instructionsInputId} className={css.sectionTitle}>
                        {t("editor.instructions")}
                      </label>
                      <span className={css.markdownPill}>{t("card.markdownBadge")}</span>
                    </div>
                    <span className={css.hint}>{t("editor.instructionsHint")}</span>
                  </div>
                  <button
                    type="button"
                    className={css.expandToggle}
                    onClick={() => setExpandedInstructions(true)}
                  >
                    <ExpandIcon expanded={false} />
                    <span>{t("editor.expand")}</span>
                  </button>
                </div>
                <textarea
                  id={instructionsInputId}
                  rows={8}
                  className={clsx(css.textarea, css.instructionsTextarea)}
                  value={instructions}
                  placeholder={t("editor.instructionsPlaceholder")}
                  disabled={saving}
                  spellCheck={false}
                  onChange={(event) => setInstructions(event.target.value)}
                />
              </section>
            </div>
          </div>
        )}

        <footer className={css.footer}>
          {saveError !== null ? (
            <div role="alert" className={css.saveError}>
              <IconWarningOutlineRegular size={14} className={css.saveErrorIcon} />
              <span>{saveError}</span>
            </div>
          ) : isEdit || onSaveAndSubmit !== undefined ? (
            <div className={css.footerSubmitGroup}>
              {isEdit && !externallyDeleted && effectiveEditRole !== null && (
                <RolePromptPopover
                  kind="optimize"
                  open={optimizePopoverOpen}
                  onOpenChange={setOptimizePopoverOpen}
                  triggerLabel={t("prompt.copyOptimize")}
                  triggerClassName={css.submitShortcutButton}
                  triggerIconSize={12.5}
                  disabled={saving}
                  preferredSide="top"
                  preferredAlign="start"
                  guide={t("prompt.optimizeGuide")}
                  promptText={t("prompt.optimizeTemplate", {
                    name: effectiveEditRole.name,
                    slug: effectiveEditRole.slug,
                  })}
                  copyLabel={t("prompt.copyAction")}
                  copiedLabel={t("prompt.copied")}
                  closeLabel={t("editor.close")}
                  copyFailedLabel={t("prompt.copyFailed")}
                  onCopyError={(message) => setSaveError(message)}
                />
              )}
              {onSaveAndSubmit !== undefined && (
                <>
                  <button
                    type="button"
                    className={css.submitShortcutButton}
                    data-role-editor-submit-shortcut=""
                    disabled={saving || uploading}
                    onClick={() => void handleSubmit(true)}
                  >
                    <SubmitUpIcon size={12.5} />
                    <span>{t("editor.saveAndSubmit")}</span>
                  </button>
                  {!isEdit && (
                    <span className={css.submitPolishHint}>{t("editor.submitPolishHint")}</span>
                  )}
                </>
              )}
            </div>
          ) : (
            <span />
          )}
          <div className={css.footerActions}>
            <Button variant="outline" size="sm" disabled={saving} onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              className={css.saveButton}
              disabled={saving || uploading}
              onClick={() => void handleSubmit(false)}
            >
              {saving
                ? t("editor.saving")
                : externallyDeleted
                  ? t("editor.saveAsNew")
                  : isEdit
                    ? t("editor.save")
                    : t("editor.create")}
            </Button>
          </div>
        </footer>
      </div>
    </div>,
    portalContainer,
  );
}
