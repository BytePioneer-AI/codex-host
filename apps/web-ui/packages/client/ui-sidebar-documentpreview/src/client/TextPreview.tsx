/**
 * The text preview's body: a file's content, inline editing, Markdown TOC, or the reason it is not showing.
 *
 * Two sources meet here. The standard `useResource` hook gives the file's
 * metadata — its version — and this type's own store holds the content it read
 * through its face. Local text/Markdown/code files up to 2 MiB also support
 * switching between Preview and inline Edit with optimistic-lock saves.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import clsx from "clsx";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  InjectFace,
  PropsLocale,
  PropsRenderSlots,
  PropsRuntime,
  PropsStore,
} from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-files/client";
import {
  Button,
  FileTypeIcon,
  IconCheckOutlineRegular,
  IconCompareSplitOutlineRegular,
  IconCopyOutlineRegular,
  IconFlatListOutlineRegular,
  IconNowrapFillRegular,
  IconPauseOutlineRegular,
  IconPlayOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  IconWarningTriangleOutlineRegular,
  IconWrapFillRegular,
  Menu,
  Modal,
  PathLabel,
  SegmentedControl,
  SelectionActions,
  Tooltip,
  classifyFileType,
  restoreResponseAnnotationRange,
  useCopyFeedback,
  type SelectionAnnotationDraft,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { pathPartsOf, relativizeToCwd } from "@deepseek-ai/dsh-util-workspace-path";
import type { TextInjected } from "./face.ts";
import {
  deliverPreviewSelection,
  resolvePreviewSelectionLineRange,
  type PreviewPanelComposer,
} from "./preview-selection.ts";
import {
  directoryPathFromFailure,
  emptyFailureRecourse,
  failureLine,
  remoteWorkspacePreviewBlockKey,
  type RemoteHostWorkspaceCapabilities,
} from "./failure-line.ts";
import { InlineTextEditor } from "./InlineTextEditor.tsx";
import { DocumentFindBar } from "./DocumentFindBar.tsx";
import { LoadingIndicator } from "./LoadingIndicator.tsx";
import { useDocumentFind } from "./use-document-find.ts";
import {
  hostFileOf,
  WorkspaceFileWriteRpcError,
  type ReadDocumentBytes,
  type WriteWorkspaceFile,
} from "./rpc.ts";
import type { TextStore } from "./store.ts";
import { editDocumentKey } from "./store.ts";
import type { DocumentContent } from "./document/contract.ts";
import { binaryDocumentPath, matchingDocumentPreviews } from "./document/registry.ts";
import type { DocumentPreviewDefinition } from "./document/registry.ts";
import { unviewableBinaryPath } from "./document/unviewable.ts";
import { FileChangeDiffView, FileChangeTabs, type FileViewMode } from "./document/change-view.tsx";
import {
  DOCKED_TOC_MIN_WIDTH,
  MAX_INLINE_EDIT_BYTES,
  acceptDiskVersion,
  applySaveConflict,
  applySaveError,
  applySaveSuccess,
  beginSave,
  canEnableSplitPreview,
  clearSavedBadge,
  createEditSession,
  discardDraft,
  enterEditMode,
  exitEditMode,
  isEditDirty,
  isFileInlineEditable,
  observeExternalVersion,
  restoreLineEnding,
  toggleSplitPreview,
  updateDraft,
  utf8ByteLength,
  type DocumentPaneMode,
  type EditSessionState,
} from "./edit-state.ts";
import { IMAGE_BODY_ID } from "./image/index.ts";
import { MARKDOWN_BODY_ID } from "./markdown/index.ts";
import { MarkdownToc } from "./markdown/MarkdownToc.tsx";
import {
  collectRenderedMarkdownHeadings,
  extractMarkdownHeadings,
  type MarkdownHeading,
} from "./markdown/markdown-toc.ts";
import type { SidebarDocumentPreviewKey } from "./locales.ts";
import { PLAIN_BODY_ID } from "./text/index.ts";
import { loadedPages, lastLineLoaded, scrollToLine } from "./text/lines.ts";
import css from "./TextPreview.module.css";

export { linesOf, loadedPages, lastLineLoaded, scrollToLine } from "./text/lines.ts";
export type { LoadedPage } from "./text/lines.ts";

type SidebarTranslate = (
  key: SidebarDocumentPreviewKey,
  params?: Record<string, unknown>,
) => string;

type PendingLeaveAction = "to-preview" | "to-changes" | "discard" | null;

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function fileSpecLine(fileName: string, bytes: number | undefined): string | null {
  const dot = fileName.lastIndexOf(".");
  const ext = dot > 0 && dot < fileName.length - 1 ? fileName.slice(dot + 1).toUpperCase() : "";
  const size =
    typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0 ? formatByteSize(bytes) : "";
  if (ext && size) return `${ext} · ${size}`;
  return ext || size || null;
}

function scrollRatioOf(element: HTMLElement | null): number {
  if (element === null) return 0;
  const maxScroll = element.scrollHeight - element.clientHeight;
  if (maxScroll <= 0) return 0;
  return Math.max(0, Math.min(1, element.scrollTop / maxScroll));
}

const EMPTY_EDIT_SESSION = createEditSession();
const noPanel = () => null;
const subscribeNone = () => () => {};

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256FallbackHex(bytes: Uint8Array): string {
  const bitLen = bytes.byteLength * 8;
  const paddedLen = Math.ceil((bytes.byteLength + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.byteLength] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^
        ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^
        (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^
        ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^
        (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h as unknown as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }
  return Array.from(h, (word) => word.toString(16).padStart(8, "0")).join("");
}

export async function computeSha256Hex(data: Uint8Array): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle !== undefined) {
    try {
      const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(data).buffer);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    } catch {
      // Fallback for restricted contexts.
    }
  }
  return sha256FallbackHex(data);
}

export function decodeUtf8Text(data: Uint8Array): string | undefined {
  if (data.byteLength > MAX_INLINE_EDIT_BYTES) return undefined;
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    return decoded.includes("\0") ? undefined : decoded;
  } catch {
    return undefined;
  }
}

function saveErrorMessage(t: SidebarTranslate, error: unknown): string {
  if (error instanceof WorkspaceFileWriteRpcError) {
    switch (error.code) {
      case "remote/write-unsupported":
        return t("saveError.remoteUnsupported");
      case "workspace-file/outside-workspace":
        return t("saveError.outsideWorkspace");
      case "workspace-file/too-large":
        return t("saveError.tooLarge");
      case "workspace-file/not-text":
        return t("saveError.notText");
      case "workspace-file/not-found":
        return t("saveError.notFound");
      default:
        return t("saveError.generic", { message: error.message });
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return t("saveError.generic", { message });
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/iu.test(navigator.platform || navigator.userAgent);
}

/** Private registration inputs; the framework binds the registry source to useDocumentPreviews. */
export interface TextPreviewInjected extends TextInjected {
  readonly panelComposer?: PreviewPanelComposer | undefined;
  readonly openExternal: (sessionId: SessionId, path: string, signal: AbortSignal) => Promise<void>;
  readonly writeFile: WriteWorkspaceFile;
  readonly readAllBytes: ReadDocumentBytes;
  readonly hooks: {
    readonly documentPreviews: ObservableSnapshot<readonly DocumentPreviewDefinition[]>;
  };
}

/** The body's composed props: the tab, its navigation, the shared store and face, and copy. */
export type TextPreviewProps = PropsRuntime<"sidebar.right.pane.tab"> &
  PropsRenderSlots<
    | "sidebar.right.tab.document"
    | "sidebar.right.tab.document.action"
    | "sidebar.right.tab.document.actions"
    | "sidebar.right.tab.document.unpreviewable"
  > &
  PropsStore<TextStore> &
  InjectFace<TextPreviewInjected> &
  PropsLocale<"sidebarDocumentPreview">;

/**
 * The text type's body, registered under `sidebar.right.pane.tab` as `text`.
 * @param props - composed slot props.
 * @returns the content read so far with its controls, or a progress line.
 */
