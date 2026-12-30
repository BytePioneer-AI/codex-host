/** Template state, form application, draft capture and memory validation for the create-mode editor. */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { resolveCopiedDefaultMemberIndex, type GroupCreateSeed } from "./group-create-seed.ts";
import { DEFAULT_GROUP_MAX_AGENT_HOPS } from "@codexhost/shared-contracts";
import type { DraftMember } from "./group-editor-draft.ts";
import {
  defaultTemplateMemoryLimitBytes,
  memoryMaxBytesToKbInput,
  resolveTemplateMemoryLimit,
  templateMemberFromDraft,
  templateMemberToDraft,
  templateToCreateSeed,
  validateTemplateMemory,
  type GroupTemplate,
} from "./group-templates.ts";
import { GroupTemplateBar, type GroupTemplateBarDraft } from "./GroupTemplateBar.tsx";

export interface GroupTemplateDraftSetters {
  readonly setSelected: (members: DraftMember[]) => void;
  readonly setTitle: (updater: (prev: string) => string) => void;
  readonly setDefaultCwd: (cwd: string) => void;
  readonly setLeaderModeEnabled: (value: boolean) => void;
  readonly setLeaderDraftKey: (key: string | null) => void;
  readonly setLightweightModeEnabled: (value: boolean) => void;
  readonly setError: (error: string | null) => void;
  readonly setReviewedRemoteTargets: (value: string | null) => void;
  readonly markWorkspaceTouched: () => void;
  readonly nextDraftKey: () => string;
}

