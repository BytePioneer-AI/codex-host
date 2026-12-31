/** Browser-local Thread folds and navigation reveal, shared by all sidebar projections. */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { WorkspaceBrowserProps } from "../contract/slots.ts";
import type { SessionOpeningState } from "../navigation.ts";
import { deriveThreadForest, type SessionNode } from "../tree.ts";
import {
  THREAD_CHILDREN_INITIAL_LIMIT,
  THREAD_CHILDREN_PAGE_SIZE,
  THREAD_CHILDREN_REMOTE_PAGE_SIZE,
  threadChildrenWindow,
  unloadedThreadDescendantCount,
  visibleThreadRowKeys,
  visibleThreadRows,
  type ThreadChildrenLoadState,
} from "../thread-tree.ts";
import { hasExplicitTreeStyle, type ThreadTreeCollapseStyle } from "../workspace-preferences.ts";
import { collectHiddenSidebarSessionIds } from "./sidebar-window.ts";

const EMPTY_EXPANSION: Readonly<Record<string, boolean>> = {};
const EMPTY_FOREST: readonly SessionNode[] = [];
const EMPTY_HIDDEN_MEMBER_IDS: ReadonlySet<string> = new Set();
const DEFAULT_ROW_KEY_OF = (id: string): string => `session:${id}`;
const IDLE_SESSION_OPENING: SessionOpeningState = { state: "idle" };
const EMPTY_PANEL_INFO = { activePanelId: null as string | null };
const useNoSessionOpening = <R,>(selector: (state: SessionOpeningState) => R): R =>
  selector(IDLE_SESSION_OPENING);
const useNoPanelInfo = <R,>(selector: (info: { readonly activePanelId: string | null }) => R): R =>
  selector(EMPTY_PANEL_INFO);

const ThreadTreeContext = createContext<{
  t: WorkspaceBrowserProps["t"];
  forest: readonly SessionNode[];
  expansion: Readonly<Record<string, boolean>>;
  rows: (roots: readonly SessionNode[]) => SessionNode[];
  rowKeys: (roots: readonly SessionNode[], keyOf?: (id: string) => string) => string[];
  childWindow: (
    parentId: string,
    children: readonly SessionNode[],
  ) => { rows: readonly SessionNode[]; hiddenCount: number };
  childrenLoadState: (parentId: string) => ThreadChildrenLoadState;
  showMoreChildren: (
    parentId: string,
    options?: {
      readonly localHiddenCount?: number;
      readonly loadedDirectChildrenCount?: number;
      readonly needsServerFetch?: boolean;
    },
  ) => void;
  toggle: (id: string, expanded: boolean, occurrence?: string) => void;
  markCompletionsRead: (sessionIds: Iterable<SessionId>) => void;
  collapseStyle: ThreadTreeCollapseStyle;
  stylePrompt: string | undefined;
  dismissStylePrompt: () => void;
  setCollapseStyle: (style: ThreadTreeCollapseStyle) => Promise<boolean>;
  rootId: (id: SessionId) => SessionId;
  reveal: (id: SessionId) => void;
  selectSidebarRow: (id: SessionId) => void;
  prewarmSession: (id: SessionId) => void;
  cancelPrewarmSession: () => void;
}>({
  t: (key) => key,
  forest: EMPTY_FOREST,
  expansion: EMPTY_EXPANSION,
  rows: (roots) => visibleThreadRows(roots, EMPTY_EXPANSION),
  rowKeys: (roots, keyOf = DEFAULT_ROW_KEY_OF) =>
    visibleThreadRowKeys(roots, EMPTY_EXPANSION, keyOf),
  childWindow: (_parentId, children) => threadChildrenWindow(children),
  childrenLoadState: () => "idle",
  showMoreChildren: () => {},
  toggle: () => {},
  markCompletionsRead: () => {},
  collapseStyle: "summary",
  stylePrompt: undefined,
  dismissStylePrompt: () => {},
  setCollapseStyle: async () => false,
  rootId: (id) => id,
  reveal: () => {},
  selectSidebarRow: () => {},
  prewarmSession: () => {},
  cancelPrewarmSession: () => {},
});