export function TextPreview(props: TextPreviewProps): ReactNode {
  const {
    useTabInfo,
    useSessions,
    useResource,
    useStore,
    actions,
    loadPage,
    reloadPages,
    loadAll,
    reloadAll,
    prepareRenderer,
    syncSavedVersion,
    useDocumentPreviews,
    renderSlot,
    t,
    addResource,
    setResources,
    openExternal,
    writeFile,
    readAllBytes,
    inputActions,
    panelComposer,
  } = props;
  const owner = useSyncExternalStore(
    panelComposer?.subscribe ?? subscribeNone,
    panelComposer?.getSnapshot ?? noPanel,
  );
  const { tab } = useTabInfo();
  const { navigation, signal } = tab;
  const meta = useResource<"file">(tab.contentId);
  const file = useMemo(() => hostFileOf(tab.contentId), [tab.contentId]);
  const cwd = useSessions((s) => s.byId[file.sessionId]?.cwd || undefined);
  const remoteHost = useSessions(
    (s) =>
      (
        s.byId[file.sessionId]?.projectionValues as
          { readonly remoteHost?: RemoteHostWorkspaceCapabilities | null } | undefined
      )?.remoteHost,
  );
  const remoteBlockKey = remoteWorkspacePreviewBlockKey(file.sessionId, remoteHost);
  const canRead = meta.status !== "none" && remoteBlockKey === undefined;
  const state = useStore((s) => s.byTab[tab.id]);
  const [fileView, setFileView] = useState<{ revision: number; mode: FileViewMode }>(() => ({
    revision: navigation.revision,
    mode: "file",
  }));
  const fileViewMode = fileView.revision === navigation.revision ? fileView.mode : "file";
  const definitions = useDocumentPreviews((value) => value);
  const unviewable = useMemo(() => unviewableBinaryPath(file.path), [file.path]);
  const isBinaryDoc = useMemo(
    () => binaryDocumentPath(definitions, file.path),
    [definitions, file.path],
  );
  const candidates = useMemo(() => {
    const matched = matchingDocumentPreviews(definitions, file.path);
    if (matched.length > 0 && isBinaryDoc) return matched;
    if (matched.length === 0 && unviewable) return matched;
    const fallback = definitions.find((definition) => definition.id === PLAIN_BODY_ID);
    return fallback === undefined ? matched : [...matched, fallback];
  }, [definitions, file.path, isBinaryDoc, unviewable]);
  const selected =
    candidates.find((candidate) => candidate.id === state?.rendererId) ?? candidates[0];
  const mode = selected?.loading;
  const isMarkdown = selected?.id === MARKDOWN_BODY_ID;
  const loadingLabel = selected?.id === IMAGE_BODY_ID ? t("loading.image") : t("loading");
  const contentRendererId = mode === "renderer" ? selected?.id : undefined;
  const current =
    (state?.mode ?? "text-pages") === mode && state?.contentRendererId === contentRendererId
      ? state
      : undefined;

  const previewRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const diffContainerRef = useRef<HTMLDivElement | null>(null);
  const scrollportRef = useRef<HTMLElement | null>(null);
  const splitPreviewRef = useRef<HTMLDivElement | null>(null);
  const editorTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const tocButtonRef = useRef<HTMLButtonElement | null>(null);
  const storedScrollTopRef = useRef(0);
  const pendingPreviewScrollRatioRef = useRef<number | null>(null);
  const [editorInitialScrollRatio, setEditorInitialScrollRatio] = useState<number | undefined>(
    undefined,
  );

  const [containerWidth, setContainerWidth] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [openError, setOpenError] = useState<string>();
  const [tocOpen, setTocOpen] = useState(false);
  const [activeHeadingIndex, setActiveHeadingIndex] = useState(0);
  const [directoryRedirectFailed, setDirectoryRedirectFailed] = useState(false);
  const directoryRedirectedRef = useRef<string | undefined>(undefined);
  const docKey = useMemo(
    () => editDocumentKey(file.sessionId, file.path),
    [file.sessionId, file.path],
  );
  const persistedEdit = useStore((s) => s.edits[docKey]);
  const [localCleanEdit, setLocalCleanEdit] = useState<EditSessionState | undefined>(undefined);
  const editState = persistedEdit ?? localCleanEdit ?? EMPTY_EDIT_SESSION;
  const [loadingEditSource, setLoadingEditSource] = useState(false);
  const loadingEditSourceRef = useRef(false);
  const diskLoadGenRef = useRef(0);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<PendingLeaveAction>(null);
  const savedBadgeTimerRef = useRef<number | undefined>(undefined);
  const editStateRef = useRef(editState);
  editStateRef.current = editState;

  const applyEditTransition = useCallback(
    (updater: (prev: EditSessionState) => EditSessionState): void => {
      const next = updater(editStateRef.current);
      editStateRef.current = next;
      setLocalCleanEdit(undefined);
      if (next.mode === "edit") {
        actions.setEditSession(docKey, next);
      } else {
        actions.clearEditSession(docKey);
      }
    },
    [actions, docKey],
  );

  // Observe preview pane width to switch TOC docked/overlay and enable wide split preview.
  useEffect(() => {
    const node = previewRef.current;
    if (node === null) return;
    const measure = (): void => {
      setContainerWidth(node.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // Reset component-local UI state when this tab switches to another document while keeping store drafts.
  useEffect(() => {
    diskLoadGenRef.current += 1;
    loadingEditSourceRef.current = false;
    setLocalCleanEdit(undefined);
    setTocOpen(false);
    setActiveHeadingIndex(0);
    setPendingLeaveAction(null);
    setLoadingEditSource(false);
    setDirectoryRedirectFailed(false);
    setEditorInitialScrollRatio(undefined);
    pendingPreviewScrollRatioRef.current = null;
  }, [docKey]);

  useEffect(() => {
    return () => {
      if (savedBadgeTimerRef.current !== undefined) {
        window.clearTimeout(savedBadgeTimerRef.current);
      }
    };
  }, []);

  const add = useCallback(
    (address: string, version?: string | null) => addResource(tab.id, address, signal, version),
    [addResource, tab.id, signal],
  );
  const set = useCallback(
    (addresses: readonly string[]) => {
      setResources(tab.id, [tab.contentId, ...addresses], signal);
    },
    [setResources, tab.id, tab.contentId, signal],
  );
  useEffect(() => {
    set([]);
  }, [set, selected?.id]);

  const absolutePath = meta.value?.absolutePath ?? current?.complete?.absolutePath;
  const displayPath = absolutePath ?? file.path;
  const previewFilePath = useMemo(() => relativizeToCwd(displayPath, cwd), [displayPath, cwd]);
  const isRemoteSession =
    file.sessionId.startsWith("web-remote:") || file.sessionId.startsWith("remote-control:");
  const { copied: pathCopied, onCopy: copyRelativePath } = useCopyFeedback(file.path);
  const dirty = isEditDirty(editState);
  const isEditing = editState.mode === "edit";
  const pathLabel = (
    <div className={css.pathGroup}>
      <Tooltip label={pathCopied ? t("path.copied") : t("path.copy")} side="bottom" delayMs={350}>
        <button
          type="button"
          className={css.pathButton}
          data-textpreview-path-copy
          aria-label={pathCopied ? t("path.copied") : t("path.copy")}
          onClick={(event) => {
            if (
              !isRemoteSession &&
              (event.ctrlKey || event.metaKey) &&
              absolutePath !== undefined
            ) {
              event.preventDefault();
              setOpenError(undefined);
              void openExternal(file.sessionId, absolutePath, signal).catch((error: unknown) => {
                if (!signal.aborted)
                  setOpenError(error instanceof Error ? error.message : String(error));
              });
              return;
            }
            copyRelativePath();
          }}
        >
          <PathLabel path={displayPath} className={css.path} data-textpreview-path />
          {dirty && (
            <span
              className={css.dirtyDot}
              title={t("path.dirty")}
              aria-label={t("path.dirty")}
              data-textpreview-dirty
            />
          )}
          <span
            className={clsx(
              css.pathCopyIcon,
              pathCopied && css.pathCopyIconCopied,
              pathCopied && css.pathCopyIconVisible,
            )}
            aria-hidden="true"
          >
            {pathCopied ? (
              <IconCheckOutlineRegular size={12} />
            ) : (
              <IconCopyOutlineRegular size={12} />
            )}
          </span>
        </button>
      </Tooltip>
      {openError !== undefined && <span role="alert">{openError}</span>}
    </div>
  );

  // Workspace-scoped actions can act on `file.path` and `file.sessionId` immediately; Host-native actions wait for `absolutePath`.
  const sizeBytes = meta.value?.bytes;
  const fileOwner = useMemo(
    () => ({
      filePath: file.path,
      sessionId: file.sessionId,
      ...(absolutePath !== undefined ? { absolutePath } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    }),
    [file.path, file.sessionId, absolutePath, sizeBytes],
  );
  const line =
    navigation.params !== undefined && "line" in navigation.params
      ? navigation.params.line
      : undefined;
  const change =
    navigation.params !== undefined && "change" in navigation.params
      ? navigation.params.change
      : undefined;
  const canViewChanges = change !== undefined && change.diffs.length > 0;

  const pages = current?.pages;
  const loaded = useMemo(() => loadedPages(pages ?? {}), [pages]);
  const loadedThrough = lastLineLoaded(loaded);
  const hasContent =
    mode === "renderer"
      ? current?.version !== undefined
      : loaded.length > 0 || current?.complete !== undefined;
  const directoryTarget =
    !hasContent && !isEditing
      ? (directoryPathFromFailure(meta.failure, file.path) ??
        directoryPathFromFailure(current?.failure, file.path))
      : undefined;

  useEffect(() => {
    if (directoryTarget === undefined || signal.aborted) return;
    const redirectKey = `${tab.id}:${tab.contentId}`;
    if (directoryRedirectedRef.current === redirectKey) return;
    if (typeof tab.actions.openTab !== "function") {
      setDirectoryRedirectFailed(true);
      return;
    }
    directoryRedirectedRef.current = redirectKey;
    try {
      tab.actions.openTab("files", {
        replaceTab: true,
        params: { directory: directoryTarget },
      });
    } catch {
      setDirectoryRedirectFailed(true);
    }
  }, [directoryTarget, signal, tab.actions, tab.contentId, tab.id]);
  storedScrollTopRef.current = state?.scrollTop ?? 0;
  const bindBody = useCallback((body: HTMLDivElement | null): void => {
    const previous = bodyRef.current;
    bodyRef.current = body;
    if (scrollportRef.current === null || scrollportRef.current === previous)
      scrollportRef.current = body;
  }, []);
  const bindScrollport = useCallback((scrollport: HTMLElement | null): void => {
    const next = scrollport ?? bodyRef.current;
    scrollportRef.current = next;
    if (next !== null) next.scrollTop = storedScrollTopRef.current;
  }, []);

  // First mount reads the first page; a body coming back to a tab with content reads nothing.
  const started = current !== undefined;
  useEffect(() => {
    if (started || !canRead || mode === undefined || selected === undefined) return;
    if (mode === "text-pages") loadPage(tab.id, file, 1, signal, meta.value?.version);
    else if (mode === "bytes-complete") loadAll(tab.id, file, signal, meta.value?.version);
    else prepareRenderer(tab.id, signal, selected.id, meta.value?.version);
  }, [
    started,
    tab.id,
    file,
    signal,
    loadPage,
    loadAll,
    prepareRenderer,
    canRead,
    mode,
    selected,
    meta.value?.version,
  ]);

  // Restore scroll position in preview mode (including smooth ratio restoration after leaving edit mode).
  useEffect(() => {
    if (fileViewMode !== "file" || isEditing) return;
    const body = scrollportRef.current;
    if (!hasContent || body === null || state === undefined) return;
    if (pendingPreviewScrollRatioRef.current !== null) {
      const ratio = pendingPreviewScrollRatioRef.current;
      pendingPreviewScrollRatioRef.current = null;
      const frame = requestAnimationFrame(() => {
        const target = Math.round(Math.max(0, body.scrollHeight - body.clientHeight) * ratio);
        body.scrollTop = target;
        actions.scrolled(tab.id, target);
      });
      return () => cancelAnimationFrame(frame);
    }
    if (mode === "text-pages" && line !== undefined && current?.revision !== navigation.revision)
      return;
    body.scrollTop = Math.max(body.scrollTop, state.scrollTop);
    if (
      mode === "text-pages" &&
      body.scrollTop + 1 < state.scrollTop &&
      current !== undefined &&
      !current.eof &&
      !current.loading &&
      current.failure === undefined &&
      canRead
    ) {
      loadPage(tab.id, file, loadedThrough + 1, signal, meta.value?.version);
    }
  }, [hasContent, selected?.id, pages, current?.revision, fileViewMode, isEditing]);

  // Answer a navigation once.
  useEffect(() => {
    if (isEditing) return;
    const body = scrollportRef.current;
    if (current === undefined || body === null || current.revision === navigation.revision) return;
    if (line === undefined || mode !== "text-pages" || selected?.sourceLines !== true) {
      actions.navigated(tab.id, navigation.revision);
      return;
    }
    if (line > loadedThrough && !current.eof) {
      if (!current.loading && current.failure === undefined && canRead) {
        loadPage(tab.id, file, loadedThrough + 1, signal, meta.value?.version);
      }
      return;
    }
    const landed = scrollToLine(body, line);
    if (!landed && line <= loadedThrough) return;
    actions.navigated(tab.id, navigation.revision);
    actions.scrolled(tab.id, body.scrollTop);
  }, [
    isEditing,
    navigation.revision,
    line,
    loadedThrough,
    current?.eof,
    current?.loading,
    current?.failure,
    started,
    selected?.id,
    mode,
    file,
    canRead,
    meta.value?.version,
  ]);

  const rendererReload = useCallback((): void => {
    if (canRead && selected !== undefined)
      prepareRenderer(tab.id, signal, selected.id, meta.value?.version, true);
  }, [canRead, prepareRenderer, tab.id, signal, selected?.id, meta.value?.version]);
  const observedVersion = meta.value?.version;
  const changed =
    (current?.version !== undefined &&
      observedVersion !== undefined &&
      observedVersion !== current.version &&
      observedVersion !== current.observedVersion) ||
    state?.resourcesDirty === true;
  const reload = useCallback((): void => {
    if (!canRead) return;
    if (mode === "text-pages") reloadPages(tab.id, file, signal, observedVersion);
    else if (mode === "bytes-complete") reloadAll(tab.id, file, signal, observedVersion);
    else rendererReload();
  }, [
    canRead,
    mode,
    reloadPages,
    reloadAll,
    rendererReload,
    tab.id,
    file,
    signal,
    observedVersion,
  ]);
  useEffect(() => tab.actions.bindCommands({ refresh: reload }), [tab.actions, reload]);

  // Automatic preview refresh pauses while in edit mode (handled separately by external-change reconciliation).
  useEffect(() => {
    if (
      !isEditing &&
      state?.autoRefresh &&
      changed &&
      current !== undefined &&
      !current.loading &&
      meta.status === "live"
    )
      reload();
  }, [isEditing, state?.autoRefresh, changed, current?.loading, meta.status, reload]);

  const content = useMemo((): DocumentContent | undefined => {
    if (mode === "renderer") {
      if (current === undefined) return undefined;
      const revision = current.loadRevision;
      return {
        kind: "renderer",
        revision,
        reload: rendererReload,
        failed: () => {
          actions.rendererFailed(tab.id, revision);
        },
        loaded: (version) => {
          actions.rendered(tab.id, revision, version);
        },
      };
    }
    if (mode === "bytes-complete") {
      return current?.complete === undefined
        ? undefined
        : {
            kind: "bytes",
            data: current.complete.data,
            absolutePath: current.complete.absolutePath,
            changed: () => actions.resourceChanged(tab.id),
          };
    }
    if (current === undefined || loaded.length === 0) return undefined;
    return {
      kind: "text",
      pages: loaded,
      text: loaded
        .filter((page) => page.lines > 0)
        .map((page) => page.text)
        .join("\n"),
      eof: current.eof,
    };
  }, [
    mode,
    loaded,
    current?.complete,
    current?.eof,
    current?.loadRevision,
    rendererReload,
    actions,
    tab.id,
  ]);

  const previewText = content?.kind === "text" ? content.text : undefined;
  const fullText = previewText;
  const selectionEnabled = !isEditing && mode === "text-pages" && content?.kind === "text";
  const selectionLabels = useMemo(
    () => ({
      addToChat: t("selection.addToChat"),
      comment: t("selection.comment"),
      placeholder: t("selection.commentPlaceholder"),
      submit: t("selection.commentSubmit"),
      cancel: t("selection.commentCancel"),
      unavailable: t("selection.commentUnavailable"),
    }),
    [t],
  );
  const handleSelectionAdd = useCallback(
    (draft: SelectionAnnotationDraft, host: Element): boolean => {
      let range: Range | undefined;
      if (draft.anchor !== undefined) {
        range = restoreResponseAnnotationRange(host, draft.anchor, draft.text);
      }
      if (range === undefined && typeof window !== "undefined") {
        const live = window.getSelection();
        if (live !== null && live.rangeCount > 0 && !live.isCollapsed) {
          const candidate = live.getRangeAt(0);
          if (host.contains(candidate.startContainer) && host.contains(candidate.endContainer)) {
            range = candidate;
          }
        }
      }
      const lineRange = resolvePreviewSelectionLineRange(
        host instanceof HTMLElement ? host : bodyRef.current,
        range,
        draft.text,
        fullText,
      );
      return deliverPreviewSelection({
        draft,
        filePath: previewFilePath,
        range: lineRange,
        inputActions,
        destination: panelComposer && { composer: panelComposer, owner, sessionId: file.sessionId },
      });
    },
    [previewFilePath, fullText, inputActions, panelComposer, owner, file.sessionId],
  );
  const previewTextBytes = useMemo(
    () => (previewText !== undefined ? utf8ByteLength(previewText) : undefined),
    [previewText],
  );
  const canEdit = useMemo(
    () =>
      isFileInlineEditable({
        sessionId: file.sessionId,
        path: file.path,
        unviewable,
        isBinaryDocument: isBinaryDoc,
        loadMode: mode,
        sizeBytes,
        textBytes: previewTextBytes,
        remoteBlocked: remoteBlockKey !== undefined,
        metaAvailable: meta.status !== "none",
      }) &&
      hasContent &&
      current?.failure === undefined,
    [
      file.sessionId,
      file.path,
      unviewable,
      isBinaryDoc,
      mode,
      sizeBytes,
      previewTextBytes,
      remoteBlockKey,
      meta.status,
      hasContent,
      current?.failure,
    ],
  );

  const canSplit = canEnableSplitPreview(isMarkdown, containerWidth);
  const splitActive = isEditing && editState.splitPreview && canSplit;
  const tocMode = containerWidth >= DOCKED_TOC_MIN_WIDTH ? "docked" : "overlay";
  const compactHeader = containerWidth > 0 && containerWidth < 560;
  const showShortcutHint = containerWidth >= 660;
  const shortcutLabel = useMemo(() => (isMacPlatform() ? "⌘S" : "Ctrl+S"), []);
  const findShortcutKeys = useMemo(() => (isMacPlatform() ? ["⌘", "F"] : ["Ctrl", "F"]), []);
  const showingChanges =
    change !== undefined && change.diffs.length > 0 && fileViewMode === "changes";
  const canFind =
    showingChanges ||
    (isEditing && !loadingEditSource) ||
    (!isEditing &&
      mode === "text-pages" &&
      hasContent &&
      current?.failure === undefined &&
      remoteBlockKey === undefined);
  const findSearchRootRef = showingChanges ? diffContainerRef : bodyRef;
  const findScrollportRef = showingChanges ? diffContainerRef : scrollportRef;
  const findContentSignature = showingChanges
    ? `changes:${change.diffs.length}:${navigation.revision}`
    : `${selected?.id ?? ""}:${editState.mode}:${loaded.length}:${previewText?.length ?? 0}:${current?.eof ? 1 : 0}`;
  const docFind = useDocumentFind({
    enabled: canFind,
    isEditing: !showingChanges && isEditing,
    editText: editState.draftContent,
    contentSignature: findContentSignature,
    docKey,
    previewRef,
    searchRootRef: findSearchRootRef,
    scrollportRef: findScrollportRef,
    editorTextareaRef,
  });
  const findToolButton = canFind ? (
    <Tooltip label={t("find.open")} shortcutKeys={findShortcutKeys} side="bottom" delayMs={400}>
      <button
        type="button"
        className={css.tool}
        aria-label={t("find.open")}
        aria-pressed={docFind.open}
        data-textpreview-tool="find"
        onClick={docFind.toggleFind}
      >
        <IconSearchOutlineRegular size={15} />
      </button>
    </Tooltip>
  ) : null;

  // Extract Markdown headings for the TOC from current rendered or live-split content.
  const markdownSourceForToc = isMarkdown
    ? isEditing
      ? editState.draftContent
      : (previewText ?? "")
    : "";
  const tocHeadings = useMemo(
    () => (isMarkdown ? extractMarkdownHeadings(markdownSourceForToc) : []),
    [isMarkdown, markdownSourceForToc],
  );
  const showTocControl = isMarkdown && tocHeadings.length >= 2 && (!isEditing || splitActive);

  useEffect(() => {
    if (!showTocControl && tocOpen) setTocOpen(false);
  }, [showTocControl, tocOpen]);

  // Keep active TOC heading synced with the current Markdown scroll container.
  const syncActiveHeading = useCallback(
    (scroller: HTMLElement | null) => {
      if (!isMarkdown || tocHeadings.length < 2 || scroller === null) return;
      const elements = collectRenderedMarkdownHeadings(scroller);
      if (elements.length === 0) return;
      const scrollerTop = scroller.getBoundingClientRect().top;
      let active = 0;
      for (let i = 0; i < elements.length; i += 1) {
        const el = elements[i]!;
        if (el.getBoundingClientRect().top - scrollerTop <= 48) {
          active = i;
        } else {
          break;
        }
      }
      setActiveHeadingIndex((prev) => (prev === active ? prev : active));
    },
    [isMarkdown, tocHeadings.length],
  );

  const scrollSpyFrameRef = useRef<number | null>(null);
  const scheduleScrollSpy = useCallback(
    (scroller: HTMLElement | null) => {
      if (scrollSpyFrameRef.current !== null) return;
      scrollSpyFrameRef.current = requestAnimationFrame(() => {
        scrollSpyFrameRef.current = null;
        syncActiveHeading(scroller);
      });
    },
    [syncActiveHeading],
  );
  useEffect(() => {
    return () => {
      if (scrollSpyFrameRef.current !== null) cancelAnimationFrame(scrollSpyFrameRef.current);
    };
  }, []);

  const handleSelectTocHeading = useCallback(
    (heading: MarkdownHeading) => {
      const scroller = splitActive ? splitPreviewRef.current : scrollportRef.current;
      if (scroller === null) return;
      const elements = collectRenderedMarkdownHeadings(scroller);
      const targetEl = elements[heading.index];
      if (targetEl === undefined) return;
      const scrollerRect = scroller.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const top = Math.max(0, scroller.scrollTop + targetRect.top - scrollerRect.top - 16);
      scroller.scrollTo({ top, behavior: "smooth" });
      setActiveHeadingIndex(heading.index);
    },
    [splitActive],
  );

  // Fetch complete UTF-8 bytes from disk to preserve trailing newlines, BOM, line endings, and exact SHA-256.
  const loadDiskText = useCallback(async (): Promise<
    { readonly text: string; readonly version: string; readonly sha256: string } | undefined
  > => {
    const result = await readAllBytes(file, signal);
    if (signal.aborted || !result.ok) return undefined;
    const decoded = decodeUtf8Text(result.value.data);
    if (decoded === undefined) return undefined;
    const sha256 = await computeSha256Hex(result.value.data);
    if (signal.aborted) return undefined;
    return { text: decoded, version: result.value.version, sha256 };
  }, [file, readAllBytes, signal]);

  const acceptCleanDiskSnapshot = useCallback(
    (snapshot: {
      readonly content: string;
      readonly version: string;
      readonly sha256: string;
    }): void => {
      const next = acceptDiskVersion(editStateRef.current, snapshot);
      editStateRef.current = next;
      actions.clearEditSession(docKey);
      setLocalCleanEdit(next);
      actions.saved(tab.id, snapshot.content, snapshot.version);
      syncSavedVersion(tab.id, signal, snapshot.version);
    },
    [actions, docKey, signal, syncSavedVersion, tab.id],
  );

  // Reconcile external version changes while editing.
  useEffect(() => {
    if (!isEditing || observedVersion === undefined) return;
    const { state: next, shouldAutoReload } = observeExternalVersion(
      editStateRef.current,
      observedVersion,
    );
    if (next !== editStateRef.current) {
      applyEditTransition(() => next);
    }
    if (
      shouldAutoReload &&
      state?.autoRefresh &&
      meta.status === "live" &&
      !loadingEditSourceRef.current &&
      editStateRef.current.saveStatus !== "saving"
    ) {
      const gen = ++diskLoadGenRef.current;
      void loadDiskText().then((disk) => {
        if (
          !disk ||
          signal.aborted ||
          diskLoadGenRef.current !== gen ||
          editStateRef.current.mode !== "edit" ||
          editStateRef.current.saveStatus === "saving"
        ) {
          return;
        }
        // Re-check dirty state after async fetch so edits typed during the fetch are never overwritten.
        if (isEditDirty(editStateRef.current)) {
          const reconciled = observeExternalVersion(editStateRef.current, disk.version);
          if (reconciled.state !== editStateRef.current) {
            applyEditTransition(() => reconciled.state);
          }
          return;
        }
        applyEditTransition((prev) =>
          acceptDiskVersion(prev, {
            content: disk.text,
            version: disk.version,
            sha256: disk.sha256,
          }),
        );
        actions.saved(tab.id, disk.text, disk.version);
        syncSavedVersion(tab.id, signal, disk.version);
      });
    }
  }, [
    isEditing,
    observedVersion,
    state?.autoRefresh,
    meta.status,
    loadDiskText,
    applyEditTransition,
    actions,
    syncSavedVersion,
    tab.id,
    signal,
  ]);

  const handleEnterEdit = useCallback(async () => {
    if (!canEdit || isEditing || loadingEditSourceRef.current) return;
    const gen = ++diskLoadGenRef.current;
    setOpenError(undefined);
    setEditorInitialScrollRatio(scrollRatioOf(scrollportRef.current));
    if (
      mode === "bytes-complete" &&
      current?.complete !== undefined &&
      (observedVersion === undefined || current.complete.version === observedVersion)
    ) {
      const decoded = decodeUtf8Text(current.complete.data);
      if (decoded !== undefined) {
        const sha256 = await computeSha256Hex(current.complete.data);
        if (signal.aborted || diskLoadGenRef.current !== gen) return;
        applyEditTransition((prev) =>
          enterEditMode(prev, {
            content: decoded,
            version: current.complete?.version ?? observedVersion,
            sha256,
          }),
        );
        return;
      }
    }
    loadingEditSourceRef.current = true;
    setLoadingEditSource(true);
    try {
      const disk = await loadDiskText();
      if (signal.aborted || diskLoadGenRef.current !== gen) return;
      if (disk === undefined) {
        setOpenError(t("saveError.notText"));
        return;
      }
      applyEditTransition((prev) =>
        enterEditMode(prev, {
          content: disk.text,
          version: disk.version,
          sha256: disk.sha256,
        }),
      );
    } finally {
      if (!signal.aborted && diskLoadGenRef.current === gen) {
        loadingEditSourceRef.current = false;
        setLoadingEditSource(false);
      }
    }
  }, [
    canEdit,
    isEditing,
    mode,
    current?.complete,
    observedVersion,
    applyEditTransition,
    loadDiskText,
    signal,
    t,
  ]);

  const completeExitToPreview = useCallback(() => {
    diskLoadGenRef.current += 1;
    loadingEditSourceRef.current = false;
    setLoadingEditSource(false);
    pendingPreviewScrollRatioRef.current = scrollRatioOf(editorTextareaRef.current);
    applyEditTransition((prev) => exitEditMode(prev));
  }, [applyEditTransition]);

  const handleSave = useCallback(
    async (force = false): Promise<boolean> => {
      const snapshot = editStateRef.current;
      if (
        snapshot.mode !== "edit" ||
        snapshot.saveStatus === "saving" ||
        loadingEditSourceRef.current
      ) {
        return false;
      }
      const contentToSave = restoreLineEnding(snapshot.draftContent, snapshot.lineEnding);
      if (contentToSave.includes("\0")) {
        applyEditTransition((prev) => applySaveError(prev, t("saveError.notText")));
        return false;
      }
      if (utf8ByteLength(contentToSave) > MAX_INLINE_EDIT_BYTES) {
        applyEditTransition((prev) => applySaveError(prev, t("saveError.tooLarge")));
        return false;
      }
      const saveGen = ++diskLoadGenRef.current;
      applyEditTransition((prev) => beginSave(prev));
      try {
        const result = await writeFile(
          {
            sessionId: file.sessionId,
            path: file.path,
            content: contentToSave,
            expectedVersion: snapshot.baseVersion,
            expectedSha256: snapshot.baseSha256,
            force,
          },
          signal,
        );
        if (signal.aborted || diskLoadGenRef.current !== saveGen) return false;
        if (!result.ok) {
          applyEditTransition((prev) => applySaveConflict(prev, result));
          return false;
        }
        const next = applySaveSuccess(editStateRef.current, {
          savedContent: snapshot.draftContent,
          version: result.version,
          sha256: result.sha256,
        });
        editStateRef.current = next;
        if (isEditDirty(next)) {
          setLocalCleanEdit(undefined);
          actions.setEditSession(docKey, next);
        } else {
          actions.clearEditSession(docKey);
          setLocalCleanEdit(next);
        }
        actions.saved(tab.id, contentToSave, result.version);
        syncSavedVersion(tab.id, signal, result.version);
        if (savedBadgeTimerRef.current !== undefined) {
          window.clearTimeout(savedBadgeTimerRef.current);
        }
        savedBadgeTimerRef.current = window.setTimeout(() => {
          setLocalCleanEdit((prev) => (prev !== undefined ? clearSavedBadge(prev) : undefined));
        }, 2400);
        return true;
      } catch (error: unknown) {
        if (signal.aborted || diskLoadGenRef.current !== saveGen) return false;
        applyEditTransition((prev) => applySaveError(prev, saveErrorMessage(t, error)));
        return false;
      }
    },
    [
      actions,
      applyEditTransition,
      docKey,
      file.path,
      file.sessionId,
      signal,
      syncSavedVersion,
      t,
      tab.id,
      writeFile,
    ],
  );

  const handleReloadDiskVersion = useCallback(async () => {
    if (editStateRef.current.saveStatus === "saving" || loadingEditSourceRef.current) return;
    const conflict = editStateRef.current.conflict;
    if (conflict?.kind === "save-conflict" && conflict.currentContent !== undefined) {
      diskLoadGenRef.current += 1;
      acceptCleanDiskSnapshot({
        content: conflict.currentContent,
        version: conflict.currentVersion,
        sha256: conflict.currentSha256,
      });
      return;
    }
    const gen = ++diskLoadGenRef.current;
    loadingEditSourceRef.current = true;
    setLoadingEditSource(true);
    try {
      const disk = await loadDiskText();
      if (
        !disk ||
        signal.aborted ||
        diskLoadGenRef.current !== gen ||
        editStateRef.current.mode !== "edit"
      ) {
        return;
      }
      acceptCleanDiskSnapshot({
        content: disk.text,
        version: disk.version,
        sha256: disk.sha256,
      });
    } finally {
      if (!signal.aborted && diskLoadGenRef.current === gen) {
        loadingEditSourceRef.current = false;
        setLoadingEditSource(false);
      }
    }
  }, [acceptCleanDiskSnapshot, loadDiskText, signal]);

  const handleModeSwitch = useCallback(
    (nextMode: DocumentPaneMode) => {
      if (nextMode === "edit") {
        void handleEnterEdit();
        return;
      }
      if (isEditDirty(editStateRef.current)) {
        setPendingLeaveAction("to-preview");
        return;
      }
      completeExitToPreview();
    },
    [completeExitToPreview, handleEnterEdit],
  );

  const handleFileViewChange = useCallback(
    (nextView: FileViewMode) => {
      if (nextView === "changes" && isEditDirty(editStateRef.current)) {
        setPendingLeaveAction("to-changes");
        return;
      }
      if (nextView === "changes" && editStateRef.current.mode === "edit") {
        completeExitToPreview();
      }
      setFileView({ revision: navigation.revision, mode: nextView });
    },
    [completeExitToPreview, navigation.revision],
  );

  const handleRequestDiscard = useCallback(() => {
    if (!isEditDirty(editStateRef.current)) return;
    setPendingLeaveAction("discard");
  }, []);

  const executePendingDiscard = useCallback(() => {
    const action = pendingLeaveAction;
    setPendingLeaveAction(null);
    if (action === "to-preview") {
      completeExitToPreview();
    } else if (action === "to-changes") {
      completeExitToPreview();
      setFileView({ revision: navigation.revision, mode: "changes" });
    } else if (action === "discard") {
      if (editStateRef.current.conflict !== undefined) {
        void handleReloadDiskVersion();
      } else {
        const next = discardDraft(editStateRef.current);
        editStateRef.current = next;
        actions.clearEditSession(docKey);
        setLocalCleanEdit(next);
      }
    }
  }, [
    actions,
    completeExitToPreview,
    docKey,
    handleReloadDiskVersion,
    navigation.revision,
    pendingLeaveAction,
  ]);

  const executePendingSave = useCallback(async () => {
    const action = pendingLeaveAction;
    const ok = await handleSave(false);
    if (!ok) {
      // Conflict or error surfaced inside the editor; close modal so the user can inspect the banner.
      setPendingLeaveAction(null);
      return;
    }
    setPendingLeaveAction(null);
    if (action === "to-preview") {
      completeExitToPreview();
    } else if (action === "to-changes") {
      completeExitToPreview();
      setFileView({ revision: navigation.revision, mode: "changes" });
    }
  }, [completeExitToPreview, handleSave, navigation.revision, pendingLeaveAction]);

  const viewTabs = canViewChanges ? (
    <FileChangeTabs
      id={`file-changes-${tab.id}`}
      value={fileViewMode}
      onChange={handleFileViewChange}
      t={t}
    />
  ) : null;

  const splitPreviewContent = useMemo<DocumentContent>(
    () => ({
      kind: "text",
      pages: [
        {
          offset: 1,
          text: editState.draftContent,
          lines:
            editState.draftContent.length === 0 ? 0 : editState.draftContent.split("\n").length,
        },
      ],
      text: editState.draftContent,
      eof: true,
    }),
    [editState.draftContent],
  );

  const unsavedModal = (
    <Modal
      open={pendingLeaveAction !== null}
      onClose={() => setPendingLeaveAction(null)}
      title={t("unsaved.title")}
      description={t("unsaved.description")}
      closeLabel={t("unsaved.close")}
      footer={
        <div className={css.modalFooter}>
          <button
            type="button"
            className={css.modalDanger}
            data-textpreview-unsaved-discard
            onClick={executePendingDiscard}
          >
            {t("unsaved.discard")}
          </button>
          <div className={css.modalFooterRight}>
            <Button
              variant="ghost"
              size="sm"
              data-textpreview-unsaved-cancel
              onClick={() => setPendingLeaveAction(null)}
            >
              {t("unsaved.cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={editState.saveStatus === "saving" || loadingEditSource}
              data-textpreview-unsaved-save
              onClick={() => {
                void executePendingSave();
              }}
            >
              {editState.saveStatus === "saving" ? t("edit.saving") : t("unsaved.save")}
            </Button>
          </div>
        </div>
      }
    />
  );

  if (showingChanges) {
    return (
      <div
        ref={previewRef}
        className={css.preview}
        data-textpreview-state="changes"
        data-textpreview-url={tab.contentId}
      >
        <div className={clsx(css.header, compactHeader && css.headerCompact)}>
          {pathLabel}
          <div className={css.headerControls}>
            {viewTabs}
            {findToolButton}
            {renderSlot("sidebar.right.tab.document.actions", fileOwner)}
          </div>
        </div>
        <div className={css.stage}>
          {docFind.open && (
            <DocumentFindBar
              query={docFind.query}
              matchCase={docFind.matchCase}
              matchCount={docFind.matchCount}
              activeIndex={docFind.activeIndex}
              truncated={docFind.truncated}
              inputRef={docFind.inputRef}
              onQueryChange={docFind.setQuery}
              onToggleMatchCase={docFind.toggleMatchCase}
              onNext={docFind.nextMatch}
              onPrev={docFind.prevMatch}
              onClose={docFind.closeFind}
              t={t}
            />
          )}
          <div ref={diffContainerRef} className={css.changesHost} data-textpreview-changes-body>
            <FileChangeDiffView change={change} t={t} />
          </div>
        </div>
        {unsavedModal}
      </div>
    );
  }

  if (directoryTarget !== undefined && !directoryRedirectFailed) {
    return (
      <div ref={previewRef} className={css.preview} data-textpreview-state="loading">
        <div className={clsx(css.header, compactHeader && css.headerCompact)}>
          {pathLabel}
          <div className={css.headerControls}>{viewTabs}</div>
        </div>
        <div className={clsx(css.status, css.loadingBody)}>
          <LoadingIndicator label={loadingLabel} />
        </div>
      </div>
    );
  }

  if (selected === undefined && unviewable) {
    const { name: unsupportedName } = pathPartsOf(displayPath);
    const spec = fileSpecLine(unsupportedName, meta.value?.bytes);
    return (
      <div
        ref={previewRef}
        className={css.preview}
        data-textpreview-state="unsupported"
        data-textpreview-url={tab.contentId}
      >
        <div className={clsx(css.header, compactHeader && css.headerCompact)}>
          {pathLabel}
          <div className={css.headerControls}>
            {viewTabs}
            {renderSlot("sidebar.right.tab.document.actions", fileOwner)}
          </div>
        </div>
        <div className={css.body} data-textpreview-body>
          <div className={css.empty} data-textpreview-unsupported>
            <div className={css.emptyGlyph}>
              <FileTypeIcon kind={classifyFileType(unsupportedName)} size={32} />
            </div>
            <div className={css.emptyMeta}>
              <p className={css.emptyTitle}>{unsupportedName}</p>
              {spec !== null && <p className={css.emptySpec}>{spec}</p>}
            </div>
            <p className={css.emptyLine}>{t("unsupportedFile")}</p>
            <div className={css.emptyActions}>
              {renderSlot("sidebar.right.tab.document.unpreviewable", fileOwner)}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (remoteBlockKey !== undefined) {
    const { name: blockedName } = pathPartsOf(displayPath);
    return (
      <div
        ref={previewRef}
        className={css.preview}
        data-textpreview-state="text"
        data-textpreview-url={tab.contentId}
      >
        <div className={clsx(css.header, compactHeader && css.headerCompact)}>
          {pathLabel}
          <div className={css.headerControls}>{viewTabs}</div>
        </div>
        <div className={css.body} data-textpreview-body>
          <div className={css.empty} data-textpreview-failed="remote/workspace-files-unsupported">
            <FileTypeIcon
              kind={classifyFileType(blockedName)}
              size={36}
              className={css.emptyIcon}
            />
            <p className={css.emptyLine}>{t(remoteBlockKey)}</p>
          </div>
        </div>
      </div>
    );
  }

  if (state === undefined || selected === undefined) {
    return (
      <div ref={previewRef} className={css.preview} data-textpreview-state="loading">
        <div className={clsx(css.header, compactHeader && css.headerCompact)}>
          {pathLabel}
          <div className={css.headerControls}>{viewTabs}</div>
        </div>
        <div className={clsx(css.status, css.loadingBody)}>
          {meta.status === "none" ? (
            <p className={css.statusLine}>{t("resourceUnavailable")}</p>
          ) : (
            <LoadingIndicator label={loadingLabel} />
          )}
        </div>
      </div>
    );
  }

  const next = loadedThrough + 1;
  const { name } = pathPartsOf(displayPath);
  const loadNext = (): void => {
    if (!canRead || current?.loading || current?.eof) return;
    loadPage(tab.id, file, next, signal, meta.value?.version);
  };

  return (
    <div
      ref={previewRef}
      className={css.preview}
      data-textpreview-state="text"
      data-textpreview-mode={editState.mode}
      data-textpreview-url={tab.contentId}
      data-document-preview={selected.id}
    >
      {!isEditing && meta.failure !== undefined && hasContent ? (
        <p className={css.changed} data-textpreview-meta-failed={meta.failure.code}>
          <span>{failureLine(t, meta.failure)}</span>
          <button type="button" className={css.action} data-textpreview-reload-now onClick={reload}>
            {t("reloadNow")}
          </button>
        </p>
      ) : (
        !isEditing &&
        changed && (
          <p className={css.changed} data-textpreview-changed>
            <span>{t("changed")}</span>
            <button
              type="button"
              className={css.action}
              data-textpreview-reload-now
              onClick={reload}
            >
              {t("reloadNow")}
            </button>
          </p>
        )
      )}
      <div className={clsx(css.header, compactHeader && css.headerCompact)}>
        {pathLabel}
        <div className={css.headerControls}>
          {showTocControl && (
            <Tooltip label={t("toc.toggle")} side="bottom" delayMs={400}>
              <button
                ref={tocButtonRef}
                type="button"
                className={clsx(css.tocButton, compactHeader && css.tocButtonCompact)}
                aria-label={t("toc.toggle")}
                aria-pressed={tocOpen}
                aria-expanded={tocOpen}
                data-textpreview-tool="toc"
                onClick={() => setTocOpen((open) => !open)}
              >
                <IconFlatListOutlineRegular size={14} />
                {!compactHeader && <span>{t("toc.toggle")}</span>}
              </button>
            </Tooltip>
          )}
          {viewTabs}
          {canEdit && (
            <SegmentedControl<DocumentPaneMode>
              id={`doc-mode-${tab.id}`}
              value={editState.mode}
              options={[
                { value: "preview", label: t("mode.preview") },
                { value: "edit", label: t("mode.edit") },
              ]}
              onChange={handleModeSwitch}
              label={t("mode.label")}
              disabled={loadingEditSource || editState.saveStatus === "saving"}
              className={css.modeSwitch}
            />
          )}
          {isEditing ? (
            <div className={css.editActionGroup}>
              {canSplit && (
                <Tooltip label={t("edit.splitPreview")} side="bottom" delayMs={400}>
                  <button
                    type="button"
                    className={css.tool}
                    aria-label={t("edit.splitPreview")}
                    aria-pressed={editState.splitPreview}
                    data-textpreview-tool="split-preview"
                    onClick={() => applyEditTransition((prev) => toggleSplitPreview(prev))}
                  >
                    <IconCompareSplitOutlineRegular size={15} />
                  </button>
                </Tooltip>
              )}
              {dirty && (
                <button
                  type="button"
                  className={css.discardButton}
                  disabled={loadingEditSource || editState.saveStatus === "saving"}
                  data-textpreview-discard
                  onClick={handleRequestDiscard}
                >
                  {t("edit.discard")}
                </button>
              )}
              {!dirty && editState.saveStatus === "saved" ? (
                <span className={css.savedChip} role="status" data-textpreview-saved>
                  <IconCheckOutlineRegular size={13} />
                  <span>{t("edit.saved")}</span>
                </span>
              ) : (
                <button
                  type="button"
                  className={css.saveButton}
                  disabled={!dirty || loadingEditSource || editState.saveStatus === "saving"}
                  data-textpreview-save
                  onClick={() => {
                    void handleSave(false);
                  }}
                >
                  <span>
                    {editState.saveStatus === "saving" ? t("edit.saving") : t("edit.save")}
                  </span>
                  {showShortcutHint && editState.saveStatus !== "saving" && (
                    <span className={css.saveShortcut}>{shortcutLabel}</span>
                  )}
                </button>
              )}
            </div>
          ) : (
            <>
              {candidates.length > 1 && (
                <Menu
                  open={menuOpen}
                  anchor={
                    <button
                      type="button"
                      className={clsx(css.tool, css.viewerTool)}
                      aria-label={t("openWith")}
                      title={selected.title()}
                      data-document-viewer-menu
                      onClick={() => {
                        setMenuOpen((value) => !value);
                      }}
                    >
                      {selected.title()}
                    </button>
                  }
                  items={candidates.map((candidate) => ({
                    id: candidate.id,
                    label: candidate.title(),
                  }))}
                  selectedId={selected.id}
                  onSelect={(id) => {
                    actions.selected(tab.id, id);
                    setMenuOpen(false);
                  }}
                  onClose={() => {
                    setMenuOpen(false);
                  }}
                  align="end"
                  portal
                  dense
                />
              )}
              {selected.wrap === true && (
                <Tooltip
                  label={t(state.wrap ? "wrap.disable" : "wrap.enable")}
                  side="bottom"
                  delayMs={500}
                >
                  <button
                    type="button"
                    className={css.tool}
                    aria-pressed={state.wrap}
                    aria-label={t("wrap.aria")}
                    data-textpreview-tool="wrap"
                    onClick={() => {
                      actions.toggledWrap(tab.id);
                    }}
                  >
                    {state.wrap ? <IconNowrapFillRegular /> : <IconWrapFillRegular />}
                  </button>
                </Tooltip>
              )}
              {content !== undefined &&
                renderSlot(
                  "sidebar.right.tab.document.action",
                  { content },
                  { entryKey: selected.id, hookContext: useTabInfo },
                )}
            </>
          )}
          <span hidden>
            <Tooltip
              label={t(state.autoRefresh ? "autoRefresh.disable" : "autoRefresh.enable")}
              side="bottom"
              delayMs={500}
            >
              <button
                type="button"
                className={css.tool}
                aria-label={t("autoRefresh")}
                aria-pressed={state.autoRefresh}
                data-textpreview-tool="auto-refresh"
                onClick={() => {
                  actions.toggledAutoRefresh(tab.id);
                }}
              >
                {state.autoRefresh ? <IconPauseOutlineRegular /> : <IconPlayOutlineRegular />}
              </button>
            </Tooltip>
          </span>
          {/* Preview and file-tree refresh controls own different reload lifecycles and locale namespaces. */}
          {/* jscpd:ignore-start */}
          {!isEditing && (
            <Tooltip
              label={t("reload")}
              shortcutKeys={tab.refreshShortcut?.keys}
              side="bottom"
              delayMs={500}
            >
              <button
                type="button"
                className={css.tool}
                aria-label={t("reload")}
                data-textpreview-tool="reload"
                aria-keyshortcuts={tab.refreshShortcut?.aria}
                onClick={reload}
              >
                <IconRefreshOutlineRegular />
              </button>
            </Tooltip>
          )}
          {/* jscpd:ignore-end */}
          {findToolButton}
          {renderSlot("sidebar.right.tab.document.actions", fileOwner)}
        </div>
      </div>

      {isEditing && editState.conflict !== undefined && (
        <div className={css.conflictBar} role="alert" data-textpreview-conflict>
          <span className={css.conflictText}>
            <IconWarningTriangleOutlineRegular size={15} className={css.conflictIcon} />
            <span>
              {editState.conflict.kind === "save-conflict"
                ? t("conflict.saveTitle")
                : t("conflict.externalTitle")}
            </span>
          </span>
          <div className={css.conflictActions}>
            <button
              type="button"
              className={css.action}
              disabled={loadingEditSource || editState.saveStatus === "saving"}
              data-textpreview-conflict-reload
              onClick={() => {
                void handleReloadDiskVersion();
              }}
            >
              {t("conflict.reloadDisk")}
            </button>
            <button
              type="button"
              className={css.saveButton}
              disabled={loadingEditSource || editState.saveStatus === "saving"}
              data-textpreview-conflict-overwrite
              onClick={() => {
                void handleSave(true);
              }}
            >
              {t("conflict.forceOverwrite")}
            </button>
          </div>
        </div>
      )}

      {isEditing && editState.saveError !== undefined && (
        <div className={css.errorBar} role="alert" data-textpreview-save-error>
          <span>{editState.saveError}</span>
        </div>
      )}

      <div className={css.stage}>
        {docFind.open && (
          <DocumentFindBar
            query={docFind.query}
            matchCase={docFind.matchCase}
            matchCount={docFind.matchCount}
            activeIndex={docFind.activeIndex}
            truncated={docFind.truncated}
            partialContent={!isEditing && mode === "text-pages" && current?.eof === false}
            onLoadMore={loadNext}
            inputRef={docFind.inputRef}
            onQueryChange={docFind.setQuery}
            onToggleMatchCase={docFind.toggleMatchCase}
            onNext={docFind.nextMatch}
            onPrev={docFind.prevMatch}
            onClose={docFind.closeFind}
            t={t}
          />
        )}
        {tocOpen && showTocControl && (
          <MarkdownToc
            headings={tocHeadings}
            activeIndex={activeHeadingIndex}
            mode={tocMode}
            triggerRef={tocButtonRef}
            onSelect={handleSelectTocHeading}
            onClose={() => setTocOpen(false)}
            t={t}
          />
        )}

        {loadingEditSource ? (
          <div className={clsx(css.status, css.loadingBody)}>
            <LoadingIndicator label={t("edit.loadingFull")} />
          </div>
        ) : isEditing ? (
          <div className={css.splitContainer} data-textpreview-split={splitActive ? "" : undefined}>
            <div className={clsx(css.editorPane, splitActive && css.splitPane)}>
              <InlineTextEditor
                value={editState.draftContent}
                onChange={(value) => applyEditTransition((prev) => updateDraft(prev, value))}
                onSave={() => {
                  void handleSave(false);
                }}
                disabled={editState.saveStatus === "saving"}
                dirty={dirty}
                saveStatus={editState.saveStatus}
                saveError={editState.saveError}
                initialScrollRatio={editorInitialScrollRatio}
                textareaRef={editorTextareaRef}
                findMatches={docFind.open ? docFind.editMatches : undefined}
                activeFindIndex={docFind.activeIndex}
                t={t}
              />
            </div>
            {splitActive && (
              <div
                ref={splitPreviewRef}
                className={css.splitPreviewPane}
                data-textpreview-split-preview
                onScroll={() => scheduleScrollSpy(splitPreviewRef.current)}
              >
                {renderSlot(
                  "sidebar.right.tab.document",
                  {
                    resourceAddress: tab.contentId,
                    content: splitPreviewContent,
                    wrap: state.wrap,
                    scrollportRef: () => undefined,
                    addResource: add,
                    setResources: set,
                  },
                  {
                    entryKey: MARKDOWN_BODY_ID,
                    hookContext: useTabInfo,
                  },
                )}
              </div>
            )}
          </div>
        ) : (
          <div
            ref={bindBody}
            className={clsx(css.body, state.wrap && css.wrap)}
            data-textpreview-body
            data-selection-answer={selectionEnabled ? "preview-document" : undefined}
            data-textpreview-wrap={state.wrap ? "" : undefined}
            onScrollCapture={(event) => {
              const body = scrollportRef.current;
              /* v8 ignore next -- callback refs bind the scrollport during commit, before user input. */
              if (body === null) return;
              if (event.target !== body) return;
              if (isMarkdown && tocHeadings.length >= 2) {
                scheduleScrollSpy(body);
              }
              const clamped =
                body.scrollTop >= body.scrollHeight - body.clientHeight - 1 &&
                body.scrollTop < state.scrollTop;
              if (!clamped) actions.scrolled(tab.id, body.scrollTop);
              if (
                mode === "text-pages" &&
                current?.failure === undefined &&
                body.clientHeight > 0 &&
                body.scrollTop + body.clientHeight >= body.scrollHeight - 1
              )
                loadNext();
            }}
          >
            {mode !== "renderer" && !hasContent && current?.failure === undefined && (
              <LoadingIndicator label={loadingLabel} />
            )}
            {content !== undefined &&
              renderSlot(
                "sidebar.right.tab.document",
                {
                  resourceAddress: tab.contentId,
                  content,
                  wrap: state.wrap,
                  scrollportRef: bindScrollport,
                  addResource: add,
                  setResources: set,
                },
                {
                  entryKey: selected.id,
                  hookContext: useTabInfo,
                  fallback: (
                    <p className={css.statusLine}>
                      {t("rendererUnavailable", { name: selected.title() })}
                    </p>
                  ),
                },
              )}
            {current?.failure !== undefined &&
              (hasContent ? (
                <p className={css.statusLine} data-textpreview-failed={current.failure.code}>
                  <span>{failureLine(t, current.failure)}</span>
                  <button
                    type="button"
                    className={css.action}
                    data-textpreview-retry
                    onClick={loadNext}
                  >
                    {t("retry")}
                  </button>
                </p>
              ) : (
                <div className={css.empty} data-textpreview-failed={current.failure.code}>
                  {emptyFailureRecourse(current.failure) === "open" ? (
                    <>
                      <div className={css.emptyGlyph}>
                        <FileTypeIcon kind={classifyFileType(name)} size={32} />
                      </div>
                      <div className={css.emptyMeta}>
                        <p className={css.emptyTitle}>{name}</p>
                        {fileSpecLine(name, meta.value?.bytes) !== null && (
                          <p className={css.emptySpec}>{fileSpecLine(name, meta.value?.bytes)}</p>
                        )}
                      </div>
                    </>
                  ) : (
                    <FileTypeIcon
                      kind={classifyFileType(name)}
                      size={36}
                      className={css.emptyIcon}
                    />
                  )}
                  <p className={css.emptyLine}>{failureLine(t, current.failure)}</p>
                  {emptyFailureRecourse(current.failure) === "open" && (
                    <div className={css.emptyActions}>
                      {renderSlot("sidebar.right.tab.document.unpreviewable", fileOwner)}
                    </div>
                  )}
                  {emptyFailureRecourse(current.failure) === "retry" && (
                    <button
                      type="button"
                      className={css.retry}
                      data-textpreview-retry
                      onClick={reload}
                    >
                      <IconRefreshOutlineRegular size={14} />
                      {t("retry")}
                    </button>
                  )}
                </div>
              ))}
            {mode === "text-pages" &&
              current !== undefined &&
              loaded.length > 0 &&
              !current.eof &&
              current.failure === undefined && (
                <button
                  type="button"
                  className={css.more}
                  disabled={current.loading}
                  data-textpreview-more
                  onClick={loadNext}
                >
                  {current.loading ? (
                    <LoadingIndicator inline label={t("loading")} />
                  ) : (
                    t("loadMore")
                  )}
                </button>
              )}
          </div>
        )}
      </div>
      {unsavedModal}
      {selectionEnabled && (
        <SelectionActions
          key={JSON.stringify({
            tab: tab.id,
            content: tab.contentId,
            renderer: selected.id,
            owner,
          })}
          // Above fullscreen panes (40), floating files (60) and preview chat (80), below menus.
          portalZIndex={90}
          labels={selectionLabels}
          onAdd={handleSelectionAdd}
          container={bodyRef}
        />
      )}
    </div>
  );
}
