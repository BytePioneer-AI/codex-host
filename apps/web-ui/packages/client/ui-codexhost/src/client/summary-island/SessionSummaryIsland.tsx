/**
 * 1-on-1 Conversation integration for the shared Floating Summary Island:
 * - `SessionFloatingSummaryIsland` (`conversation.overlay` slot): observes the conversation
 *   column geometry (`gutter` / `shift` / `overlay`), shifts the centered column in `shift` mode,
 *   and renders Changes + active Subsessions when the right sidebar is collapsed.
 * - `SessionSummaryIslandToggle` (`conversation.session.header.utilities` slot): renders the
 *   28px round ghost toggle button immediately left of the right-sidebar expand button.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { createShellResizeDeferrer } from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { GitSummaryStoreLike } from "../git/git-store-loader.ts";
import type {
  ParentCatalogSnapshot,
  RelatedThreadsStore,
} from "../related-threads/related-threads-store.ts";
import { LazyFloatingSummaryIsland } from "./LazyFloatingSummaryIsland.tsx";
import { SummaryIslandToggleButton } from "./SummaryIslandToggleButton.tsx";
import { SummaryIslandUiCardPreviewModal } from "./SummaryIslandUiCardPreviewModal.tsx";
import {
  createSummaryIslandLabels,
  resolveThreadUiCardsHostId,
  useThreadSummaryUiCards,
} from "./ui-cards-section.ts";
import {
  buildSummaryIslandSections,
  computeSummaryIslandLayout,
  deriveGitChangesSummary,
  deriveRelatedSubagentsSummary,
  extractDelegatedSubsessionIdentity,
  parseSummaryIslandChatWidthPx,
  pendingKindFromActiveFlags,
  resolveSummaryIslandState,
  sameActiveFlags,
  summaryActiveFlags,
  sameSubsessionIdentity,
  summaryIslandPreferenceStore,
  type SummaryIslandLayout,
  type SummaryIslandSubagentsSectionData,
  type SummaryIslandSubsessionIdentity,
  type SummaryIslandSubsessionItem,
  type SummaryIslandSubsessionStatus,
} from "./model.ts";
import { useGitSummaryStatus } from "./useGitSummaryStatus.ts";

const HIDDEN_LAYOUT: SummaryIslandLayout = Object.freeze({
  visible: false,
  mode: "overlay",
  width: 0,
  right: 14,
  shiftReserve: 0,
  compact: false,
});

function sameLayout(a: SummaryIslandLayout | undefined, b: SummaryIslandLayout): boolean {
  return (
    a !== undefined &&
    a.visible === b.visible &&
    a.mode === b.mode &&
    a.width === b.width &&
    a.right === b.right &&
    a.shiftReserve === b.shiftReserve &&
    a.compact === b.compact
  );
}

function readChatContentWidthPx(host: HTMLElement, hostWidth: number): number | undefined {
  const target = host.querySelector<HTMLElement>("[data-conversation-content]") ?? host;
  const raw = getComputedStyle(target).getPropertyValue("--dsh-chat-content-width").trim();
  return parseSummaryIslandChatWidthPx(raw, hostWidth);
}

export interface SessionSummaryIslandController {
  readonly paneLayout: HostObservable<Readonly<Record<string, SummaryIslandLayout>>>;
  readonly overlayOpen: HostObservable<Readonly<Record<string, boolean>>>;
  setPaneLayout(sessionId: SessionId, layout: SummaryIslandLayout): void;
  clearPaneLayout(sessionId: SessionId): void;
  setOverlayOpen(sessionId: SessionId, open: boolean): void;
  toggleOverlayOpen(sessionId: SessionId): void;
}

export function createSessionSummaryIslandController(): SessionSummaryIslandController {
  const layoutStore = createSnapshotStore<Readonly<Record<string, SummaryIslandLayout>>>({});
  const overlayStore = createSnapshotStore<Readonly<Record<string, boolean>>>({});
  const setOverlayOpen = (sessionId: SessionId, open: boolean): void => {
    const current = overlayStore.getSnapshot();
    const prev = current[sessionId] === true;
    if (prev === open) return;
    if (!open) {
      const next = { ...current };
      delete next[sessionId];
      overlayStore.set(next);
      return;
    }
    overlayStore.set({ ...current, [sessionId]: true });
  };
  return {
    paneLayout: layoutStore,
    overlayOpen: overlayStore,
    setPaneLayout(sessionId, layout) {
      const current = layoutStore.getSnapshot();
      if (!sameLayout(current[sessionId], layout)) {
        layoutStore.set({ ...current, [sessionId]: layout });
      }
      if (layout.mode !== "overlay") {
        setOverlayOpen(sessionId, false);
      }
    },
    clearPaneLayout(sessionId) {
      const current = layoutStore.getSnapshot();
      if (sessionId in current) {
        const next = { ...current };
        delete next[sessionId];
        layoutStore.set(next);
      }
      setOverlayOpen(sessionId, false);
    },
    setOverlayOpen,
    toggleOverlayOpen(sessionId) {
      const prev = overlayStore.getSnapshot()[sessionId] === true;
      setOverlayOpen(sessionId, !prev);
    },
  };
}

export interface SessionSummaryIslandInjected {
  readonly gitStore: GitSummaryStoreLike;
  readonly relatedStore?: RelatedThreadsStore;
  readonly controller: SessionSummaryIslandController;
  readonly rightSidebarExpanded: HostObservable<boolean>;
  readonly openGitChanges: (sessionId: SessionId) => void;
  readonly openRelatedList?: (sessionId: SessionId) => void;
  readonly openSideChat?: (sessionId: SessionId) => void;
  readonly openSession: (sessionId: SessionId) => void;
}

const SESSION_SECTION_ORDER = ["subagents", "ui-cards", "changes", "subsessions"] as const;
const EMPTY_RELATED_CATALOG: ParentCatalogSnapshot = Object.freeze({
  headRevision: 0,
  status: "idle" as const,
  items: Object.freeze([]),
  nextCursor: null,
  epoch: null,
  loadingMore: false,
});
const noopUnsubscribe = (): void => {};

function useRelatedSubagentsSummary(
  sessionId: SessionId | undefined,
  relatedStore: RelatedThreadsStore | undefined,
  isRemote: boolean,
  triggerLoad: boolean,
): SummaryIslandSubagentsSectionData | null {
  const localParentId =
    sessionId !== undefined &&
    !isRemote &&
    !String(sessionId).startsWith("draft-") &&
    !String(sessionId).startsWith("web-remote:")
      ? String(sessionId)
      : "";

  const subagents = useSyncExternalStore(
    useCallback(
      (listener) =>
        relatedStore && localParentId
          ? relatedStore.subscribeCatalog(localParentId, "subagent", listener)
          : noopUnsubscribe,
      [relatedStore, localParentId],
    ),
    useCallback(
      () =>
        relatedStore && localParentId
          ? relatedStore.getCatalogSnapshot(localParentId, "subagent")
          : EMPTY_RELATED_CATALOG,
      [relatedStore, localParentId],
    ),
    useCallback(() => EMPTY_RELATED_CATALOG, []),
  );

  const sidechats = useSyncExternalStore(
    useCallback(
      (listener) =>
        relatedStore && localParentId
          ? relatedStore.subscribeCatalog(localParentId, "sidechat", listener)
          : noopUnsubscribe,
      [relatedStore, localParentId],
    ),
    useCallback(
      () =>
        relatedStore && localParentId
          ? relatedStore.getCatalogSnapshot(localParentId, "sidechat")
          : EMPTY_RELATED_CATALOG,
      [relatedStore, localParentId],
    ),
    useCallback(() => EMPTY_RELATED_CATALOG, []),
  );

  useEffect(() => {
    if (!triggerLoad || !relatedStore || !localParentId) return;
    relatedStore.ensureLoaded(localParentId, "subagent");
    relatedStore.ensureLoaded(localParentId, "sidechat");
    let lastRefreshAt = Date.now();
    let trailing: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      if (trailing !== undefined) clearTimeout(trailing);
      trailing = undefined;
      if (document.visibilityState === "hidden") return;
      lastRefreshAt = Date.now();
      relatedStore.refreshCatalog(localParentId);
    };
    const refreshOnReturn = () => {
      if (document.visibilityState === "hidden") return;
      const remaining = 15_000 - (Date.now() - lastRefreshAt);
      if (remaining <= 0) refresh();
      else if (trailing === undefined) trailing = setTimeout(refresh, remaining);
    };
    window.addEventListener("focus", refreshOnReturn);
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => {
      if (trailing !== undefined) clearTimeout(trailing);
      window.removeEventListener("focus", refreshOnReturn);
      document.removeEventListener("visibilitychange", refreshOnReturn);
    };
  }, [triggerLoad, relatedStore, localParentId]);

  return useMemo(
    () => deriveRelatedSubagentsSummary(subagents.items, sidechats.items),
    [subagents.items, sidechats.items],
  );
}

export interface DescendantDescriptor extends SummaryIslandSubsessionIdentity {
  readonly id: SessionId;
  readonly title: string;
  readonly running: boolean;
  readonly updatedAt: number;
  /** Host active-state flags, including pending interactions for unopened Threads. */
  readonly activeFlags?: readonly string[] | undefined;
}