export interface GroupTemplateEditorOptions {
  readonly open: boolean;
  readonly createSeed: GroupCreateSeed | null | undefined;
  readonly modalResetKey: string;
  readonly selected: readonly DraftMember[];
  readonly title: string;
  readonly defaultCwd: string;
  readonly leaderKey: string | null;
  readonly lightweightModeEnabled: boolean;
  readonly submitting: boolean;
  readonly localOnlyDrafts: boolean;
  readonly setters: GroupTemplateDraftSetters;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function createSeedDrafts(
  seed: GroupCreateSeed | null | undefined,
  nextKey: () => string,
): DraftMember[] {
  return (
    seed?.members.map(
      (
        {
          roleSlug,
          roleSnapshot,
          displayName,
          harnessId,
          model,
          thinkingOptionId,
          permissionModeId,
        },
        copyIndex,
      ) => ({
        key: nextKey(),
        copyIndex,
        kind: roleSlug ? "role" : "harness",
        roleSlug,
        ...(roleSnapshot ? { roleSnapshot } : {}),
        roleAvatar: roleSnapshot?.avatar,
        roleAccent: roleSnapshot?.accentColor,
        harnessId,
        defaultName: displayName,
        displayName,
        ...(model ? { model } : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        ...(permissionModeId ? { permissionModeId } : {}),
        // A copy must not inherit a prior Session's permissions or worktree.
        permissionTouched: true,
        worktree: false,
      }),
    ) ?? []
  );
}

function memoryLimitLabel(bytes: number): string {
  return `${memoryMaxBytesToKbInput(bytes)} KB`;
}

export interface GroupTemplateEditorState {
  readonly effectiveSeed: GroupCreateSeed | null;
  readonly initialMemory: string;
  readonly memoryMaxKbDraft: string;
  readonly setMemoryMaxKbDraft: (value: string) => void;
  readonly memoryLimitError: string | null;
  readonly bar: ReactNode;
  readonly applyTemplate: (template: GroupTemplate) => void;
  readonly buildTemplateDraft: () => GroupTemplateBarDraft | null;
  readonly validateSubmitMemory: () => {
    readonly error?: string;
    readonly memoryMaxBytes?: number;
  };
}

export function useGroupTemplateEditor({
  open,
  createSeed,
  modalResetKey,
  selected,
  title,
  defaultCwd,
  leaderKey,
  lightweightModeEnabled,
  submitting,
  localOnlyDrafts,
  setters,
  t,
}: GroupTemplateEditorOptions): GroupTemplateEditorState {
  const [effectiveSeed, setEffectiveSeed] = useState<GroupCreateSeed | null>(null);
  const [initialMemory, setInitialMemory] = useState("");
  const [memoryMaxKbDraft, setMemoryMaxKbDraft] = useState("");
  const [initialMemoryMaxBytes, setInitialMemoryMaxBytes] = useState<number | undefined>(undefined);
  const [initialMemoryMaxKb, setInitialMemoryMaxKb] = useState("");
  const existingRoleUnresolved = selected.some(
    (item) => item.kind === "existing" && !item.roleSlug,
  );

  useEffect(() => {
    if (!open) return;
    setEffectiveSeed(createSeed ?? null);
    setInitialMemory(createSeed?.initialMemory ?? "");
    const kbInput = memoryMaxBytesToKbInput(createSeed?.memoryMaxBytes);
    setMemoryMaxKbDraft(kbInput);
    setInitialMemoryMaxBytes(createSeed?.memoryMaxBytes);
    setInitialMemoryMaxKb(kbInput);
    // Reset only when the modal opens or its target/seed changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, modalResetKey, createSeed]);

  const applyTemplate = useCallback(
    (template: GroupTemplate) => {
      const seed = templateToCreateSeed(template);
      const members = seed.members.map((member, copyIndex) =>
        templateMemberToDraft(member, setters.nextDraftKey(), copyIndex),
      );
      setters.setSelected(members);
      const nextLeaderKey = seed.leaderIndex >= 0 ? members[seed.leaderIndex]?.key : undefined;
      setters.setLeaderModeEnabled(nextLeaderKey !== undefined);
      setters.setLeaderDraftKey(nextLeaderKey ?? null);
      setters.setLightweightModeEnabled(
        nextLeaderKey !== undefined && seed.lightweightMode === true,
      );
      setEffectiveSeed(seed);
      setters.setTitle((prev) =>
        prev.trim().length > 0 ? prev : seed.title.trim() || template.name,
      );
      setters.setDefaultCwd(seed.defaultCwd);
      setters.markWorkspaceTouched();
      setInitialMemory(seed.initialMemory ?? "");
      const kbInput = memoryMaxBytesToKbInput(seed.memoryMaxBytes);
      setMemoryMaxKbDraft(kbInput);
      setInitialMemoryMaxBytes(seed.memoryMaxBytes);
      setInitialMemoryMaxKb(kbInput);
      setters.setError(null);
      setters.setReviewedRemoteTargets(null);
    },
    [setters],
  );

  const limitInput = resolveTemplateMemoryLimit(
    memoryMaxKbDraft,
    initialMemoryMaxBytes,
    initialMemoryMaxKb,
  );
  const limitBytes = limitInput.bytes ?? defaultTemplateMemoryLimitBytes();
  const memoryTooLarge =
    validateTemplateMemory(initialMemory, limitInput.bytes) === "tooLarge"
      ? t("template.memoryTooLarge", { limit: memoryLimitLabel(limitBytes) })
      : null;
  const memoryLimitError = !limitInput.valid ? t("template.memoryLimitInvalid") : memoryTooLarge;

  const buildTemplateDraft = (): GroupTemplateBarDraft | null => {
    if (selected.length === 0 || !localOnlyDrafts || existingRoleUnresolved) return null;
    const leaderIndex =
      leaderKey !== null ? selected.findIndex((item) => item.key === leaderKey) : -1;
    const defaultIndex = resolveCopiedDefaultMemberIndex(effectiveSeed, selected);
    const seed: GroupCreateSeed = {
      title: title.trim(),
      defaultCwd: defaultCwd.trim(),
      leaderIndex,
      lightweightMode: leaderIndex >= 0 && lightweightModeEnabled,
      ...(defaultIndex === undefined ? {} : { unmentionedMemberIndex: defaultIndex }),
      unmentionedPolicy: effectiveSeed?.unmentionedPolicy ?? "none",
      allowAgentMentions: effectiveSeed?.allowAgentMentions ?? true,
      maxAgentHops: effectiveSeed?.maxAgentHops ?? DEFAULT_GROUP_MAX_AGENT_HOPS,
      members: selected.map(templateMemberFromDraft),
    };
    return {
      seed,
      memory: initialMemory,
      ...(limitInput.valid && limitInput.bytes !== undefined
        ? { memoryMaxBytes: limitInput.bytes }
        : {}),
    };
  };

  const validateSubmitMemory = (): { error?: string; memoryMaxBytes?: number } => {
    if (!limitInput.valid) return { error: t("template.memoryLimitInvalid") };
    if (memoryTooLarge !== null) return { error: memoryTooLarge };
    return limitInput.bytes !== undefined ? { memoryMaxBytes: limitInput.bytes } : {};
  };

  const bar = (
    <GroupTemplateBar
      disabled={submitting}
      canSave={selected.length > 0 && localOnlyDrafts && !existingRoleUnresolved}
      blockedReason={
        selected.length === 0
          ? null
          : existingRoleUnresolved
            ? t("template.existingRoleUnresolved")
            : !localOnlyDrafts
              ? t("template.localOnly")
              : null
      }
      initialMemoryMaxBytes={initialMemoryMaxBytes}
      initialMemoryMaxKb={initialMemoryMaxKb}
      memory={initialMemory}
      memoryMaxKb={memoryMaxKbDraft}
      memoryMaxKbError={memoryLimitError}
      onMemoryChange={setInitialMemory}
      onMemoryMaxKbChange={setMemoryMaxKbDraft}
      buildDraft={buildTemplateDraft}
      onApply={applyTemplate}
      t={t}
    />
  );

  return {
    effectiveSeed,
    initialMemory,
    memoryMaxKbDraft,
    setMemoryMaxKbDraft,
    memoryLimitError,
    bar,
    applyTemplate,
    buildTemplateDraft,
    validateSubmitMemory,
  };
}
