/**
 * Global Search modal (centered Spotlight-style overlay).
 * Aggregates threads (active + archived), debounced SQLite FTS5 message-body search,
 * projects + active local workspace files (`fileReferences/list`), and settings/pages.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  WorkspaceId,
  WorkspaceListState,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { HostObservable, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  IconCloseOutlineRegular,
  IconFolderCloseRegular,
  IconPlusOutlineRegular,
  IconSearchOutlineRegular,
  IconSettingsOutlineRegular,
  Modal,
  SlidingTabs,
  StateDot,
  relativeTime,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import { useImeGuard } from "../groups/ime-guard.ts";
import { SessionHarnessIcon } from "../SessionHarnessIcon.tsx";
import { locateAndHighlightMessage } from "./message-locator.ts";
import {
  COMMAND_PALETTE_MODAL_ID,
  COMMAND_PALETTE_SCOPES,
  PALETTE_MESSAGE_SEARCH_DEBOUNCE_MS,
  buildCommandPaletteResults,
  resolvePaletteKeyAction,
  sanitizePaletteQuery,
  splitHighlightSegments,
  splitWorkspaceFilePath,
  stepScope,
  stepSelectionIndex,
  type CommandPaletteCategory,
  type CommandPaletteItem,
  type CommandPaletteScope,
  type PaletteFileSource,
  type PaletteMessageSource,
  type PaletteProjectSource,
  type PaletteSettingSource,
  type PaletteThreadSource,
} from "./model.ts";
import type { CommandPaletteController } from "./store.ts";
import css from "./CommandPalette.module.css";

export interface MessageBodySearchHit {
  readonly sessionId: SessionId;
  readonly snippet: string;
  readonly role?: "user" | "assistant";
  readonly messageId?: string;
  readonly seq?: number;
  readonly matchKind?: "message";
  readonly sessionTitle?: string;
  readonly archived?: boolean;
  readonly updatedAt?: number;
}

export interface WorkspaceFileCandidate {
  readonly path: string;
  readonly kind: "file" | "directory";
}

export interface CommandPaletteFace {
  readonly controller: CommandPaletteController;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly workspacesList: HostObservable<WorkspaceListState>;
  readonly settingsEntries: ObservableSnapshot<readonly PaletteSettingSource[]>;
  readonly searchMessages: (
    query: string,
    signal: AbortSignal,
  ) => Promise<{ readonly items: readonly MessageBodySearchHit[]; readonly hasMore: boolean }>;
  readonly searchWorkspaceFiles: (
    sessionId: SessionId,
    query: string,
    signal: AbortSignal,
  ) => Promise<readonly WorkspaceFileCandidate[]>;
  readonly openSession: (
    sessionId: SessionId,
    archivedHint?: boolean,
    onNavigated?: () => void,
  ) => void;
  readonly revealMessage?: (request: {
    readonly sessionId: SessionId;
    readonly messageId?: string | undefined;
    readonly query: string;
    readonly snippet: string;
  }) => void;
  readonly openWorkspaceFile: (
    sessionId: SessionId,
    path: string,
    kind: "file" | "directory",
  ) => void;
  readonly startSessionInWorkspace: (workspaceId: WorkspaceId) => void;
  readonly openSettingsSection: (sectionId: string) => void;
  readonly openMainPanel: (panelId: string) => void;
  readonly openRightSidebarTab: (kind: string) => void;
}

type PaletteT = PropsLocale<"codexhostCommandPalette">["t"];

interface RemoteMessageSearchState {
  readonly query: string;
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly items: readonly MessageBodySearchHit[];
  readonly hasMore: boolean;
}

const IDLE_MESSAGE_SEARCH: RemoteMessageSearchState = {
  query: "",
  status: "idle",
  items: [],
  hasMore: false,
};

interface WorkspaceFileSearchState {
  readonly key: string;
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly items: readonly WorkspaceFileCandidate[];
}

const IDLE_FILE_SEARCH: WorkspaceFileSearchState = {
  key: "",
  status: "idle",
  items: [],
};

function ThreadIcon({
  sessionId,
  list,
}: {
  sessionId: SessionId;
  list: HostObservable<SessionListState>;
}) {
  const hasHarness =
    list.getSnapshot().byId[sessionId]?.projectionValues?.harnessIdentity != null ||
    list.getSnapshot().byId[sessionId]?.projectionValues?.roleSnapshot != null;
  if (hasHarness) {
    return <SessionHarnessIcon sessionId={sessionId} list={list} roleSize={18} />;
  }
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 3.75A1.75 1.75 0 0 1 4.25 2h7.5A1.75 1.75 0 0 1 13.5 3.75v6A1.75 1.75 0 0 1 11.75 11.5H6.5L3.25 14v-2.5H4.25A1.75 1.75 0 0 1 2.5 9.75v-6Z" />
    </svg>
  );
}

function MessageQuoteIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.75 4h10.5M2.75 8h7.5M2.75 12h5.25" />
    </svg>
  );
}

function FileDocumentIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.25 2.25h4.75l3.25 3.25v8.25a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1Z" />
      <path d="M9 2.25v3.25h3.25" />
    </svg>
  );
}

function PanelIcon({ category }: { category: PaletteSettingSource["category"] }) {
  if (category === "settings") {
    return <IconSettingsOutlineRegular size={15} />;
  }
  if (category === "sidebar-tab") {
    return (
      <svg
        width="15"
        height="15"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="2" y="2.5" width="12" height="11" rx="2" />
        <path d="M9.75 2.5v11" />
      </svg>
    );
  }
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.2" />
      <rect x="9" y="2.25" width="4.75" height="4.75" rx="1.2" />
      <rect x="2.25" y="9" width="4.75" height="4.75" rx="1.2" />
      <rect x="9" y="9" width="4.75" height="4.75" rx="1.2" />
    </svg>
  );
}

function formatRelativeTimeLabel(updatedAt: number, now: number, t: PaletteT): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return "";
  const bucket = relativeTime(updatedAt, now);
  if (bucket.unit === "now") return t("time.now");
  return t(`time.${bucket.unit}`, { n: bucket.n });
}

function HighlightedText({ text, query }: { text: string; query: string }): ReactNode {
  const segments = splitHighlightSegments(text, query);
  if (segments.length === 0) return text;
  return segments.map((segment, idx) =>
    segment.highlighted ? (
      <mark key={idx} className={css.highlight}>
        {segment.text}
      </mark>
    ) : (
      <span key={idx}>{segment.text}</span>
    ),
  );
}

export interface CommandPaletteModalProps extends CommandPaletteFace {
  readonly open: boolean;
  readonly initialScope: CommandPaletteScope;
  readonly openSeq: number;
  readonly t: PaletteT;
}

export function CommandPaletteModal({
  open,
  initialScope,
  openSeq,
  controller,
  sessionsList,
  workspacesList,
  settingsEntries,
  searchMessages,
  searchWorkspaceFiles,
  openSession,
  revealMessage,
  openWorkspaceFile,
  startSessionInWorkspace,
  openSettingsSection,
  openMainPanel,
  openRightSidebarTab,
  t,
}: CommandPaletteModalProps) {
  const listboxId = useId();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<CommandPaletteScope>(initialScope);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [remoteSearch, setRemoteSearch] = useState<RemoteMessageSearchState>(IDLE_MESSAGE_SEARCH);
  const [fileSearch, setFileSearch] = useState<WorkspaceFileSearchState>(IDLE_FILE_SEARCH);
  const [now, setNow] = useState(() => Date.now());
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Map<string, HTMLElement>>(new Map());
  const keyboardNavRef = useRef(false);
  const imeGuard = useImeGuard(openSeq);

  const sessions = useSyncExternalStore(
    useCallback((listener) => sessionsList.subscribe(listener), [sessionsList]),
    useCallback(() => sessionsList.getSnapshot(), [sessionsList]),
  );
  const workspaces = useSyncExternalStore(
    useCallback((listener) => workspacesList.subscribe(listener), [workspacesList]),
    useCallback(() => workspacesList.getSnapshot(), [workspacesList]),
  );
  const settings = useSyncExternalStore(
    useCallback((listener) => settingsEntries.subscribe(listener), [settingsEntries]),
    useCallback(() => settingsEntries.getSnapshot(), [settingsEntries]),
  );

  // Reset search state and refresh clock each time Global Search opens.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setScope(initialScope);
    setSelectedIndex(0);
    setRemoteSearch(IDLE_MESSAGE_SEARCH);
    setFileSearch(IDLE_FILE_SEARCH);
    setNow(Date.now());
  }, [open, openSeq, initialScope]);

  const normalizedQuery = query.trim();

  // Active main session with an attached local workspace enables workspace file search.
  const activeLocalSessionId = useMemo((): SessionId | undefined => {
    for (const id of sessions.ids) {
      const row = sessions.byId[id];
      if (row === undefined || (row.retainedBy.mainView ?? 0) <= 0) continue;
      if (
        String(id).startsWith("web-remote:") ||
        String(id).startsWith("remote-control:") ||
        row.projectionValues?.remoteHost != null
      ) {
        return undefined;
      }
      if (typeof row.cwd === "string" && row.cwd.trim() !== "") {
        return id;
      }
      return undefined;
    }
    return undefined;
  }, [sessions]);

  // Debounced message-body FTS5 RPC search with AbortController cleanup.
  useEffect(() => {
    if (!open || normalizedQuery === "") {
      setRemoteSearch(IDLE_MESSAGE_SEARCH);
      return;
    }
    const abort = new AbortController();
    setRemoteSearch({
      query: normalizedQuery,
      status: "loading",
      items: [],
      hasMore: false,
    });
    const timer = window.setTimeout(() => {
      searchMessages(normalizedQuery, abort.signal)
        .then((res) => {
          if (abort.signal.aborted) return;
          setRemoteSearch({
            query: normalizedQuery,
            status: "ready",
            items: res.items,
            hasMore: res.hasMore,
          });
        })
        .catch(() => {
          if (abort.signal.aborted) return;
          setRemoteSearch({
            query: normalizedQuery,
            status: "error",
            items: [],
            hasMore: false,
          });
        });
    }, PALETTE_MESSAGE_SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [open, normalizedQuery, searchMessages]);

  const fileSearchKey =
    activeLocalSessionId !== undefined && normalizedQuery !== ""
      ? `${activeLocalSessionId}\0${normalizedQuery}`
      : "";

  // Debounced workspace file discovery (`fileReferences/list`) for the active local session.
  useEffect(() => {
    if (!open || activeLocalSessionId === undefined || normalizedQuery === "") {
      setFileSearch(IDLE_FILE_SEARCH);
      return;
    }
    const abort = new AbortController();
    const requestKey = `${activeLocalSessionId}\0${normalizedQuery}`;
    setFileSearch({
      key: requestKey,
      status: "loading",
      items: [],
    });
    const timer = window.setTimeout(() => {
      searchWorkspaceFiles(activeLocalSessionId, normalizedQuery, abort.signal)
        .then((items) => {
          if (abort.signal.aborted) return;
          setFileSearch({
            key: requestKey,
            status: "ready",
            items,
          });
        })
        .catch(() => {
          if (abort.signal.aborted) return;
          setFileSearch({
            key: requestKey,
            status: "error",
            items: [],
          });
        });
    }, PALETTE_MESSAGE_SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [open, activeLocalSessionId, normalizedQuery, searchWorkspaceFiles]);

  // Build normalized cross-resource source snapshots.
  const sources = useMemo(() => {
    const archivedSet = new Set<string>(workspaces.archivedSessionIds);
    const workspaceBySession = new Map<string, string>();
    for (const ws of workspaces.items) {
      const wsTitle = ws.title.trim() || workspaceTitleOf(ws.path);
      for (const sid of ws.sessionIds) {
        if (!workspaceBySession.has(sid)) workspaceBySession.set(sid, wsTitle);
      }
    }

    const untitled = t("thread.untitled");
    const threads: PaletteThreadSource[] = [];
    for (const id of sessions.ids) {
      const summary = sessions.byId[id];
      if (summary === undefined || summary.blank) continue;
      const harness = summary.projectionValues?.harnessIdentity;
      const title = summary.title?.trim() || untitled;
      const wsName =
        workspaceBySession.get(id) ?? (summary.cwd ? workspaceTitleOf(summary.cwd) : "");
      threads.push({
        id,
        title,
        workspaceName: wsName,
        updatedAt: summary.updatedAt ?? summary.createdAt ?? 0,
        archived: archivedSet.has(id),
        current: (summary.retainedBy.mainView ?? 0) > 0,
        ...(harness?.id ? { harnessId: harness.id, harnessName: harness.name } : {}),
        ...(summary.projectionValues?.remoteHost?.hostId
          ? { hostId: summary.projectionValues.remoteHost.hostId }
          : {}),
        ...(summary.cwd ? { cwd: summary.cwd } : {}),
      });
    }

    const activeRemote =
      remoteSearch.query === normalizedQuery ? remoteSearch : IDLE_MESSAGE_SEARCH;
    const messages: PaletteMessageSource[] = activeRemote.items.map((hit) => {
      const summary = sessions.byId[hit.sessionId];
      const harness = summary?.projectionValues?.harnessIdentity;
      const updatedAt = hit.updatedAt ?? summary?.updatedAt ?? summary?.createdAt;
      return {
        sessionId: hit.sessionId,
        sessionTitle: summary?.title?.trim() || hit.sessionTitle?.trim() || untitled,
        workspaceName:
          workspaceBySession.get(hit.sessionId) ??
          (summary?.cwd ? workspaceTitleOf(summary.cwd) : ""),
        snippet: hit.snippet,
        archived: hit.archived === true || archivedSet.has(hit.sessionId),
        ...(hit.role !== undefined ? { role: hit.role } : {}),
        ...(hit.messageId !== undefined ? { messageId: hit.messageId } : {}),
        ...(typeof hit.seq === "number" ? { seq: hit.seq } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        ...(harness?.id ? { harnessId: harness.id, harnessName: harness.name } : {}),
      };
    });

    const projects: PaletteProjectSource[] = workspaces.items.map((ws) => {
      const activeIds = ws.sessionIds.filter((sid) => {
        const s = sessions.byId[sid];
        return s !== undefined && !s.blank && !archivedSet.has(sid);
      });
      let latestId: string | undefined;
      let latestTime = -1;
      for (const sid of activeIds) {
        const s = sessions.byId[sid];
        const ts = s?.updatedAt ?? s?.createdAt ?? 0;
        if (ts > latestTime) {
          latestTime = ts;
          latestId = sid;
        }
      }
      const isRemote = String(ws.workspaceId).startsWith("web-remote:");
      return {
        id: ws.workspaceId,
        title: ws.title.trim() || workspaceTitleOf(ws.path),
        path: ws.path,
        sessionCount: activeIds.length,
        ...(latestId !== undefined ? { latestSessionId: latestId } : {}),
        remote: isRemote,
      };
    });

    const activeFiles =
      fileSearchKey !== "" && fileSearch.key === fileSearchKey ? fileSearch.items : [];
    const files: PaletteFileSource[] =
      activeLocalSessionId !== undefined
        ? activeFiles.map((candidate) => {
            const { name, directory } = splitWorkspaceFilePath(candidate.path);
            return {
              path: candidate.path,
              name,
              directory,
              kind: candidate.kind,
              sessionId: activeLocalSessionId,
            };
          })
        : [];

    return {
      threads,
      messages,
      projects,
      files,
      settings,
    };
  }, [
    sessions,
    workspaces,
    settings,
    remoteSearch,
    fileSearch,
    fileSearchKey,
    activeLocalSessionId,
    normalizedQuery,
    t,
  ]);

  const result = useMemo(
    () => buildCommandPaletteResults(sources, normalizedQuery, scope),
    [sources, normalizedQuery, scope],
  );

  // Keep selectedIndex clamped whenever results or scope change.
  useEffect(() => {
    setSelectedIndex((prev) => {
      if (result.flatItems.length === 0) return -1;
      if (prev < 0 || prev >= result.flatItems.length) return 0;
      return prev;
    });
  }, [result.flatItems.length]);

  useEffect(() => {
    setSelectedIndex(result.flatItems.length > 0 ? 0 : -1);
  }, [scope, normalizedQuery]);

  const activeItem =
    selectedIndex >= 0 && selectedIndex < result.flatItems.length
      ? result.flatItems[selectedIndex]
      : undefined;

  // Scroll the keyboard-selected item smoothly into view without fighting pointer hover.
  useEffect(() => {
    if (!keyboardNavRef.current || activeItem === undefined) return;
    keyboardNavRef.current = false;
    const node = itemRefs.current.get(activeItem.key);
    node?.scrollIntoView({ block: "nearest" });
  }, [activeItem]);

  const handleClose = useCallback((): void => {
    controller.close();
  }, [controller]);

  const executeItem = useCallback(
    (item: CommandPaletteItem): void => {
      controller.close();
      switch (item.kind) {
        case "thread": {
          openSession(item.source.id as SessionId, item.source.archived);
          break;
        }
        case "message": {
          const targetSessionId = item.source.sessionId as SessionId;
          const targetQuery = normalizedQuery;
          const targetSnippet = item.source.snippet;
          const targetMessageId = item.source.messageId;
          const targetSeq = item.source.seq;
          openSession(targetSessionId, item.source.archived, () => {
            revealMessage?.({
              sessionId: targetSessionId,
              query: targetQuery,
              snippet: targetSnippet,
              ...(targetMessageId === undefined ? {} : { messageId: targetMessageId }),
            });
            locateAndHighlightMessage(
              targetSessionId,
              targetQuery,
              targetSnippet,
              targetMessageId,
              targetSeq,
            );
          });
          break;
        }
        case "project": {
          if (item.source.latestSessionId !== undefined) {
            openSession(item.source.latestSessionId as SessionId);
          } else {
            startSessionInWorkspace(item.source.id as WorkspaceId);
          }
          break;
        }
        case "file": {
          openWorkspaceFile(item.source.sessionId as SessionId, item.source.path, item.source.kind);
          break;
        }
        case "setting": {
          if (item.source.category === "settings" && item.source.sectionId !== undefined) {
            openSettingsSection(item.source.sectionId);
          } else if (item.source.category === "panel" && item.source.panelId !== undefined) {
            openMainPanel(item.source.panelId);
          } else if (item.source.category === "sidebar-tab" && item.source.tabKind !== undefined) {
            openRightSidebarTab(item.source.tabKind);
          }
          break;
        }
      }
    },
    [
      controller,
      normalizedQuery,
      openMainPanel,
      openRightSidebarTab,
      openSession,
      revealMessage,
      openSettingsSection,
      openWorkspaceFile,
      startSessionInWorkspace,
    ],
  );

  const handleProjectNewThread = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>, workspaceId: string): void => {
      event.stopPropagation();
      controller.close();
      startSessionInWorkspace(workspaceId as WorkspaceId);
    },
    [controller, startSessionInWorkspace],
  );

  const handleKeyDownCapture = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      const action = resolvePaletteKeyAction(event, imeGuard.isComposing(event));
      if (action.type === "none") return;

      if (action.type === "close") {
        event.preventDefault();
        event.stopPropagation();
        handleClose();
        return;
      }
      if (action.type === "scope") {
        event.preventDefault();
        event.stopPropagation();
        setScope((current) => stepScope(current, action.direction));
        inputRef.current?.focus({ preventScroll: true });
        return;
      }
      if (action.type === "move") {
        event.preventDefault();
        event.stopPropagation();
        keyboardNavRef.current = true;
        setSelectedIndex((prev) => stepSelectionIndex(prev, action.delta, result.flatItems.length));
        return;
      }
      if (action.type === "confirm") {
        if (event.target instanceof Element && event.target.closest("button") !== null) {
          return;
        }
        if (activeItem === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        executeItem(activeItem);
      }
    },
    [activeItem, executeItem, handleClose, imeGuard, result.flatItems.length],
  );

  const messageSearchLoading =
    normalizedQuery !== "" &&
    (remoteSearch.query !== normalizedQuery || remoteSearch.status === "loading");
  const messageSearchError =
    normalizedQuery !== "" &&
    remoteSearch.query === normalizedQuery &&
    remoteSearch.status === "error";
  const messageSearchHasMore =
    normalizedQuery !== "" &&
    remoteSearch.query === normalizedQuery &&
    remoteSearch.status === "ready" &&
    remoteSearch.hasMore;
  const fileSearchLoading =
    fileSearchKey !== "" && (fileSearch.key !== fileSearchKey || fileSearch.status === "loading");
  const fileSearchError =
    fileSearchKey !== "" && fileSearch.key === fileSearchKey && fileSearch.status === "error";
  const hasVisibleLoading =
    (scope === "all" && (messageSearchLoading || fileSearchLoading)) ||
    (scope === "messages" && messageSearchLoading) ||
    (scope === "projects" && fileSearchLoading);
  const hasVisibleError =
    ((scope === "all" || scope === "messages") && messageSearchError) ||
    ((scope === "all" || scope === "projects") && fileSearchError);

  const flatIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    result.flatItems.forEach((item, index) => {
      map.set(item.key, index);
    });
    return map;
  }, [result.flatItems]);

  const setItemRef = useCallback((key: string, node: HTMLElement | null): void => {
    if (node === null) itemRefs.current.delete(key);
    else itemRefs.current.set(key, node);
  }, []);

  const renderSectionLabel = (category: CommandPaletteCategory): string => t(`section.${category}`);

  const scopeTabOptions = useMemo<SlidingTabOption<CommandPaletteScope>[]>(
    () =>
      COMMAND_PALETTE_SCOPES.map((tab) => {
        const count = result.counts[tab];
        const showCount =
          tab !== "all" && (normalizedQuery !== "" || tab !== "messages") && count > 0;
        return {
          value: tab,
          label: t(`scope.${tab}`),
          count: showCount ? count : undefined,
        };
      }),
    [result.counts, normalizedQuery, t],
  );

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={t("dialog.title")}
      headless
      shortcutModal={COMMAND_PALETTE_MODAL_ID}
      className={css.dialog}
      onKeyDownCapture={handleKeyDownCapture}
    >
      <div className={css.shell}>
        <div className={css.searchBar}>
          <span className={css.searchIcon} aria-hidden="true">
            <IconSearchOutlineRegular size={16} />
          </span>
          <input
            ref={inputRef}
            data-modal-autofocus
            className={css.input}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={
              activeItem !== undefined ? `${listboxId}-${activeItem.key}` : undefined
            }
            aria-label={t("input.aria")}
            placeholder={t("input.placeholder")}
            value={query}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(event) => {
              setQuery(sanitizePaletteQuery(event.target.value));
            }}
            onCompositionStart={() => imeGuard.onCompositionStart()}
            onCompositionEnd={() => imeGuard.onCompositionEnd()}
            onBlur={() => imeGuard.onBlur()}
          />
          {query !== "" && (
            <button
              type="button"
              className={css.clearButton}
              aria-label={t("input.clear")}
              onClick={() => {
                setQuery("");
                inputRef.current?.focus({ preventScroll: true });
              }}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          )}
          <button
            type="button"
            className={css.escBadge}
            aria-label={t("footer.close")}
            onClick={handleClose}
          >
            Esc
          </button>
        </div>

        <div className={css.scopeBar} onMouseDown={(event) => event.preventDefault()}>
          <SlidingTabs
            className={css.scopeTabs}
            variant="tray"
            size="sm"
            kind="tabs"
            aria-label={t("dialog.title")}
            value={scope}
            options={scopeTabOptions}
            onChange={(nextScope) => {
              setScope(nextScope);
              inputRef.current?.focus({ preventScroll: true });
            }}
          />
        </div>

        <div id={listboxId} className={css.body} role="listbox" aria-label={t("dialog.title")}>
          {scope === "messages" && normalizedQuery === "" ? (
            <div className={css.statusMessage}>{t("messages.idle")}</div>
          ) : null}

          {result.groups.map((group) => (
            <div key={group.scope} className={css.section} role="group">
              <div className={css.sectionHeader}>
                <span>{renderSectionLabel(group.scope)}</span>
                <span className={css.sectionCount}>{group.total}</span>
              </div>
              {group.items.map((item) => {
                const flatIndex = flatIndexByKey.get(item.key) ?? -1;
                const isSelected = flatIndex === selectedIndex;
                const optionId = `${listboxId}-${item.key}`;

                if (item.kind === "thread") {
                  const timeLabel = formatRelativeTimeLabel(item.source.updatedAt, now, t);
                  return (
                    <div
                      key={item.key}
                      id={optionId}
                      ref={(node) => setItemRef(item.key, node)}
                      role="option"
                      aria-selected={isSelected}
                      className={clsx(css.itemRow, isSelected && css.itemRowSelected)}
                      onMouseEnter={() => setSelectedIndex(flatIndex)}
                      onClick={() => executeItem(item)}
                    >
                      <span className={css.itemIcon} aria-hidden="true">
                        <ThreadIcon sessionId={item.source.id as SessionId} list={sessionsList} />
                      </span>
                      <span className={css.itemMain}>
                        <span className={css.itemTopLine}>
                          <span className={css.itemTitle}>
                            <HighlightedText text={item.source.title} query={normalizedQuery} />
                          </span>
                          {item.source.current && (
                            <span className={clsx(css.badge, css.badgeCurrent)}>
                              {t("badge.current")}
                            </span>
                          )}
                          {item.source.archived && (
                            <span className={css.badge}>{t("badge.archived")}</span>
                          )}
                        </span>
                      </span>
                      <span className={css.itemMeta}>
                        {item.source.workspaceName !== "" && (
                          <span className={css.metaText}>{item.source.workspaceName}</span>
                        )}
                        {item.source.workspaceName !== "" && timeLabel !== "" && (
                          <span className={css.metaSep} aria-hidden="true">
                            ·
                          </span>
                        )}
                        {timeLabel !== "" && <span className={css.timeText}>{timeLabel}</span>}
                        {isSelected && (
                          <kbd className={css.returnHint} aria-hidden="true">
                            ↵
                          </kbd>
                        )}
                      </span>
                    </div>
                  );
                }

                if (item.kind === "message") {
                  const timeLabel =
                    item.source.updatedAt !== undefined
                      ? formatRelativeTimeLabel(item.source.updatedAt, now, t)
                      : "";
                  const roleLabel =
                    item.source.role === "user"
                      ? t("message.role.user")
                      : item.source.role === "assistant"
                        ? t("message.role.assistant")
                        : "";
                  return (
                    <div
                      key={item.key}
                      id={optionId}
                      ref={(node) => setItemRef(item.key, node)}
                      role="option"
                      aria-selected={isSelected}
                      className={clsx(
                        css.itemRow,
                        css.itemRowMultiline,
                        isSelected && css.itemRowSelected,
                      )}
                      onMouseEnter={() => setSelectedIndex(flatIndex)}
                      onClick={() => executeItem(item)}
                    >
                      <span className={css.itemIcon} aria-hidden="true">
                        <MessageQuoteIcon />
                      </span>
                      <span className={css.itemMain}>
                        <span className={css.itemTopLine}>
                          <span className={css.itemTitle}>{item.source.sessionTitle}</span>
                          {roleLabel !== "" && <span className={css.badge}>{roleLabel}</span>}
                          {item.source.archived && (
                            <span className={css.badge}>{t("badge.archived")}</span>
                          )}
                          {item.source.workspaceName !== "" && (
                            <span className={css.metaText}>{item.source.workspaceName}</span>
                          )}
                          {timeLabel !== "" && <span className={css.timeText}>{timeLabel}</span>}
                        </span>
                        <span className={css.itemSnippet}>
                          <HighlightedText text={item.source.snippet} query={normalizedQuery} />
                        </span>
                      </span>
                    </div>
                  );
                }

                if (item.kind === "project") {
                  const countText =
                    item.source.sessionCount > 0
                      ? t("project.sessionsCount", { n: item.source.sessionCount })
                      : t("project.empty");
                  return (
                    <div
                      key={item.key}
                      id={optionId}
                      ref={(node) => setItemRef(item.key, node)}
                      role="option"
                      aria-selected={isSelected}
                      className={clsx(css.itemRow, isSelected && css.itemRowSelected)}
                      onMouseEnter={() => setSelectedIndex(flatIndex)}
                      onClick={() => executeItem(item)}
                    >
                      <span className={css.itemIcon} aria-hidden="true">
                        <IconFolderCloseRegular size={15} />
                      </span>
                      <span className={css.itemMain}>
                        <span className={css.itemTopLine}>
                          <span className={css.itemTitle}>
                            <HighlightedText text={item.source.title} query={normalizedQuery} />
                          </span>
                          {item.source.remote && (
                            <span className={css.badge}>{t("badge.remote")}</span>
                          )}
                        </span>
                        <span className={css.itemSubtitle}>{item.source.path || countText}</span>
                      </span>
                      <span className={css.itemMeta}>
                        <span className={css.timeText}>{countText}</span>
                        <button
                          type="button"
                          tabIndex={-1}
                          className={css.projectAction}
                          onClick={(event) => handleProjectNewThread(event, item.source.id)}
                        >
                          <IconPlusOutlineRegular size={12} />
                          <span>{t("project.newThread")}</span>
                        </button>
                      </span>
                    </div>
                  );
                }

                if (item.kind === "file") {
                  return (
                    <div
                      key={item.key}
                      id={optionId}
                      ref={(node) => setItemRef(item.key, node)}
                      role="option"
                      aria-selected={isSelected}
                      className={clsx(css.itemRow, isSelected && css.itemRowSelected)}
                      onMouseEnter={() => setSelectedIndex(flatIndex)}
                      onClick={() => executeItem(item)}
                    >
                      <span className={css.itemIcon} aria-hidden="true">
                        {item.source.kind === "directory" ? (
                          <IconFolderCloseRegular size={15} />
                        ) : (
                          <FileDocumentIcon />
                        )}
                      </span>
                      <span className={css.itemMain}>
                        <span className={css.itemTopLine}>
                          <span className={css.itemTitle}>
                            <HighlightedText text={item.source.name} query={normalizedQuery} />
                          </span>
                        </span>
                        {item.source.directory !== "" && (
                          <span className={css.itemSubtitle}>
                            <HighlightedText text={item.source.directory} query={normalizedQuery} />
                          </span>
                        )}
                      </span>
                      <span className={css.itemMeta}>
                        <span className={css.badge}>
                          {item.source.kind === "directory" ? t("badge.folder") : t("badge.file")}
                        </span>
                        {isSelected && (
                          <kbd className={css.returnHint} aria-hidden="true">
                            ↵
                          </kbd>
                        )}
                      </span>
                    </div>
                  );
                }

                const categoryBadge =
                  item.source.category === "settings"
                    ? t("badge.settings")
                    : item.source.category === "panel"
                      ? t("badge.panel")
                      : t("badge.sidebarTab");
                return (
                  <div
                    key={item.key}
                    id={optionId}
                    ref={(node) => setItemRef(item.key, node)}
                    role="option"
                    aria-selected={isSelected}
                    className={clsx(css.itemRow, isSelected && css.itemRowSelected)}
                    onMouseEnter={() => setSelectedIndex(flatIndex)}
                    onClick={() => executeItem(item)}
                  >
                    <span className={css.itemIcon} aria-hidden="true">
                      <PanelIcon category={item.source.category} />
                    </span>
                    <span className={css.itemMain}>
                      <span className={css.itemTitle}>
                        <HighlightedText text={item.source.title} query={normalizedQuery} />
                      </span>
                      {item.source.subtitle && (
                        <span className={css.itemSubtitle}>{item.source.subtitle}</span>
                      )}
                    </span>
                    <span className={css.itemMeta}>
                      <span className={css.badge}>{categoryBadge}</span>
                      {isSelected && (
                        <kbd className={css.returnHint} aria-hidden="true">
                          ↵
                        </kbd>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}

          {(scope === "all" || scope === "messages") && messageSearchLoading && (
            <div className={css.inlineStatus} role="status">
              <StateDot state="ongoing" size={12} inheritColor />
              <span>{t("messages.loading")}</span>
            </div>
          )}

          {(scope === "all" || scope === "projects") && fileSearchLoading && (
            <div className={css.inlineStatus} role="status">
              <StateDot state="ongoing" size={12} inheritColor />
              <span>{t("files.loading")}</span>
            </div>
          )}

          {(scope === "all" || scope === "messages") && messageSearchError && (
            <div className={clsx(css.inlineStatus, css.statusError)} role="alert">
              <span>{t("messages.error")}</span>
            </div>
          )}

          {(scope === "all" || scope === "projects") && fileSearchError && (
            <div className={clsx(css.inlineStatus, css.statusError)} role="alert">
              <span>{t("files.error")}</span>
            </div>
          )}

          {(scope === "all" || scope === "messages") && messageSearchHasMore && (
            <div className={css.inlineStatus}>
              <span>{t("messages.hasMore")}</span>
            </div>
          )}

          {result.flatItems.length === 0 &&
            !(scope === "messages" && normalizedQuery === "") &&
            !hasVisibleLoading &&
            !hasVisibleError && <div className={css.statusMessage}>{t(`empty.${scope}`)}</div>}
        </div>

        <div className={css.footer} aria-hidden="true">
          <div className={css.footerHints}>
            <span className={css.footerItem}>
              <kbd className={css.footerKey}>↑</kbd>
              <kbd className={css.footerKey}>↓</kbd>
              <span>{t("footer.navigate")}</span>
            </span>
            <span className={css.footerItem}>
              <kbd className={css.footerKey}>↵</kbd>
              <span>{t("footer.open")}</span>
            </span>
            <span className={css.footerItem}>
              <kbd className={css.footerKey}>Tab</kbd>
              <span>{t("footer.scope")}</span>
            </span>
            <span className={css.footerItem}>
              <kbd className={css.footerKey}>Esc</kbd>
              <span>{t("footer.close")}</span>
            </span>
          </div>
          {result.flatItems.length > 0 && (
            <span className={css.footerCount}>{result.flatItems.length}</span>
          )}
        </div>
      </div>
    </Modal>
  );
}

export default CommandPaletteModal;
