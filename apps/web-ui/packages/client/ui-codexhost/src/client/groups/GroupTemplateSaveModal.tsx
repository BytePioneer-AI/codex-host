/** Save an existing Group Chat (its configuration + current shared memory) as a reusable template. */
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, Input, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import type { GroupRoom } from "@codexhost/shared-contracts";
import { canCopyGroupConfiguration } from "./derive.ts";
import {
  buildRoomCreateSeed,
  createTemplateDraftFromSeed,
  defaultTemplateMemoryLimitBytes,
  getGroupTemplatesSnapshot,
  memoryMaxBytesToKbInput,
  resolveTemplateMemoryLimit,
  saveGroupTemplate,
  subscribeGroupTemplates,
  validateTemplateMemory,
  type TemplateMemberConfigMap,
} from "./group-templates.ts";
import css from "./GroupTemplate.module.css";

export interface GroupTemplateSaveModalProps {
  readonly room: GroupRoom | undefined;
  readonly initialMemory: string;
  readonly memberConfig?: TemplateMemberConfigMap | undefined;
  readonly configFailed?: boolean | undefined;
  readonly onClose: () => void;
  readonly onSaved: (name: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupTemplateSaveModal({
  room,
  initialMemory,
  memberConfig,
  configFailed = false,
  onClose,
  onSaved,
  t,
}: GroupTemplateSaveModalProps): ReactNode {
  const [name, setName] = useState("");
  const [memory, setMemory] = useState("");
  const [maxKb, setMaxKb] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [initialMaxBytes, setInitialMaxBytes] = useState<number | undefined>(undefined);
  const [initialMaxKb, setInitialMaxKb] = useState("");
  const templates = useSyncExternalStore(
    subscribeGroupTemplates,
    getGroupTemplatesSnapshot,
    getGroupTemplatesSnapshot,
  );

  const roomId = room?.roomId;
  useEffect(() => {
    if (room === undefined) return;
    setName(room.title);
    setMemory(initialMemory);
    const kbInput = memoryMaxBytesToKbInput(room.memoryMaxBytes);
    setMaxKb(kbInput);
    setInitialMaxBytes(room.memoryMaxBytes);
    setInitialMaxKb(kbInput);
    setError(null);
  }, [roomId, initialMemory]); // eslint-disable-line react-hooks/exhaustive-deps -- reset when target room changes

  if (room === undefined) return null;

  const trimmedName = name.trim();
  const overwriteExisting =
    trimmedName.length > 0 && templates.some((template) => template.name.trim() === trimmedName);

  const save = (): void => {
    if (trimmedName.length === 0) {
      setError(t("template.nameRequired"));
      return;
    }
    if (!canCopyGroupConfiguration(room)) {
      setError(t("template.localOnly"));
      return;
    }
    if (room.members.filter((member) => member.status !== "removed").length === 0) {
      setError(t("template.membersRequired"));
      return;
    }
    const limit = resolveTemplateMemoryLimit(maxKb, initialMaxBytes, initialMaxKb);
    if (!limit.valid) {
      setError(t("template.memoryLimitInvalid"));
      return;
    }
    if (validateTemplateMemory(memory, limit.bytes) === "tooLarge") {
      const limitBytes = limit.bytes ?? defaultTemplateMemoryLimitBytes();
      setError(
        t("template.memoryTooLarge", {
          limit: `${memoryMaxBytesToKbInput(limitBytes)} KB`,
        }),
      );
      return;
    }
    const seed = buildRoomCreateSeed(room, { memberConfig });
    const result = saveGroupTemplate(
      createTemplateDraftFromSeed(trimmedName, seed, memory, limit.bytes),
    );
    if (!result.persisted) {
      setError(t("template.saveFailed"));
      return;
    }
    onSaved(trimmedName);
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={t("template.saveTitle")}
      closeLabel={t("close")}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button variant="primary" disabled={trimmedName.length === 0} onClick={save}>
            {overwriteExisting ? t("template.update") : t("template.save")}
          </Button>
        </>
      }
    >
      <div className={css.saveForm}>
        {configFailed && (
          <div className={css.fieldError} role="alert">
            {t("template.saveConfigReadFailed")}
          </div>
        )}
        <label className={css.field}>
          <span className={css.fieldLabel}>{t("template.nameLabel")}</span>
          <Input
            type="text"
            data-modal-autofocus
            value={name}
            invalid={error !== null && name.trim().length === 0}
            placeholder={t("template.namePlaceholder")}
            onChange={(event) => {
              setName(event.target.value);
              setError(null);
            }}
          />
        </label>
        {overwriteExisting && (
          <div className={css.fieldHint}>{t("template.overwriteHint", { name: trimmedName })}</div>
        )}
        <label className={css.field}>
          <span className={css.fieldLabel}>
            {t("template.initialMemoryLabel")}
            <span className={css.optionalTag}>{t("template.optional")}</span>
          </span>
          <textarea
            className={css.textarea}
            value={memory}
            placeholder={t("template.initialMemoryPlaceholder")}
            onChange={(event) => setMemory(event.target.value)}
          />
          <span className={css.fieldHint}>{t("template.saveFromRoomMemoryHint")}</span>
        </label>
        <label className={css.field}>
          <span className={css.fieldLabel}>
            {t("template.memoryLimitLabel")}
            <span className={css.optionalTag}>{t("template.optional")}</span>
          </span>
          <Input
            type="number"
            value={maxKb}
            placeholder={t("template.memoryLimitPlaceholder")}
            invalid={error !== null && maxKb.trim().length > 0}
            onChange={(event) => {
              setMaxKb(event.target.value);
              setError(null);
            }}
          />
        </label>
        {error !== null && (
          <div className={css.fieldError} role="alert">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