const EMPTY_DESCENDANTS: readonly DescendantDescriptor[] = Object.freeze([]);
const EMPTY_ACTIVE_SUBSESSIONS: readonly SummaryIslandSubsessionItem[] = Object.freeze([]);

function sessionHostIdOf(summary: SessionSummary): string {
  return (
    summary.projectionValues?.threadReference?.hostId ??
    summary.projectionValues?.remoteHost?.hostId ??
    "local"
  );
}

function sessionTitleOf(summary: SessionSummary): string {
  const displayTitle = summary.displayTitle?.trim();
  if (displayTitle) return displayTitle;
  const title = summary.title?.trim();
  if (title) return title;
  return String(summary.id);
}

function isDescendantSummary(
  candidate: SessionSummary,
  rootSessionId: SessionId,
  rootHostId: string,
  byId: SessionListState["byId"],
): boolean {
  if (candidate.id === rootSessionId) return false;
  if (sessionHostIdOf(candidate) !== rootHostId) return false;
  const visited = new Set<string>([candidate.id]);
  let cursor: SessionSummary | undefined = candidate;
  while (cursor !== undefined) {
    let parentId: string | null = null;
    if (cursor.origin === "subagent") {
      parentId = cursor.parentId ?? null;
    } else {
      const raw = cursor.projectionValues?.threadTreeParent ?? null;
      parentId = typeof raw === "string" && raw.length > 0 ? raw : null;
    }
    if (parentId === null || visited.has(parentId)) return false;
    if (parentId === rootSessionId) return true;
    visited.add(parentId);
    const parentSummary = byId[parentId as SessionId];
    if (parentSummary === undefined) return false;
    if (sessionHostIdOf(parentSummary) !== rootHostId) return false;
    cursor = parentSummary;
  }
  return false;
}

