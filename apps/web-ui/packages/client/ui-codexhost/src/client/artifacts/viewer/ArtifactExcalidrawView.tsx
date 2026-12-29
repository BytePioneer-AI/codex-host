/** Lazily loaded official Excalidraw whiteboard viewer with versioned save, Agent hot-refresh, and SVG/PNG export. */
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  Cancel01Icon,
  CodeIcon,
  Download01Icon,
  EyeIcon,
  FloppyDiskIcon,
  Image01Icon,
  PencilEdit02Icon,
} from "@hugeicons/core-free-icons";
import {
  Button,
  CodeBlock,
  SlidingTabs,
  StateDot,
  Tooltip,
  UiIcon,
  saveExportedBlob,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactViewerMode } from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactBlankAiBar, isBlankExcalidrawContent } from "./ArtifactBlankAiBar.tsx";
import { readIsDarkTheme, subscribeIsDarkTheme } from "./diagram-utils.ts";
import type { ExcalidrawCanvasHandle } from "./ExcalidrawCanvas.tsx";
import css from "./ArtifactExcalidrawView.module.css";

const LazyExcalidrawCanvas = lazy(() => import("./ExcalidrawCanvas.tsx"));

export interface ArtifactExcalidrawViewProps {
  readonly artifactId: string;
  readonly title?: string | undefined;
  readonly projectPath?: string | null | undefined;
  readonly version: number;
  readonly entryPath: string;
  readonly content: string;
  readonly mode: ArtifactViewerMode;
  readonly isDeleted?: boolean | undefined;
  readonly saving?: boolean | undefined;
  readonly onSaveContent?:
    ((serializedJson: string) => Promise<boolean | void> | boolean | void) | undefined;
  readonly onNotify?: ((text: string, tone?: "success") => void) | undefined;
  readonly t?: ArtifactsTranslate | undefined;
}

type ExcalidrawDisplayTab = "edit" | "view" | "source";

function isZhLocale(): boolean {
  if (typeof document !== "undefined") {
    const lang = document.documentElement.lang.toLowerCase();
    if (lang.startsWith("zh")) return true;
    if (lang.startsWith("en")) return false;
  }
  if (typeof navigator !== "undefined") {
    return navigator.language.toLowerCase().startsWith("zh");
  }
  return true;
}

function buildExportName(title: string | undefined, entryPath: string, ext: "svg" | "png"): string {
  const base =
    title?.trim() ||
    entryPath
      .split("/")
      .pop()
      ?.replace(/\.excalidraw(\.json)?$/iu, "") ||
    "whiteboard";
  const cleaned = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/gu, "-")
    .replace(/\s+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "");
  return `${(cleaned || "whiteboard").slice(0, 80)}.${ext}`;
}

/** Lightweight pre-check before downloading the lazy Excalidraw chunk. */
function precheckExcalidrawJson(rawContent: string): string | null {
  const trimmed = rawContent.trim();
  if (trimmed.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return `Invalid JSON: ${err instanceof Error ? err.message : "parse error"}`;
  }
  if (Array.isArray(parsed)) return null;
  if (typeof parsed !== "object" || parsed === null) {
    return "Excalidraw content must be a JSON object or element array.";
  }
  const record = parsed as Record<string, unknown>;
  if (record.type !== undefined && record.type !== "excalidraw") {
    return 'Invalid "type": expected "excalidraw".';
  }
  if (!Array.isArray(record.elements)) {
    return 'Missing or invalid "elements" array.';
  }
  return null;
}