export function useThreadTreeView() {
  return useContext(ThreadTreeContext);
}

export function ThreadTreeViewProvider({
  browser,
  children,
}: {
  browser: WorkspaceBrowserProps;
  children: ReactNode;
}) {
  const {
    useSessions,
    useStore,
    useWorkspaces,
    useGroupRooms,
    actions,
    useWorkspacePreferences,
    setThreadTreeCollapseStyle,
  } = browser;
  const preference = useWorkspacePreferences((snapshot) => snapshot);
  const explicitlyChosen = hasExplicitTreeStyle(preference.user);
  const collapseStyle = preference.value?.threadTreeCollapseStyle ?? "summary";
  // Only direct fold controls supply an occurrence; reveals and restored folds never do.
  const [promptOccurrence, setPromptOccurrence] = useState<string>();
  const dismissStylePrompt = useCallback(() => setPromptOccurrence(undefined), []);
  const [childLimits, setChildLimits] = useState<Readonly<Record<string, number>>>({});
  const [revealedId, setRevealedId] = useState<SessionId | undefined>(undefined);
  const list = useSessions((state) => state);
  const pinnedSessionIds = useWorkspaces((state) => state.pinnedSessionIds);
  const archivedSessionIds = useWorkspaces((state) => state.archivedSessionIds);
  const threadSections = useWorkspaces((state) => state.threadSections);
  const groupRooms = useGroupRooms((rooms) => rooms);
  const expansion = useStore((state) => state.threadExpansion ?? EMPTY_EXPANSION);
  const archivedFilter = useStore((state) => state.archivedFilter ?? "default");
  const hiddenSidebarSessionIds = useMemo(
    () =>
      archivedFilter === "only"
        ? EMPTY_HIDDEN_MEMBER_IDS
        : collectHiddenSidebarSessionIds(groupRooms, list.byId),
    [archivedFilter, groupRooms, list.byId],
  );
  const rawForest = useMemo(
    () =>
      deriveThreadForest(
        list,
        {
          pinnedSessionIds,
          archivedSessionIds,
          archivedFilter,
          ...(archivedFilter === "only" || !threadSections?.length
            ? {}
            : {
                sectionedSessionIds: new Set(
                  threadSections.flatMap((section) => section.threadIds),
                ),
              }),
        },
        new Map(),
      ),
    [list, pinnedSessionIds, archivedSessionIds, archivedFilter, threadSections],
  );
  const forest = useMemo(
    () =>
      hiddenSidebarSessionIds.size === 0
        ? rawForest
        : deriveThreadForest(
            list,
            {
              pinnedSessionIds,
              archivedSessionIds,
              archivedFilter,
              ...(archivedFilter === "only" || !threadSections?.length
                ? {}
                : {
                    sectionedSessionIds: new Set(
                      threadSections.flatMap((section) => section.threadIds),
                    ),
                  }),
            },
            new Map(),
            hiddenSidebarSessionIds,
          ),
    [
      rawForest,
      list,
      pinnedSessionIds,
      archivedSessionIds,
      archivedFilter,
      threadSections,
      hiddenSidebarSessionIds,
    ],
  );
  const targets = useMemo(() => {
    const result = new Map<
      SessionId,
      { root: SessionNode; node: SessionNode; ancestors: string[] }
    >();
    const addForest = (roots: readonly SessionNode[]) => {
      for (const root of roots) {
        const stack: { node: SessionNode; ancestors: string[] }[] = [{ node: root, ancestors: [] }];
        for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
          if (!result.has(entry.node.id)) {
            result.set(entry.node.id, { root, node: entry.node, ancestors: entry.ancestors });
          }
          for (const child of entry.node.tree?.children ?? [])
            stack.push({ node: child, ancestors: [...entry.ancestors, entry.node.id] });
        }
      }
    };
    addForest(forest);
    if (rawForest !== forest) addForest(rawForest);
    return result;
  }, [forest, rawForest]);
  // Clicking a visible sidebar row or switching the active Thread preserves existing
  // Thread folds; only explicit reveal() requests (e.g. search results) expand ancestors.
  const useSessionOpening = browser.useSessionOpening ?? useNoSessionOpening;
  const usePanelInfo = browser.usePanelInfo ?? useNoPanelInfo;
  const opening = useSessionOpening((state) => state);
  const activePanelId = usePanelInfo((info) => info.activePanelId);
  const pendingRevealExpandRef = useRef<SessionId | undefined>(undefined);
  const sawRevealOpeningRef = useRef<SessionId | undefined>(undefined);
  const clearPendingReveal = useCallback(() => {
    pendingRevealExpandRef.current = undefined;
    sawRevealOpeningRef.current = undefined;
    setRevealedId(undefined);
  }, []);
  const selectSidebarRow = useCallback(() => {
    clearPendingReveal();
  }, [clearPendingReveal]);
  const reveal = useCallback(
    (id: SessionId) => {
      setRevealedId(id);
      const target = targets.get(id);
      if (target === undefined) {
        pendingRevealExpandRef.current = id;
        sawRevealOpeningRef.current =
          opening.state === "loading" && opening.sessionId === id ? id : undefined;
        return;
      }
      pendingRevealExpandRef.current = undefined;
      sawRevealOpeningRef.current = undefined;
      if (target.ancestors.length > 0) {
        actions.setThreadsExpanded(target.ancestors, true);
      }
    },
    [actions, opening, targets],
  );
  const current = Object.values(list.byId).find((row) => (row.retainedBy.mainView ?? 0) > 0)?.id;
  const prevCurrentRef = useRef<SessionId | undefined>(current);
  const prevPanelIdRef = useRef<string | null>(activePanelId);
  useEffect(() => {
    const prevCurrent = prevCurrentRef.current;
    prevCurrentRef.current = current;
    const currentChanged = prevCurrent !== current;
    const prevPanelId = prevPanelIdRef.current;
    prevPanelIdRef.current = activePanelId;
    const panelOpened = activePanelId !== null && activePanelId !== prevPanelId;
    if (revealedId === undefined) return;
    if (opening.state === "loading" && opening.sessionId === revealedId) {
      sawRevealOpeningRef.current = revealedId;
    }
    const supersededByOpening =
      (opening.state === "loading" && opening.sessionId !== revealedId) ||
      (opening.state === "error" && opening.sessionId === revealedId);
    const abortedAfterLoading =
      sawRevealOpeningRef.current === revealedId &&
      opening.state === "idle" &&
      current !== revealedId;
    const supersededByNavigation =
      (currentChanged && current !== undefined && current !== revealedId) || panelOpened;
    if (supersededByOpening || abortedAfterLoading || supersededByNavigation) {
      clearPendingReveal();
      return;
    }
    if (pendingRevealExpandRef.current === revealedId) {
      const target = targets.get(revealedId);
      if (target !== undefined) {
        pendingRevealExpandRef.current = undefined;
        if (target.ancestors.length > 0) {
          actions.setThreadsExpanded(target.ancestors, true);
        }
      }
    }
    if (current === revealedId && pendingRevealExpandRef.current !== revealedId) {
      clearPendingReveal();
    }
  }, [actions, activePanelId, clearPendingReveal, current, opening, revealedId, targets]);
  const childrenLoadState = useCallback(
    (parentId: string): ThreadChildrenLoadState =>
      list.parentChildrenHistory?.[parentId as SessionId] ?? "idle",
    [list.parentChildrenHistory],
  );
  const showMoreChildren = useCallback(
    (
      parentId: string,
      options?: {
        readonly localHiddenCount?: number;
        readonly loadedDirectChildrenCount?: number;
        readonly needsServerFetch?: boolean;
      },
    ) => {
      const needsServerFetch =
        options?.needsServerFetch === true || (options?.localHiddenCount ?? 1) === 0;
      if (needsServerFetch) {
        const loadedDirect = options?.loadedDirectChildrenCount ?? 0;
        setChildLimits((prev) => ({
          ...prev,
          [parentId]:
            Math.max(prev[parentId] ?? THREAD_CHILDREN_INITIAL_LIMIT, loadedDirect) +
            THREAD_CHILDREN_REMOTE_PAGE_SIZE,
        }));
        browser.loadMoreChildren?.(parentId as SessionId, THREAD_CHILDREN_REMOTE_PAGE_SIZE);
        return;
      }
      setChildLimits((prev) => ({
        ...prev,
        [parentId]: (prev[parentId] ?? THREAD_CHILDREN_INITIAL_LIMIT) + THREAD_CHILDREN_PAGE_SIZE,
      }));
    },
    [browser.loadMoreChildren],
  );
  const resetChildLimitsFor = useCallback(
    (id: string) => {
      const descendants = targets.get(id as SessionId)?.node.tree?.descendantIds ?? [];
      setChildLimits((prev) => {
        const toDelete = [id, ...descendants].filter((key) => key in prev);
        if (toDelete.length === 0) return prev;
        const next = { ...prev };
        for (const key of toDelete) delete next[key];
        return next;
      });
    },
    [targets],
  );
  const windowOptions = useMemo(
    () => ({
      childLimits,
      defaultChildLimit: THREAD_CHILDREN_INITIAL_LIMIT,
      currentId: current,
      revealId: revealedId,
      hasMoreChildren: (node: {
        readonly id: string;
        readonly serverDescendantCount?: number | undefined;
        readonly tree?:
          | {
              readonly descendantCount: number;
              readonly unarchivedDescendantCount?: number | undefined;
            }
          | undefined;
      }) => {
        const state = childrenLoadState(node.id);
        return state === "loading" || unloadedThreadDescendantCount(node, state) > 0;
      },
    }),
    [childLimits, childrenLoadState, current, revealedId],
  );
  const value = useMemo(
    () => ({
      t: browser.t,
      forest,
      expansion,
      rows: (roots: readonly SessionNode[]) => visibleThreadRows(roots, expansion, windowOptions),
      rowKeys: (
        roots: readonly SessionNode[],
        keyOf: (id: string) => string = DEFAULT_ROW_KEY_OF,
      ) => visibleThreadRowKeys(roots, expansion, keyOf, windowOptions),
      childWindow: (parentId: string, children: readonly SessionNode[]) =>
        threadChildrenWindow(
          children,
          childLimits[parentId] ?? THREAD_CHILDREN_INITIAL_LIMIT,
          windowOptions,
        ),
      childrenLoadState,
      showMoreChildren,
      toggle: (id: string, expanded: boolean, occurrence?: string) => {
        if (!expanded) {
          resetChildLimitsFor(id);
        } else {
          const targetNode = targets.get(id as SessionId)?.node;
          const loadState = childrenLoadState(id);
          if (
            targetNode !== undefined &&
            (targetNode.tree?.children.length ?? 0) === 0 &&
            unloadedThreadDescendantCount(targetNode, loadState) > 0 &&
            loadState !== "loading"
          ) {
            browser.loadMoreChildren?.(id as SessionId, THREAD_CHILDREN_REMOTE_PAGE_SIZE);
          }
        }
        actions.setThreadsExpanded([id], expanded);
        if (expanded && occurrence !== undefined && !explicitlyChosen)
          setPromptOccurrence(occurrence);
      },
      markCompletionsRead: browser.markCompletionsRead ?? (() => {}),
      collapseStyle,
      stylePrompt: explicitlyChosen ? undefined : promptOccurrence,
      dismissStylePrompt,
      setCollapseStyle: setThreadTreeCollapseStyle,
      rootId: (id: SessionId) => targets.get(id)?.root.id ?? id,
      reveal,
      selectSidebarRow,
      prewarmSession: browser.prewarmSession ?? (() => {}),
      cancelPrewarmSession: browser.cancelPrewarmSession ?? (() => {}),
    }),
    [
      browser.t,
      browser.markCompletionsRead,
      browser.loadMoreChildren,
      browser.prewarmSession,
      browser.cancelPrewarmSession,
      actions,
      forest,
      expansion,
      childLimits,
      childrenLoadState,
      windowOptions,
      showMoreChildren,
      resetChildLimitsFor,
      targets,
      reveal,
      selectSidebarRow,
      collapseStyle,
      explicitlyChosen,
      promptOccurrence,
      dismissStylePrompt,
      setThreadTreeCollapseStyle,
    ],
  );
  return <ThreadTreeContext.Provider value={value}>{children}</ThreadTreeContext.Provider>;
}