export function selectSessionDescendants(
  sessionList: SessionListState,
  rootSessionId: SessionId | undefined,
): readonly DescendantDescriptor[] {
  if (rootSessionId === undefined) return EMPTY_DESCENDANTS;
  const byId = sessionList.byId;
  const rootSummary = byId[rootSessionId];
  const rootHostId = rootSummary === undefined ? "local" : sessionHostIdOf(rootSummary);
  let descendants: DescendantDescriptor[] | undefined;
  for (const key in byId) {
    const summary = byId[key as SessionId];
    if (summary === undefined || summary.id === rootSessionId) continue;
    // Fast skip: ignore non-subagent rows with no thread-tree parent before walking lineage.
    if (
      summary.origin !== "subagent" &&
      (summary.projectionValues?.threadTreeParent == null ||
        summary.projectionValues.threadTreeParent === "")
    ) {
      continue;
    }
    if (!isDescendantSummary(summary, rootSessionId, rootHostId, byId)) continue;
    descendants ??= [];
    const activeFlags = summaryActiveFlags(summary);
    descendants.push({
      id: summary.id,
      title: sessionTitleOf(summary),
      running: summary.running ?? false,
      updatedAt: summary.updatedAt,
      ...(activeFlags === undefined ? {} : { activeFlags }),
      ...extractDelegatedSubsessionIdentity(summary),
    });
  }
  return descendants ?? EMPTY_DESCENDANTS;
}

export function sameDescendantDescriptors(
  left: readonly DescendantDescriptor[],
  right: readonly DescendantDescriptor[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.id !== b.id ||
      a.title !== b.title ||
      a.running !== b.running ||
      a.updatedAt !== b.updatedAt ||
      !sameActiveFlags(a.activeFlags, b.activeFlags) ||
      !sameSubsessionIdentity(a, b)
    ) {
      return false;
    }
  }
  return true;
}

