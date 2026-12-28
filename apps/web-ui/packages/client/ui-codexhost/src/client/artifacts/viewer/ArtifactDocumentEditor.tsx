/** WYSIWYG rich-text + Markdown source/split document editor with floating formatting pill and conflict banner. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert02Icon, Copy01Icon, GitCompareIcon } from "@hugeicons/core-free-icons";
import {
  Button,
  DiffBlock,
  MarkdownText,
  observeComposition,
  SlidingTabs,
  Tag,
  UiIcon,
  writeClipboard,
  type DiffBlockLabels,
  type DiffHunk,
  type MarkdownLabels,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import {
  ArtifactEditorFormatPill,
  EMPTY_FORMAT_STATE,
  type EditorFormatCommand,
  type EditorFormatState,
} from "./editor/ArtifactEditorFormatPill.tsx";
import { ArtifactRichEditor, type ArtifactRichEditorHandle } from "./editor/ArtifactRichEditor.tsx";
import css from "./editor/ArtifactRichEditor.module.css";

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

type EditLayout = "rich" | "source" | "split";

interface SourceEditResult {
  readonly nextValue: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
}

function wrapSourceSelection(
  value: string,
  start: number,
  end: number,
  marker: string,
): SourceEditResult {
  const before = value.slice(0, start);
  const selected = value.slice(start, end);
  const after = value.slice(end);
  const len = marker.length;

  if (before.endsWith(marker) && after.startsWith(marker)) {
    return {
      nextValue: `${before.slice(0, -len)}${selected}${after.slice(len)}`,
      selectionStart: start - len,
      selectionEnd: end - len,
    };
  }

  return {
    nextValue: `${before}${marker}${selected}${marker}${after}`,
    selectionStart: start + len,
    selectionEnd: end + len,
  };
}

function prefixSourceLines(
  value: string,
  start: number,
  end: number,
  mode: "heading1" | "heading2" | "heading3" | "bulletList" | "orderedList" | "blockquote",
): SourceEditResult {
  const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const lineEndRaw = value.indexOf("\n", end);
  const lineEnd = lineEndRaw === -1 ? value.length : lineEndRaw;
  const segment = value.slice(lineStart, lineEnd);
  const lines = segment.split("\n");

  const transformed = lines.map((line, idx) => {
    if (mode === "heading1" || mode === "heading2" || mode === "heading3") {
      const level = mode === "heading1" ? 1 : mode === "heading2" ? 2 : 3;
      const prefix = `${"#".repeat(level)} `;
      if (line.startsWith(prefix)) return line.slice(prefix.length);
      return `${prefix}${line.replace(/^#{1,6}\s+/u, "")}`;
    }
    if (mode === "bulletList") {
      return line.startsWith("- ") ? line.slice(2) : `- ${line}`;
    }
    if (mode === "orderedList") {
      return /^\d+\.\s+/u.test(line) ? line.replace(/^\d+\.\s+/u, "") : `${idx + 1}. ${line}`;
    }
    return line.startsWith("> ") ? line.slice(2) : `> ${line}`;
  });

  const replacement = transformed.join("\n");
  return {
    nextValue: `${value.slice(0, lineStart)}${replacement}${value.slice(lineEnd)}`,
    selectionStart: lineStart,
    selectionEnd: lineStart + replacement.length,
  };
}

function applySourceFormatCommand(
  value: string,
  start: number,
  end: number,
  command: EditorFormatCommand,
): SourceEditResult | null {
  switch (command) {
    case "undo":
    case "redo":
      return null;
    case "heading1":
    case "heading2":
    case "heading3":
    case "bulletList":
    case "orderedList":
    case "blockquote":
      return prefixSourceLines(value, start, end, command);
    case "bold":
      return wrapSourceSelection(value, start, end, "**");
    case "italic":
      return wrapSourceSelection(value, start, end, "*");
    case "strike":
      return wrapSourceSelection(value, start, end, "~~");
    case "inlineCode":
      return wrapSourceSelection(value, start, end, "`");
    case "codeBlock": {
      const before = value.slice(0, start);
      const selected = value.slice(start, end);
      const after = value.slice(end);
      const leading = before.length > 0 && !before.endsWith("\n") ? "\n" : "";
      const trailing = after.length > 0 && !after.startsWith("\n") ? "\n" : "";
      const snippet = `${leading}\`\`\`\n${selected}\n\`\`\`${trailing}`;
      const caretStart = before.length + leading.length + 4;
      return {
        nextValue: `${before}${snippet}${after}`,
        selectionStart: caretStart,
        selectionEnd: caretStart + selected.length,
      };
    }
    case "table": {
      const before = value.slice(0, start);
      const after = value.slice(end);
      const leading =
        before.length > 0 && !before.endsWith("\n\n")
          ? before.endsWith("\n")
            ? "\n"
            : "\n\n"
          : "";
      const trailing = after.length > 0 && !after.startsWith("\n") ? "\n\n" : "";
      const template = "|  |  |  |\n| --- | --- | --- |\n|  |  |  |";
      const snippet = `${leading}${template}${trailing}`;
      const caret = before.length + leading.length + 2;
      return {
        nextValue: `${before}${snippet}${after}`,
        selectionStart: caret,
        selectionEnd: caret,
      };
    }
    case "divider": {
      const before = value.slice(0, start);
      const after = value.slice(end);
      const leading =
        before.length > 0 && !before.endsWith("\n\n")
          ? before.endsWith("\n")
            ? "\n"
            : "\n\n"
          : "";
      const trailing = after.length > 0 && !after.startsWith("\n") ? "\n\n" : "\n";
      const snippet = `${leading}---${trailing}`;
      const caret = before.length + snippet.length;
      return {
        nextValue: `${before}${snippet}${after}`,
        selectionStart: caret,
        selectionEnd: caret,
      };
    }
  }
}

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
  const richEditorRef = useRef<ArtifactRichEditorHandle | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const [editLayout, setEditLayout] = useState<EditLayout>("rich");
  const [formatState, setFormatState] = useState<EditorFormatState>(EMPTY_FORMAT_STATE);
  const [showConflictDiff, setShowConflictDiff] = useState(false);

  const effectiveEditLayout: EditLayout =
    !canSplitEdit && editLayout === "split" ? "source" : editLayout;

  useEffect(() => {
    if (conflict === null) setShowConflictDiff(false);
  }, [conflict]);

  useEffect(() => {
    if (effectiveEditLayout === "rich") return;
    const el = textareaRef.current;
    if (el === null) return;
    const guard = observeComposition(el.ownerDocument);
    compositionRef.current = guard;
    return () => {
      guard.dispose();
      if (compositionRef.current === guard) compositionRef.current = null;
    };
  }, [effectiveEditLayout]);

  const editLayoutOptions = useMemo<readonly SlidingTabOption<EditLayout>[]>(() => {
    const base: SlidingTabOption<EditLayout>[] = [
      { value: "rich", label: t("editor.layout.rich") },
      { value: "source", label: t("editor.layout.source") },
    ];
    if (canSplitEdit) {
      base.push({ value: "split", label: t("editor.layout.split") });
    }
    return base;
  }, [canSplitEdit, t]);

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

  const handleSaveShortcut = useCallback(() => {
    if (isDirty && !saving) {
      onSave(conflict?.latestVersion);
    }
  }, [conflict?.latestVersion, isDirty, onSave, saving]);

  const handleFormatCommand = useCallback(
    (command: EditorFormatCommand) => {
      if (effectiveEditLayout === "rich") {
        richEditorRef.current?.executeCommand(command);
        return;
      }

      const textarea = textareaRef.current;
      if (textarea === null) return;
      const start = textarea.selectionStart ?? draft.length;
      const end = textarea.selectionEnd ?? start;
      const result = applySourceFormatCommand(draft, start, end, command);
      if (result === null) return;
      onDraftChange(result.nextValue);
      requestAnimationFrame(() => {
        const active = textareaRef.current;
        if (active === null) return;
        active.focus();
        active.setSelectionRange(result.selectionStart, result.selectionEnd);
      });
    },
    [draft, effectiveEditLayout, onDraftChange],
  );

  const isMac =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/iu.test(navigator.platform ?? "");
  const shortcutLabel = isMac ? "⌘S" : "Ctrl+S";

  return (
    <div className={css.stage}>
      <div className={css.editShell} data-artifact-edit-view="">
        <div className={css.topBar}>
          <div className={css.topMeta}>
            {isDirty ? (
              <Tag tone="warning">{t("editor.unsaved")}</Tag>
            ) : (
              <span>{t("editor.shortcutHint", { shortcut: shortcutLabel })}</span>
            )}
          </div>
          <div className={css.topActions}>
            <SlidingTabs
              variant="tray"
              size="sm"
              aria-label={t("mode.edit")}
              value={effectiveEditLayout}
              options={editLayoutOptions}
              onChange={setEditLayout}
            />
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

        <div className={css.canvasArea}>
          {effectiveEditLayout === "rich" ? (
            <ArtifactRichEditor
              ref={richEditorRef}
              value={draft}
              placeholder={t("editor.richPlaceholder")}
              ariaLabel={t("mode.edit")}
              onChange={onDraftChange}
              onFormatStateChange={setFormatState}
              onSaveShortcut={handleSaveShortcut}
            />
          ) : (
            <div className={css.editGrid}>
              <div className={css.sourcePane}>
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
                      handleSaveShortcut();
                    }
                  }}
                />
              </div>

              {effectiveEditLayout === "split" && (
                <div className={css.splitPreview}>
                  <div className={css.splitPreviewPaper} data-document-markdown="">
                    <MarkdownText text={draft} streaming={false} labels={markdownLabels} />
                  </div>
                </div>
              )}
            </div>
          )}

          <ArtifactEditorFormatPill
            mode={effectiveEditLayout === "rich" ? "rich" : "source"}
            formatState={effectiveEditLayout === "rich" ? formatState : EMPTY_FORMAT_STATE}
            disabled={saving}
            onCommand={handleFormatCommand}
            t={t}
          />
        </div>
      </div>
    </div>
  );
}
