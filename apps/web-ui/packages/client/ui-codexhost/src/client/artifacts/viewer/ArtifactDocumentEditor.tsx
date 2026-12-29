/** WYSIWYG rich-text + Markdown source/split document editor with floating formatting pill and conflict banner. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Alert02Icon,
  Copy01Icon,
  Download01Icon,
  GitCompareIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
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
import { artifactsStore, resolveDefaultAskTarget } from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactBlankAiBar, isBlankMarkdownDraft } from "./ArtifactBlankAiBar.tsx";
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
  readonly artifactId?: string | undefined;
  readonly hostId?: string | undefined;
  readonly originThreadId?: string | null | undefined;
  readonly title?: string | undefined;
  readonly projectPath?: string | null | undefined;
  readonly entryPath: string;
  readonly canSplitEdit: boolean;
  readonly draft: string;
  readonly isDirty: boolean;
  readonly saving: boolean;
  readonly conflict: ConflictState | null;
  readonly markdownLabels: MarkdownLabels;
  readonly diffLabels: DiffBlockLabels;
  readonly askAgentSlot?: ReactNode | undefined;
  readonly onDraftChange: (next: string) => void;
  readonly onSave: (overrideBaseVersion?: number) => void;
  readonly onCancelEdit: () => void;
  readonly onReloadLatest?: (() => void) | undefined;
  readonly onAskAgentMerge?:
    ((draftContent: string, latestContent: string | null) => void) | undefined;
  readonly onNotify: (message: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

const MERGE_SNIPPET_MAX_CHARS = 3000;

function truncateMergeSnippet(text: string): string {
  if (text.length <= MERGE_SNIPPET_MAX_CHARS) return text;
  return `${text.slice(0, MERGE_SNIPPET_MAX_CHARS)}\n...(truncated, total ${text.length} chars)`;
}

export function buildEditorConflictMergePrompt(params: {
  readonly artifactId?: string | undefined;
  readonly title?: string | undefined;
  readonly entryPath: string;
  readonly latestVersion: number;
  readonly draftContent: string;
  readonly latestContent: string | null;
}): string {
  const safeTitle = (params.title?.trim() || params.entryPath).replace(/[\r\n]+/gu, " ");
  const headerRef =
    params.artifactId !== undefined && params.artifactId.length > 0
      ? `[${safeTitle.replace(/\[/gu, "(").replace(/\]/gu, ")")}](codexhost://artifact/${params.artifactId}?v=${params.latestVersion})`
      : `「${safeTitle}」(v${params.latestVersion})`;
  const sections: string[] = [
    headerRef,
    `编辑冲突合并请求：产物「${safeTitle}」(${params.entryPath}) 在编辑期间已更新至 v${params.latestVersion}。`,
    "请保留双方有效改动，将下方「我的未保存草稿」与「最新正式版本」智能合并，并更新为新的产物版本。",
    "",
    "### 我的未保存草稿",
    "```markdown",
    truncateMergeSnippet(params.draftContent),
    "```",
  ];
  if (params.latestContent !== null) {
    sections.push(
      "",
      `### 当前最新版本 (v${params.latestVersion})`,
      "```markdown",
      truncateMergeSnippet(params.latestContent),
      "```",
    );
  }
  return sections.join("\n");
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
  artifactId,
  hostId,
  originThreadId: propOriginThreadId,
  title,
  projectPath,
  entryPath,
  canSplitEdit,
  draft,
  isDirty,
  saving,
  conflict,
  markdownLabels,
  diffLabels,
  askAgentSlot,
  onDraftChange,
  onSave,
  onCancelEdit,
  onReloadLatest,
  onAskAgentMerge,
  onNotify,
  t,
}: ArtifactDocumentEditorProps): ReactNode {
  const richEditorRef = useRef<ArtifactRichEditorHandle | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const [editLayout, setEditLayout] = useState<EditLayout>("rich");
  const [formatState, setFormatState] = useState<EditorFormatState>(EMPTY_FORMAT_STATE);
  const [showConflictDiff, setShowConflictDiff] = useState(false);
  const [dismissedConflict, setDismissedConflict] = useState<ConflictState | null>(null);
  const [mergingWithAgent, setMergingWithAgent] = useState(false);
  const [dismissedBlankAi, setDismissedBlankAi] = useState(false);

  const effectiveEditLayout: EditLayout =
    !canSplitEdit && editLayout === "split" ? "source" : editLayout;
  const activeConflict = conflict !== null && conflict !== dismissedConflict ? conflict : null;
  const showBlankAiBar =
    artifactId !== undefined &&
    artifactId.length > 0 &&
    !dismissedBlankAi &&
    activeConflict === null &&
    isBlankMarkdownDraft(draft);

  useEffect(() => {
    setDismissedBlankAi(false);
  }, [artifactId]);

  useEffect(() => {
    if (conflict === null) {
      setShowConflictDiff(false);
      setDismissedConflict(null);
    } else if (conflict !== dismissedConflict) {
      setShowConflictDiff(false);
    }
  }, [conflict, dismissedConflict]);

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
    if (activeConflict === null || activeConflict.latestContent === null) return [];
    return [{ path: entryPath, oldText: activeConflict.latestContent, newText: draft }];
  }, [activeConflict, draft, entryPath]);

  const handleCopyDraft = useCallback(async () => {
    try {
      await writeClipboard(draft);
      onNotify(t("toast.copiedDraft"), "success");
    } catch {
      onNotify(t("toast.exportFailed"));
    }
  }, [draft, onNotify, t]);

  const handleReloadLatest = useCallback(() => {
    if (activeConflict === null) return;
    setShowConflictDiff(false);
    if (onReloadLatest !== undefined) {
      onReloadLatest();
      return;
    }
    setDismissedConflict(activeConflict);
    if (activeConflict.latestContent !== null) {
      onDraftChange(activeConflict.latestContent);
    }
    if (artifactId !== undefined && artifactId.length > 0) {
      artifactsStore.notifyMutation(artifactId, hostId);
    }
    onNotify(
      t("conflict.reloadedLatestToast", { latest: activeConflict.latestVersion }),
      "success",
    );
  }, [activeConflict, artifactId, hostId, onDraftChange, onNotify, onReloadLatest, t]);

  const handleAskAgentMerge = useCallback(async () => {
    if (activeConflict === null || mergingWithAgent) return;
    if (onAskAgentMerge !== undefined) {
      onAskAgentMerge(draft, activeConflict.latestContent);
      return;
    }
    const inLibrary = artifactsStore.isLibraryActive();
    const resolvedArtifactId =
      artifactId !== undefined && artifactId.length > 0 ? artifactId : undefined;
    const cached =
      resolvedArtifactId !== undefined
        ? (artifactsStore.getCachedSummary(resolvedArtifactId, hostId) ??
          artifactsStore.findCachedSummary(resolvedArtifactId))
        : undefined;
    const summary = cached?.summary;
    const resolvedHostId = hostId ?? cached?.hostId;
    const originThreadId = propOriginThreadId?.trim() || summary?.originThreadId?.trim() || null;
    const resolvedProjectPath = projectPath?.trim() || summary?.projectPath?.trim() || null;
    const prompt = buildEditorConflictMergePrompt({
      artifactId: resolvedArtifactId,
      title: title ?? summary?.title,
      entryPath,
      latestVersion: activeConflict.latestVersion,
      draftContent: draft,
      latestContent: activeConflict.latestContent,
    });
    const target = resolveDefaultAskTarget({
      hasOriginThread: originThreadId !== null,
      hasCurrentThread: artifactsStore.hasCurrentThread(),
      inLibrary,
    });

    setMergingWithAgent(true);
    try {
      const outcome = await artifactsStore.dispatchAskAgent({
        target,
        prompt,
        originThreadId,
        hostId: resolvedHostId,
        projectPath: resolvedProjectPath,
      });
      if (outcome === "sent_current" || outcome === "sent_origin" || outcome === "started_new") {
        onNotify(t("conflict.askAgentMergeSent"), "success");
        return;
      }
      if (outcome === "inserted_draft" || artifactsStore.insertTextIntoActiveComposer(prompt)) {
        onNotify(t("viewer.askAgentSent"), "success");
        return;
      }
      try {
        await writeClipboard(prompt);
        onNotify(t("toast.copiedDraft"), "success");
      } catch {
        onNotify(t("error.saveFailed"));
      }
    } finally {
      setMergingWithAgent(false);
    }
  }, [
    activeConflict,
    artifactId,
    draft,
    entryPath,
    hostId,
    mergingWithAgent,
    onAskAgentMerge,
    onNotify,
    projectPath,
    propOriginThreadId,
    t,
    title,
  ]);

  const handleSaveShortcut = useCallback(() => {
    if (isDirty && !saving) {
      onSave();
    }
  }, [isDirty, onSave, saving]);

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

        {activeConflict !== null && (
          <div className={css.conflictBanner} role="alert" data-artifact-conflict-banner="">
            <div className={css.conflictHeader}>
              <UiIcon icon={Alert02Icon} size={15} />
              <span>{t("conflict.banner", { latest: activeConflict.latestVersion })}</span>
            </div>
            <p className={css.conflictDesc}>{t("conflict.description")}</p>
            <div className={css.conflictActions}>
              {activeConflict.latestContent !== null && (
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
              {(activeConflict.latestContent !== null || onReloadLatest !== undefined) && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={saving || mergingWithAgent}
                  icon={<UiIcon icon={Download01Icon} size={14} />}
                  onClick={handleReloadLatest}
                >
                  {t("action.reloadLatest")}
                </Button>
              )}
              <Button
                variant="tinted"
                size="sm"
                disabled={saving || mergingWithAgent}
                icon={<UiIcon icon={SparklesIcon} size={14} />}
                onClick={() => void handleAskAgentMerge()}
              >
                {t("action.askAgentMerge")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={saving || mergingWithAgent}
                onClick={() => onSave(activeConflict.latestVersion)}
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

        {showBlankAiBar && artifactId !== undefined && (
          <ArtifactBlankAiBar
            kind="document"
            artifactId={artifactId}
            title={title}
            entryPath={entryPath}
            projectPath={projectPath}
            onDismiss={() => setDismissedBlankAi(true)}
            onNotify={onNotify}
          />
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

          <div className={css.editorBottomDock} data-artifact-editor-bottom-dock="">
            <ArtifactEditorFormatPill
              mode={effectiveEditLayout === "rich" ? "rich" : "source"}
              formatState={effectiveEditLayout === "rich" ? formatState : EMPTY_FORMAT_STATE}
              disabled={saving}
              inline
              onCommand={handleFormatCommand}
              t={t}
            />
            {askAgentSlot !== undefined && askAgentSlot !== null && (
              <div className={css.editorAskSlot} data-artifact-editor-ask-slot="">
                {askAgentSlot}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