const ACTIVE_SUBSESSION_RANK: Record<SummaryIslandSubsessionStatus, number> = {
  needsYou: 0,
  running: 1,
};

export function selectActiveSubsessionsForDescendants(
  descendants: readonly DescendantDescriptor[],
  statuses: SessionStatusSnapshot,
): readonly SummaryIslandSubsessionItem[] {
  if (descendants.length === 0) return EMPTY_ACTIVE_SUBSESSIONS;
  const active: SummaryIslandSubsessionItem[] = [];
  for (const desc of descendants) {
    const live = statuses.get(desc.id);
    const kind = live?.pendingInteraction?.kind ?? pendingKindFromActiveFlags(desc.activeFlags);
    let status: SummaryIslandSubsessionStatus | null = null;
    if (kind === "approval" || kind === "plan-review" || kind === "question") {
      status = "needsYou";
    } else if (live?.running ?? desc.running) {
      status = "running";
    }
    if (status === null) continue;
    active.push({
      threadId: desc.id,
      title: desc.title,
      status,
      updatedAt: desc.updatedAt,
      ...(desc.delegated !== undefined ? { delegated: desc.delegated } : {}),
      ...(desc.harnessId !== undefined ? { harnessId: desc.harnessId } : {}),
      ...(desc.harnessName !== undefined ? { harnessName: desc.harnessName } : {}),
      ...(desc.roleSnapshot !== undefined ? { roleSnapshot: desc.roleSnapshot } : {}),
      ...(desc.draftRoleSlug !== undefined ? { draftRoleSlug: desc.draftRoleSlug } : {}),
      ...(desc.hostId !== undefined ? { hostId: desc.hostId } : {}),
      ...(desc.hostOnline !== undefined ? { hostOnline: desc.hostOnline } : {}),
    });
  }
  if (active.length === 0) return EMPTY_ACTIVE_SUBSESSIONS;
  active.sort(
    (left, right) =>
      ACTIVE_SUBSESSION_RANK[left.status] - ACTIVE_SUBSESSION_RANK[right.status] ||
      right.updatedAt - left.updatedAt ||
      String(left.threadId).localeCompare(String(right.threadId)),
  );
  return active;
}

export function sameActiveSubsessions(
  left: readonly SummaryIslandSubsessionItem[],
  right: readonly SummaryIslandSubsessionItem[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.threadId !== b.threadId ||
      a.title !== b.title ||
      a.status !== b.status ||
      a.updatedAt !== b.updatedAt ||
      !sameSubsessionIdentity(a, b)
    ) {
      return false;
    }
  }
  return true;
}

function isRemoteSessionSummary(sessionId: SessionId, remoteHostId: string | undefined): boolean {
  if (remoteHostId !== undefined && remoteHostId !== "local") return true;
  return String(sessionId).startsWith("web-remote:");
}

function useSessionSummarySlice(
  sessionId: SessionId | undefined,
  useSessions: SessionToggleProps["useSessions"],
  useSessionStatus: SessionToggleProps["useSessionStatus"],
): {
  readonly summaryCwd: string | undefined;
  readonly isRemote: boolean;
  readonly uiCardsHostId: string | undefined;
  readonly activeSubsessions: readonly SummaryIslandSubsessionItem[];
} {
  const summaryCwd = useSessions((s) =>
    sessionId === undefined ? undefined : s.byId[sessionId]?.cwd,
  );
  const remoteHostId = useSessions((s) =>
    sessionId === undefined ? undefined : s.byId[sessionId]?.projectionValues?.remoteHost?.hostId,
  );
  const descendants = useSessions(
    useCallback((s: SessionListState) => selectSessionDescendants(s, sessionId), [sessionId]),
    sameDescendantDescriptors,
  );
  const activeSubsessions = useSessionStatus(
    useCallback(
      (statuses: SessionStatusSnapshot) =>
        selectActiveSubsessionsForDescendants(descendants, statuses),
      [descendants],
    ),
    sameActiveSubsessions,
  );
  const isRemote =
    sessionId === undefined ? false : isRemoteSessionSummary(sessionId, remoteHostId);
  const uiCardsHostId = resolveThreadUiCardsHostId(sessionId, remoteHostId);
  return { summaryCwd, isRemote, uiCardsHostId, activeSubsessions };
}

