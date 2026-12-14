/**
 * The text preview's body: a file's content, or the reason it is not showing.
 *
 * Two sources meet here. The standard `useResource` hook gives the file's
 * metadata — its version — and this type's
 * own store holds the content it read through its face. Metadata changes reload
 * the current preview while automatic refresh is enabled. A failed metadata frame — the file gone, its
 * workspace unknown — takes the same bar's place over the pages already loaded,
 * with the same reload. The type's controls, viewer choice, wrap and reload, sit at the end of
 * the path row; the Sidebar's strip carries none of them.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import clsx from "clsx";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type {
  InjectFace,
  PropsLocale,
  PropsRenderSlots,
  PropsRuntime,
  PropsStore,
} from "@deepseek-ai/dsh-client-ui-slots";
import {
  FileTypeIcon,
  IconNowrapFillRegular,
  IconPauseOutlineRegular,
  IconPlayOutlineRegular,
  IconRefreshOutlineRegular,
  IconWrapFillRegular,
  Menu,
  PathLabel,
  Tooltip,
  classifyFileType,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { fileAddressFor, pathPartsOf, relativizeToCwd } from "@deepseek-ai/dsh-util-workspace-path";
import type { TextInjected } from "./face.ts";
import { PreviewReviewDock } from "./PreviewReviewDock.tsx";
import { PreviewSelectionToolbar } from "./PreviewSelectionToolbar.tsx";
import { sharedReviewDockStore } from "./review-dock-store.ts";
import {
  emptyFailureRecourse,
  failureLine,
  remoteWorkspacePreviewBlockKey,
  type RemoteHostWorkspaceCapabilities,
} from "./failure-line.ts";
import { LoadingIndicator } from "./LoadingIndicator.tsx";
import { hostFileOf } from "./rpc.ts";
import type { TextStore } from "./store.ts";
import type { DocumentContent } from "./document/contract.ts";
import { binaryDocumentPath, matchingDocumentPreviews } from "./document/registry.ts";
import type { DocumentPreviewDefinition } from "./document/registry.ts";
import { unviewableBinaryPath } from "./document/unviewable.ts";
import { FileChangeDiffView, FileChangeTabs, type FileViewMode } from "./document/change-view.tsx";
import { PLAIN_BODY_ID } from "./text/index.ts";
import { loadedPages, lastLineLoaded, scrollToLine } from "./text/lines.ts";
import css from "./TextPreview.module.css";

export { linesOf, loadedPages, lastLineLoaded, scrollToLine } from "./text/lines.ts";
export type { LoadedPage } from "./text/lines.ts";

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

/** Private registration inputs; the framework binds the registry source to useDocumentPreviews. */
export interface TextPreviewInjected extends TextInjected {
  readonly openExternal: (
    sessionId: import("@deepseek-ai/dsh-session/types").SessionId,
    path: string,
    signal: AbortSignal,
  ) => Promise<void>;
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

/** Minimal structural bridge to session-provided composer input actions. */
interface ComposerInputBridge {
  captureInsertion(placement?: "end"): {
    readonly start: number;
    readonly end: number;
    readonly draftRev: number;
  };
  insertText(
    text: string,
    span: { readonly start: number; readonly end: number; readonly draftRev: number },
  ): boolean;
  focus?(placement?: "end"): void;
  submit(): void;
}

function focusFallbackComposer(): void {
  const editable = document.querySelector<HTMLElement>(
    '[data-composer-card] [contenteditable="true"]',
  );
  editable?.focus();
}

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
    useDocumentPreviews,
    renderSlot,
    t,
    addResource,
    setResources,
    openExternal,
  } = props;
  const inputActions = (props as unknown as { readonly inputActions?: ComposerInputBridge })
    .inputActions;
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
  const candidates = useMemo(() => {
    const matched = matchingDocumentPreviews(definitions, file.path);
    if (matched.length > 0 && binaryDocumentPath(definitions, file.path)) return matched;
    if (matched.length === 0 && unviewable) return matched;
    const fallback = definitions.find((definition) => definition.id === PLAIN_BODY_ID);
    return fallback === undefined ? matched : [...matched, fallback];
  }, [definitions, file.path, unviewable]);
  const selected =
    candidates.find((candidate) => candidate.id === state?.rendererId) ?? candidates[0];
  const mode = selected?.loading;
  const contentRendererId = mode === "renderer" ? selected?.id : undefined;
  const current =
    (state?.mode ?? "text-pages") === mode && state?.contentRendererId === contentRendererId
      ? state
      : undefined;
  const add = useCallback(
    (address: string) => {
      addResource(tab.id, address, signal);
    },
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
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const scrollportRef = useRef<HTMLElement | null>(null);
  const storedScrollTopRef = useRef(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const absolutePath = meta.value?.absolutePath ?? current?.complete?.absolutePath;
  const displayPath = absolutePath ?? file.path;
  const reviewFilePath = useMemo(() => relativizeToCwd(displayPath, cwd), [displayPath, cwd]);
  const deliverToComposer = useCallback(
    (payload: string, autoSubmit: boolean): boolean => {
      if (inputActions === undefined) return false;
      const span = inputActions.captureInsertion("end");
      const text = span.start > 0 ? `\n\n${payload}` : payload;
      const inserted = inputActions.insertText(text, span);
      if (!inserted) return false;
      if (autoSubmit) {
        inputActions.submit();
      } else if (typeof inputActions.focus === "function") {
        inputActions.focus("end");
      } else {
        focusFallbackComposer();
      }
      return true;
    },
    [inputActions],
  );
  const openReviewLocation = useCallback(
    (targetPath: string, targetLine?: number) => {
      tab.actions.openResource(
        fileAddressFor(file.sessionId, cwd, targetPath),
        targetLine === undefined ? undefined : { params: { line: targetLine } },
      );
    },
    [tab.actions, file.sessionId, cwd],
  );
  const handleAddReviewComment = useCallback(
    (input: Parameters<typeof sharedReviewDockStore.addComment>[1]) => {
      sharedReviewDockStore.addComment(file.sessionId, input);
    },
    [file.sessionId],
  );
  const handleFallbackQuoteAsk = useCallback(
    (prompt: string) => {
      deliverToComposer(prompt, false);
    },
    [deliverToComposer],
  );
  const reviewDock = (
    <PreviewReviewDock
      sessionId={file.sessionId}
      onOpenLocation={openReviewLocation}
      onInsertAll={(payload) => deliverToComposer(payload, false)}
      onSendAll={(payload) => deliverToComposer(payload, true)}
      t={t}
    />
  );
  const [openError, setOpenError] = useState<string>();
  const isRemoteSession = file.sessionId.startsWith("web-remote:");
  const pathLabel = (
    <>
      <PathLabel
        path={displayPath}
        className={css.path}
        data-textpreview-path
        onClick={(event) => {
          if (isRemoteSession || !(event.ctrlKey || event.metaKey) || absolutePath === undefined)
            return;
          event.preventDefault();
          setOpenError(undefined);
          void openExternal(file.sessionId, absolutePath, signal).catch((error: unknown) => {
            if (!signal.aborted)
              setOpenError(error instanceof Error ? error.message : String(error));
          });
        }}
      />
      {openError !== undefined && <span role="alert">{openError}</span>}
    </>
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
  // Every tab of this type is a `file` resource address, so its params are the
  // `file` type's; the union is narrowed on the one field read, not validated.
  const line =
    navigation.params !== undefined && "line" in navigation.params
      ? navigation.params.line
      : undefined;
  const change =
    navigation.params !== undefined && "change" in navigation.params
      ? navigation.params.change
      : undefined;
  const canViewChanges = change !== undefined && change.diffs.length > 0;
  const viewTabs = canViewChanges ? (
    <FileChangeTabs
      id={`file-changes-${tab.id}`}
      value={fileViewMode}
      onChange={(mode) => setFileView({ revision: navigation.revision, mode })}
      t={t}
    />
  ) : null;
  const pages = current?.pages;
  const loaded = useMemo(() => loadedPages(pages ?? {}), [pages]);
  const loadedThrough = lastLineLoaded(loaded);
  const hasContent =
    mode === "renderer"
      ? current?.version !== undefined
      : loaded.length > 0 || current?.complete !== undefined;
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

  // First mount reads the first page; a body coming back to a tab with content
  // reads nothing, because the store outlives the body.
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

  // Come back where the reader was once there is content to scroll: on a remount,
  // after a reload rebuilt the content, after the selected renderer changed, or
  // after another text page arrived. The offset only moves down to the remembered
  // one, and the next page is read while the remembered offset lies past the
  // loaded pages. A line navigation not answered yet positions the body itself.
  // Scroll writes preserve every identity here, so they never re-land.
  useEffect(() => {
    if (fileViewMode !== "file") return;
    const body = scrollportRef.current;
    if (!hasContent || body === null || state === undefined) return;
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
  }, [hasContent, selected?.id, pages, current?.revision, fileViewMode]);

  // Answer a navigation once: a line the pages do not reach yet loads the next
  // page (again, until the pages cover it or the file ends); a line they hold
  // is scrolled to and marked. A renderer without source-line anchors answers
  // it without moving. The store remembers the answer, so a remount restores
  // the reader's place instead.
  useEffect(() => {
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
    // Recorded here as well as by the scroll event, so the store holds the
    // landing before any later navigation reads it.
    actions.scrolled(tab.id, body.scrollTop);
  }, [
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
  useEffect(() => {
    if (
      state?.autoRefresh &&
      changed &&
      current !== undefined &&
      !current.loading &&
      meta.status === "live"
    )
      reload();
  }, [state?.autoRefresh, changed, current?.loading, meta.status, reload]);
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

  if (change !== undefined && change.diffs.length > 0 && fileViewMode === "changes") {
    return (
      <div
        className={css.preview}
        data-textpreview-state="changes"
        data-textpreview-url={tab.contentId}
      >
        <div className={css.header}>
          {pathLabel}
          {viewTabs}
          {renderSlot("sidebar.right.tab.document.actions", fileOwner)}
        </div>
        <FileChangeDiffView change={change} t={t} />
        {reviewDock}
      </div>
    );
  }

  // A known binary suffix with no matching renderer never reads: no plain-text
  // fallback, no viewer control, only the path, the unsupported line, and the
  // contributions that hand the file to the Host.
  if (selected === undefined && unviewable) {
    const { name: unsupportedName } = pathPartsOf(displayPath);
    const spec = fileSpecLine(unsupportedName, meta.value?.bytes);
    return (
      <div
        className={css.preview}
        data-textpreview-state="unsupported"
        data-textpreview-url={tab.contentId}
      >
        <div className={css.header}>
          {pathLabel}
          {viewTabs}
          {renderSlot("sidebar.right.tab.document.actions", fileOwner)}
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
        className={css.preview}
        data-textpreview-state="text"
        data-textpreview-url={tab.contentId}
      >
        <div className={css.header}>
          {pathLabel}
          {viewTabs}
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
      <div className={css.preview} data-textpreview-state="loading">
        <div className={css.header}>
          {pathLabel}
          {viewTabs}
        </div>
        <div className={clsx(css.status, css.loadingBody)}>
          {meta.status === "none" ? (
            <p className={css.statusLine}>{t("resourceUnavailable")}</p>
          ) : (
            <LoadingIndicator label={t("loading")} />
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
      className={css.preview}
      data-textpreview-state="text"
      data-textpreview-url={tab.contentId}
      data-document-preview={selected.id}
    >
      {meta.failure !== undefined && hasContent ? (
        // The file's metadata failed — gone, or its workspace unknown — which
        // outranks a pending change; the pages already read stay under it.
        // With nothing read the body's own failure already says it, so the
        // bar would only repeat the same line.
        <p className={css.changed} data-textpreview-meta-failed={meta.failure.code}>
          <span>{failureLine(t, meta.failure)}</span>
          <button type="button" className={css.action} data-textpreview-reload-now onClick={reload}>
            {t("reloadNow")}
          </button>
        </p>
      ) : (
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
      <div className={css.header}>
        {pathLabel}
        {viewTabs}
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
            items={candidates.map((candidate) => ({ id: candidate.id, label: candidate.title() }))}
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
          // The tooltip names the action while the stable aria name and
          // `aria-pressed` expose the control and its current state.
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
        {/* jscpd:ignore-end */}
        {renderSlot("sidebar.right.tab.document.actions", fileOwner)}
      </div>
      <div
        ref={bindBody}
        className={clsx(css.body, state.wrap && css.wrap)}
        data-textpreview-body
        data-textpreview-wrap={state.wrap ? "" : undefined}
        onScrollCapture={(event) => {
          const body = scrollportRef.current;
          /* v8 ignore next -- callback refs bind the scrollport during commit, before user input. */
          if (body === null) return;
          if (event.target !== body) return;
          // Shorter or emptied content pins the body to its end below the remembered
          // offset; that clamp is layout, not the reader, so the offset survives it.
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
          <LoadingIndicator label={t("loading")} />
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
            // With no content, the failure names its recourse: retry the
            // selected renderer's read when a second read may resolve it, hand
            // a file this preview cannot render to the unpreviewable
            // contributions, and offer nothing for a path with nothing to show.
            // Metadata observation remains owned by the resource provider.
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
                <FileTypeIcon kind={classifyFileType(name)} size={36} className={css.emptyIcon} />
              )}
              <p className={css.emptyLine}>{failureLine(t, current.failure)}</p>
              {emptyFailureRecourse(current.failure) === "open" && (
                <div className={css.emptyActions}>
                  {renderSlot("sidebar.right.tab.document.unpreviewable", fileOwner)}
                </div>
              )}
              {emptyFailureRecourse(current.failure) === "retry" && (
                <button type="button" className={css.retry} data-textpreview-retry onClick={reload}>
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
              {current.loading ? <LoadingIndicator inline label={t("loading")} /> : t("loadMore")}
            </button>
          )}
      </div>
      <PreviewSelectionToolbar
        containerRef={bodyRef}
        filePath={reviewFilePath}
        fullText={content?.kind === "text" ? content.text : undefined}
        enabled={mode === "text-pages" && content?.kind === "text"}
        onFallbackQuoteAsk={handleFallbackQuoteAsk}
        onAddReviewComment={handleAddReviewComment}
        t={t}
      />
      {reviewDock}
    </div>
  );
}
