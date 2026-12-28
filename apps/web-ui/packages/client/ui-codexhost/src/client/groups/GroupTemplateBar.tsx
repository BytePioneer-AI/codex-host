/** Create-mode template toolbar: apply a saved template, save current form as template, and initial memory fields. */
import { useState, useSyncExternalStore, type ReactNode } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, Input, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import { SelectField } from "../SelectField.tsx";
import type { GroupCreateSeed } from "./group-create-seed.ts";
import {
  createTemplateDraftFromSeed,
  defaultTemplateMemoryLimitBytes,
  getGroupTemplatesSnapshot,
  memoryMaxBytesToKbInput,
  resolveTemplateMemoryLimit,
  saveGroupTemplate,
  subscribeGroupTemplates,
  validateTemplateMemory,
  type GroupTemplate,
} from "./group-templates.ts";
import { GroupTemplateManagerModal } from "./GroupTemplateManagerModal.tsx";
import css from "./GroupTemplate.module.css";

export interface GroupTemplateBarDraft {
  readonly seed: GroupCreateSeed;
  readonly memory: string;
  readonly memoryMaxBytes?: number | undefined;
}

export interface GroupTemplateBarProps {
  readonly disabled: boolean;
  readonly canSave: boolean;
  readonly blockedReason?: string | null;
  readonly memory: string;
  readonly memoryMaxKb: string;
  readonly memoryMaxKbError: string | null;
  readonly initialMemoryMaxBytes?: number | undefined;
  readonly initialMemoryMaxKb?: string | undefined;
  readonly onMemoryChange: (value: string) => void;
  readonly onMemoryMaxKbChange: (value: string) => void;
  readonly buildDraft: () => GroupTemplateBarDraft | null;
  readonly onApply: (template: GroupTemplate) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupTemplateBar({
  disabled,
  canSave,
  blockedReason = null,
  memory,
  memoryMaxKb,
  memoryMaxKbError,
  initialMemoryMaxBytes,
  initialMemoryMaxKb = "",
  onMemoryChange,
  onMemoryMaxKbChange,
  buildDraft,
  onApply,
  t,
}: GroupTemplateBarProps): ReactNode {
  const templates = useSyncExternalStore(
    subscribeGroupTemplates,
    getGroupTemplatesSnapshot,
    getGroupTemplatesSnapshot,
  );
  const [managerOpen, setManagerOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedName, setSavedName] = useState<string | null>(null);

  const trimmedSaveName = saveName.trim();
  const overwriteExisting =
    trimmedSaveName.length > 0 &&
    templates.some((template) => template.name.trim() === trimmedSaveName);

  const openSave = (): void => {
    setSaveName("");
    setSaveError(null);
    setSavedName(null);
    setSaveOpen(true);
  };

  const confirmSave = (): void => {
    if (trimmedSaveName.length === 0) {
      setSaveError(t("template.nameRequired"));
      return;
    }
    const limit = resolveTemplateMemoryLimit(
      memoryMaxKb,
      initialMemoryMaxBytes,
      initialMemoryMaxKb,
    );
    if (!limit.valid) {
      setSaveError(t("template.memoryLimitInvalid"));
      return;
    }
    const draft = buildDraft();
    if (draft === null) {
      setSaveError(blockedReason !== null ? blockedReason : t("template.membersRequired"));
      return;
    }
    if (validateTemplateMemory(draft.memory, limit.bytes) === "tooLarge") {
      const limitBytes = limit.bytes ?? defaultTemplateMemoryLimitBytes();
      setSaveError(
        t("template.memoryTooLarge", {
          limit: `${memoryMaxBytesToKbInput(limitBytes)} KB`,
        }),
      );
      return;
    }
    const result = saveGroupTemplate(
      createTemplateDraftFromSeed(
        trimmedSaveName,
        draft.seed,
        draft.memory,
        limit.bytes ?? draft.memoryMaxBytes,
      ),
    );
    if (!result.persisted) {
      setSaveError(t("template.saveFailed"));
      return;
    }
    setSavedName(trimmedSaveName);
    setSaveOpen(false);
    setSaveError(null);
  };

  return (
    <>
      <div className={css.bar} data-group-template-bar="">
        <div className={css.toolbar}>
          <SelectField
            className={css.templateSelect}
            size="sm"
            value=""
            disabled={disabled || templates.length === 0}
            ariaLabel={t("template.applyLabel")}
            placeholder={
              templates.length === 0 ? t("template.empty") : t("template.applyPlaceholder")
            }
            options={[
              {
                value: "",
                label:
                  templates.length === 0 ? t("template.empty") : t("template.applyPlaceholder"),
              },
              ...templates.map((template) => ({
                value: template.id,
                label: template.name,
              })),
            ]}
            onChange={(id) => {
              if (id.length === 0) return;
              const template = templates.find((item) => item.id === id);
              if (!template) return;
              onApply(template);
              setSavedName(null);
            }}
          />
          <span className={css.toolbarSpacer} />
          {blockedReason !== null && (
            <span className={css.savedHint} role="status">
              {blockedReason}
            </span>
          )}
          {savedName !== null && blockedReason === null && (
            <span className={css.savedHint} role="status">
              {t("template.savedNamed", { name: savedName })}
            </span>
          )}
          <Button variant="outline" size="sm" disabled={disabled || !canSave} onClick={openSave}>
            {t("template.saveCurrent")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => {
              setManagerOpen(true);
              setSavedName(null);
            }}
          >
            {t("template.manage")}
          </Button>
        </div>

        <div className={css.fields}>
          <label className={css.field}>
            <span className={css.fieldLabel}>
              {t("template.initialMemoryLabel")}
              <span className={css.optionalTag}>{t("template.optional")}</span>
            </span>
            <textarea
              className={css.textarea}
              value={memory}
              disabled={disabled}
              placeholder={t("template.initialMemoryPlaceholder")}
              onChange={(event) => onMemoryChange(event.target.value)}
            />
          </label>
          <label className={`${css.field} ${css.limitRow}`}>
            <span className={css.fieldLabel}>
              {t("template.memoryLimitLabel")}
              <span className={css.optionalTag}>{t("template.optional")}</span>
            </span>
            <Input
              type="number"
              value={memoryMaxKb}
              disabled={disabled}
              placeholder={t("template.memoryLimitPlaceholder")}
              invalid={memoryMaxKbError !== null}
              onChange={(event) => onMemoryMaxKbChange(event.target.value)}
            />
            {memoryMaxKbError !== null && (
              <span className={css.fieldError} role="alert">
                {memoryMaxKbError}
              </span>
            )}
          </label>
        </div>
      </div>

      <Modal
        open={saveOpen}
        onClose={() => {
          if (!disabled) setSaveOpen(false);
        }}
        title={t("template.saveTitle")}
        closeLabel={t("close")}
        footer={
          <>
            <Button variant="outline" disabled={disabled} onClick={() => setSaveOpen(false)}>
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={disabled || trimmedSaveName.length === 0}
              onClick={confirmSave}
            >
              {overwriteExisting ? t("template.update") : t("template.save")}
            </Button>
          </>
        }
      >
        <div className={css.saveForm}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t("template.nameLabel")}</span>
            <Input
              type="text"
              data-modal-autofocus
              value={saveName}
              invalid={saveError !== null}
              placeholder={t("template.namePlaceholder")}
              disabled={disabled}
              onChange={(event) => {
                setSaveName(event.target.value);
                setSaveError(null);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter" && trimmedSaveName.length > 0) {
                  event.preventDefault();
                  confirmSave();
                }
              }}
            />
          </label>
          {overwriteExisting && (
            <div className={css.fieldHint}>
              {t("template.overwriteHint", { name: trimmedSaveName })}
            </div>
          )}
          {saveError !== null && (
            <div className={css.fieldError} role="alert">
              {saveError}
            </div>
          )}
        </div>
      </Modal>

      <GroupTemplateManagerModal
        open={managerOpen}
        onClose={() => setManagerOpen(false)}
        onApply={onApply}
        t={t}
      />
    </>
  );
}