type SessionToggleProps = PropsRuntime<"conversation.session.header.utilities"> &
  InjectFace<SessionSummaryIslandInjected> &
  PropsLocale<"codexhostImport">;

export function SessionSummaryIslandToggle({
  sessionId,
  useSession,
  useSessions,
  useSessionStatus,
  gitStore,
  relatedStore,
  controller,
  rightSidebarExpanded,
  t,
}: SessionToggleProps): ReactNode {
  const sessionBlank = useSession((s) => s.blank);
  const running = useSession((s) => s.running);
  const { summaryCwd, isRemote, uiCardsHostId, activeSubsessions } = useSessionSummarySlice(
    sessionId,
    useSessions,
    useSessionStatus,
  );

  const isRightExpanded = useSyncExternalStore(
    useCallback((listener) => rightSidebarExpanded.subscribe(listener), [rightSidebarExpanded]),
    useCallback(() => rightSidebarExpanded.getSnapshot(), [rightSidebarExpanded]),
    useCallback(() => rightSidebarExpanded.getSnapshot(), [rightSidebarExpanded]),
  );
  const paneLayout = useSyncExternalStore(
    useCallback((listener) => controller.paneLayout.subscribe(listener), [controller]),
    useCallback(
      () => controller.paneLayout.getSnapshot()[sessionId] ?? HIDDEN_LAYOUT,
      [controller, sessionId],
    ),
    useCallback(
      () => controller.paneLayout.getSnapshot()[sessionId] ?? HIDDEN_LAYOUT,
      [controller, sessionId],
    ),
  );
  const overlayOpen = useSyncExternalStore(
    useCallback((listener) => controller.overlayOpen.subscribe(listener), [controller]),
    useCallback(
      () => controller.overlayOpen.getSnapshot()[sessionId] === true,
      [controller, sessionId],
    ),
    useCallback(
      () => controller.overlayOpen.getSnapshot()[sessionId] === true,
      [controller, sessionId],
    ),
  );
  const pinnedOpen = useSyncExternalStore(
    summaryIslandPreferenceStore.subscribe,
    summaryIslandPreferenceStore.getSnapshot,
    summaryIslandPreferenceStore.getSnapshot,
  );

  const eligible = !sessionBlank && paneLayout.visible && !isRightExpanded;
  const relatedSubagents = useRelatedSubagentsSummary(sessionId, relatedStore, isRemote, false);
  const { section: uiCardsSection } = useThreadSummaryUiCards(
    eligible ? sessionId : undefined,
    eligible ? uiCardsHostId : undefined,
  );
  // Subscribe read-only here: `SessionFloatingSummaryIsland` owns lazy Git status refreshes.
  const { state: gitState, changeCount } = useGitSummaryStatus({
    gitStore,
    sessionId: !isRemote ? sessionId : undefined,
    enabled: false,
    refreshToken: running,
  });

  const sections = useMemo(() => {
    if (!eligible) return [];
    const changes = isRemote ? null : deriveGitChangesSummary(gitState, changeCount, summaryCwd);
    return buildSummaryIslandSections({
      order: SESSION_SECTION_ORDER,
      subagents: relatedSubagents,
      uiCards: uiCardsSection,
      changes,
      subsessions: activeSubsessions,
    });
  }, [
    eligible,
    relatedSubagents,
    uiCardsSection,
    activeSubsessions,
    isRemote,
    gitState,
    changeCount,
    summaryCwd,
  ]);

  const handleToggle = useCallback(() => {
    if (paneLayout.mode === "overlay") {
      controller.toggleOverlayOpen(sessionId);
      return;
    }
    summaryIslandPreferenceStore.toggle();
  }, [controller, paneLayout.mode, sessionId]);

  const islandState = resolveSummaryIslandState(paneLayout, pinnedOpen, overlayOpen, false);
  const canLazyLoadGitOnOpen = !isRemote && Boolean(summaryCwd) && !gitState.reposLoaded;
  if (!eligible || (sections.length === 0 && !canLazyLoadGitOnOpen)) return null;

  return (
    <SummaryIslandToggleButton
      open={islandState.open}
      label={t(islandState.open ? "summaryIsland.toggleClose" : "summaryIsland.toggleOpen")}
      onToggle={handleToggle}
      surface="session"
    />
  );
}

