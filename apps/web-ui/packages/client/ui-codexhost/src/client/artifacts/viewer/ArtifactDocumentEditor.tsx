/** Inline borderless Markdown editor with split preview, CJK IME guard, and conflict banner. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert02Icon, Copy01Icon, GitCompareIcon } from "@hugeicons/core-free-icons";
import {
  Button,
  DiffBlock,
  MarkdownText,
  observeComposition,
  SegmentedControl,
  Tag,
  UiIcon,
  writeClipboard,
  type DiffBlockLabels,
  type DiffHunk,
  type MarkdownLabels,
  type SegmentedControlOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactDocumentView.module.css";

export interface ConflictState {
  readonly latestVersion: number;
  readonly latestContent: string | null;
}

export interface ArtifactDocumentEditorProps {
  readonly entryPath: string;
  readonly canSplitEdit: boolean;
  readonly draft: string;
  readonly isDirty: boolean;
  readonly saving: boolean;
  readonly conflict: ConflictState | null;
  readonly markdownLabels: MarkdownLabels;
  readonly diffLabels: DiffBlockLabels;
  readonly onDraftChange: (next: string) => void;
  readonly onSave: (overrideBaseVersion?: number) => void;
  readonly onCancelEdit: () => void;
  readonly onNotify: (message: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

type EditLayout = "edit" | "split";

export function ArtifactDocumentEditor({
  entryPath,
  canSplitEdit,
  draft,
  isDirty,
  saving,
  conflict,
  markdownLabels,
  diffLabels,
  onDraftChange,
  onSave,
  onCancelEdit,
  onNotify,
  t,
}: ArtifactDocumentEditorProps): ReactNode {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const [editLayout, setEditLayout] = useState<EditLayout>("edit");
  const [showConflictDiff, setShowConflictDiff] = useState(false);

  const effectiveEditLayout: EditLayout = canSplitEdit ? editLayout : "edit";

  useEffect(() => {
    if (conflict === null) setShowConflictDiff(false);
  }, [conflict]);

  useEffect(() => {
    const el = textareaRef.current;
    if (el === null) return;
    const guard = observeComposition(el.ownerDocument);
    compositionRef.current = guard;
    return () => {
      guard.dispose();
      if (compositionRef.current === guard) compositionRef.current = null;
    };
  }, []);

  const editLayoutOptions = useMemo<readonly SegmentedControlOption<EditLayout>[]>(
    () => [
      { value: "edit", label: t("editor.layout.edit") },
      { value: "split", label: t("editor.layout.split") },
    ],
    [t],
  );

  const conflictDiffHunks = useMemo<DiffHunk[]>(() => {
    if (conflict === null || conflict.latestContent === null) return [];
    return [{ path: entryPath, oldText: conflict.latestContent, newText: draft }];
  }, [conflict, draft, entryPath]);

  const handleCopyDraft = useCallback(async () => {
    try {
      await writeClipboard(draft);
      onNotify(t("toast.copiedDraft"), "success");
    } catch {
      onNotify(t("toast.exportFailed"));
    }
  }, [draft, onNotify, t]);

  const isMac =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/iu.test(navigator.platform ?? "");
  const shortcutLabel = isMac ? "⌘S" : "Ctrl+S";

  return (
    <div className={css.stage}>
      <div className={css.editShell} data-artifact-edit-view="">
        <div className={css.editToolbar}>
          <div className={css.editMeta}>
            {isDirty ? (
              <Tag tone="warning">{t("editor.unsaved")}</Tag>
            ) : (
              <span>{t("editor.shortcutHint", { shortcut: shortcutLabel })}</span>
            )}
          </div>
          <div className={css.editActions}>
            {canSplitEdit && (
              <SegmentedControl
                id="artifact-edit-layout"
                label={t("mode.edit")}
                value={effectiveEditLayout}
                options={editLayoutOptions}
                onChange={setEditLayout}
              />
            )}
            <Button variant="ghost" size="sm" disabled={saving} onClick={onCancelEdit}>
              {t("action.cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={saving || !isDirty}
              onClick={() => onSave()}
            >
              {saving ? t("action.saving") : t("action.save")}
            </Button>
          </div>
        </div>

        {conflict !== null && (
          <div className={css.conflictBanner} role="alert" data-artifact-conflict-banner="">
            <div className={css.conflictHeader}>
              <UiIcon icon={Alert02Icon} size={15} />
              <span>{t("conflict.banner", { latest: conflict.latestVersion })}</span>
            </div>
            <p className={css.conflictDesc}>{t("conflict.description")}</p>
            <div className={css.conflictActions}>
              {conflict.latestContent !== null && (
                <Button
                  variant="outline"
                  size="sm"
                  icon={<UiIcon icon={GitCompareIcon} size={14} />}
                  onClick={() => setShowConflictDiff((prev) => !prev)}
                >
                  {t("action.compareLatest")}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                icon={<UiIcon icon={Copy01Icon} size={14} />}
                onClick={() => void handleCopyDraft()}
              >
                {t("action.copyDraft")}
              </Button>
              <Button
                variant="tinted"
                size="sm"
                disabled={saving}
                onClick={() => onSave(conflict.latestVersion)}
              >
                {t("action.saveOnLatest")}
              </Button>
            </div>
            {showConflictDiff && conflictDiffHunks.length > 0 && (
              <div className={css.conflictDiffWrap}>
                <DiffBlock diffs={conflictDiffHunks} labels={diffLabels} maxLines={200} />
              </div>
            )}
          </div>
        )}

        <div className={css.editGrid}>
          <div className={css.editorPane}>
            <textarea
              ref={textareaRef}
              className={css.textarea}
              value={draft}
              placeholder={t("editor.placeholder")}
              aria-label={t("mode.edit")}
              spellCheck={false}
              onChange={(event) => onDraftChange(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  compositionRef.current?.guards(event.nativeEvent) ||
                  event.nativeEvent.isComposing
                ) {
                  return;
                }
                if (
                  (event.metaKey || event.ctrlKey) &&
                  !event.altKey &&
                  event.key.toLowerCase() === "s"
                ) {
                  event.preventDefault();
                  if (isDirty && !saving) onSave(conflict?.latestVersion);
                }
              }}
            />
          </div>

          {effectiveEditLayout === "split" && (
            <div className={css.splitPreview}>
              <div className={css.paper} data-document-markdown="">
                <MarkdownText text={draft} streaming={false} labels={markdownLabels} />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
