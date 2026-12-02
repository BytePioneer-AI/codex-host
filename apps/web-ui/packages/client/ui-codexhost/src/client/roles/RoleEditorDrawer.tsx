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
  harnessIdSchema,
  harnessThinkingOptionIdSchema,
  roleAccentColorSchema,
  roleModelToSelectionKey,
  selectionKeyToRoleModel,
  type AgentRole,
  type RoleAccentColor,
  type RoleAvatar as RoleAvatarRef,
  type SaveAgentRoleInput,
} from "@codexhost/shared-contracts";
import type { ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import {
  Button,
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconPlusOutlineRegular,
  IconWarningOutlineRegular,
  ROLE_ACCENT_SWATCHES,
  RoleAvatar,
  RoleBadgeGlyph,
  StateDot,
  useModalLayer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { RoleBadgeCard } from "./RoleBadgeCard.tsx";
import { RoleHarnessIcon } from "./RoleHarnessIcon.tsx";
import { deriveRoleSlugPreview, RoleAvatarUploadError, uploadRoleAvatar } from "./api.ts";
import css from "./RoleEditorDrawer.module.css";

const ACCENT_COLORS: readonly RoleAccentColor[] = roleAccentColorSchema.options;

export type RoleEditorTarget =
  | { readonly mode: "create"; readonly seed?: Partial<SaveAgentRoleInput> }
  | { readonly mode: "edit"; readonly role: AgentRole };

export interface RoleEditorDrawerProps {
  readonly target: RoleEditorTarget | null;
  readonly harnesses: readonly ModelProviderGroup[];
  readonly defaultHarnessId: string;
  readonly onSave: (input: SaveAgentRoleInput) => Promise<AgentRole>;
  readonly onClose: () => void;
  readonly t: TranslateNS<"codexhostRoles">;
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

function randomSlugSuffix(): string {
  return Math.random().toString(36).slice(2, 10);
}

export function RoleEditorDrawer({
  target,
  harnesses,
  defaultHarnessId,
  onSave,
  onClose,
  t,
}: RoleEditorDrawerProps): ReactNode {
  const open = target !== null;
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
  const instructionsInputId = useId();

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [harnessId, setHarnessId] = useState(defaultHarnessId);
  const [model, setModel] = useState("");
  const [thinkingOptionId, setThinkingOptionId] = useState("");
  const [avatar, setAvatar] = useState<RoleAvatarRef>(defaultAvatar());
  const [customAvatar, setCustomAvatar] = useState<RoleAvatarRef | null>(null);
  const [accentColor, setAccentColor] = useState<RoleAccentColor>("stone");
  const [instructions, setInstructions] = useState("");
  const [fallbackSuffix, setFallbackSuffix] = useState(randomSlugSuffix);
  const [expandedInstructions, setExpandedInstructions] = useState(false);

  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [harnessError, setHarnessError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    editSessionRef.current += 1;
    if (target === null) return;
    setExpandedInstructions(false);
    setUploading(false);
    setUploadError(null);
    setNameError(null);
    setHarnessError(null);
    setSaving(false);
    setSaveError(null);
    setFallbackSuffix(randomSlugSuffix());
    if (target.mode === "edit") {
      const { role } = target;
      setName(role.name);
      setDescription(role.description);
      setHarnessId(role.harnessId);
      setModel(toEditorModelKey(role.model));
      setThinkingOptionId(role.thinkingOptionId ?? "");
      setAvatar(role.avatar);
      setCustomAvatar(role.avatar.startsWith("custom:") ? role.avatar : null);
      setAccentColor(role.accentColor);
      setInstructions(role.instructions);
      return;
    }
    const seed = target.seed;
    const seededAvatar = seed?.avatar ?? defaultAvatar();
    setName(seed?.name ?? "");
    setDescription(seed?.description ?? "");
    setHarnessId(seed?.harnessId ?? defaultHarnessIdRef.current);
    setModel(toEditorModelKey(seed?.model));
    setThinkingOptionId(seed?.thinkingOptionId ?? "");
    setAvatar(seededAvatar);
    setCustomAvatar(seededAvatar.startsWith("custom:") ? seededAvatar : null);
    setAccentColor(seed?.accentColor ?? "stone");
    setInstructions(seed?.instructions ?? "");
  }, [target]);

  const handleRequestClose = () => {
    if (saving) return;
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
  const availableModels = selectedHarness?.models ?? [];
  const selectedModel = useMemo(
    () =>
      model.length > 0
        ? availableModels.find((candidate) => candidate.id === model)
        : availableModels[0],
    [availableModels, model],
  );
  const modelUnavailable =
    model.length > 0 && !availableModels.some((candidate) => candidate.id === model);
  const thinkingEfforts = useMemo(() => {
    const direct = selectedModel?.reasoning?.efforts ?? [];
    if (direct.length > 0) return direct;
    if (model.length === 0) {
      return (
        availableModels.find((candidate) => (candidate.reasoning?.efforts.length ?? 0) > 0)
          ?.reasoning?.efforts ?? []
      );
    }
    return [];
  }, [availableModels, model, selectedModel]);
  const showThinking = thinkingEfforts.length > 0 || thinkingOptionId.length > 0;

  if (!open || target === null) return null;

  const isEdit = target.mode === "edit";
  const displaySlug = isEdit ? target.role.slug : deriveRoleSlugPreview(name, fallbackSuffix);
  const harnessDisplayName = selectedHarness?.name ?? harnessId;
  const fallbackModelLabel =
    model.length > 0
      ? (() => {
          try {
            return selectionKeyToRoleModel(model);
          } catch {
            return model;
          }
        })()
      : undefined;
  const modelDisplayName =
    model.length > 0
      ? (availableModels.find((candidate) => candidate.id === model)?.name ?? fallbackModelLabel)
      : undefined;
  const stageAccent = ROLE_ACCENT_SWATCHES[accentColor];

  const handleHarnessChange = (nextHarnessId: string) => {
    setHarnessId(nextHarnessId);
    setHarnessError(null);
    setModel("");
    setThinkingOptionId("");
  };

  const handleModelChange = (nextModelId: string) => {
    setModel(nextModelId);
    if (nextModelId.length === 0) {
      if (thinkingOptionId.length > 0) setThinkingOptionId("");
      return;
    }
    const nextModel = availableModels.find((candidate) => candidate.id === nextModelId);
    if (
      thinkingOptionId.length > 0 &&
      nextModel !== undefined &&
      !(nextModel.reasoning?.efforts.some((effort) => effort.id === thinkingOptionId) ?? false)
    ) {
      setThinkingOptionId("");
    }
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

  const handleSubmit = async () => {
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
      const payload: SaveAgentRoleInput = {
        ...(isEdit ? { slug: target.role.slug } : {}),
        name: trimmedName,
        description: description.trim(),
        harnessId: parsedHarness.data,
        ...(trimmedModel.length > 0 ? { model: selectionKeyToRoleModel(trimmedModel) } : {}),
        ...(parsedThinking !== undefined ? { thinkingOptionId: parsedThinking } : {}),
        avatar,
        accentColor,
        instructions,
      };
      await onSave(payload);
      onClose();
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
                      slug: displaySlug,
                      name,
                      description,
                      avatar,
                      accentColor,
                      harnessId,
                      harnessLabel: harnessDisplayName || t("editor.harness"),
                      modelLabel: modelDisplayName,
                      instructions,
                    }}
                  />
                </div>
                <span className={css.stageHint}>{t("card.interactiveHint")}</span>
              </div>

              <section className={css.pickerBlock}>
                <div className={css.pickerHeader}>
                  <span className={css.pickerLabel}>{t("editor.portrait")}</span>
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
                  <div className={css.labelRow}>
                    <label htmlFor={nameInputId} className={css.label}>
                      {t("editor.name")}
                    </label>
                    <span className={css.slugBadge} title={t("editor.slug")}>
                      {t("editor.slug")}: <code>@{displaySlug}</code>
                    </span>
                  </div>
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
                    <div
                      className={clsx(
                        css.selectWrap,
                        css.selectWithIcon,
                        harnessError !== null && css.selectWrapError,
                      )}
                    >
                      <span className={css.selectLeadingIcon} aria-hidden="true">
                        <RoleHarnessIcon harnessId={harnessId} size={14} />
                      </span>
                      <select
                        id={harnessSelectId}
                        className={css.select}
                        value={harnessId}
                        disabled={saving}
                        onChange={(event) => handleHarnessChange(event.target.value)}
                      >
                        {harnessUnavailable && (
                          <option value={harnessId}>
                            {t("editor.harnessUnavailable", { harness: harnessId })}
                          </option>
                        )}
                        {harnesses.map((group) => (
                          <option key={group.id} value={group.id}>
                            {group.name}
                          </option>
                        ))}
                      </select>
                      <span className={css.selectChevron} aria-hidden="true">
                        <IconChevronDownOutlineRegular size={13} />
                      </span>
                    </div>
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
                    <div className={css.selectWrap}>
                      <select
                        id={modelSelectId}
                        className={css.select}
                        value={model}
                        disabled={saving}
                        onChange={(event) => handleModelChange(event.target.value)}
                      >
                        <option value="">{t("editor.default")}</option>
                        {modelUnavailable && (
                          <option value={model}>{fallbackModelLabel ?? model}</option>
                        )}
                        {availableModels.map((candidate) => (
                          <option key={candidate.id} value={candidate.id}>
                            {candidate.name}
                          </option>
                        ))}
                      </select>
                      <span className={css.selectChevron} aria-hidden="true">
                        <IconChevronDownOutlineRegular size={13} />
                      </span>
                    </div>
                  </div>

                  {showThinking && (
                    <div className={css.field}>
                      <label htmlFor={thinkingSelectId} className={css.label}>
                        {t("editor.thinking")}
                      </label>
                      <div className={css.selectWrap}>
                        <select
                          id={thinkingSelectId}
                          className={css.select}
                          value={thinkingOptionId}
                          disabled={saving}
                          onChange={(event) => setThinkingOptionId(event.target.value)}
                        >
                          <option value="">{t("editor.default")}</option>
                          {thinkingOptionId.length > 0 &&
                            !thinkingEfforts.some((effort) => effort.id === thinkingOptionId) && (
                              <option value={thinkingOptionId}>{thinkingOptionId}</option>
                            )}
                          {thinkingEfforts.map((effort) => (
                            <option key={effort.id} value={effort.id}>
                              {effort.name}
                            </option>
                          ))}
                        </select>
                        <span className={css.selectChevron} aria-hidden="true">
                          <IconChevronDownOutlineRegular size={13} />
                        </span>
                      </div>
                    </div>
                  )}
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
              onClick={() => void handleSubmit()}
            >
              {saving ? t("editor.saving") : isEdit ? t("editor.save") : t("editor.create")}
            </Button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
