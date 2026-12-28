/** Manage saved Group Chat templates: list, apply, rename/edit memory, delete. */
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { groupUtf8ByteLength } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, Input, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  createTemplateDraftFromSeed,
  defaultTemplateMemoryLimitBytes,
  getGroupTemplatesSnapshot,
  memoryMaxBytesToKbInput,
  removeGroupTemplate,
  resolveTemplateMemoryLimit,
  saveGroupTemplate,
  subscribeGroupTemplates,
  templateToCreateSeed,
  validateTemplateMemory,
  type GroupTemplate,
} from "./group-templates.ts";
import css from "./GroupTemplate.module.css";

export interface GroupTemplateManagerModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onApply: (template: GroupTemplate) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

function templateSummary(template: GroupTemplate, t: TranslateNS<"codexhostGroups">): string {
  const { members, leaderIndex } = template.seed;
  const leader =
    leaderIndex >= 0 && members[leaderIndex]
      ? members[leaderIndex]!.displayName
      : t("template.noLeader");
  return t("template.memberSummary", {
    count: String(members.length),
    leader,
  });
}

function templateMemoryMeta(template: GroupTemplate, t: TranslateNS<"codexhostGroups">): string {
  const bytes = groupUtf8ByteLength(template.memory);
  const limit = template.memoryMaxBytes;
  if (limit === undefined) return t("template.memorySize", { bytes: String(bytes) });
  return t("template.memorySizeWithLimit", {
    bytes: String(bytes),
    limit: String(Math.round((limit / 1024) * 10) / 10),
  });
}

