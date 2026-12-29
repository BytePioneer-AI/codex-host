/// <reference path="./excalidraw-css.d.ts" />
/** Lazily loaded official Excalidraw v0.18 canvas with bidirectional Agent hot-refresh and versioned saving. */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import {
  Excalidraw,
  MainMenu,
  convertToExcalidrawElements,
  exportToBlob,
  exportToSvg,
  getSceneVersion,
  restoreAppState,
  serializeAsJSON,
} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import type { ExcalidrawElementSkeleton } from "@excalidraw/excalidraw/data/transform";
import type {
  ExcalidrawElement,
  OrderedExcalidrawElement,
} from "@excalidraw/excalidraw/element/types";
import type {
  AppState,
  BinaryFileData,
  BinaryFiles,
  ExcalidrawImperativeAPI,
  ExcalidrawInitialDataState,
  UIOptions,
} from "@excalidraw/excalidraw/types";

if (typeof window !== "undefined") {
  (window as { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH = "/assets/excalidraw/";
}

export interface ExcalidrawCanvasHandle {
  serializeJson: () => string | null;
  exportSvgMarkup: (dark: boolean) => Promise<string | null>;
  exportPngBlob: (dark: boolean) => Promise<Blob | null>;
  discardChanges: () => void;
  expectSavedJson: (savedJson: string | null) => void;
  refresh: () => void;
}

export interface ExcalidrawCanvasProps {
  readonly artifactId: string;
  readonly version: number;
  readonly content: string;
  readonly dark: boolean;
  readonly isZh: boolean;
  readonly viewModeEnabled: boolean;
  readonly visible: boolean;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onParseError?: ((message: string | null) => void) | undefined;
}

interface ParsedCanvasScene {
  readonly elements: readonly ExcalidrawElement[];
  readonly appState: Partial<AppState>;
  readonly files: BinaryFiles;
  readonly isBlank: boolean;
}

type ParseCanvasResult =
  | { readonly ok: true; readonly scene: ParsedCanvasScene }
  | { readonly ok: false; readonly error: string };

const DEFAULT_APP_STATE: Partial<AppState> = {
  viewBackgroundColor: "#ffffff",
  currentItemFontFamily: 2,
  currentItemRoughness: 1,
};

const CANVAS_UI_OPTIONS: Partial<UIOptions> = {
  canvasActions: {
    loadScene: false,
    saveToActiveFile: false,
    saveAsImage: false,
    export: false,
    toggleTheme: false,
    clearCanvas: true,
    changeViewBackgroundColor: true,
  },
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function needsSkeletonConversion(items: readonly unknown[]): boolean {
  for (const item of items) {
    if (!isPlainRecord(item)) continue;
    if ("label" in item && isPlainRecord(item.label)) return true;
    if ("start" in item && isPlainRecord(item.start)) return true;
    if ("end" in item && isPlainRecord(item.end)) return true;
    if ("children" in item && Array.isArray(item.children)) return true;
    if (typeof item.id !== "string" || item.id.length === 0) return true;
  }
  return false;
}

function sanitizeAppState(raw: unknown): Partial<AppState> {
  if (!isPlainRecord(raw)) {
    return { ...DEFAULT_APP_STATE };
  }
  const cleaned: Record<string, unknown> = { ...DEFAULT_APP_STATE };
  for (const [key, value] of Object.entries(raw)) {
    // Strip transient/host-owned keys (collaborators must be a Map, theme/viewMode are prop-driven).
    if (
      key === "collaborators" ||
      key === "theme" ||
      key === "viewModeEnabled" ||
      key === "isLoading" ||
      key === "errorMessage"
    ) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned as Partial<AppState>;
}

function sanitizeFiles(raw: unknown): BinaryFiles {
  if (!isPlainRecord(raw)) return {};
  const result: BinaryFiles = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (isPlainRecord(entry) && typeof entry.dataURL === "string") {
      result[id] = entry as unknown as BinaryFileData;
    }
  }
  return result;
}

function parseCanvasScene(rawContent: string): ParseCanvasResult {
  const trimmed = rawContent.trim();
  if (trimmed.length === 0) {
    return {
      ok: true,
      scene: {
        elements: [],
        appState: { ...DEFAULT_APP_STATE },
        files: {},
        isBlank: true,
      },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON: ${err instanceof Error ? err.message : "parse error"}`,
    };
  }

  let rawElements: readonly unknown[];
  let appState: Partial<AppState> = { ...DEFAULT_APP_STATE };
  let files: BinaryFiles = {};
  let forceSkeleton = false;

  if (Array.isArray(parsed)) {
    rawElements = parsed;
    forceSkeleton = true;
  } else if (isPlainRecord(parsed)) {
    if (parsed.type !== undefined && parsed.type !== "excalidraw") {
      return { ok: false, error: 'Invalid "type": expected "excalidraw".' };
    }
    if (!Array.isArray(parsed.elements)) {
      return { ok: false, error: 'Missing or invalid "elements" array.' };
    }
    rawElements = parsed.elements;
    appState = sanitizeAppState(parsed.appState);
    files = sanitizeFiles(parsed.files);
  } else {
    return { ok: false, error: "Excalidraw content must be a JSON object or element array." };
  }

  let elements: readonly ExcalidrawElement[];
  if (rawElements.length === 0) {
    elements = [];
  } else if (forceSkeleton || needsSkeletonConversion(rawElements)) {
    try {
      elements = convertToExcalidrawElements(rawElements as ExcalidrawElementSkeleton[], {
        regenerateIds: false,
      });
    } catch (err) {
      return {
        ok: false,
        error: `Failed to convert scene elements: ${err instanceof Error ? err.message : "invalid skeleton"}`,
      };
    }
  } else {
    elements = rawElements as readonly ExcalidrawElement[];
  }

  return {
    ok: true,
    scene: {
      elements,
      appState,
      files,
      isBlank: elements.length === 0,
    },
  };
}

function buildDirtyFingerprint(elements: readonly ExcalidrawElement[], files: BinaryFiles): string {
  const sceneVersion = getSceneVersion(elements);
  const fileKeys = Object.keys(files).sort().join("\u0000");
  return `${String(sceneVersion)}|${fileKeys}`;
}

export const ExcalidrawCanvas = forwardRef<ExcalidrawCanvasHandle, ExcalidrawCanvasProps>(
  function ExcalidrawCanvas(
    {
      artifactId,
      version,
      content,
      dark,
      isZh,
      viewModeEnabled,
      visible,
      onDirtyChange,
      onParseError,
    },
    ref,
  ): ReactNode {
    const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
    const baselineFingerprintRef = useRef<string | null>(null);
    const applyingExternalRef = useRef<boolean>(false);
    const settlingRef = useRef<boolean>(true);
    const settleCleanupRef = useRef<(() => void) | null>(null);
    const dirtyRef = useRef<boolean>(false);
    const pendingSavedJsonRef = useRef<string | null>(null);
    const pendingSavedFingerprintRef = useRef<string | null>(null);
    const lastAppliedIdentityRef = useRef<string>(`${artifactId}::${String(version)}::${content}`);
    const lastArtifactIdRef = useRef<string>(artifactId);
    const lastVersionRef = useRef<number>(version);
    const prevVisibleRef = useRef<boolean>(visible);

    const endSettling = useCallback(() => {
      settlingRef.current = false;
      settleCleanupRef.current?.();
      settleCleanupRef.current = null;
    }, []);

    const beginSettling = useCallback(() => {
      settleCleanupRef.current?.();
      settlingRef.current = true;
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (cancelled) return;
        endSettling();
      };
      const onUserInteract = () => finish();
      const events = ["pointerdown", "keydown", "paste", "drop"] as const;
      for (const name of events) {
        window.addEventListener(name, onUserInteract, { capture: true, passive: true });
      }
      const scheduleAfterFonts = () => {
        if (cancelled) return;
        timer = setTimeout(finish, 350);
      };
      const fontsReady = typeof document !== "undefined" ? document.fonts?.ready : undefined;
      if (fontsReady !== undefined) {
        void fontsReady.then(scheduleAfterFonts, scheduleAfterFonts);
      } else {
        scheduleAfterFonts();
      }
      settleCleanupRef.current = () => {
        cancelled = true;
        if (timer !== null) clearTimeout(timer);
        for (const name of events) {
          window.removeEventListener(name, onUserInteract, { capture: true });
        }
      };
    }, [endSettling]);

    useEffect(() => {
      return () => {
        settleCleanupRef.current?.();
        settleCleanupRef.current = null;
      };
    }, []);

    const parsedInitial = useMemo(() => parseCanvasScene(content), [content]);

    // Build initialData once for the initial mount (subsequent external updates use updateScene).
    const initialDataRef = useRef<ExcalidrawInitialDataState | null>(null);
    if (initialDataRef.current === null && parsedInitial.ok) {
      initialDataRef.current = {
        elements: parsedInitial.scene.elements,
        appState: parsedInitial.scene.appState,
        files: parsedInitial.scene.files,
        scrollToContent: !parsedInitial.scene.isBlank,
      };
    }

    const setDirty = useCallback(
      (next: boolean) => {
        if (dirtyRef.current !== next) {
          dirtyRef.current = next;
          onDirtyChange(next);
        }
      },
      [onDirtyChange],
    );

    const applySceneToApi = useCallback(
      (scene: ParsedCanvasScene, opts: { clearHistory: boolean; fit: boolean }) => {
        const api = apiRef.current;
        if (api === null) return;

        applyingExternalRef.current = true;
        const fileList = Object.values(scene.files);
        if (fileList.length > 0) {
          api.addFiles(fileList);
        }
        api.updateScene({
          elements: scene.elements,
          appState: restoreAppState(scene.appState, api.getAppState()),
        });
        if (opts.clearHistory) {
          api.history.clear();
        }
        baselineFingerprintRef.current = buildDirtyFingerprint(
          api.getSceneElementsIncludingDeleted(),
          api.getFiles(),
        );
        beginSettling();
        setDirty(false);

        if (opts.fit && !scene.isBlank) {
          requestAnimationFrame(() => {
            apiRef.current?.scrollToContent(undefined, {
              fitToViewport: true,
              viewportZoomFactor: 0.88,
            });
          });
        }
      },
      [beginSettling, setDirty],
    );

    useEffect(() => {
      onParseError?.(parsedInitial.ok ? null : parsedInitial.error);
    }, [onParseError, parsedInitial]);

    // Hot-refresh canvas when artifact changes or Agent writes a new version while clean.
    useEffect(() => {
      const identity = `${artifactId}::${String(version)}::${content}`;
      if (identity === lastAppliedIdentityRef.current) return;
      const artifactChanged = artifactId !== lastArtifactIdRef.current;
      const prevVersion = lastVersionRef.current;
      lastArtifactIdRef.current = artifactId;
      lastVersionRef.current = version;
      lastAppliedIdentityRef.current = identity;

      if (!parsedInitial.ok) return;

      // Confirm our own save succeeded when parent echoes the saved content/version without resetting camera.
      if (
        !artifactChanged &&
        pendingSavedJsonRef.current !== null &&
        (content.trim() === pendingSavedJsonRef.current.trim() || version > prevVersion)
      ) {
        const submittedFingerprint = pendingSavedFingerprintRef.current;
        pendingSavedJsonRef.current = null;
        pendingSavedFingerprintRef.current = null;
        const api = apiRef.current;
        if (api !== null) {
          const currentFingerprint = buildDirtyFingerprint(
            api.getSceneElementsIncludingDeleted(),
            api.getFiles(),
          );
          if (submittedFingerprint !== null) {
            baselineFingerprintRef.current = submittedFingerprint;
            setDirty(currentFingerprint !== submittedFingerprint);
          } else {
            baselineFingerprintRef.current = currentFingerprint;
            setDirty(false);
          }
        } else {
          setDirty(false);
        }
        return;
      }

      if (artifactChanged) {
        pendingSavedJsonRef.current = null;
        pendingSavedFingerprintRef.current = null;
        applySceneToApi(parsedInitial.scene, { clearHistory: true, fit: true });
        return;
      }

      // Preserve user's unsaved edits if Agent updates concurrently; Discard reloads latest.
      if (!dirtyRef.current) {
        applySceneToApi(parsedInitial.scene, { clearHistory: false, fit: true });
      }
    }, [applySceneToApi, artifactId, content, parsedInitial, setDirty, version]);

    // Refresh canvas layout when switching back from Source tab.
    useEffect(() => {
      if (visible && !prevVisibleRef.current) {
        requestAnimationFrame(() => {
          apiRef.current?.refresh();
        });
      }
      prevVisibleRef.current = visible;
    }, [visible]);

    const initialBlankRef = useRef<boolean>(!parsedInitial.ok || parsedInitial.scene.isBlank);

    const handleExcalidrawAPI = useCallback(
      (api: ExcalidrawImperativeAPI) => {
        apiRef.current = api;
        baselineFingerprintRef.current = buildDirtyFingerprint(
          api.getSceneElementsIncludingDeleted(),
          api.getFiles(),
        );
        applyingExternalRef.current = false;
        beginSettling();
        if (!initialBlankRef.current) {
          requestAnimationFrame(() => {
            apiRef.current?.scrollToContent(undefined, {
              fitToViewport: true,
              viewportZoomFactor: 0.88,
            });
          });
        }
      },
      [beginSettling],
    );

    const handleChange = useCallback(
      (elements: readonly OrderedExcalidrawElement[], _appState: AppState, files: BinaryFiles) => {
        const fingerprint = buildDirtyFingerprint(elements, files);
        if (
          applyingExternalRef.current ||
          settlingRef.current ||
          baselineFingerprintRef.current === null
        ) {
          baselineFingerprintRef.current = fingerprint;
          applyingExternalRef.current = false;
          setDirty(false);
          return;
        }
        setDirty(fingerprint !== baselineFingerprintRef.current);
      },
      [setDirty],
    );

    useImperativeHandle(
      ref,
      () => ({
        serializeJson() {
          const api = apiRef.current;
          if (api === null) return null;
          return `${serializeAsJSON(api.getSceneElements(), api.getAppState(), api.getFiles(), "local")}\n`;
        },
        async exportSvgMarkup(exportDark: boolean) {
          const api = apiRef.current;
          if (api === null) return null;
          const svgEl = await exportToSvg({
            elements: api.getSceneElements(),
            appState: {
              ...api.getAppState(),
              exportBackground: true,
              exportWithDarkMode: exportDark,
            },
            files: api.getFiles(),
          });
          return new XMLSerializer().serializeToString(svgEl);
        },
        async exportPngBlob(exportDark: boolean) {
          const api = apiRef.current;
          if (api === null) return null;
          return exportToBlob({
            elements: api.getSceneElements(),
            appState: {
              ...api.getAppState(),
              exportBackground: true,
              exportWithDarkMode: exportDark,
              exportScale: 2,
            },
            files: api.getFiles(),
            mimeType: "image/png",
          });
        },
        discardChanges() {
          if (!parsedInitial.ok) return;
          pendingSavedJsonRef.current = null;
          pendingSavedFingerprintRef.current = null;
          applySceneToApi(parsedInitial.scene, { clearHistory: true, fit: true });
        },
        expectSavedJson(savedJson: string | null) {
          pendingSavedJsonRef.current = savedJson;
          if (savedJson === null) {
            pendingSavedFingerprintRef.current = null;
          } else {
            const api = apiRef.current;
            pendingSavedFingerprintRef.current =
              api !== null
                ? buildDirtyFingerprint(api.getSceneElementsIncludingDeleted(), api.getFiles())
                : null;
          }
        },
        refresh() {
          apiRef.current?.refresh();
        },
      }),
      [applySceneToApi, parsedInitial, setDirty],
    );

    if (!parsedInitial.ok) {
      return null;
    }

    return (
      <Excalidraw
        excalidrawAPI={handleExcalidrawAPI}
        initialData={initialDataRef.current}
        onChange={handleChange}
        langCode={isZh ? "zh-CN" : "en"}
        theme={dark ? "dark" : "light"}
        viewModeEnabled={viewModeEnabled}
        aiEnabled={false}
        UIOptions={CANVAS_UI_OPTIONS}
      >
        <MainMenu>
          <MainMenu.DefaultItems.SearchMenu />
          <MainMenu.DefaultItems.CommandPalette />
          <MainMenu.DefaultItems.ClearCanvas />
          <MainMenu.DefaultItems.ChangeCanvasBackground />
          <MainMenu.Separator />
          <MainMenu.DefaultItems.Help />
        </MainMenu>
      </Excalidraw>
    );
  },
);

export default ExcalidrawCanvas;