export function ArtifactExcalidrawView({
  artifactId,
  title,
  projectPath,
  version,
  entryPath,
  content,
  mode,
  isDeleted = false,
  saving = false,
  onSaveContent,
  onNotify,
  t,
}: ArtifactExcalidrawViewProps): ReactNode {
  const zh = useMemo(isZhLocale, []);
  const copy = useMemo(
    () => ({
      editTab: zh ? "编辑画布" : "Canvas",
      viewTab: zh ? "只读预览" : "Preview",
      sourceTab: t ? t("diagram.source") : zh ? "源码" : "Source",
      modeAria: t ? t("diagram.displayMode") : zh ? "白板显示模式" : "Whiteboard mode",
      loadingCanvas: zh ? "正在加载白板画布..." : "Loading whiteboard canvas...",
      saveNew: zh ? "保存为新版" : "Save version",
      savingLabel: t ? t("action.saving") : zh ? "保存中..." : "Saving...",
      discard: zh ? "放弃" : "Discard",
      unsaved: t ? t("editor.unsaved") : zh ? "未保存修改" : "Unsaved changes",
      exportSvg: t ? t("action.exportSvg") : zh ? "导出 SVG" : "Export SVG",
      exportPng: t ? t("action.exportPng") : zh ? "导出 PNG" : "Export PNG",
      exported: t ? t("toast.exported") : zh ? "已开始导出" : "Export started",
      exportFailed: t ? t("toast.exportFailed") : zh ? "导出失败" : "Export failed",
      parseFailed: zh ? "无法解析 Excalidraw 白板文件" : "Failed to parse Excalidraw scene",
      codeCopy: t ? t("markdown.code.copy") : zh ? "复制" : "Copy",
      codeCopied: t ? t("markdown.code.copied") : zh ? "已复制" : "Copied",
    }),
    [t, zh],
  );

  const [dark, setDark] = useState(readIsDarkTheme);
  useEffect(() => subscribeIsDarkTheme(setDark), []);

  const [displayTab, setDisplayTab] = useState<ExcalidrawDisplayTab>(isDeleted ? "view" : "edit");
  const [isDirty, setIsDirty] = useState(false);
  const [canvasParseError, setCanvasParseError] = useState<string | null>(null);
  const [sourceSnapshot, setSourceSnapshot] = useState<string>(content);
  const [dismissedBlankAi, setDismissedBlankAi] = useState(false);

  useEffect(() => {
    setDismissedBlankAi(false);
  }, [artifactId]);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<ExcalidrawCanvasHandle | null>(null);
  const prevModeRef = useRef<ArtifactViewerMode>(mode);

  const precheckError = useMemo(() => precheckExcalidrawJson(content), [content]);
  const parseError = precheckError ?? canvasParseError;

  // Respond to explicit mode switches from the outer viewer bar (e.g. clicking Edit).
  useEffect(() => {
    if (prevModeRef.current !== mode) {
      prevModeRef.current = mode;
      if (mode === "edit" && !isDeleted) {
        setDisplayTab("edit");
      }
    }
  }, [isDeleted, mode]);

  // Enforce read-only tab if artifact becomes deleted.
  useEffect(() => {
    if (isDeleted && displayTab === "edit") {
      setDisplayTab("view");
    }
  }, [displayTab, isDeleted]);

  // Keep source preview in sync when content updates while clean or while on Source tab.
  useEffect(() => {
    if (!isDirty) {
      setSourceSnapshot(content);
    }
  }, [content, isDirty]);

  const handleSave = useCallback(async () => {
    if (onSaveContent === undefined || saving || isDeleted) return;
    const serialized = canvasRef.current?.serializeJson();
    if (serialized === null || serialized === undefined) return;
    canvasRef.current?.expectSavedJson(serialized);
    try {
      const ok = await onSaveContent(serialized);
      if (ok === false) {
        canvasRef.current?.expectSavedJson(null);
      }
    } catch (error) {
      canvasRef.current?.expectSavedJson(null);
      throw error;
    }
  }, [isDeleted, onSaveContent, saving]);

  const handleDiscard = useCallback(() => {
    canvasRef.current?.discardChanges();
    setSourceSnapshot(content);
  }, [content]);

  // Cmd/Ctrl+S shortcut to save a new artifact version directly from the whiteboard.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.shiftKey || event.altKey || event.key.toLowerCase() !== "s") return;
      const stage = stageRef.current;
      if (stage === null) return;
      const active = document.activeElement;
      if (active !== null && active !== document.body && !stage.contains(active)) return;
      event.preventDefault();
      event.stopPropagation();
      if (isDirty && !isDeleted && !saving && onSaveContent !== undefined) {
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [handleSave, isDeleted, isDirty, onSaveContent, saving]);

  const handleTabChange = useCallback(
    (next: ExcalidrawDisplayTab) => {
      if (next === "source") {
        const live = canvasRef.current?.serializeJson();
        setSourceSnapshot(live ?? content);
      }
      setDisplayTab(next);
    },
    [content],
  );

  const handleExportSvg = useCallback(async () => {
    try {
      const svgMarkup = await canvasRef.current?.exportSvgMarkup(dark);
      if (!svgMarkup) return;
      const mimeType = "image/svg+xml;charset=utf-8";
      await saveExportedBlob({
        blob: new Blob([svgMarkup], { type: mimeType }),
        fileName: buildExportName(title, entryPath, "svg"),
        mimeType,
      });
      onNotify?.(copy.exported, "success");
    } catch {
      onNotify?.(copy.exportFailed);
    }
  }, [copy.exportFailed, copy.exported, dark, entryPath, onNotify, title]);

  const handleExportPng = useCallback(async () => {
    try {
      const blob = await canvasRef.current?.exportPngBlob(dark);
      if (!blob) return;
      await saveExportedBlob({
        blob,
        fileName: buildExportName(title, entryPath, "png"),
        mimeType: "image/png",
      });
      onNotify?.(copy.exported, "success");
    } catch {
      onNotify?.(copy.exportFailed);
    }
  }, [copy.exportFailed, copy.exported, dark, entryPath, onNotify, title]);

  const tabOptions = useMemo<readonly SlidingTabOption<ExcalidrawDisplayTab>[]>(() => {
    const items: SlidingTabOption<ExcalidrawDisplayTab>[] = [];
    if (!isDeleted) {
      items.push({
        value: "edit",
        label: copy.editTab,
        icon: <UiIcon icon={PencilEdit02Icon} size={13} />,
      });
    }
    items.push({
      value: "view",
      label: copy.viewTab,
      icon: <UiIcon icon={EyeIcon} size={13} />,
    });
    items.push({
      value: "source",
      label: copy.sourceTab,
      icon: <UiIcon icon={CodeIcon} size={13} />,
    });
    return items;
  }, [copy.editTab, copy.sourceTab, copy.viewTab, isDeleted]);

  const showCanvas = parseError === null;
  const viewModeEnabled = displayTab === "view" || isDeleted;
  const showBlankAiBar =
    showCanvas &&
    displayTab === "edit" &&
    !isDeleted &&
    !isDirty &&
    !dismissedBlankAi &&
    isBlankExcalidrawContent(content);

  return (
    <div
      ref={stageRef}
      className={css.stage}
      data-artifact-excalidraw-view=""
      data-excalidraw-tab={displayTab}
      data-excalidraw-dirty={isDirty ? "true" : undefined}
    >
      {showCanvas ? (
        <div
          className={clsx(css.canvasHost, displayTab === "source" && css.canvasHostHidden)}
          data-excalidraw-canvas=""
        >
          <Suspense
            fallback={
              <div className={css.loadingBox} role="status">
                <StateDot state="ongoing" />
                <span>{copy.loadingCanvas}</span>
              </div>
            }
          >
            <LazyExcalidrawCanvas
              ref={canvasRef}
              artifactId={artifactId}
              version={version}
              content={content}
              dark={dark}
              isZh={zh}
              viewModeEnabled={viewModeEnabled}
              visible={displayTab !== "source"}
              onDirtyChange={setIsDirty}
              onParseError={setCanvasParseError}
            />
          </Suspense>
        </div>
      ) : null}

      {displayTab === "source" ? (
        <div className={css.sourcePane}>
          <div className={css.sourceInner}>
            <CodeBlock
              code={sourceSnapshot}
              lang="json"
              lineNumbers
              copyLabel={copy.codeCopy}
              copiedLabel={copy.codeCopied}
            />
          </div>
        </div>
      ) : parseError !== null ? (
        <div className={css.stateBox}>
          <span>{copy.parseFailed}</span>
          <span className={css.stateError}>{parseError}</span>
          <Button variant="outline" size="sm" onClick={() => handleTabChange("source")}>
            {copy.sourceTab}
          </Button>
        </div>
      ) : null}

      {showBlankAiBar ? (
        <div className={css.blankAiOverlay} data-excalidraw-blank-ai="">
          <ArtifactBlankAiBar
            kind="whiteboard"
            artifactId={artifactId}
            title={title}
            entryPath={entryPath}
            projectPath={projectPath}
            onDismiss={() => setDismissedBlankAi(true)}
            onNotify={onNotify}
          />
        </div>
      ) : null}

      {isDirty && !isDeleted && showCanvas ? (
        <div className={css.saveBar} role="status" data-excalidraw-save-bar="">
          <span className={css.dirtyBadge}>{copy.unsaved}</span>
          <Button
            variant="ghost"
            size="sm"
            disabled={saving}
            icon={<UiIcon icon={Cancel01Icon} size={13} />}
            onClick={handleDiscard}
          >
            {copy.discard}
          </Button>
          {onSaveContent !== undefined ? (
            <Button
              variant="primary"
              size="sm"
              disabled={saving}
              icon={<UiIcon icon={FloppyDiskIcon} size={13} />}
              onClick={() => void handleSave()}
            >
              {saving ? copy.savingLabel : copy.saveNew}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className={css.dock} data-artifact-excalidraw-dock="">
        <SlidingTabs
          variant="tray"
          size="sm"
          aria-label={copy.modeAria}
          value={displayTab}
          options={tabOptions}
          onChange={handleTabChange}
        />

        {showCanvas ? (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            <Tooltip label={copy.exportSvg}>
              <Button
                variant="ghost"
                size="sm"
                icon={<UiIcon icon={Download01Icon} size={13} />}
                onClick={() => void handleExportSvg()}
              >
                SVG
              </Button>
            </Tooltip>
            <Tooltip label={copy.exportPng}>
              <Button
                variant="ghost"
                size="sm"
                icon={<UiIcon icon={Image01Icon} size={13} />}
                onClick={() => void handleExportPng()}
              >
                PNG
              </Button>
            </Tooltip>
          </>
        ) : null}
      </div>
    </div>
  );
}