export function GroupTemplateManagerModal({
  open,
  onClose,
  onApply,
  t,
}: GroupTemplateManagerModalProps): ReactNode {
  const templates = useSyncExternalStore(
    subscribeGroupTemplates,
    getGroupTemplatesSnapshot,
    getGroupTemplatesSnapshot,
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editMemory, setEditMemory] = useState("");
  const [editMaxKb, setEditMaxKb] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [editInitialBytes, setEditInitialBytes] = useState<number | undefined>(undefined);
  const [editInitialKb, setEditInitialKb] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const startEdit = (template: GroupTemplate): void => {
    setEditingId(template.id);
    setEditName(template.name);
    setEditMemory(template.memory);
    const kbInput = memoryMaxBytesToKbInput(template.memoryMaxBytes);
    setEditMaxKb(kbInput);
    setEditInitialBytes(template.memoryMaxBytes);
    setEditInitialKb(kbInput);
    setEditError(null);
    setConfirmDeleteId(null);
  };

  const cancelEdit = (): void => {
    setEditingId(null);
    setEditError(null);
  };

  const saveEdit = (template: GroupTemplate): void => {
    const name = editName.trim();
    if (name.length === 0) {
      setEditError(t("template.nameRequired"));
      return;
    }
    if (templates.some((item) => item.id !== template.id && item.name.trim() === name)) {
      setEditError(t("template.nameExists"));
      return;
    }
    const limit = resolveTemplateMemoryLimit(editMaxKb, editInitialBytes, editInitialKb);
    if (!limit.valid) {
      setEditError(t("template.memoryLimitInvalid"));
      return;
    }
    if (validateTemplateMemory(editMemory, limit.bytes) === "tooLarge") {
      const limitBytes = limit.bytes ?? defaultTemplateMemoryLimitBytes();
      setEditError(
        t("template.memoryTooLarge", {
          limit: `${memoryMaxBytesToKbInput(limitBytes)} KB`,
        }),
      );
      return;
    }
    const input = createTemplateDraftFromSeed(
      name,
      templateToCreateSeed(template),
      editMemory,
      limit.bytes,
    );
    const result = saveGroupTemplate({ ...input, id: template.id });
    if (!result.persisted) {
      setEditError(t("template.saveFailed"));
      return;
    }
    setEditingId(null);
    setEditError(null);
    setActionError(null);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("template.manageTitle")}
      closeLabel={t("close")}
      footer={
        <Button variant="outline" onClick={onClose}>
          {t("close")}
        </Button>
      }
    >
      <div className={css.managerBody}>
        {actionError !== null && (
          <div className={css.fieldError} role="alert">
            {actionError}
          </div>
        )}
        {templates.length === 0 ? (
          <div className={css.emptyState}>{t("template.empty")}</div>
        ) : (
          templates.map((template) => {
            const editing = editingId === template.id;
            const confirmingDelete = confirmDeleteId === template.id;
            return (
              <div key={template.id} className={css.templateCard}>
                {editing ? (
                  <div className={css.editForm}>
                    <label className={css.field}>
                      <span className={css.fieldLabel}>{t("template.nameLabel")}</span>
                      <Input
                        type="text"
                        value={editName}
                        invalid={editError !== null && editName.trim().length === 0}
                        onChange={(event) => {
                          setEditName(event.target.value);
                          setEditError(null);
                        }}
                      />
                    </label>
                    <label className={css.field}>
                      <span className={css.fieldLabel}>{t("template.initialMemoryLabel")}</span>
                      <textarea
                        className={css.textarea}
                        value={editMemory}
                        placeholder={t("template.initialMemoryPlaceholder")}
                        onChange={(event) => setEditMemory(event.target.value)}
                      />
                    </label>
                    <label className={css.field}>
                      <span className={css.fieldLabel}>
                        {t("template.memoryLimitLabel")}
                        <span className={css.optionalTag}>{t("template.optional")}</span>
                      </span>
                      <Input
                        type="number"
                        value={editMaxKb}
                        placeholder={t("template.memoryLimitPlaceholder")}
                        invalid={editError !== null && editMaxKb.trim().length > 0}
                        onChange={(event) => {
                          setEditMaxKb(event.target.value);
                          setEditError(null);
                        }}
                      />
                    </label>
                    <div className={css.editHint}>{t("template.editMembersHint")}</div>
                    {editError !== null && (
                      <div className={css.fieldError} role="alert">
                        {editError}
                      </div>
                    )}
                    <div className={css.cardActions}>
                      <Button variant="primary" size="sm" onClick={() => saveEdit(template)}>
                        {t("template.saveChanges")}
                      </Button>
                      <Button variant="outline" size="sm" onClick={cancelEdit}>
                        {t("cancel")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className={css.templateHead}>
                      <div className={css.templateInfo}>
                        <span className={css.templateName}>{template.name}</span>
                        <span className={css.templateMeta}>
                          {templateSummary(template, t)} · {templateMemoryMeta(template, t)}
                        </span>
                      </div>
                      <div className={css.cardActions}>
                        <Button
                          variant="tinted"
                          size="sm"
                          onClick={() => {
                            onApply(template);
                            onClose();
                          }}
                        >
                          {t("template.apply")}
                        </Button>
                        <Button variant="outline" size="sm" onClick={() => startEdit(template)}>
                          {t("template.edit")}
                        </Button>
                        {confirmingDelete ? (
                          <>
                            <Button
                              variant="primary"
                              size="sm"
                              onClick={() => {
                                const result = removeGroupTemplate(template.id);
                                setConfirmDeleteId(null);
                                setActionError(result.persisted ? null : t("template.saveFailed"));
                              }}
                            >
                              {t("template.confirmDelete")}
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              {t("cancel")}
                            </Button>
                          </>
                        ) : (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setConfirmDeleteId(template.id);
                              setEditingId(null);
                            }}
                          >
                            {t("template.delete")}
                          </Button>
                        )}
                      </div>
                    </div>
                    {template.memory.trim().length > 0 && (
                      <div className={css.templatePreview}>{template.memory}</div>
                    )}
                  </>
                )}
              </div>
            );
          })
        )}
      </div>
    </Modal>
  );
}