type SessionOverlayProps = PropsRuntime<"conversation.overlay"> &
  InjectFace<SessionSummaryIslandInjected> &
  PropsLocale<"codexhostImport">;

export function SessionFloatingSummaryIsland({
  sessionId,
  phase,
  useSession,
  useSessions,
  useSessionStatus,
  gitStore,
  relatedStore,
  controller,
  rightSidebarExpanded,
  openGitChanges,
  openRelatedList,
  openSideChat,
  openSession,
  t,
}: SessionOverlayProps): ReactNode {
  const probeRef = useRef<HTMLSpanElement | null>(null);
  const running = useSession((s) => s.running) ?? false;
  const { summaryCwd, isRemote, uiCardsHostId, activeSubsessions } = useSessionSummarySlice(
    sessionId,
    useSessions,
    useSessionStatus,
  );

  useEffect(() => {
    if (sessionId === undefined) return;
    const probe = probeRef.current;
    const host =
      probe?.closest<HTMLElement>("[data-cx-region='conversation']") ?? probe?.parentElement;
    if (host == null) return;
    const contentEl = host.querySelector<HTMLElement>("[data-conversation-content]");
    const measure = (): void => {
      const hostWidth = host.clientWidth;
      controller.setPaneLayout(
        sessionId,
        computeSummaryIslandLayout(hostWidth, readChatContentWidthPx(host, hostWidth)),
      );
    };
    measure();
    const deferrer = createShellResizeDeferrer(host, measure);
    const onGeometryChange = (): void => {
      if (deferrer.defer()) return;
      measure();
    };
    let mutationObserver: MutationObserver | undefined;
    if (contentEl !== null && typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver(onGeometryChange);
      mutationObserver.observe(contentEl, { attributes: true, attributeFilter: ["style"] });
    }
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", onGeometryChange);
      return () => {
        deferrer.dispose();
        window.removeEventListener("resize", onGeometryChange);
        mutationObserver?.disconnect();
        controller.clearPaneLayout(sessionId);
      };
    }
    const observer = new ResizeObserver(onGeometryChange);
    observer.observe(host);
    return () => {
      deferrer.dispose();
      observer.disconnect();
      mutationObserver?.disconnect();
      controller.clearPaneLayout(sessionId);
    };
  }, [controller, sessionId]);

  const isRightExpanded = useSyncExternalStore(
    useCallback((listener) => rightSidebarExpanded.subscribe(listener), [rightSidebarExpanded]),
    useCallback(() => rightSidebarExpanded.getSnapshot(), [rightSidebarExpanded]),
    useCallback(() => rightSidebarExpanded.getSnapshot(), [rightSidebarExpanded]),
  );
  const paneLayout = useSyncExternalStore(
    useCallback(
      (listener) =>
        sessionId === undefined ? noopUnsubscribe : controller.paneLayout.subscribe(listener),
      [controller, sessionId],
    ),
    useCallback(
      () =>
        sessionId === undefined
          ? HIDDEN_LAYOUT
          : (controller.paneLayout.getSnapshot()[sessionId] ?? HIDDEN_LAYOUT),
      [controller, sessionId],
    ),
    useCallback(
      () =>
        sessionId === undefined
          ? HIDDEN_LAYOUT
          : (controller.paneLayout.getSnapshot()[sessionId] ?? HIDDEN_LAYOUT),
      [controller, sessionId],
    ),
  );
  const overlayOpen = useSyncExternalStore(
    useCallback(
      (listener) =>
        sessionId === undefined ? noopUnsubscribe : controller.overlayOpen.subscribe(listener),
      [controller, sessionId],
    ),
    useCallback(
      () =>
        sessionId === undefined ? false : controller.overlayOpen.getSnapshot()[sessionId] === true,
      [controller, sessionId],
    ),
    useCallback(
      () =>
        sessionId === undefined ? false : controller.overlayOpen.getSnapshot()[sessionId] === true,
      [controller, sessionId],
    ),
  );
  const pinnedOpen = useSyncExternalStore(
    summaryIslandPreferenceStore.subscribe,
    summaryIslandPreferenceStore.getSnapshot,
    summaryIslandPreferenceStore.getSnapshot,
  );

  useEffect(() => {
    if (sessionId !== undefined && isRightExpanded) {
      controller.setOverlayOpen(sessionId, false);
    }
  }, [controller, isRightExpanded, sessionId]);

  const eligible =
    sessionId !== undefined && phase === "active" && paneLayout.visible && !isRightExpanded;
  const islandWantsOpen = paneLayout.mode === "overlay" ? overlayOpen : pinnedOpen;
  const relatedSubagents = useRelatedSubagentsSummary(
    sessionId,
    relatedStore,
    isRemote,
    sessionId !== undefined && phase === "active",
  );
  const uiCards = useThreadSummaryUiCards(
    phase === "active" ? sessionId : undefined,
    phase === "active" ? uiCardsHostId : undefined,
  );
  const { state: gitState, changeCount } = useGitSummaryStatus({
    gitStore,
    sessionId: sessionId !== undefined && !isRemote ? sessionId : undefined,
    enabled: eligible && islandWantsOpen && !isRemote,
    refreshToken: running,
  });

  const sections = useMemo(() => {
    if (!eligible || sessionId === undefined) return [];
    const changes = isRemote ? null : deriveGitChangesSummary(gitState, changeCount, summaryCwd);
    return buildSummaryIslandSections({
      order: SESSION_SECTION_ORDER,
      subagents: relatedSubagents,
      uiCards: uiCards.section,
      changes,
      subsessions: activeSubsessions,
    });
  }, [
    eligible,
    sessionId,
    relatedSubagents,
    uiCards.section,
    activeSubsessions,
    isRemote,
    gitState,
    changeCount,
    summaryCwd,
  ]);

  const islandState = resolveSummaryIslandState(
    paneLayout,
    pinnedOpen,
    overlayOpen,
    !eligible || sections.length === 0,
  );

  useEffect(() => {
    const probe = probeRef.current;
    const host =
      probe?.closest<HTMLElement>("[data-cx-region='conversation']") ?? probe?.parentElement;
    const contentEl = host?.querySelector<HTMLElement>("[data-conversation-content]") ?? null;
    if (contentEl === null) return;
    const reserve = islandState.activeShiftReserve;
    if (reserve > 0) {
      contentEl.style.setProperty("--dsh-summary-island-reserve", `${reserve}px`);
    } else {
      contentEl.style.removeProperty("--dsh-summary-island-reserve");
    }
    return () => {
      contentEl.style.removeProperty("--dsh-summary-island-reserve");
    };
  }, [islandState.activeShiftReserve, sessionId]);

  const handleCloseOverlay = useCallback(() => {
    if (sessionId === undefined) return;
    controller.setOverlayOpen(sessionId, false);
  }, [controller, sessionId]);

  const labels = useMemo(() => createSummaryIslandLabels(t), [t]);

  const handleOpenChanges = useMemo(
    () => (sessionId === undefined ? undefined : () => openGitChanges(sessionId)),
    [openGitChanges, sessionId],
  );
  const handleOpenSubagents = useMemo(
    () =>
      sessionId === undefined || openRelatedList === undefined
        ? undefined
        : () => openRelatedList(sessionId),
    [openRelatedList, sessionId],
  );
  const handleOpenSideChat = useMemo(
    () =>
      sessionId === undefined || openSideChat === undefined
        ? undefined
        : () => openSideChat(sessionId),
    [openSideChat, sessionId],
  );

  return (
    <>
      <span ref={probeRef} hidden />
      {eligible && sections.length > 0 && (
        <LazyFloatingSummaryIsland
          open={islandState.open}
          mode={paneLayout.mode}
          sections={sections}
          labels={labels}
          layout={paneLayout}
          onOpenSubagents={handleOpenSubagents}
          onOpenSideChat={handleOpenSideChat}
          onSelectUiCard={uiCards.onSelectUiCard}
          onOpenSubsession={openSession}
          onOpenChanges={handleOpenChanges}
          onRequestClose={handleCloseOverlay}
          surface="session"
        />
      )}
      <SummaryIslandUiCardPreviewModal
        uiCards={uiCards}
        threadId={sessionId}
        hostId={uiCardsHostId}
        t={t}
      />
    </>
  );
}
