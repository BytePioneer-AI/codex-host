import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  loadCatalog,
  RemoteProjectDraft,
  type RemoteDraftCatalog,
  type RemoteDraftPermissionLoader,
} from "./remote-project-draft.ts";
import { remoteApprovalPresentation } from "./remote-approval.ts";
import { requestRemoteSession, RemoteSessionError } from "@codexhost/desktop-control";
import { z } from "zod";
import { nativePermissionView } from "@codexhost/session-runtime/session-presentation";
import {
  DROPPED_FOLDER_RESOLVE_METHOD,
  harnessConfigurationStateSchema,
  harnessInspectParamsSchema,
  harnessModelRefFromKey,
  hostThreadIdSchema,
  REMOTE_PEER_HOST_ID_PREFIX,
  RELATED_THREADS_FOLLOW_METHOD,
  RELATED_THREADS_LIST_METHOD,
  RELATED_THREADS_READ_METHOD,
  WATCH_SETS_LIST_METHOD,
  remotePeerColorSchema,
  remotePeerPromptParamsSchema,
  remoteQueueSnapshotSchema,
  remoteSessionOperationSchema,
  remoteSessionRequestBytes,
  sameHarnessModelRef,
  threadInspectionSchema,
  threadRoleSnapshotSchema,
  threadUsageInspectionSchema,
  REMOTE_CONTROLLER_REQUEST_MAX_BYTES,
  REMOTE_IDENTITY_MAX_LENGTH,
  WEB_FOLLOW_PROJECTION_KEYS,
  webThreadMarkdownRequestSchema,
  webToolOutputReferenceSchema,
  webTurnDiffsRequestSchema,
  type ClientThreadSnapshot,
  type HarnessCommandCatalog,
  type RemotePeerPromptParams,
  type RemoteSessionOperation,
  type SkillsListResult,
} from "@codexhost/shared-contracts";
import { permissionCommand } from "./ch-harness-commands.ts";
import type { ModelSelection } from "./ch-harness-catalog.ts";
import { ChInteractions, type ChInteractionsQuestionAnsweredEvent } from "./ch-interactions.ts";
import { ChThreadHistory } from "./ch-thread-history.ts";
import { threadListTitle } from "./ch-thread-title.ts";
import type { ThreadArchiveOutcome } from "./ch-thread-tree.ts";
import { formatThreadAsMarkdown } from "./ch-thread-markdown.ts";
import { threadRecencyMs } from "./ch-thread-time.ts";
import { tryGenerateThreadTitle } from "./ch-thread-titles.ts";
import { ChThreadView, type ChThread } from "./ch-thread-view.ts";
import type { PeerThreadSource } from "./peer-thread-source.ts";
import { translateContentTextParts, translateThreadLinksForPeer } from "./peer-thread-links.ts";
import { RemotePeerAttachments, type PeerAttachmentEndpoint } from "./remote-peer-attachments.ts";
import { isDesktopSshHost, type DesktopSshFiles } from "./desktop-ssh-files.ts";
import { DesktopSshUploads } from "./desktop-ssh-uploads.ts";
import type { WebFileRef } from "./web-files.ts";
import { WEB_IMAGE_LIMITS } from "./web-images.ts";
import { IDLE_VIEW_MS } from "./web-thread-state.ts";
import type { WireEvent } from "./session-log.ts";
import {
  applyRemoteControls,
  executeRemoteCommand,
  isEditableThread,
  modelConfiguration,
  mergeRemoteControls,
  parseRemoteControls,
  remoteHarnessIdentity,
  remoteModelCatalog,
  selectRemoteModel,
  selectableRemotePermissionModes,
  viewHarnessId,
  type RemoteConfigurationSetting,
  type RemoteControls,
} from "./remote-session-controls.ts";
import {
  readRemoteHistory,
  remoteThreadRowSchema as rowSchema,
  type RemotePendingRequest as PendingRequest,
} from "./remote-session-history.ts";
import {
  deliverRemoteInput,
  readRemoteThreadStatus,
  remoteOutcomeUnknown,
  remotePromptText,
  type RemoteSessionCall,
} from "./remote-session-delivery.ts";
import { relatedThreadRequestOf } from "./related-threads-request.ts";
import { WORKSPACE_FILE_WRITE_METHOD } from "./workspace-file-write.ts";
import { pinnedMove } from "./ch-pinned-threads.ts";
import { requestOf } from "./store.ts";
import {
  RpcError,
  isMethodUnavailableError,
  type EventHub,
  type RpcRegistry,
  type StreamRegistry,
  type StreamSink,
} from "./transport.ts";
import { toolOutputRecords, toolOutputSink } from "./tool-output.ts";
import { followRemoteHistory } from "./remote-history-follow.ts";
import type { Workspaces } from "./workspaces.ts";
import { applyUsageProjections } from "./usage-projection.ts";
import {
  remoteWorkspaceGroups,
  remoteWorkspaceId,
  remoteHostDisplayName,
  type RemoteWorkspaceHost,
} from "./remote-workspaces.ts";
import {
  REMOTE_CHILDREN_MAX_PAGE_SIZE,
  REMOTE_CHILDREN_PAGE_SIZE,
  REMOTE_LIST_PAGE_SIZE,
  REMOTE_WORKSPACE_PAGE_SIZE,
  encodeRemoteChildrenCursor,
  encodeRemoteGlobalCursor,
  encodeRemoteWorkspaceCursor,
  parseRemoteListCursor,
  selectRemoteHeadPage,
  selectRemoteSlicePage,
} from "./remote-session-list.ts";
import {
  collectThreadTreeDescendants,
  computeThreadTreeDescendantCounts,
  type ThreadTreeCountNode,
} from "./thread-tree-counts.ts";
import type { WebGroupsSidebarVisibility } from "./groups.ts";

const PREFIX = "web-remote:";

function assertLocalRelatedRoute(args: Record<string, unknown>): void {
  const { hostId, parentId, childId } = relatedThreadRequestOf(args);
  if (
    (typeof hostId === "string" && hostId !== "local") ||
    (typeof parentId === "string" && parentId.startsWith(PREFIX)) ||
    (typeof childId === "string" && childId.startsWith(PREFIX))
  ) {
    throw new RpcError(
      "related-thread/unsupported-host",
      "Related thread viewing is currently supported only on the local execution Host.",
    );
  }
}
const PEER_CATALOG_REFRESH_MIN_INTERVAL_MS = 600;
/** The Host reports an `expectedRevision` mismatch for Harness preferences with this JSON-RPC code. */
const PREFERENCE_REVISION_CONFLICT_CODE = -32091;
/** A Peer preference write is retried once past the edit that invalidated the read revision. */
const PEER_PREFERENCE_WRITE_ATTEMPTS = 2;
const PEER_CATALOG_REFRESH_MAX_COOLDOWN_MS = 10_000;
const hostsSchema = z.array(
  z.object({
    hostId: z.string().min(1),
    online: z.boolean(),
    epoch: z.string().min(1).optional(),
    displayName: z.string().optional(),
    color: remotePeerColorSchema.optional(),
    state: z.string().optional(),
    projects: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          path: z.string(),
          threadIds: z.array(z.string()),
        }),
      )
      .optional(),
  }),
);
const pageSchema = z.object({
  data: z.array(rowSchema),
  nextCursor: z.string().nullable(),
  loaded: z.array(z.string()).optional(),
  epoch: z.string().optional(),
});
export function remoteSessionId(hostId: string, threadId: string): string {
  return PREFIX + Buffer.from(JSON.stringify([hostId, threadId])).toString("base64url");
}
export function remoteSessionIdentity(
  id: string,
): { hostId: string; threadId: string } | undefined {
  if (!id.startsWith(PREFIX)) return;
  try {
    const value: unknown = JSON.parse(Buffer.from(id.slice(PREFIX.length), "base64url").toString());
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      value.every((item) => typeof item === "string" && item) &&
      value[0] !== "local" &&
      value[0] !== "durable" &&
      remoteSessionId(value[0], value[1]) === id
    )
      return { hostId: value[0], threadId: value[1] };
  } catch {
    /* Reserved malformed identities never fall through to the local owner. */
  }
  throw new RpcError("remote/identity-invalid", "Invalid remote Thread identity");
}
const PROXY_NOT_FOUND_HEADERS = {
  "Content-Type": "text/plain; charset=utf-8",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox; default-src 'none'",
} as const;

function hasContentPartType(content: unknown, type: string): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (part) =>
        typeof part === "object" && part !== null && (part as { type?: unknown }).type === type,
    )
  );
}

function hasNonTextContentPart(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (part) =>
        typeof part !== "object" || part === null || (part as { type?: unknown }).type !== "text",
    )
  );
}

/** A Peer rejected the write because another edit advanced the revision read for it. */
function isPreferenceRevisionConflict(error: unknown): boolean {
  return (
    error instanceof RpcError &&
    (error.details as { hostCode?: unknown }).hostCode === PREFERENCE_REVISION_CONFLICT_CODE
  );
}

export interface RemotePeerProvider {
  source(hostId: string): PeerThreadSource | undefined;
  client?(hostId: string): PeerAttachmentEndpoint | undefined;
  nodeIdForHostId?(hostId: string): string | undefined;
  waitForInitialConnection?(hostId: string): Promise<void>;
  onThreadChanged?: (hostId: string, threadId: string) => unknown;
  onThreadInteraction?: (hostId: string, threadId: string) => unknown;
  onThreadStatusChanged?: (hostId: string, threadId: string) => unknown;
  onThreadConfigurationChanged?: (hostId: string, threadId: string) => void;
  onUsageChanged?: (hostId: string, threadId: string) => void;
  onCatalogInspectionChanged?: (hostId: string) => void;
  onSkillsChanged?: (hostId: string) => void;
  onConnection?: (hostId: string, online: boolean) => void;
  onReset?: (hostId: string, epoch: string, full: boolean) => void;
}

interface Entry {
  identity: { hostId: string; threadId: string };
  row: ChThread;
  online: boolean;
  archived?: boolean;
  epoch?: string;
  /** A new native Thread can be loaded before it appears in the persisted catalog. */
  createdEpoch?: string;
  /** Retained after draft creation succeeds but first prompt fails so retries keep binding the scope. */
  pendingUploadScope?: string;
  fullReadAt?: number;
  configurationRevision: number;
  view?: ChThreadView;
  viewHarnessId?: string;
  viewOrigin?: number;
  historyReadAt?: number;
  reading?: Promise<ChThreadView>;
  peerReadingKey?: { source: PeerThreadSource; resetRevision: number };
  /** True when a forced Peer reread arrived while `reading` was already in flight. */
  peerReadDirty?: boolean;
  /** True once `followPeer` has warmed this live Peer view. */
  peerFollowedOnce?: boolean;
  /** True while `reading` is a background SWR reconciliation for an already-loaded Peer view. */
  swrReading?: boolean;
  /** Last `api-session/status` running state published for this Thread. */
  publishedRunning?: boolean;
  queueReading?: Promise<void>;
  controls?: RemoteControls;
  peerHarnessIdentity?: { id: string; name: string };
  peerOwnershipAvailable?: boolean;
  peerTreeParent?: string | null;
  /** True once a non-null delegation parent has been observed, so legacy fallback clears it explicitly. */
  hadPeerTreeParent?: boolean;
  /** Fingerprints of catalog projections last confirmed on a retired view, avoiding redundant frames. */
  retiredCatalogProjections?: Map<string, string>;
  peerInspected?: { view: ChThreadView; epoch: string; revision: number };
  peerInspectRevision?: number;
  peerDetailRevision?: number;
  peerRoleRevision?: number;
  peerInteractionsBootstrapped?: boolean;
  historyError?: { code: string; message: string };
  usageRequest?: {
    view: ChThreadView;
    updatedAt: number;
    lastTurnId: string | undefined;
    retryAt: number;
    pending: boolean;
    dirty?: boolean;
  };
}

function peerThreadRow(row: ChThread, previous?: Entry, catalogRevision = Infinity): ChThread {
  const { roleSnapshot, ...thread } = row;
  const parsed = threadRoleSnapshotSchema.safeParse(roleSnapshot);
  const confirmedRole = previous?.row.roleSnapshot;
  const role =
    previous && (previous.peerRoleRevision ?? 0) > catalogRevision
      ? (confirmedRole ?? (parsed.success ? parsed.data : undefined))
      : parsed.success
        ? parsed.data
        : confirmedRole;
  return {
    ...thread,
    turns: [],
    status:
      previous && (previous.peerDetailRevision ?? 0) > catalogRevision
        ? previous.row.status
        : thread.status,
    ...(role === undefined ? {} : { roleSnapshot: role }),
  };
}

/** Separate remote ownership facade. Local ChSessions and native shared-backend discovery
 * retain their own lifecycle; remote cwd and attachment paths never reach local tools. */
export class RemoteSessions {
  private drafts = new Map<string, RemoteProjectDraft>();
  private pendingFirstTurns = new Map<string, RemoteProjectDraft>();
  private remoteWorkspaceBySession = new Map<string, string>();
  private readonly titleRequests = new Set<string>();
  private entries = new Map<string, Entry>();
  private hosts = new Map<string, RemoteWorkspaceHost>();
  private peerArchivedIds = new Map<string, Set<string>>();
  private peerPinnedIds = new Map<string, string[]>();
  private controls = new Set<StreamSink>();
  private pending = new Map<string, { sessionId: string; cancel(): void }>();
  private peerInteractions = new Map<
    string,
    { realtime: NonNullable<PeerThreadSource["host"]["realtime"]>; interactions: ChInteractions }
  >();
  private readonly peerInteractionReads = new Map<
    string,
    { dirty: boolean; cancelled: boolean; promise: Promise<void> }
  >();
  private readonly peerGroupStatusReads = new Map<
    string,
    { hostId: string; dirty: boolean; cancelled: boolean; promise: Promise<void> }
  >();
  private peerDetailRevision = 0;
  private readonly peerInteractionBootstrap = new Map<string, Entry>();
  private peerInteractionBootstrapsInFlight = 0;
  private readonly followLifetime = new AbortController();
  /** When a periodic check first found each view without a follower. */
  private readonly unfollowedSince = new WeakMap<ChThreadView, number>();
  /** Active `session/page` reads holding each view against idle eviction. */
  private readonly paging = new WeakMap<ChThreadView, number>();
  private listing: Promise<void> | undefined;
  private archiveRevision = 0;
  private archiveWrites = 0;
  private pinRevision = 0;
  private pinWrites = 0;
  private discoveryUnavailable = false;
  private closed = false;
  private hiddenGroupVisibilityProvider?: () => WebGroupsSidebarVisibility;
  private peerQuestionAnsweredHandler?:
    | ((
        event: ChInteractionsQuestionAnsweredEvent & { readonly hostId: string },
      ) => void | Promise<void>)
    | undefined;
  private readonly timer: NodeJS.Timeout;
  private readonly idleViewTimer: NodeJS.Timeout;
  private readonly peerHandlers: {
    onThreadChanged: (hostId: string, threadId: string) => Promise<void>;
    onThreadInteraction: (hostId: string, threadId: string) => Promise<void>;
    onThreadStatusChanged: (hostId: string, threadId: string) => Promise<void>;
    onThreadConfigurationChanged: (hostId: string, threadId: string) => void;
    onUsageChanged: (hostId: string, threadId: string) => void;
    onCatalogInspectionChanged: (hostId: string) => void;
    onSkillsChanged: (hostId: string) => void;
    onConnection: (hostId: string, online: boolean) => void;
    onReset: (hostId: string, epoch: string, full: boolean) => void;
  };
  private readonly controlProjectionListener = (
    sessionId: string,
    key: string,
    value: unknown,
    seq: number,
  ) => {
    if (WEB_FOLLOW_PROJECTION_KEYS.has(key)) return;
    for (const sink of this.controls) sink.push({ type: "projection", sessionId, key, value, seq });
  };
  constructor(
    private readonly events: EventHub,
    private readonly call: RemoteSessionCall = requestRemoteSession,
    private readonly workspaces?: Workspaces,
    private readonly peers?: RemotePeerProvider,
    private readonly attachments: RemotePeerAttachments = new RemotePeerAttachments(),
    private readonly sshFiles?: Pick<DesktopSshFiles, "connect" | "retain" | "close">,
  ) {
    this.peerHandlers = {
      onThreadChanged: (hostId, threadId) => this.handlePeerThreadChanged(hostId, threadId),
      onThreadInteraction: (hostId, threadId) =>
        this.handlePeerInteractionChanged(hostId, threadId),
      onThreadStatusChanged: (hostId, threadId) =>
        this.handlePeerThreadStatusChanged(hostId, threadId),
      onThreadConfigurationChanged: (hostId, threadId) =>
        this.handlePeerConfigurationChanged(hostId, threadId),
      onUsageChanged: (hostId, threadId) => this.handlePeerUsageChanged(hostId, threadId),
      onCatalogInspectionChanged: (hostId) => this.handlePeerCatalogInspectionChanged(hostId),
      onSkillsChanged: () => this.handlePeerSkillsChanged(),
      onConnection: (hostId, online) => this.handlePeerConnection(hostId, online),
      onReset: (hostId, epoch, full) => this.handlePeerReset(hostId, epoch, full),
    };
    if (peers) {
      peers.onThreadChanged ??= this.peerHandlers.onThreadChanged;
      peers.onThreadInteraction ??= this.peerHandlers.onThreadInteraction;
      peers.onThreadStatusChanged ??= this.peerHandlers.onThreadStatusChanged;
      peers.onThreadConfigurationChanged ??= this.peerHandlers.onThreadConfigurationChanged;
      peers.onUsageChanged ??= this.peerHandlers.onUsageChanged;
      peers.onCatalogInspectionChanged ??= this.peerHandlers.onCatalogInspectionChanged;
      peers.onSkillsChanged ??= this.peerHandlers.onSkillsChanged;
      peers.onConnection ??= this.peerHandlers.onConnection;
      peers.onReset ??= this.peerHandlers.onReset;
    }
    this.timer = setInterval(() => {
      if (this.controls.size) void this.refreshBackground().catch(() => undefined);
    }, 30_000);
    this.timer.unref();
    this.idleViewTimer = setInterval(() => {
      this.discardIdleViews();
    }, 60_000);
    this.idleViewTimer.unref();
  }
  private translatePeerOutboundText(hostId: string, text: string): string {
    if (!hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) return text;
    const manifest = this.peers?.client?.(hostId)?.manifest;
    return translateThreadLinksForPeer(text, {
      targetHostId: hostId,
      targetNodeId: manifest?.nodeId,
      targetPeerNodes: manifest?.peerNodes,
      nodeIdForHostId: (sourceHostId) => this.peers?.nodeIdForHostId?.(sourceHostId),
    });
  }
  private translatePeerOutboundContent<T>(hostId: string, content: readonly T[]): T[] {
    if (!hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) return [...content];
    return translateContentTextParts(content, (text) =>
      this.translatePeerOutboundText(hostId, text),
    );
  }
  private async handlePeerThreadChanged(hostId: string, threadId: string): Promise<void> {
    if (this.closed) return;
    const id = remoteSessionId(hostId, threadId);
    if (!this.entries.has(id)) return;
    try {
      await this.read(id, true);
    } catch (error) {
      if (
        error instanceof RpcError &&
        ["remote/not-found", "remote/identity-invalid", "remote/offline"].includes(error.code)
      ) {
        return;
      }
      throw error;
    }
  }
  setPeerQuestionAnsweredHandler(
    handler?:
      | ((
          event: ChInteractionsQuestionAnsweredEvent & { readonly hostId: string },
        ) => void | Promise<void>)
      | undefined,
  ): void {
    this.peerQuestionAnsweredHandler = handler;
  }
  /** Reconcile pending interactions for a remote Peer group member without opening a 1:1 view. */
  reconcilePeerThreadInteractions(hostId: string, threadId: string): void {
    void this.handlePeerInteractionChanged(hostId, threadId);
  }
  /** Reconcile pending interactions for an unwatched Peer Thread via a bounded snapshot without reading full history. */
  private handlePeerInteractionChanged(hostId: string, threadId: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    const source = this.peers?.source(hostId);
    if (!source) return Promise.resolve();
    const id = remoteSessionId(hostId, threadId);
    const active = this.peerInteractionReads.get(id);
    if (active) {
      active.dirty = true;
      return active.promise;
    }
    const state = { dirty: true, cancelled: false, promise: Promise.resolve() };
    this.peerInteractionReads.set(id, state);
    state.promise = (async () => {
      try {
        while (state.dirty && !state.cancelled && !this.closed) {
          state.dirty = false;
          const currentSource = this.peers?.source(hostId);
          if (!currentSource) return;
          const host = this.hosts.get(hostId);
          if (host && !host.online) return;
          const startResetRevision = this.peerResetRevisions.get(hostId) ?? 0;
          const entry = this.entries.get(id);
          if (entry && !entry.online) return;
          const expectedEpoch = entry?.epoch ?? host?.epoch;
          let snapshot;
          try {
            snapshot = await currentSource.host.realtime.snapshot(threadId, {
              truncateToolOutput: true,
            });
          } catch {
            return;
          }
          if (
            state.cancelled ||
            this.closed ||
            this.peers?.source(hostId) !== currentSource ||
            this.hosts.get(hostId)?.online === false
          ) {
            return;
          }
          const latestEntry = this.entries.get(id);
          if (latestEntry && !latestEntry.online) return;
          if (
            (this.peerResetRevisions.get(hostId) ?? 0) !== startResetRevision ||
            (expectedEpoch && snapshot.cursor.epoch !== expectedEpoch)
          ) {
            continue;
          }
          const openedCursor =
            latestEntry?.view instanceof ChThreadHistory
              ? latestEntry.view.ownerSnapshot?.cursor
              : undefined;
          if (
            openedCursor?.epoch === snapshot.cursor.epoch &&
            openedCursor.sequence > snapshot.cursor.sequence
          )
            continue;
          this.interactionsForPeer(hostId, currentSource).update(snapshot, id);
          if (latestEntry?.row.status.type === "active")
            latestEntry.peerInteractionsBootstrapped = true;
        }
      } finally {
        if (this.peerInteractionReads.get(id) === state) {
          this.peerInteractionReads.delete(id);
        }
      }
    })();
    return state.promise;
  }
  private isRegisteredGroupMember(id: string): boolean {
    const groupMembers = this.hiddenGroupVisibilityProvider?.();
    return (
      groupMembers !== undefined &&
      (groupMembers.hiddenIds.has(id) || groupMembers.visibleIds.has(id))
    );
  }
  private isRegisteredGroupMemberOrChild(id: string): boolean {
    const groupMembers = this.hiddenGroupVisibilityProvider?.();
    if (!groupMembers) return false;
    const isMember = (candidateId: string) =>
      groupMembers.hiddenIds.has(candidateId) || groupMembers.visibleIds.has(candidateId);
    if (isMember(id)) return true;
    const seen = new Set<string>([id]);
    let current = this.entries.get(id);
    while (current) {
      const parentId =
        current.peerTreeParent ??
        (current.row.parentThreadId
          ? remoteSessionId(current.identity.hostId, current.row.parentThreadId)
          : undefined);
      if (!parentId || seen.has(parentId)) return false;
      if (isMember(parentId)) return true;
      seen.add(parentId);
      const parentEntry = this.entries.get(parentId);
      if (!parentEntry || parentEntry.identity.hostId !== current.identity.hostId) return false;
      current = parentEntry;
    }
    return false;
  }
  private snapshotThreadRow(snapshot: ClientThreadSnapshot): ChThread {
    return {
      ...(snapshot.thread as ChThread),
      ...(snapshot.activeTurnId && snapshot.thread.status.type !== "active"
        ? { status: { type: "active" } }
        : {}),
      turns: [],
    };
  }
  private createUnlistedGroupMemberEntry(
    id: string,
    identity: { hostId: string; threadId: string },
    snapshot: ClientThreadSnapshot,
  ): Entry | undefined {
    if (!this.isRegisteredGroupMember(id)) return undefined;
    const existing = this.entries.get(id);
    if (existing) return existing;
    if (
      this.peerArchivedIds.get(identity.hostId)?.has(identity.threadId) ||
      (snapshot.thread as { archived?: unknown }).archived === true
    ) {
      return undefined;
    }
    const detailRevision = ++this.peerDetailRevision;
    const unlisted: Entry = {
      identity,
      row: peerThreadRow(this.snapshotThreadRow(snapshot)),
      online: true,
      configurationRevision: 0,
      epoch: snapshot.cursor.epoch,
      createdEpoch: snapshot.cursor.epoch,
      peerDetailRevision: detailRevision,
    };
    if (unlisted.row.roleSnapshot) unlisted.peerRoleRevision = detailRevision;
    this.entries.set(id, unlisted);
    return unlisted;
  }
  /** Reconcile live running status for an unwatched registered remote group member or its known child without full catalog paging. */
  private handlePeerThreadStatusChanged(hostId: string, threadId: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    const source = this.peers?.source(hostId);
    if (!source) return Promise.resolve();
    const id = remoteSessionId(hostId, threadId);
    if (!this.isRegisteredGroupMemberOrChild(id)) return Promise.resolve();
    const active = this.peerGroupStatusReads.get(id);
    if (active) {
      active.dirty = true;
      return active.promise;
    }
    const state = { hostId, dirty: true, cancelled: false, promise: Promise.resolve() };
    this.peerGroupStatusReads.set(id, state);
    state.promise = (async () => {
      try {
        // Yield one microtask so synchronous bursts (e.g. turn/start + turn/started + thread/status/changed)
        // coalesce into a single targeted snapshot.
        await Promise.resolve();
        while (state.dirty && !state.cancelled && !this.closed) {
          state.dirty = false;
          if (!this.isRegisteredGroupMemberOrChild(id)) return;
          const currentSource = this.peers?.source(hostId);
          if (!currentSource) return;
          const peer = this.peerEndpoint(hostId);
          if (peer && peer.state !== "connected") return;
          const host = this.hosts.get(hostId);
          if (host && !host.online) return;
          const startResetRevision = this.peerResetRevisions.get(hostId) ?? 0;
          const entry = this.entries.get(id);
          if (entry && (!entry.online || entry.archived)) return;
          if (!entry && this.peerArchivedIds.get(hostId)?.has(threadId)) return;
          const expectedEpoch = entry?.epoch ?? host?.epoch ?? peer?.manifest?.epoch;
          let snapshot: ClientThreadSnapshot;
          try {
            snapshot = await currentSource.host.realtime.snapshot(threadId, {
              truncateToolOutput: true,
            });
          } catch {
            return;
          }
          if (
            state.cancelled ||
            this.closed ||
            this.peers?.source(hostId) !== currentSource ||
            this.hosts.get(hostId)?.online === false ||
            (this.peerEndpoint(hostId) !== undefined &&
              this.peerEndpoint(hostId)?.state !== "connected")
          ) {
            return;
          }
          if (snapshot.thread.id !== threadId) return;
          if (
            (this.peerResetRevisions.get(hostId) ?? 0) !== startResetRevision ||
            (expectedEpoch && snapshot.cursor.epoch !== expectedEpoch)
          ) {
            continue;
          }
          if (!this.isRegisteredGroupMemberOrChild(id)) return;
          const latestEntry = this.entries.get(id);
          if (latestEntry) {
            if (!latestEntry.online || latestEntry.archived) return;
            const openedCursor =
              latestEntry.view instanceof ChThreadHistory
                ? latestEntry.view.ownerSnapshot?.cursor
                : undefined;
            if (
              openedCursor?.epoch === snapshot.cursor.epoch &&
              openedCursor.sequence > snapshot.cursor.sequence
            ) {
              continue;
            }
            const previousRunning = latestEntry.online && latestEntry.row.status.type === "active";
            const beforeSummary = JSON.stringify(this.summary(id, latestEntry));
            if (snapshot.cursor.epoch && !latestEntry.epoch) {
              latestEntry.epoch = snapshot.cursor.epoch;
            }
            latestEntry.row = peerThreadRow(this.snapshotThreadRow(snapshot), latestEntry);
            latestEntry.peerDetailRevision = ++this.peerDetailRevision;
            if (latestEntry.row.roleSnapshot) {
              latestEntry.peerRoleRevision = latestEntry.peerDetailRevision;
            }
            if (latestEntry.row.status.type !== "active") {
              delete latestEntry.peerInteractionsBootstrapped;
            }
            const nextSummary = this.summary(id, latestEntry);
            this.syncPeerCatalogProjections(id, latestEntry, nextSummary);
            if (JSON.stringify(nextSummary) !== beforeSummary) {
              this.events.emit("api-session/added", nextSummary);
            }
            if (
              !this.closed &&
              (latestEntry.publishedRunning !== undefined
                ? latestEntry.publishedRunning !== nextSummary.running
                : nextSummary.running || previousRunning !== nextSummary.running)
            ) {
              latestEntry.publishedRunning = nextSummary.running;
              this.events.emit("api-session/status", id, nextSummary.running);
            }
          } else {
            const created = this.createUnlistedGroupMemberEntry(id, { hostId, threadId }, snapshot);
            if (!created) return;
            const nextSummary = this.summary(id, created);
            this.events.emit("api-session/added", nextSummary);
            if (!this.closed && nextSummary.running) {
              created.publishedRunning = true;
              this.events.emit("api-session/status", id, true);
            }
          }
        }
      } finally {
        if (this.peerGroupStatusReads.get(id) === state) {
          this.peerGroupStatusReads.delete(id);
        }
      }
    })();
    return state.promise;
  }
  private drainPeerInteractionBootstrap(): void {
    for (const [id, entry] of this.peerInteractionBootstrap) {
      if (this.closed || this.peerInteractionBootstrapsInFlight >= 4) break;
      this.peerInteractionBootstrap.delete(id);
      if (
        this.entries.get(id) !== entry ||
        !entry.online ||
        entry.archived ||
        entry.view?.log.hasFollowers ||
        entry.reading ||
        entry.row.status.type !== "active" ||
        entry.peerInteractionsBootstrapped ||
        this.peerInteractionReads.has(id)
      )
        continue;
      const { hostId, threadId } = entry.identity;
      this.peerInteractionBootstrapsInFlight++;
      void this.handlePeerInteractionChanged(hostId, threadId).finally(() => {
        this.peerInteractionBootstrapsInFlight--;
        this.drainPeerInteractionBootstrap();
      });
    }
  }
  private handlePeerConfigurationChanged(hostId: string, threadId: string): void {
    if (this.closed) return;
    const entry = this.entries.get(remoteSessionId(hostId, threadId));
    if (!entry) return;
    entry.peerInspectRevision = (entry.peerInspectRevision ?? 0) + 1;
    delete entry.peerInspected;
  }
  private handlePeerUsageChanged(hostId: string, threadId: string): void {
    if (this.closed) return;
    const id = remoteSessionId(hostId, threadId);
    const entry = this.entries.get(id);
    if (!entry || !entry.online || !entry.view || !entry.epoch) return;
    if (entry.usageRequest?.view === entry.view && entry.usageRequest.pending) {
      entry.usageRequest.dirty = true;
      return;
    }
    this.loadUsage(id, entry, entry.view, entry.epoch, true);
  }
  private handlePeerCatalogInspectionChanged(hostId: string): void {
    if (this.closed) return;
    for (const draft of this.drafts.values()) {
      if (draft.target.hostId === hostId) draft.invalidateCatalog();
    }
    for (const entry of this.entries.values()) {
      if (entry.identity.hostId !== hostId) continue;
      delete entry.peerInspected;
      if (entry.controls) delete entry.controls.inspection;
    }
  }
  private handlePeerSkillsChanged(): void {
    if (this.closed) return;
    this.events.emit("codexhost/skills/changed");
  }
  private handlePeerConnection(hostId: string, online: boolean): void {
    if (this.closed || online) return;
    const pendingLookup = this.pendingPeerLookups.get(hostId);
    if (pendingLookup) {
      this.pendingPeerLookups.delete(hostId);
      pendingLookup.resolve(false);
    }
    this.syncedPeerSources.delete(hostId);
    this.deferredPeerChanges.delete(hostId);
    this.peerResetRevisions.set(hostId, (this.peerResetRevisions.get(hostId) ?? 0) + 1);
    this.peerTreeRetryAttempts.delete(hostId);
    this.clearPeerChangeTimer(hostId);
    this.clearPeerInteractions(hostId);
    this.cancelPeerGroupStatusReadsForHost(hostId);
    const host = this.hosts.get(hostId);
    if (host) host.online = false;
    this.offlineEntries((entry) => entry.identity.hostId === hostId);
    this.publishDraftSummaries(hostId);
    this.syncGroups();
  }
  private handlePeerReset(hostId: string, epoch: string, full: boolean): void {
    if (this.closed) return;
    const synced = this.syncedPeerSources.get(hostId);
    if (synced && (full || synced.epoch !== epoch)) {
      this.syncedPeerSources.delete(hostId);
    }
    this.peerTreeRetryAttempts.delete(hostId);
    const hostEpoch = this.hosts.get(hostId)?.epoch;
    let epochChanged = hostEpoch !== undefined && hostEpoch !== epoch;
    const resetEntries: Array<[string, Entry]> = [];
    for (const [id, entry] of this.entries) {
      if (entry.identity.hostId === hostId && entry.epoch && entry.epoch !== epoch) {
        resetEntries.push([id, entry]);
      }
    }
    if (resetEntries.length > 0) {
      epochChanged = true;
      const hasPeerOwnership = resetEntries.some(([, entry]) => entry.peerOwnershipAvailable);
      const beforeCounts = hasPeerOwnership ? this.computeDescendantCounts() : undefined;
      const beforeSummaries = new Map<string, string>(
        resetEntries.map(([id, entry]) => [
          id,
          JSON.stringify(this.summary(id, entry, beforeCounts)),
        ]),
      );
      for (const [id, entry] of resetEntries) {
        this.clearPending(id);
        this.retireView(entry);
        delete entry.controls;
        delete entry.peerInspected;
        delete entry.peerTreeParent;
        entry.epoch = epoch;
      }
      const afterCounts = hasPeerOwnership ? this.computeDescendantCounts() : undefined;
      for (const [id, entry] of resetEntries) {
        const afterSummary = this.summary(id, entry, afterCounts);
        if (JSON.stringify(afterSummary) !== beforeSummaries.get(id)) {
          this.syncPeerCatalogProjections(id, entry, afterSummary);
          this.events.emit("api-session/added", afterSummary);
        }
      }
    }
    if (full || epochChanged) {
      this.clearPeerInteractions(hostId);
      this.cancelPeerGroupStatusReadsForHost(hostId);
      for (const [id, entry] of this.entries) {
        if (entry.identity.hostId === hostId) {
          delete entry.reading;
          delete entry.peerReadingKey;
          delete entry.peerReadDirty;
          delete entry.swrReading;
          delete entry.publishedRunning;
          this.cancelPeerInteractionRead(id);
          delete entry.peerInteractionsBootstrapped;
          entry.view?.log.setProjection("nativeInteractionError", null);
        }
      }
      this.peerResetRevisions.set(hostId, (this.peerResetRevisions.get(hostId) ?? 0) + 1);
    }
  }
  private peerEndpoint(hostId: string): PeerAttachmentEndpoint | undefined {
    if (!hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) return undefined;
    return this.peers?.client?.(hostId);
  }
  private readonly sshUploads = new DesktopSshUploads();
  private usesSshFiles(hostId: string): boolean {
    return this.sshFiles !== undefined && isDesktopSshHost(hostId);
  }
  // The browser's composite id is not authority to create a tunnel. Only a live
  // Desktop catalog entry or a server-owned draft can select a file destination.
  async fileEndpoint(hostId: string, threadId: string) {
    if (!this.usesSshFiles(hostId)) return this.peerEndpoint(hostId);
    const id = remoteSessionId(hostId, threadId);
    const entry = this.entries.get(id);
    if (!entry?.online) throw new RpcError("remote/not-found", "Unknown or offline SSH Thread.");
    const endpoint = await this.sshEndpoint(hostId);
    if (this.entries.get(id) !== entry || !entry.online)
      throw new RpcError("remote/connection-changed", "SSH Thread changed before dispatch.");
    return endpoint;
  }
  private async sshEndpoint(hostId: string, draftEpoch?: string) {
    const host = this.hosts.get(hostId);
    if (!host?.online || !host.epoch || (draftEpoch !== undefined && draftEpoch !== host.epoch))
      throw new RpcError("remote/offline", "Reconnect this SSH project in Desktop.");
    const endpoint = await this.sshFiles?.connect(hostId, host.epoch);
    const current = this.hosts.get(hostId);
    if (this.closed || !current?.online || current.epoch !== host.epoch)
      throw new RpcError("remote/connection-changed", "SSH connection changed before dispatch.");
    return endpoint;
  }
  private peerAttachmentsSupported(hostId: string): boolean {
    return this.usesSshFiles(hostId) || this.attachments.supported(this.peerEndpoint(hostId));
  }
  private peerWorkspaceFilesSupported(hostId: string): boolean {
    if (this.usesSshFiles(hostId)) return true;
    const peer = this.peerEndpoint(hostId);
    return peer?.state === "connected" && peer.manifest?.capabilities?.workspaceFiles === 1;
  }
  private peerOfficePreviewSupported(hostId: string): boolean {
    const peer = this.peerEndpoint(hostId);
    return (
      peer?.state === "connected" &&
      peer.manifest?.capabilities?.workspaceFiles === 1 &&
      peer.manifest?.capabilities?.officePreview === 1
    );
  }
  resolveDraftCanonicalId(sessionId: string): {
    readonly isDraft: boolean;
    readonly canonicalId?: string;
    readonly hostId?: string;
  } {
    const draft = this.drafts.get(sessionId);
    if (!draft) return { isDraft: false };
    return {
      isDraft: true,
      ...(draft.canonicalId !== undefined ? { canonicalId: draft.canonicalId } : {}),
      hostId: draft.target.hostId,
    };
  }
  peerClient(hostId: string): PeerAttachmentEndpoint | undefined {
    return this.peerEndpoint(hostId);
  }
  setHiddenGroupVisibilityProvider(provider: () => WebGroupsSidebarVisibility): void {
    this.hiddenGroupVisibilityProvider = provider;
  }
  private draftOnline(hostId: string): boolean {
    const host = this.hosts.get(hostId);
    if (host !== undefined) return host.online;
    const peer = this.peerEndpoint(hostId);
    if (peer !== undefined) return peer.state === "connected";
    return true;
  }
  private draftSummary(draft: RemoteProjectDraft) {
    const online = this.draftOnline(draft.target.hostId);
    return draft.summary(
      online && this.peerAttachmentsSupported(draft.target.hostId),
      this.hosts.get(draft.target.hostId)?.color,
      online,
    );
  }
  private publishDraftSummaries(hostId?: string): void {
    if (this.closed) return;
    for (const draft of this.drafts.values()) {
      if (draft.canonicalId) continue;
      if (hostId !== undefined && draft.target.hostId !== hostId) continue;
      this.publishDraft(draft, ["remoteHost", "attachmentInput", "nativePermissions"]);
    }
  }
  private publishDraft(draft: RemoteProjectDraft, keys?: string[]): void {
    const summary = this.draftSummary(draft);
    this.events.emit("api-session/added", summary);
    for (const sink of this.controls)
      for (const [key, value] of Object.entries(summary.projections.values))
        if (!keys || keys.includes(key))
          sink.push({ type: "projection", sessionId: draft.id, key, value, seq: 0 });
  }
  async uploadFile(
    id: string,
    chunks: AsyncIterable<Uint8Array>,
    name?: string,
    imageMediaType?: string,
    contentLength?: number,
  ): Promise<{ receiptId: string; file: WebFileRef }> {
    if (this.closed) throw new RpcError("remote/offline", "Remote session gateway is closed");
    const draft = this.drafts.get(id);
    const sshHost = draft?.target.hostId ?? this.entries.get(id)?.identity.hostId;
    if (sshHost && this.usesSshFiles(sshHost)) {
      const epoch = this.hosts.get(sshHost)?.epoch;
      if (!epoch || (!draft && !this.entries.get(id)?.online))
        throw new RpcError("remote/offline", "Reconnect this SSH project in Desktop.");
      if (draft) draft.lastUsed = Date.now();
      const endpoint = await this.sshEndpoint(sshHost, draft?.target.epoch ?? epoch);
      if (!endpoint) throw new RpcError("remote/offline", "SSH file service unavailable.");
      return this.sshUploads.upload(
        this.attachments,
        endpoint,
        draft?.canonicalId ?? id,
        epoch,
        chunks,
        name,
        imageMediaType,
        contentLength,
      );
    }
    if (draft) {
      draft.lastUsed = Date.now();
      if (!draft.canonicalId) {
        const peer = this.peerEndpoint(draft.target.hostId);
        if (!this.attachments.supported(peer)) {
          throw new RpcError(
            "remote/attachments-unsupported",
            "Remote peer does not support attachments.",
          );
        }
        const scope = draft.ensureUploadScope();
        return this.attachments.upload(
          peer,
          { scope },
          chunks,
          name,
          imageMediaType,
          contentLength,
        );
      }
      id = draft.canonicalId;
    }
    const identity = remoteSessionIdentity(id);
    if (!identity) throw new RpcError("remote/identity-invalid", "Invalid remote Thread identity");
    const peer = this.peerEndpoint(identity.hostId);
    if (!this.attachments.supported(peer)) {
      throw new RpcError(
        "remote/attachments-unsupported",
        "Remote peer does not support attachments.",
      );
    }
    return this.attachments.upload(
      peer,
      { threadId: identity.threadId },
      chunks,
      name,
      imageMediaType,
      contentLength,
    );
  }
  async servePeerFile(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const isHead = request.method === "HEAD";
    if (request.method !== "GET" && !isHead) {
      response
        .writeHead(405, PROXY_NOT_FOUND_HEADERS)
        .end(isHead ? undefined : "method not allowed");
      return;
    }
    const url = new URL(request.url ?? "/", "http://localhost");
    const rawSessionId = url.searchParams.get("sessionId");
    const path = url.searchParams.get("path");
    if (!rawSessionId || !rawSessionId.startsWith(PREFIX)) {
      response
        .writeHead(404, PROXY_NOT_FOUND_HEADERS)
        .end(isHead ? undefined : "image unavailable");
      return;
    }
    const draft = this.drafts.get(rawSessionId);
    const targetId = draft ? draft.canonicalId : rawSessionId;
    if (!targetId) {
      response
        .writeHead(404, PROXY_NOT_FOUND_HEADERS)
        .end(isHead ? undefined : "image unavailable");
      return;
    }
    let identity: { hostId: string; threadId: string } | undefined;
    try {
      identity = remoteSessionIdentity(targetId);
    } catch {
      identity = undefined;
    }
    if (!identity) {
      response
        .writeHead(404, PROXY_NOT_FOUND_HEADERS)
        .end(isHead ? undefined : "image unavailable");
      return;
    }
    const peer = await this.fileEndpoint(identity.hostId, identity.threadId).catch(() => undefined);
    if (!peer || !this.attachments.supported(peer)) {
      response
        .writeHead(404, PROXY_NOT_FOUND_HEADERS)
        .end(isHead ? undefined : "image unavailable");
      return;
    }
    await this.attachments.serveFile(peer, identity.threadId, path ?? "", request, response);
  }
  private draftCatalogLoader(draft: RemoteProjectDraft): () => Promise<RemoteDraftCatalog> {
    const peerSource = this.peers?.source(draft.target.hostId);
    // The Web UI patches favorites on the local Host, so a Peer draft must not offer them;
    // the Peer's saved defaults still apply.
    if (peerSource)
      return async () => ({
        ...(await peerSource.catalog.models()),
        preferencesAvailable: false,
      });
    return () => loadCatalog(draft.target, (op) => this.invoke(op));
  }
  private draftPermissionLoader(
    draft: RemoteProjectDraft,
  ): RemoteDraftPermissionLoader | undefined {
    const peer = this.peers?.source(draft.target.hostId);
    if (!peer) return undefined;
    return async (harnessId) => {
      const [inspection, saved] = await Promise.all([
        peer.catalog.inspect(harnessId, draft.target.cwd).catch(() => undefined),
        peer.preferences.configuration(harnessId).catch(() => undefined),
      ]);
      if (!inspection) return null;
      const view = nativePermissionView(harnessId, inspection, false);
      if (!view.catalog?.modes.length) return null;
      const modeId = saved?.permissionModeId;
      return {
        view,
        ...(modeId && view.catalog.modes.some((mode) => mode.id === modeId) ? { modeId } : {}),
      };
    };
  }
  /** Peer preferences replace the whole per-Harness entry. Keep the saved mode on Model
   * changes and retry from the latest revision if another client saves first. */
  private async rememberPeerSelection(
    peerSource: PeerThreadSource,
    selection: ModelSelection,
    permissionModeId?: string,
  ): Promise<void> {
    const { provider, model, reasoningEffort } = selection;
    const preferences = peerSource.preferences;
    for (let attempt = 0; ; attempt++) {
      const { revision, configuration } = await preferences.readForWrite(provider);
      try {
        const mode = permissionModeId ?? configuration?.permissionModeId;
        await preferences.remember(
          provider,
          {
            model: harnessModelRefFromKey(model),
            thinkingOptionId: reasoningEffort,
            ...(mode ? { permissionModeId: mode } : {}),
          },
          revision,
        );
        return;
      } catch (error) {
        if (attempt + 1 >= PEER_PREFERENCE_WRITE_ATTEMPTS || !isPreferenceRevisionConflict(error))
          throw error;
      }
    }
  }
  private async rememberDraftSelection(draft: RemoteProjectDraft, permissionModeId?: string) {
    const peer = this.peers?.source(draft.target.hostId);
    if (!peer || !draft.selection) return;
    try {
      await this.rememberPeerSelection(peer, draft.selection, permissionModeId);
      // The Peer's preference events stay on its own hub.
      for (const candidate of this.drafts.values()) {
        if (candidate.target.hostId === draft.target.hostId) candidate.invalidateCatalog();
      }
      this.events.emit("codexhost/preferences-changed");
    } catch {
      this.events.emit("codexhost/preferences-error", "New session defaults could not be saved.");
    }
  }
  private async invoke(
    operation: RemoteSessionOperation,
    onDispatch?: () => void,
  ): Promise<unknown> {
    if (this.closed) throw new RpcError("remote/offline", "Remote session gateway is closed");
    const parsed = remoteSessionOperationSchema.safeParse(operation);
    if (!parsed.success) {
      const tooLarge = parsed.error.issues.some((issue) => issue.code === "too_big");
      throw new RpcError(
        tooLarge ? "remote/too-large" : "remote/invalid-request",
        tooLarge
          ? "Remote request is too large; shorten the message before sending."
          : "Invalid remote request; check the message and try again.",
      );
    }
    if (remoteSessionRequestBytes(parsed.data) > REMOTE_CONTROLLER_REQUEST_MAX_BYTES)
      throw new RpcError(
        "remote/too-large",
        "Remote request is too large; shorten the message before sending.",
      );
    onDispatch?.();
    try {
      return await this.call(parsed.data);
    } catch (error) {
      if (
        "hostId" in operation &&
        operation.hostId.startsWith("remote-peer:") &&
        error instanceof RpcError
      )
        throw error;
      const write = ![
        "hosts",
        "list",
        "read",
        "status",
        "usage",
        "queue",
        "projectHarnesses",
        "inspectHarness",
      ].includes(operation.kind);
      if (error instanceof RemoteSessionError && error.code === -32096)
        throw new RpcError("remote/controller-rejected", error.message);
      if (!write && error instanceof RemoteSessionError && ![-32090, -32093].includes(error.code))
        throw new RpcError(
          error.code === -32094
            ? "remote/history-too-large"
            : error.code === -32095
              ? "remote/connection-changed"
              : "remote/read-failed",
          error.message,
        );
      if (write) throw remoteOutcomeUnknown();
      if ("hostId" in operation && operation.hostId.startsWith("remote-peer:"))
        throw new RpcError("remote/read-failed", "Remote peer did not return a valid response.");
      throw new RpcError(
        "remote/offline",
        "Desktop remote connection is unavailable. Reconnect in Codex Desktop and refresh. If Desktop cannot be discovered, configure CODEXHOST_DESKTOP_RUNTIME_DESCRIPTOR with its private descriptor path.",
      );
    }
  }
  private refreshPending = false;
  private fullRefreshPending = false;
  private backgroundRefreshPending = false;
  private pendingHostIds = new Set<string>();
  private pendingPeerLookups = new Map<string, PromiseWithResolvers<boolean>>();
  private syncedPeerSources = new Map<
    string,
    { source: PeerThreadSource; epoch: string | undefined; listedAt: number; durationMs: number }
  >();
  private inFlightPeerSources = new Map<string, PeerThreadSource>();
  private deferredPeerChanges = new Set<string>();
  private peerChangeTimers = new Map<string, NodeJS.Timeout>();
  private peerTreeRetryAttempts = new Map<string, number>();
  private peerResetRevisions = new Map<string, number>();
  private clearPeerChangeTimer(hostId: string): void {
    const timer = this.peerChangeTimers.get(hostId);
    if (!timer) return;
    clearTimeout(timer);
    this.peerChangeTimers.delete(hostId);
  }
  private peerCatalogCooldownMs(durationMs: number): number {
    return Math.min(
      PEER_CATALOG_REFRESH_MAX_COOLDOWN_MS,
      Math.max(PEER_CATALOG_REFRESH_MIN_INTERVAL_MS, durationMs),
    );
  }
  private schedulePeerCatalogRefresh(hostId: string, delayMs: number): void {
    if (this.closed || this.peerChangeTimers.has(hostId)) return;
    const timer = setTimeout(() => {
      this.peerChangeTimers.delete(hostId);
      if (this.closed) return;
      this.queueHostRefresh(hostId);
    }, delayMs);
    timer.unref();
    this.peerChangeTimers.set(hostId, timer);
  }
  private schedulePeerCatalogRetry(hostId: string): void {
    if (this.closed || this.peerChangeTimers.has(hostId)) return;
    const attempt = this.peerTreeRetryAttempts.get(hostId) ?? 0;
    this.peerTreeRetryAttempts.set(hostId, attempt + 1);
    const delay = Math.min(PEER_CATALOG_REFRESH_MIN_INTERVAL_MS * 2 ** attempt, 30_000);
    this.schedulePeerCatalogRefresh(hostId, delay);
  }
  private isPeerSynced(host: RemoteWorkspaceHost, source: PeerThreadSource): boolean {
    const synced = this.syncedPeerSources.get(host.hostId);
    return (
      synced !== undefined &&
      synced.source === source &&
      (host.epoch === undefined || synced.epoch === host.epoch)
    );
  }
  private hasPendingRefresh(): boolean {
    return (
      this.refreshPending ||
      this.fullRefreshPending ||
      this.backgroundRefreshPending ||
      this.pendingHostIds.size > 0
    );
  }
  private deferPeerLookup(hostId: string, lookup: PromiseWithResolvers<boolean>): void {
    if (this.closed) {
      lookup.resolve(false);
      return;
    }
    const existing = this.pendingPeerLookups.get(hostId);
    if (existing) {
      void existing.promise.then((confirmed) => lookup.resolve(confirmed));
    } else {
      this.pendingPeerLookups.set(hostId, lookup);
    }
    this.pendingHostIds.add(hostId);
    this.refreshPending = true;
  }
  private get hasActiveWrites(): boolean {
    return this.archiveWrites > 0 || this.pinWrites > 0;
  }
  private startRefresh(): Promise<void> {
    if (this.listing) return this.listing;
    if (this.hasActiveWrites) {
      this.refreshPending = true;
      return Promise.resolve();
    }
    // Lookups queued during an active refresh belong to the next batch.
    const peerLookups = this.pendingPeerLookups;
    this.pendingPeerLookups = new Map();
    this.listing = this.list(peerLookups).finally(() => {
      // Hosts skipped by discovery and incomplete reads cannot confirm absence.
      for (const lookup of peerLookups.values()) lookup.resolve(false);
      this.listing = undefined;
      if (!this.closed && !this.hasActiveWrites && this.hasPendingRefresh()) {
        this.refreshPending = false;
        void this.startRefresh().catch(() => undefined);
      }
    });
    return this.listing;
  }
  private queueHostRefresh(hostId: string): void {
    this.clearPeerChangeTimer(hostId);
    this.deferredPeerChanges.delete(hostId);
    this.pendingHostIds.add(hostId);
    if (this.listing || this.hasActiveWrites) {
      this.refreshPending = true;
      return;
    }
    void this.startRefresh().catch(() => undefined);
  }
  hostsChanged(hostId?: string): void {
    if (this.closed) return;
    if (!hostId) {
      for (const id of [...this.peerChangeTimers.keys()]) this.clearPeerChangeTimer(id);
      this.deferredPeerChanges.clear();
      this.fullRefreshPending = true;
      if (this.listing || this.hasActiveWrites) {
        this.refreshPending = true;
        return;
      }
      void this.startRefresh().catch(() => undefined);
      return;
    }
    const peerSource = this.peers?.source(hostId);
    if (!peerSource) {
      this.syncedPeerSources.delete(hostId);
      this.deferredPeerChanges.delete(hostId);
      this.queueHostRefresh(hostId);
      return;
    }
    if (this.inFlightPeerSources.get(hostId) === peerSource) {
      this.deferredPeerChanges.add(hostId);
      return;
    }
    const synced = this.syncedPeerSources.get(hostId);
    const sameSynced = synced !== undefined && synced.source === peerSource;
    const cooldownMs = sameSynced
      ? this.peerCatalogCooldownMs(synced.durationMs)
      : PEER_CATALOG_REFRESH_MIN_INTERVAL_MS;
    const elapsed = sameSynced ? Date.now() - synced.listedAt : cooldownMs;
    if (sameSynced && elapsed < cooldownMs) {
      this.schedulePeerCatalogRefresh(hostId, Math.max(50, cooldownMs - elapsed));
      return;
    }
    this.queueHostRefresh(hostId);
  }
  private refreshBackground(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.backgroundRefreshPending = true;
    if (this.hasActiveWrites) {
      this.refreshPending = true;
      return this.listing ?? Promise.resolve();
    }
    return this.startRefresh();
  }
  refresh(hostId?: string): Promise<void> {
    if (hostId) {
      this.clearPeerChangeTimer(hostId);
      this.deferredPeerChanges.delete(hostId);
      this.pendingHostIds.add(hostId);
    } else {
      for (const id of [...this.peerChangeTimers.keys()]) this.clearPeerChangeTimer(id);
      this.deferredPeerChanges.clear();
      this.fullRefreshPending = true;
    }
    if (this.hasActiveWrites) {
      this.refreshPending = true;
      return this.listing ?? Promise.resolve();
    }
    return this.startRefresh();
  }
  private async list(peerLookups: Map<string, PromiseWithResolvers<boolean>>): Promise<void> {
    if (this.hasActiveWrites) {
      for (const [hostId, lookup] of peerLookups) {
        this.deferPeerLookup(hostId, lookup);
      }
      peerLookups.clear();
      return;
    }
    const explicitFullRefresh =
      this.fullRefreshPending || (!this.backgroundRefreshPending && this.pendingHostIds.size === 0);
    const backgroundRefresh = this.backgroundRefreshPending;
    const dirtyHosts = new Set(this.pendingHostIds);
    this.fullRefreshPending = false;
    this.backgroundRefreshPending = false;
    this.pendingHostIds.clear();
    const previouslyOnline = new Set(
      [...this.hosts.values()].filter((host) => host.online).map((host) => host.hostId),
    );
    const archiveRevision = this.archiveRevision;
    const pinRevision = this.pinRevision;
    let hosts: RemoteWorkspaceHost[];
    try {
      hosts = hostsSchema.parse(await this.invoke({ kind: "hosts" }));
      this.discoveryUnavailable = false;
    } catch {
      if (!this.discoveryUnavailable)
        console.warn(
          "[remote-sessions] Desktop discovery unavailable. Start codexhost Desktop; if Web uses a different environment, set CODEXHOST_DESKTOP_RUNTIME_DESCRIPTOR to its private desktop-runtime-v1.json path.",
        );
      this.discoveryUnavailable = true;
      for (const hostId of this.peerInteractions.keys()) this.clearPeerInteractions(hostId);
      this.cancelAllPeerGroupStatusReads();
      this.offlineEntries(() => true);
      for (const host of this.hosts.values()) host.online = false;
      this.sshFiles?.retain(this.hosts);
      this.syncedPeerSources.clear();
      this.publishDraftSummaries();
      this.syncGroups();
      return;
    }
    const previousHosts = this.hosts;
    this.hosts = new Map(hosts.map((host) => [host.hostId, host]));
    this.sshFiles?.retain(this.hosts);
    for (const [hostId, lookup] of peerLookups) {
      if (!this.hosts.get(hostId)?.online || !this.peers?.source(hostId)) lookup.resolve(false);
    }
    const metadataChangedHostIds = new Set<string>();
    const draftChangedHostIds = new Set<string>();
    for (const host of hosts) {
      const prev = previousHosts.get(host.hostId);
      if (
        prev !== undefined &&
        (prev.displayName !== host.displayName || prev.color !== host.color)
      ) {
        metadataChangedHostIds.add(host.hostId);
        draftChangedHostIds.add(host.hostId);
      } else if (prev !== undefined && prev.online !== host.online) {
        draftChangedHostIds.add(host.hostId);
      }
    }
    if (metadataChangedHostIds.size > 0) {
      let descendantCounts: ReadonlyMap<string, number> | undefined;
      for (const [id, entry] of this.entries) {
        if (!metadataChangedHostIds.has(entry.identity.hostId)) continue;
        if (descendantCounts === undefined && entry.peerOwnershipAvailable) {
          descendantCounts = this.computeDescendantCounts();
        }
        const nextSummary = this.summary(id, entry, descendantCounts);
        entry.view?.log.setProjection("remoteHost", nextSummary.projections.values.remoteHost);
        this.events.emit("api-session/added", nextSummary);
      }
    }
    for (const hostId of draftChangedHostIds) {
      this.publishDraftSummaries(hostId);
    }
    let removedPeer = false;
    for (const [id, entry] of this.entries) {
      if (
        entry.identity.hostId.startsWith("remote-peer:") &&
        !this.hosts.has(entry.identity.hostId)
      ) {
        removedPeer = true;
        this.clearPending(id);
        this.retireView(entry);
        this.entries.delete(id);
        this.events.emit("api-session/removed", id);
      }
    }
    for (const [id, draft] of this.drafts) {
      if (draft.target.hostId.startsWith("remote-peer:") && !this.hosts.has(draft.target.hostId)) {
        this.drafts.delete(id);
        if (!draft.canonicalId) this.events.emit("api-session/removed", id);
      }
    }
    for (const hostId of [...this.peerArchivedIds.keys()]) {
      if (!this.hosts.has(hostId)) {
        removedPeer = true;
        this.peerArchivedIds.delete(hostId);
      }
    }
    for (const hostId of [...this.peerPinnedIds.keys()]) {
      if (!this.hosts.has(hostId)) {
        removedPeer = true;
        this.peerPinnedIds.delete(hostId);
      }
    }
    if (removedPeer) {
      this.syncArchives();
      this.syncPins();
    }
    for (const hostId of [...this.peerInteractions.keys()]) {
      if (!this.hosts.has(hostId)) this.clearPeerInteractions(hostId, true);
    }
    for (const hostId of [...this.syncedPeerSources.keys()]) {
      const host = this.hosts.get(hostId);
      const peerSource = this.peers?.source(hostId);
      if (!host || !host.online || !peerSource || !this.isPeerSynced(host, peerSource)) {
        this.syncedPeerSources.delete(hostId);
      }
    }
    for (const hostId of [...this.peerChangeTimers.keys()]) {
      const host = this.hosts.get(hostId);
      if (!host || !host.online || !this.peers?.source(hostId)) {
        this.clearPeerChangeTimer(hostId);
        this.peerTreeRetryAttempts.delete(hostId);
      }
    }
    for (const hostId of [...this.peerTreeRetryAttempts.keys()]) {
      const host = this.hosts.get(hostId);
      if (!host || !host.online || !this.peers?.source(hostId)) {
        this.peerTreeRetryAttempts.delete(hostId);
      }
    }
    for (const hostId of [...this.deferredPeerChanges]) {
      const host = this.hosts.get(hostId);
      if (!host || !host.online || !this.peers?.source(hostId)) {
        this.deferredPeerChanges.delete(hostId);
      }
    }
    const present = new Set(hosts.filter((host) => host.online).map((host) => host.hostId));
    for (const hostId of this.peerInteractions.keys()) {
      if (!present.has(hostId)) this.clearPeerInteractions(hostId);
    }
    for (const active of [...this.peerGroupStatusReads.values()]) {
      if (!present.has(active.hostId)) this.cancelPeerGroupStatusReadsForHost(active.hostId);
    }
    this.offlineEntries((entry) => !present.has(entry.identity.hostId));
    // Publish updated host states and manifest project folders immediately instead of
    // leaving the UI on a stale `connecting` placeholder while multi-page catalog reads run.
    this.syncGroups();
    await Promise.all(
      hosts
        .filter((host) => {
          if (!host.online) return false;
          if (
            explicitFullRefresh ||
            dirtyHosts.has(host.hostId) ||
            !previouslyOnline.has(host.hostId)
          )
            return true;
          if (!backgroundRefresh) return false;
          const peerSource = this.peers?.source(host.hostId);
          return !(peerSource && this.isPeerSynced(host, peerSource));
        })
        .map(async (host) => {
          const peerSource = this.peers?.source(host.hostId);
          if (peerSource) {
            const outcome = await this.listPeerHost(host, peerSource, archiveRevision, pinRevision);
            this.syncGroups();
            const lookup = peerLookups.get(host.hostId);
            if (lookup) {
              peerLookups.delete(host.hostId);
              if (outcome === "superseded") {
                this.deferPeerLookup(host.hostId, lookup);
              } else {
                lookup.resolve(outcome === "confirmed");
              }
            }
            return;
          }
          const found = new Map<string, Entry>();
          const unlisted = new Set(
            [...this.entries.values()].filter(
              (entry) => entry.identity.hostId === host.hostId && entry.createdEpoch,
            ),
          );
          let loaded: Set<string> | undefined;
          let loadedEpoch: string | undefined;
          try {
            let cursor: string | null = null;
            const seen = new Set<string>();
            do {
              const page = pageSchema.parse(
                await this.invoke({
                  kind: "list",
                  hostId: host.hostId,
                  cursor,
                  archived: false,
                  ...(cursor === null && unlisted.size ? { includeLoaded: true } : {}),
                }),
              );
              if (page.loaded) {
                loaded = new Set(page.loaded);
                loadedEpoch = page.epoch;
              }
              for (const row of page.data) {
                const id = remoteSessionId(host.hostId, row.id);
                found.set(id, {
                  identity: { hostId: host.hostId, threadId: row.id },
                  row: { ...row, turns: [] } as ChThread,
                  online: true,
                  configurationRevision: 0,
                });
              }
              cursor = page.nextCursor;
              if (cursor && seen.has(cursor)) throw new Error("Remote cursor did not advance");
              if (cursor) seen.add(cursor);
            } while (cursor && seen.size < 100);
            if (cursor) throw new Error("Remote catalog exceeds bounded traversal");
            if (this.closed || archiveRevision !== this.archiveRevision) return;
            for (const [id, entry] of this.entries)
              if (entry.identity.hostId === host.hostId && !found.has(id) && !entry.archived) {
                if (
                  entry.createdEpoch &&
                  (!unlisted.has(entry) ||
                    (entry.createdEpoch === loadedEpoch && loaded?.has(entry.identity.threadId)))
                ) {
                  if (!entry.online && entry.createdEpoch === loadedEpoch) {
                    entry.online = true;
                    this.events.emit("api-session/added", this.summary(id, entry));
                  }
                  continue;
                }
                this.entries.delete(id);
                this.clearPending(id);
                entry.view?.log.reconnectFollowers();
                this.events.emit("api-session/removed", id);
              }
            for (const [id, entry] of found) {
              const previous = this.entries.get(id);
              const changed =
                !previous ||
                !previous.online ||
                JSON.stringify(previous.row) !== JSON.stringify(entry.row);
              const current = previous
                ? Object.assign(previous, { row: entry.row, online: true, archived: false })
                : entry;
              this.entries.set(id, current);
              delete current.createdEpoch;
              if (changed) this.events.emit("api-session/added", this.summary(id, current));
            }
            this.syncArchives();
          } catch {
            host.online = false;
            this.offlineEntries((entry) => entry.identity.hostId === host.hostId);
          }
          this.syncGroups();
        }),
    );
  }
  private reserveRetiredProjectionSeq(entry: Entry): number | undefined {
    if (entry.view || entry.viewOrigin === undefined) return undefined;
    const seq = entry.viewOrigin - 1;
    entry.viewOrigin = seq + 2;
    return seq;
  }
  private peerCatalogProjectionEntries(
    entry: Entry,
    nextSummary: ReturnType<RemoteSessions["summary"]>,
  ): Array<[string, unknown]> {
    const entries: Array<[string, unknown]> = [
      ["title", nextSummary.projections.values.title],
      ["remoteHost", nextSummary.projections.values.remoteHost],
      [
        "nativeConnection",
        entry.online
          ? nextSummary.projections.values.nativeConnection
          : {
              state: "reconnecting",
              message: "Remote peer offline; check its connection.",
            },
      ],
      ["nativeDiscovery", nextSummary.projections.values.nativeDiscovery],
      ["attachmentInput", nextSummary.projections.values.attachmentInput],
    ];
    if (nextSummary.projections.values.roleSnapshot !== undefined) {
      entries.push(["roleSnapshot", nextSummary.projections.values.roleSnapshot]);
    }
    if ("imageLimits" in nextSummary.projections.values) {
      entries.push(["imageLimits", nextSummary.projections.values.imageLimits]);
    }
    if (entry.peerOwnershipAvailable && entry.peerTreeParent !== undefined) {
      entries.push(["threadTreeParent", entry.peerTreeParent]);
    } else if (entry.hadPeerTreeParent) {
      entries.push(["threadTreeParent", null]);
    }
    if ("threadTreeDescendantCount" in nextSummary.projections.values) {
      entries.push([
        "threadTreeDescendantCount",
        nextSummary.projections.values.threadTreeDescendantCount,
      ]);
    }
    return entries;
  }
  private captureCatalogFingerprints(projections: Record<string, unknown>): Map<string, string> {
    const fingerprints = new Map<string, string>();
    for (const key of [
      "title",
      "roleSnapshot",
      "remoteHost",
      "nativeConnection",
      "nativeDiscovery",
      "attachmentInput",
      "imageLimits",
      "threadTreeParent",
      "threadTreeDescendantCount",
    ]) {
      if (Object.hasOwn(projections, key)) {
        fingerprints.set(key, JSON.stringify(projections[key]) ?? "undefined");
      }
    }
    return fingerprints;
  }
  private syncPeerCatalogProjections(
    id: string,
    entry: Entry,
    nextSummary: ReturnType<RemoteSessions["summary"]>,
  ): void {
    const updates = this.peerCatalogProjectionEntries(entry, nextSummary);
    if (entry.view) {
      for (const [key, value] of updates) {
        entry.view.log.setProjection(key, value);
      }
      if (entry.peerHarnessIdentity && !entry.controls?.harness) {
        entry.view.log.setProjection("harnessIdentity", entry.peerHarnessIdentity);
      }
      return;
    }
    if (entry.viewOrigin === undefined) return;
    const previous = entry.retiredCatalogProjections ?? new Map<string, string>();
    const changed: Array<[string, unknown]> = [];
    const nextFingerprints = new Map(previous);
    for (const [key, value] of updates) {
      const fingerprint = JSON.stringify(value) ?? "undefined";
      if (previous.get(key) !== fingerprint) {
        changed.push([key, value]);
        nextFingerprints.set(key, fingerprint);
      }
    }
    entry.retiredCatalogProjections = nextFingerprints;
    if (changed.length === 0 || this.controls.size === 0) return;
    // A previously opened Peer Thread retains sequenced browser projections after view
    // retirement; push only changed catalog projections above its retired sequence watermark.
    const seq = this.reserveRetiredProjectionSeq(entry);
    if (seq === undefined) return;
    for (const [key, value] of changed) {
      for (const sink of this.controls) {
        sink.push({ type: "projection", sessionId: id, key, value, seq });
      }
    }
  }
  private replayPeerControlProjections(sink: StreamSink): void {
    let descendantCounts: ReadonlyMap<string, number> | undefined;
    for (const [id, entry] of this.entries) {
      if (sink.closed) break;
      if (!entry.identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) continue;
      if (entry.view) {
        if (descendantCounts === undefined && entry.peerOwnershipAvailable) {
          descendantCounts = this.computeDescendantCounts();
        }
        const seq = Math.max(entry.view.log.lastSeq, 0);
        for (const [key, value] of this.peerCatalogProjectionEntries(
          entry,
          this.summary(id, entry, descendantCounts),
        )) {
          sink.push({ type: "projection", sessionId: id, key, value, seq });
        }
        continue;
      }
      if (entry.viewOrigin === undefined) continue;
      if (descendantCounts === undefined && entry.peerOwnershipAvailable) {
        descendantCounts = this.computeDescendantCounts();
      }
      const seq = this.reserveRetiredProjectionSeq(entry);
      if (seq === undefined) continue;
      const entries = this.peerCatalogProjectionEntries(
        entry,
        this.summary(id, entry, descendantCounts),
      );
      const fingerprints = entry.retiredCatalogProjections ?? new Map<string, string>();
      for (const [key, value] of entries) {
        fingerprints.set(key, JSON.stringify(value) ?? "undefined");
        sink.push({ type: "projection", sessionId: id, key, value, seq });
      }
      entry.retiredCatalogProjections = fingerprints;
    }
  }
  private async listPeerHost(
    host: RemoteWorkspaceHost,
    source: PeerThreadSource,
    archiveRevision: number,
    pinRevision: number,
  ): Promise<"confirmed" | "superseded" | "failed"> {
    const canRetrySuperseded = (): "superseded" | "failed" => {
      const peer = this.peerEndpoint(host.hostId);
      return !this.closed &&
        this.peers?.source(host.hostId) === source &&
        (peer === undefined || peer.state === "connected")
        ? "superseded"
        : "failed";
    };
    const unlisted = new Set(
      [...this.entries.values()].filter(
        (entry) => entry.identity.hostId === host.hostId && entry.createdEpoch,
      ),
    );
    const startGeneration = source.generation;
    const startDetailRevision = this.peerDetailRevision;
    const mergeRow = (row: ChThread, previous?: Entry) =>
      peerThreadRow(row, previous, startDetailRevision);
    const startResetRevision = this.peerResetRevisions.get(host.hostId) ?? 0;
    const startHostEpoch = host.epoch;
    const isCurrentList = () =>
      !this.closed &&
      archiveRevision === this.archiveRevision &&
      this.peers?.source(host.hostId) === source &&
      source.generation === startGeneration &&
      (this.peerResetRevisions.get(host.hostId) ?? 0) === startResetRevision &&
      (startHostEpoch === undefined ||
        this.hosts.get(host.hostId)?.epoch === undefined ||
        this.hosts.get(host.hostId)?.epoch === startHostEpoch);
    this.inFlightPeerSources.set(host.hostId, source);
    const listStartedAt = Date.now();
    // Warm plugin metadata/icons in parallel with catalog paging so harness names
    // and sidebar logos are ready as soon as page 1 renders, without blocking list commit.
    void source.catalog
      .list()
      .then(() => {
        if (this.closed || this.peers?.source(host.hostId) !== source) return;
        // Read the generation-guarded cached list so a late pre-invalidation response never overwrites newer names.
        const currentPlugins = source.catalog.cachedList();
        if (!currentPlugins) return;
        const names = new Map<string, string>(
          currentPlugins.map((plugin) => [plugin.id, plugin.name]),
        );
        let descendantCounts: ReadonlyMap<string, number> | undefined;
        for (const [id, entry] of this.entries) {
          if (entry.identity.hostId !== host.hostId || !entry.peerHarnessIdentity) continue;
          const resolvedName = names.get(entry.peerHarnessIdentity.id);
          if (!resolvedName || resolvedName === entry.peerHarnessIdentity.name) continue;
          entry.peerHarnessIdentity = { id: entry.peerHarnessIdentity.id, name: resolvedName };
          if (descendantCounts === undefined && entry.peerOwnershipAvailable) {
            descendantCounts = this.computeDescendantCounts();
          }
          const nextSummary = this.summary(id, entry, descendantCounts);
          entry.view?.log.setProjection("harnessIdentity", entry.peerHarnessIdentity);
          this.events.emit("api-session/added", nextSummary);
        }
      })
      .catch(() => undefined);
    try {
      const listed = await source.listThreads({
        onPage: (partial) => {
          if (!isCurrentList()) {
            return;
          }
          const cachedPlugins = source.catalog.cachedList();
          const cachedNames = new Map<string, string>(
            cachedPlugins?.map((plugin) => [plugin.id, plugin.name]),
          );
          let beforeCounts: ReadonlyMap<string, number> | undefined;
          const beforeById = new Map<string, string | undefined>();
          const previousRunningById = new Map<string, boolean | undefined>();
          const updatedEntries: Array<[string, Entry]> = [];
          let treeEdgesChanged = false;
          for (const row of partial.rows) {
            const id = remoteSessionId(host.hostId, row.id);
            const harnessId = partial.harnessIds.get(row.id);
            const peerHarnessIdentity = harnessId
              ? {
                  id: harnessId,
                  name: harnessId === "codex" ? "Codex" : (cachedNames.get(harnessId) ?? harnessId),
                }
              : undefined;
            const previous = this.entries.get(id);
            if (previous) {
              if (beforeCounts === undefined && previous.peerOwnershipAvailable) {
                beforeCounts = this.computeDescendantCounts();
              }
              beforeById.set(id, JSON.stringify(this.summary(id, previous, beforeCounts)));
              previousRunningById.set(
                id,
                previous.archived
                  ? undefined
                  : (previous.publishedRunning ??
                      (previous.online && previous.row.status.type === "active")),
              );
            } else {
              beforeById.set(id, undefined);
              previousRunningById.set(id, undefined);
            }
            const previousParent = previous?.peerTreeParent;
            const previousArchived = previous?.archived;
            if (previous && host.epoch && previous.epoch && previous.epoch !== host.epoch) {
              this.clearPending(id);
              this.retireView(previous, source);
              delete previous.controls;
              delete previous.peerInspected;
              delete previous.peerTreeParent;
            }
            const current: Entry = previous
              ? Object.assign(previous, {
                  row: mergeRow(row, previous),
                  online: true,
                  archived: partial.archivedIds.has(row.id),
                  peerOwnershipAvailable: partial.ownershipAvailable,
                  ...(host.epoch ? { epoch: host.epoch } : {}),
                })
              : {
                  identity: { hostId: host.hostId, threadId: row.id },
                  row: mergeRow(row),
                  online: true,
                  archived: partial.archivedIds.has(row.id),
                  ...(host.epoch ? { epoch: host.epoch } : {}),
                  configurationRevision: 0,
                  peerOwnershipAvailable: partial.ownershipAvailable,
                };
            if (peerHarnessIdentity) current.peerHarnessIdentity = peerHarnessIdentity;
            if (partial.ownershipAvailable && Object.hasOwn(partial.parents, row.id)) {
              const nativeParent = partial.parents[row.id];
              current.peerTreeParent =
                nativeParent && nativeParent !== row.id
                  ? remoteSessionId(host.hostId, nativeParent)
                  : null;
              if (current.peerTreeParent !== null) current.hadPeerTreeParent = true;
            }
            if (
              previous === undefined ||
              previousParent !== current.peerTreeParent ||
              previousArchived !== current.archived
            ) {
              treeEdgesChanged = true;
            }
            this.entries.set(id, current);
            updatedEntries.push([id, current]);
          }
          const descendantCounts = !partial.ownershipAvailable
            ? beforeCounts
            : treeEdgesChanged || beforeCounts === undefined
              ? this.computeDescendantCounts()
              : beforeCounts;
          let published = false;
          for (const [id, current] of updatedEntries) {
            const nextSummary = this.summary(id, current, descendantCounts);
            if (beforeById.get(id) !== JSON.stringify(nextSummary)) {
              this.syncPeerCatalogProjections(id, current, nextSummary);
              this.events.emit("api-session/added", nextSummary);
              published = true;
            }
            const previousRunning = previousRunningById.get(id);
            if (
              !this.closed &&
              !current.archived &&
              previousRunning !== undefined &&
              previousRunning !== nextSummary.running
            ) {
              current.publishedRunning = nextSummary.running;
              this.events.emit("api-session/status", id, nextSummary.running);
            }
          }
          if (published) this.syncGroups();
        },
      });
      const cachedPlugins = source.catalog.cachedList();
      const harnessNames = new Map<string, string>(
        cachedPlugins?.map((plugin) => [plugin.id, plugin.name]),
      );
      harnessNames.set("codex", "Codex");
      if (!isCurrentList() || listed.stale) {
        return canRetrySuperseded();
      }
      const prevArchivedIds = this.peerArchivedIds.get(host.hostId);
      const nextArchivedIds = new Set(listed.archivedIds);
      if (listed.unarchivedIds) {
        for (const threadId of listed.unarchivedIds) {
          nextArchivedIds.delete(threadId);
        }
      }
      const found = new Map<string, Entry>();
      for (const row of listed.rows) {
        const id = remoteSessionId(host.hostId, row.id);
        const harnessId = listed.harnessIds.get(row.id);
        const peerHarnessIdentity = harnessId
          ? { id: harnessId, name: harnessNames.get(harnessId) ?? harnessId }
          : undefined;
        const nativeParent = listed.ownershipAvailable ? (listed.parents[row.id] ?? null) : null;
        const peerTreeParent = listed.ownershipAvailable
          ? nativeParent && nativeParent !== row.id
            ? remoteSessionId(host.hostId, nativeParent)
            : null
          : undefined;
        const explicitlyUnarchived = listed.unarchivedIds?.has(row.id) === true;
        const retainedBackfill =
          !explicitlyUnarchived && listed.retainedAncestorIds?.has(row.id) === true;
        const previousArchived =
          retainedBackfill &&
          (this.entries.get(id)?.archived === true || prevArchivedIds?.has(row.id) === true);
        const archived = !explicitlyUnarchived && (nextArchivedIds.has(row.id) || previousArchived);
        if (archived) nextArchivedIds.add(row.id);
        found.set(id, {
          identity: { hostId: host.hostId, threadId: row.id },
          row: { ...row, turns: [] },
          online: true,
          archived,
          ...(host.epoch ? { epoch: host.epoch } : {}),
          configurationRevision: 0,
          peerOwnershipAvailable: listed.ownershipAvailable,
          ...(peerHarnessIdentity ? { peerHarnessIdentity } : {}),
          ...(peerTreeParent !== undefined ? { peerTreeParent } : {}),
        });
      }
      const beforeCounts = this.computeDescendantCounts();
      const restoredMissingEntries = new Set<string>();
      if (listed.unarchivedIds) {
        for (const threadId of listed.unarchivedIds) {
          const id = remoteSessionId(host.hostId, threadId);
          const existing = this.entries.get(id);
          if (existing?.archived) {
            existing.archived = false;
            if (!found.has(id)) restoredMissingEntries.add(id);
          }
        }
      }
      if (prevArchivedIds) {
        for (const threadId of prevArchivedIds) {
          if (listed.unarchivedIds?.has(threadId)) continue;
          const id = remoteSessionId(host.hostId, threadId);
          const existing = this.entries.get(id);
          const listedActive = found.has(id) && !found.get(id)?.archived;
          if (!listedActive && existing?.archived) {
            nextArchivedIds.add(threadId);
          }
        }
      }
      this.peerArchivedIds.set(host.hostId, nextArchivedIds);
      const restoredToEmit: Array<[string, Entry]> = [];
      for (const [id, entry] of this.entries) {
        if (entry.identity.hostId === host.hostId && !found.has(id) && !entry.archived) {
          if (listed.unarchivedIds?.has(entry.identity.threadId)) {
            if (restoredMissingEntries.has(id) || !entry.online) {
              entry.online = true;
              restoredToEmit.push([id, entry]);
            }
            continue;
          }
          if (
            entry.createdEpoch &&
            !listed.archivedIds.has(entry.identity.threadId) &&
            (!unlisted.has(entry) || entry.createdEpoch === host.epoch)
          ) {
            if (!entry.online && entry.createdEpoch === host.epoch) {
              entry.online = true;
              restoredToEmit.push([id, entry]);
            }
            continue;
          }
          this.entries.delete(id);
          this.clearPending(id);
          source.discard(entry.identity.threadId);
          entry.view?.log.reconnectFollowers();
          this.events.emit("api-session/removed", id);
        }
      }
      if (restoredToEmit.length > 0) {
        const restoredCounts = restoredToEmit.some(([, entry]) => entry.peerOwnershipAvailable)
          ? this.computeDescendantCounts()
          : undefined;
        for (const [id, entry] of restoredToEmit) {
          const nextSummary = this.summary(id, entry, restoredCounts);
          this.syncPeerCatalogProjections(id, entry, nextSummary);
          this.events.emit("api-session/added", nextSummary);
        }
      }
      const beforeSummaries = new Map<string, string | undefined>();
      const previousRunningById = new Map<string, boolean | undefined>();
      const updatedFound: Array<[string, Entry]> = [];
      for (const [id, entry] of found) {
        const previous = this.entries.get(id);
        beforeSummaries.set(
          id,
          previous ? JSON.stringify(this.summary(id, previous, beforeCounts)) : undefined,
        );
        previousRunningById.set(
          id,
          previous && !previous.archived
            ? (previous.publishedRunning ??
                (previous.online && previous.row.status.type === "active"))
            : undefined,
        );
        if (previous && host.epoch && previous.epoch && previous.epoch !== host.epoch) {
          this.clearPending(id);
          this.retireView(previous, source);
          delete previous.controls;
          delete previous.peerInspected;
        }
        const current = previous
          ? Object.assign(previous, {
              row: mergeRow(entry.row, previous),
              online: true,
              archived: entry.archived ?? false,
              peerOwnershipAvailable: entry.peerOwnershipAvailable,
              ...(host.epoch ? { epoch: host.epoch } : {}),
            })
          : Object.assign(entry, { row: mergeRow(entry.row) });
        if (entry.peerHarnessIdentity) {
          current.peerHarnessIdentity = entry.peerHarnessIdentity;
        } else if (entry.peerOwnershipAvailable) {
          delete current.peerHarnessIdentity;
        }
        if (entry.peerTreeParent !== undefined) {
          current.peerTreeParent = entry.peerTreeParent;
          if (entry.peerTreeParent !== null) current.hadPeerTreeParent = true;
        } else {
          delete current.peerTreeParent;
        }
        this.entries.set(id, current);
        delete current.createdEpoch;
        updatedFound.push([id, current]);
        if (current.row.status.type === "active" && !current.archived) {
          if (
            !current.view?.log.hasFollowers &&
            !current.reading &&
            !current.peerInteractionsBootstrapped
          ) {
            this.peerInteractionBootstrap.set(id, current);
          }
        } else {
          this.peerInteractionBootstrap.delete(id);
          delete current.peerInteractionsBootstrapped;
          if (
            !current.view &&
            this.peerInteractions.get(host.hostId)?.interactions.hasPending(id)
          ) {
            void this.handlePeerInteractionChanged(host.hostId, current.identity.threadId);
          }
        }
      }
      if (pinRevision === this.pinRevision) {
        this.peerPinnedIds.set(host.hostId, [...listed.pinnedIds]);
      }
      this.syncArchives();
      this.syncPins();
      const afterCounts = this.computeDescendantCounts();
      for (const [id, current] of updatedFound) {
        const nextSummary = this.summary(id, current, afterCounts);
        const summaryChanged = beforeSummaries.get(id) !== JSON.stringify(nextSummary);
        this.syncPeerCatalogProjections(id, current, nextSummary);
        if (summaryChanged) {
          this.events.emit("api-session/added", nextSummary);
        }
        const previousRunning = previousRunningById.get(id);
        if (
          !this.closed &&
          !current.archived &&
          previousRunning !== undefined &&
          previousRunning !== nextSummary.running
        ) {
          current.publishedRunning = nextSummary.running;
          this.events.emit("api-session/status", id, nextSummary.running);
        }
      }
      this.drainPeerInteractionBootstrap();
      if (listed.treeStale) {
        this.syncedPeerSources.delete(host.hostId);
        this.schedulePeerCatalogRetry(host.hostId);
        return "failed";
      }
      this.peerTreeRetryAttempts.delete(host.hostId);
      const finishedAt = Date.now();
      this.syncedPeerSources.set(host.hostId, {
        source,
        epoch: host.epoch,
        listedAt: finishedAt,
        durationMs: Math.max(0, finishedAt - listStartedAt),
      });
      return "confirmed";
    } catch (error) {
      if (!isCurrentList()) return canRetrySuperseded();
      this.syncedPeerSources.delete(host.hostId);
      const peer = this.peerEndpoint(host.hostId);
      const isDeterministicOffline =
        error instanceof RpcError &&
        (error.code === "remote/offline" || error.code === "remote/auth-error");
      const peerConnected =
        !isDeterministicOffline &&
        this.peers?.source(host.hostId) === source &&
        (peer === undefined ? host.online : peer.state === "connected");
      if (peerConnected) {
        // The Peer event stream owns connection state; transient catalog HTTP failures
        // retain the connected state and schedule a background retry.
        this.schedulePeerCatalogRetry(host.hostId);
        return "failed";
      }
      this.clearPeerInteractions(host.hostId);
      host.online = false;
      this.offlineEntries((entry) => entry.identity.hostId === host.hostId);
      this.publishDraftSummaries(host.hostId);
      return "failed";
    } finally {
      if (this.inFlightPeerSources.get(host.hostId) === source) {
        this.inFlightPeerSources.delete(host.hostId);
      }
      if (
        this.deferredPeerChanges.delete(host.hostId) &&
        !this.closed &&
        this.peers?.source(host.hostId) === source &&
        !this.peerChangeTimers.has(host.hostId)
      ) {
        const synced = this.syncedPeerSources.get(host.hostId);
        const delayMs =
          synced && synced.source === source
            ? this.peerCatalogCooldownMs(synced.durationMs)
            : PEER_CATALOG_REFRESH_MIN_INTERVAL_MS;
        this.schedulePeerCatalogRefresh(host.hostId, delayMs);
      }
    }
  }
  private async projectTarget(workspaceId: string) {
    const hosts = hostsSchema.parse(await this.invoke({ kind: "hosts" }));
    for (const host of hosts) {
      const project = host.projects?.find(
        (p) => remoteWorkspaceId(host.hostId, p.id) === workspaceId,
      );
      if (!project?.path) continue;
      if (!host.online)
        throw new RpcError(
          "remote/offline",
          host.hostId.startsWith("remote-peer:")
            ? "Reconnect this remote peer."
            : "Reconnect this project in Codex Desktop.",
        );
      if (!host.epoch)
        throw new RpcError(
          "remote/unsupported",
          "Update CodexHost Desktop to create remote Threads.",
        );
      return {
        host,
        project,
        target: { hostId: host.hostId, epoch: host.epoch, cwd: project.path },
      };
    }
    throw new RpcError(
      "workspace/not-found",
      "Select a registered remote project in Codex Desktop.",
    );
  }
  private async createInProject(
    workspaceId: string,
    previous?: string,
    matchProjectDefault?: boolean,
  ) {
    const { host, project, target } = await this.projectTarget(workspaceId);
    if (previous) {
      const draft = this.drafts.get(previous);
      if (
        !draft ||
        draft.workspaceId !== workspaceId ||
        draft.submission ||
        draft.target.epoch !== target.epoch ||
        draft.target.cwd !== target.cwd ||
        (matchProjectDefault === true && draft.roleSlug !== undefined)
      )
        throw new RpcError("session/writer-held", "Start a fresh draft in this remote project.");
      draft.lastUsed = Date.now();
      return { sessionId: draft.id, agentPreset: "standard" };
    }
    // Ephemeral aliases also fence repeated first sends. Expired IDs cannot target a native Thread.
    for (const [key, old] of this.drafts) {
      if (Date.now() - old.lastUsed > 24 * 60 * 60 * 1000 && !old.sending) {
        this.drafts.delete(key);
        if (!old.canonicalId) this.events.emit("api-session/removed", key);
      }
    }
    const draft = new RemoteProjectDraft(
      workspaceId,
      project.id,
      target,
      remoteHostDisplayName(host),
    );
    this.hosts.set(host.hostId, host);
    const permissions = this.draftPermissionLoader(draft);
    if (permissions)
      await draft.initialize(this.draftCatalogLoader(draft), permissions).catch(() => undefined);
    if (this.closed) throw new RpcError("remote/offline", "Remote session gateway is closed");
    this.drafts.set(draft.id, draft);
    this.syncGroups();
    this.events.emit("api-session/added", this.draftSummary(draft));
    return { sessionId: draft.id, agentPreset: "standard" };
  }
  private async firstTurn(draft: RemoteProjectDraft, request: Record<string, unknown>) {
    const isPeer = draft.target.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX);
    if (!isPeer && hasContentPartType(request.content, "file")) {
      throw new RpcError(
        "remote/attachments-unsupported",
        "Remote attachments are not supported for this host.",
      );
    }
    const usePeerAttachments =
      isPeer && (hasNonTextContentPart(request.content) || draft.uploadScope !== undefined);
    let peerPromptContent: RemotePeerPromptParams["content"] | undefined;
    let peerPromptMode: "queue" | undefined;
    let peerPromptRequestId: string | undefined;
    let legacyPrompt:
      | {
          kind: "prompt";
          hostId: string;
          epoch: string;
          text: string;
          requestId?: string;
        }
      | undefined;
    let key: string;
    if (usePeerAttachments) {
      const peer = this.peerEndpoint(draft.target.hostId);
      if (!this.attachments.supported(peer)) {
        throw new RpcError(
          "remote/attachments-unsupported",
          "Remote peer does not support attachments.",
        );
      }
      if (hasContentPartType(request.content, "image")) {
        throw new RpcError(
          "session/attachment-invalid",
          "Encoded image parts are not supported for remote peer sessions.",
          { reason: "REMOTE_ENCODED_IMAGE_UNSUPPORTED" },
        );
      }
      if (request.mode === "steer" || (request.mode !== undefined && request.mode !== "queue")) {
        throw new RpcError("remote/invalid-request", "Send a nonempty message or attach a file.");
      }
      const parsedContent = remotePeerPromptParamsSchema.shape.content.safeParse(request.content);
      if (!parsedContent.success) {
        throw new RpcError("session/attachment-invalid", "Invalid remote peer prompt parameters.");
      }
      const hasFile = parsedContent.data.some((part) => part.type === "file");
      const hasNonEmptyText = parsedContent.data.some(
        (part) => part.type === "text" && part.text.trim().length > 0,
      );
      if (!hasFile && !hasNonEmptyText) {
        throw new RpcError("remote/invalid-request", "Send a nonempty message or attach a file.");
      }
      if (request.requestId !== undefined) {
        const parsedRequestId = remotePeerPromptParamsSchema.shape.requestId.safeParse(
          request.requestId,
        );
        if (!parsedRequestId.success) {
          throw new RpcError(
            "session/attachment-invalid",
            "Invalid remote peer prompt parameters.",
          );
        }
        peerPromptRequestId = parsedRequestId.data;
      }
      peerPromptContent = parsedContent.data;
      peerPromptMode = request.mode;
      key = JSON.stringify([peerPromptRequestId, peerPromptContent]);
    } else {
      const parts = z
        .array(z.object({ type: z.literal("text"), text: z.string() }))
        .safeParse(request.content);
      const text = parts.success ? parts.data.map((p) => p.text).join("\n") : "";
      const prompt = {
        kind: "prompt" as const,
        hostId: draft.target.hostId,
        epoch: draft.target.epoch,
        text,
        ...(typeof request.requestId === "string" ? { requestId: request.requestId } : {}),
      };
      // The ID is assigned only after creation. Each UTF-16 unit can take six JSON bytes.
      const probe = { ...prompt, threadId: "\u0000".repeat(REMOTE_IDENTITY_MAX_LENGTH) };
      if (
        !text.trim() ||
        request.mode === "steer" ||
        !remoteSessionOperationSchema.safeParse(probe).success ||
        remoteSessionRequestBytes(probe) > REMOTE_CONTROLLER_REQUEST_MAX_BYTES
      )
        throw new RpcError(
          "remote/invalid-request",
          "Send a nonempty text message within the remote size limit.",
        );
      legacyPrompt = prompt;
      key = JSON.stringify([request.requestId, text]);
    }
    if (draft.submission) {
      if (draft.submission.key === key) return draft.submission.result;
      throw new RpcError("session/busy", "The first message was already submitted.");
    }
    let dispatched = false;
    const result = (async () => {
      const operation = await draft.startOperation(this.draftCatalogLoader(draft));
      const { host, target, project } = await this.projectTarget(draft.workspaceId);
      if (
        target.hostId !== draft.target.hostId ||
        target.epoch !== draft.target.epoch ||
        target.cwd !== draft.target.cwd
      )
        throw new RpcError(
          "remote/connection-changed",
          "Reopen the draft in the reconnected project.",
        );
      const reply = await this.invoke(operation, () => {
        dispatched = true;
      });
      const result = z
        .object({ thread: rowSchema, nativeAutoTitle: z.boolean().optional() })
        .safeParse(reply);
      if (!result.success || this.closed)
        throw new RpcError(
          "remote/outcome-unknown",
          "Remote Thread creation was not confirmed. Refresh the project before retrying.",
        );
      const thread = result.data.thread;
      const identity = { hostId: host.hostId, threadId: thread.id };
      const id = remoteSessionId(identity.hostId, identity.threadId);
      // A catalog refresh can publish this Thread while startSelected is awaiting its reply.
      const entry: Entry = this.entries.get(id) ?? {
        identity,
        row: { ...thread, turns: [] } as ChThread,
        online: true,
        configurationRevision: 0,
      };
      entry.createdEpoch = target.epoch;
      const draftUploadScope = draft.uploadScope;
      if (draftUploadScope !== undefined) {
        entry.pendingUploadScope = draftUploadScope;
      }
      this.hosts.set(host.hostId, host);
      this.entries.set(id, entry);
      try {
        this.workspaces?.rememberRemoteProject(id, project.id);
      } catch {
        // The Host already created this Thread. Return its ID even if the local disk is full.
        console.warn("[remote-sessions] Could not persist the remote project assignment.");
      }
      draft.canonicalId = id;
      this.pendingFirstTurns.set(id, draft);
      try {
        this.syncGroups();
        this.events.emit("api-session/added", this.summary(id, entry));
        this.events.emit("codexhost/session-bound", draft.id, id);
        this.events.emit("api-session/removed", draft.id);
        if (usePeerAttachments && peerPromptContent !== undefined) {
          await this.attachments.prompt(this.peerEndpoint(host.hostId), {
            threadId: thread.id,
            ...(draftUploadScope !== undefined ? { scope: draftUploadScope } : {}),
            ...(peerPromptRequestId !== undefined ? { requestId: peerPromptRequestId } : {}),
            ...(peerPromptMode !== undefined ? { mode: peerPromptMode } : {}),
            content: this.translatePeerOutboundContent(host.hostId, peerPromptContent),
          });
          if (draftUploadScope !== undefined && entry.pendingUploadScope === draftUploadScope) {
            delete entry.pendingUploadScope;
          }
        } else if (legacyPrompt !== undefined) {
          const text = this.translatePeerOutboundText(host.hostId, legacyPrompt.text);
          await this.invoke({ ...legacyPrompt, text, threadId: thread.id });
        }
      } finally {
        this.pendingFirstTurns.delete(id);
      }
      const peerSource = isPeer ? this.peers?.source(host.hostId) : undefined;
      if (peerSource && !result.data.nativeAutoTitle) {
        const titlePrompt =
          usePeerAttachments && peerPromptContent !== undefined
            ? peerPromptContent
                .filter(
                  (part): part is Extract<typeof part, { type: "text" }> => part.type === "text",
                )
                .map((part) => part.text)
                .join("\n")
            : (legacyPrompt?.text ?? "");
        const external =
          (operation.kind === "startSelected" && operation.harnessId !== "codex") ||
          thread.modelProvider === "codexhost";
        this.titleRequests.add(id);
        void tryGenerateThreadTitle(
          peerSource.host,
          entry.row,
          titlePrompt,
          external,
          () => !this.closed && this.titleRequests.has(id),
        )
          .then((changed) => {
            if (changed && !this.closed) this.hostsChanged(host.hostId);
          })
          .catch(() => undefined)
          .finally(() => this.titleRequests.delete(id));
      }
      if (!peerSource) void this.read(id).catch(() => undefined);
      return { accepted: true };
    })().catch((error: unknown) => {
      if (!dispatched) delete draft.submission;
      throw error;
    });
    draft.sending = true;
    draft.submission = {
      key,
      result: result.finally(() => {
        draft.sending = false;
      }),
    };
    return draft.submission.result;
  }
  private remoteGroupsSnapshot() {
    return remoteWorkspaceGroups(this.hosts.values(), [
      ...[...this.entries].map(([sessionId, entry]) => ({
        sessionId,
        ...entry.identity,
        cwd: entry.row.cwd,
        projectId: this.workspaces?.remoteProjectId(sessionId),
      })),
      ...[...this.drafts.values()]
        .filter((d) => !d.canonicalId)
        .map((d) => ({
          sessionId: d.id,
          hostId: d.target.hostId,
          threadId: d.id,
          cwd: d.target.cwd,
          projectId: d.projectId,
        })),
    ]);
  }
  private syncGroups(): void {
    const groups = this.remoteGroupsSnapshot();
    const bySession = new Map<string, string>();
    for (const group of groups) {
      for (const sessionId of group.sessionIds) {
        bySession.set(sessionId, group.workspaceId);
      }
    }
    this.remoteWorkspaceBySession = bySession;
    this.workspaces?.setRemoteGroups(groups);
  }
  private workspaceMapForListing(): Map<string, string> {
    if (this.remoteWorkspaceBySession.size > 0 || this.entries.size === 0) {
      return this.remoteWorkspaceBySession;
    }
    const groups = this.remoteGroupsSnapshot();
    const bySession = new Map<string, string>();
    for (const group of groups) {
      for (const sessionId of group.sessionIds) {
        bySession.set(sessionId, group.workspaceId);
      }
    }
    this.remoteWorkspaceBySession = bySession;
    return bySession;
  }
  private remoteAncestors(id: string): string[] {
    const ancestors: string[] = [];
    const seen = new Set<string>([id]);
    let current = this.entries.get(id);
    while (current) {
      const parentId =
        current.peerTreeParent ??
        (current.row.parentThreadId
          ? remoteSessionId(current.identity.hostId, current.row.parentThreadId)
          : undefined);
      if (!parentId || seen.has(parentId)) break;
      const parentEntry = this.entries.get(parentId);
      if (!parentEntry) break;
      seen.add(parentId);
      ancestors.push(parentId);
      current = parentEntry;
    }
    return ancestors;
  }
  private buildCountNodes(): ThreadTreeCountNode[] {
    const pinned = new Set(this.workspaces?.pinnedSessionIds() ?? this.syncPins());
    const nodes: ThreadTreeCountNode[] = [];
    for (const [id, entry] of this.entries) {
      if (!entry.peerOwnershipAvailable) continue;
      let parentId: string | null = null;
      if (entry.peerTreeParent) {
        const parentEntry = this.entries.get(entry.peerTreeParent);
        if (
          parentEntry?.peerOwnershipAvailable &&
          parentEntry.identity.hostId === entry.identity.hostId
        ) {
          parentId = entry.peerTreeParent;
        }
      }
      nodes.push({
        id,
        parentId,
        archived: entry.archived === true,
        pinned: pinned.has(id),
        subagent: Boolean(entry.row.parentThreadId),
      });
    }
    return nodes;
  }
  private computeDescendantCounts(): Map<string, number> {
    const visibility = this.hiddenGroupVisibilityProvider?.();
    return computeThreadTreeDescendantCounts(this.buildCountNodes(), {
      ...(visibility !== undefined
        ? {
            hiddenGroupMemberIds: visibility.hiddenIds,
            visibleGroupMemberIds: visibility.visibleIds,
          }
        : {}),
    });
  }
  private orderedRemoteIds(
    includeArchived: boolean,
    workspaceFilter?: {
      readonly workspaceId: string;
      readonly bySession: ReadonlyMap<string, string>;
    },
  ): string[] {
    const eligible: Array<{ readonly id: string; readonly updatedAt: number }> = [];
    for (const [id, entry] of this.entries) {
      if (!includeArchived && entry.archived) continue;
      if (workspaceFilter && workspaceFilter.bySession.get(id) !== workspaceFilter.workspaceId) {
        continue;
      }
      eligible.push({ id, updatedAt: threadRecencyMs(entry.row) });
    }
    eligible.sort((left, right) => right.updatedAt - left.updatedAt);
    return eligible.map((item) => item.id);
  }
  private remotePriorityIds(includeArchived: boolean): Set<string> {
    const priority = new Set<string>();
    const pinnedIds = this.workspaces?.pinnedSessionIds() ?? this.syncPins();
    for (const pinnedId of pinnedIds) {
      const entry = this.entries.get(pinnedId);
      if (entry && (includeArchived || !entry.archived)) priority.add(pinnedId);
    }
    for (const [id, entry] of this.entries) {
      if (!includeArchived && entry.archived) continue;
      if (
        (entry.online && entry.row.status.type === "active") ||
        entry.view !== undefined ||
        this.hasPendingInteraction(id, entry)
      ) {
        priority.add(id);
      }
    }
    return priority;
  }
  private async listRemoteSessions(
    args: Record<string, unknown>,
    next: () => Promise<unknown>,
  ): Promise<unknown> {
    const request = requestOf<{
      sessionId?: unknown;
      cursor?: unknown;
      workspaceId?: unknown;
      parentSessionId?: unknown;
      limit?: unknown;
      includeArchived?: unknown;
    }>(args);
    if (request.sessionId !== undefined) {
      const id = request.sessionId;
      if (typeof id !== "string" || !id.startsWith(PREFIX)) return next();
      if (request.cursor !== undefined || request.parentSessionId !== undefined)
        throw new RpcError("session/list-invalid", "Invalid direct-link identity.");
      const draft = this.drafts.get(id);
      if (draft && !draft.canonicalId)
        return { items: [this.draftSummary(draft)], archivedSessionIds: this.syncArchives() };
      const canonicalId = draft?.canonicalId ?? id;
      if (canonicalId.startsWith(`${PREFIX}draft-`))
        throw new RpcError("session/not-found", "Remote draft Session is no longer available.");
      const identity = remoteSessionIdentity(canonicalId);
      let entry: Entry | undefined;
      if (identity?.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
        entry = await this.lookupPeerSummary(canonicalId, identity.hostId);
      } else {
        if (!this.entries.has(canonicalId)) await this.refresh();
        entry = this.entries.get(canonicalId);
      }
      if (!entry) throw new RpcError("remote/not-found", "Remote Thread not found");
      return {
        items: [this.summary(canonicalId, entry)],
        archivedSessionIds: this.syncArchives(),
      };
    }

    const includeArchived = request.includeArchived === true;
    const rawCursor = typeof request.cursor === "string" ? request.cursor : undefined;
    const parsedCursor = rawCursor === undefined ? undefined : parseRemoteListCursor(rawCursor);
    const workspaceId = typeof request.workspaceId === "string" ? request.workspaceId : undefined;

    // 0. Per-parent descendant pagination (`parentSessionId`).
    if (request.parentSessionId !== undefined) {
      if (
        typeof request.parentSessionId !== "string" ||
        request.parentSessionId.length === 0 ||
        request.workspaceId !== undefined
      ) {
        throw new RpcError("session/list-invalid", "Invalid parentSessionId request.");
      }
      if (request.includeArchived !== undefined && typeof request.includeArchived !== "boolean") {
        throw new RpcError("session/list-invalid", "includeArchived must be a boolean.");
      }
      if (request.cursor !== undefined && typeof request.cursor !== "string") {
        throw new RpcError("session/list-invalid", "cursor must be a string.");
      }
      if (
        request.limit !== undefined &&
        (typeof request.limit !== "number" ||
          !Number.isSafeInteger(request.limit) ||
          request.limit <= 0)
      ) {
        throw new RpcError("session/list-invalid", "limit must be a positive integer.");
      }
      if (!request.parentSessionId.startsWith(PREFIX)) return next();
      const draft = this.drafts.get(request.parentSessionId);
      const canonicalParentId = draft?.canonicalId ?? request.parentSessionId;
      if (canonicalParentId.startsWith(`${PREFIX}draft-`)) {
        return { items: [], archivedSessionIds: this.syncArchives(), nextCursor: null };
      }
      remoteSessionIdentity(canonicalParentId);
      let offset = 0;
      if (rawCursor !== undefined) {
        if (
          parsedCursor?.kind !== "children" ||
          parsedCursor.parentSessionId !== canonicalParentId ||
          parsedCursor.includeArchived !== includeArchived
        ) {
          throw new RpcError(
            "session/list-invalid",
            "Invalid session list cursor or archive scope.",
          );
        }
        offset = parsedCursor.offset;
      }
      const pageSize = Math.min(
        typeof request.limit === "number" ? request.limit : REMOTE_CHILDREN_PAGE_SIZE,
        REMOTE_CHILDREN_MAX_PAGE_SIZE,
      );
      const visibility = this.hiddenGroupVisibilityProvider?.();
      const descendantIds = collectThreadTreeDescendants(
        this.buildCountNodes(),
        canonicalParentId,
        {
          includeArchived,
          ...(visibility !== undefined
            ? {
                hiddenGroupMemberIds: visibility.hiddenIds,
                visibleGroupMemberIds: visibility.visibleIds,
              }
            : {}),
        },
      );
      descendantIds.sort((left, right) => {
        const leftEntry = this.entries.get(left);
        const rightEntry = this.entries.get(right);
        const diff =
          (rightEntry ? threadRecencyMs(rightEntry.row) : 0) -
          (leftEntry ? threadRecencyMs(leftEntry.row) : 0);
        return diff !== 0 ? diff : left.localeCompare(right);
      });
      const page = selectRemoteSlicePage({
        orderedIds: descendantIds,
        offset,
        pageSize,
        ancestorsOf: (id) => this.remoteAncestors(id),
      });
      const counts = this.computeDescendantCounts();
      const items = page.ids
        .map((id) => {
          const entry = this.entries.get(id);
          return entry ? this.summary(id, entry, counts) : undefined;
        })
        .filter((item): item is ReturnType<RemoteSessions["summary"]> => item !== undefined);
      return {
        items,
        archivedSessionIds: this.syncArchives(),
        nextCursor: page.hasMore
          ? encodeRemoteChildrenCursor({
              parentSessionId: canonicalParentId,
              includeArchived,
              offset: page.nextOffset,
            })
          : null,
      };
    }

    // 1. Remote workspace pagination (`workspaceId` starts with `remote-workspace:`).
    if (workspaceId !== undefined && workspaceId.startsWith("remote-workspace:")) {
      if (request.cursor === undefined || typeof request.cursor !== "string") {
        throw new RpcError("session/list-invalid", "workspaceId only continues a cursor page.");
      }
      if (request.includeArchived !== undefined && typeof request.includeArchived !== "boolean") {
        throw new RpcError("session/list-invalid", "includeArchived must be a boolean.");
      }
      if (parsedCursor?.kind === "children") {
        throw new RpcError("session/list-invalid", "Invalid session list cursor or archive scope.");
      }
      let offset = 0;
      if (parsedCursor?.kind === "workspace") {
        if (
          parsedCursor.workspaceId !== workspaceId ||
          parsedCursor.includeArchived !== includeArchived
        ) {
          throw new RpcError(
            "session/list-invalid",
            "Invalid session list cursor or archive scope.",
          );
        }
        offset = parsedCursor.offset;
      } else if (
        parsedCursor?.kind === "global" &&
        parsedCursor.includeArchived !== includeArchived
      ) {
        throw new RpcError("session/list-invalid", "Invalid session list cursor or archive scope.");
      }
      const bySession = this.workspaceMapForListing();
      const orderedIds = this.orderedRemoteIds(includeArchived, { workspaceId, bySession });
      const page = selectRemoteSlicePage({
        orderedIds,
        offset,
        pageSize: REMOTE_WORKSPACE_PAGE_SIZE,
        ancestorsOf: (id) => this.remoteAncestors(id),
      });
      const draftItems =
        offset === 0
          ? [...this.drafts.values()]
              .filter((d) => !d.canonicalId && bySession.get(d.id) === workspaceId)
              .map((d) => this.draftSummary(d))
          : [];
      const counts = this.computeDescendantCounts();
      const items = [
        ...draftItems,
        ...page.ids
          .map((id) => {
            const entry = this.entries.get(id);
            return entry ? this.summary(id, entry, counts) : undefined;
          })
          .filter((item): item is ReturnType<RemoteSessions["summary"]> => item !== undefined),
      ];
      return {
        items,
        archivedSessionIds: this.syncArchives(),
        nextCursor: page.hasMore
          ? encodeRemoteWorkspaceCursor({
              workspaceId,
              includeArchived,
              offset: page.nextOffset,
            })
          : null,
      };
    }

    // Helper to invoke the local session/list handler with an unwrapped local cursor.
    const callLocalWithCursor = async (localCursor: string | null) => {
      if (localCursor === null) {
        return {
          items: [] as unknown[],
          archivedSessionIds: this.syncArchives(),
          nextCursor: null as string | null,
        };
      }
      const target = (
        typeof args.request === "object" && args.request !== null && !Array.isArray(args.request)
          ? args.request
          : typeof args._request === "object" &&
              args._request !== null &&
              !Array.isArray(args._request)
            ? args._request
            : args
      ) as Record<string, unknown>;
      const hadCursor = Object.hasOwn(target, "cursor");
      const previousCursor = target.cursor;
      target.cursor = localCursor;
      try {
        return (await next()) as {
          items: unknown[];
          archivedSessionIds?: string[];
          nextCursor?: string | null;
        };
      } finally {
        if (hadCursor) target.cursor = previousCursor;
        else delete target.cursor;
      }
    };

    // 2. Local workspace pagination: unwrap any composite cursor and never append remote items.
    if (workspaceId !== undefined) {
      if (parsedCursor?.kind === "workspace" || parsedCursor?.kind === "children") {
        throw new RpcError("session/list-invalid", "Invalid session list cursor or archive scope.");
      }
      if (parsedCursor?.kind === "global") {
        if (parsedCursor.includeArchived !== includeArchived) {
          throw new RpcError(
            "session/list-invalid",
            "Invalid session list cursor or archive scope.",
          );
        }
        return callLocalWithCursor(parsedCursor.localCursor);
      }
      return next();
    }

    // 3. Global continuation (`cursor` present, no `workspaceId`).
    if (request.cursor !== undefined) {
      if (parsedCursor?.kind === "workspace" || parsedCursor?.kind === "children") {
        throw new RpcError("session/list-invalid", "Invalid session list cursor or archive scope.");
      }
      if (parsedCursor?.kind === "global") {
        if (parsedCursor.includeArchived !== includeArchived) {
          throw new RpcError(
            "session/list-invalid",
            "Invalid session list cursor or archive scope.",
          );
        }
        const local = await callLocalWithCursor(parsedCursor.localCursor);
        const orderedIds = this.orderedRemoteIds(includeArchived);
        const page = selectRemoteSlicePage({
          orderedIds,
          offset: parsedCursor.remoteOffset,
          pageSize: REMOTE_LIST_PAGE_SIZE,
          ancestorsOf: (id) => this.remoteAncestors(id),
        });
        const counts = this.computeDescendantCounts();
        const remoteItems = page.ids
          .map((id) => {
            const entry = this.entries.get(id);
            return entry ? this.summary(id, entry, counts) : undefined;
          })
          .filter((item): item is ReturnType<RemoteSessions["summary"]> => item !== undefined);
        const localNextCursor = local.nextCursor ?? null;
        const nextCursor = page.hasMore
          ? encodeRemoteGlobalCursor({
              includeArchived,
              localCursor: localNextCursor,
              remoteOffset: page.nextOffset,
            })
          : localNextCursor;
        return {
          ...local,
          items: [...local.items, ...remoteItems],
          nextCursor,
        };
      }
      // Plain local cursor: remote history was already completely delivered on head; do not resend it.
      return next();
    }

    // 4. Head page (`cursor === undefined`, `workspaceId === undefined`).
    void this.refreshBackground().catch(() => undefined);
    const local = (await next()) as {
      items: unknown[];
      archivedSessionIds?: string[];
      nextCursor?: string | null;
    };
    const draftItems = [...this.drafts.values()]
      .filter((d) => !d.canonicalId)
      .map((d) => this.draftSummary(d));
    const bySession = this.workspaceMapForListing();
    const orderedIds = this.orderedRemoteIds(includeArchived);
    const head = selectRemoteHeadPage({
      orderedIds,
      priorityIds: this.remotePriorityIds(includeArchived),
      workspaceIdOf: (id) => bySession.get(id),
      ancestorsOf: (id) => this.remoteAncestors(id),
    });
    const counts = this.computeDescendantCounts();
    const remoteItems = head.ids
      .map((id) => {
        const entry = this.entries.get(id);
        return entry ? this.summary(id, entry, counts) : undefined;
      })
      .filter((item): item is ReturnType<RemoteSessions["summary"]> => item !== undefined);
    if (!head.hasMore) {
      return {
        ...local,
        items: [...local.items, ...draftItems, ...remoteItems],
      };
    }
    return {
      ...local,
      items: [...local.items, ...draftItems, ...remoteItems],
      nextCursor: encodeRemoteGlobalCursor({
        includeArchived,
        localCursor: local.nextCursor ?? null,
        remoteOffset: head.nextRemoteOffset,
      }),
    };
  }
  private reference(entry: Entry) {
    return { ...entry.identity };
  }
  private async configureRemote(entry: Entry, setting: RemoteConfigurationSetting): Promise<void> {
    if (!entry.epoch) throw new RpcError("remote/offline", "Remote connection changed");
    const configuration = modelConfiguration(entry);
    const epoch = entry.epoch;
    let result: unknown;
    try {
      result = await this.invoke({
        kind: "configure",
        ...entry.identity,
        epoch,
        ...setting,
      });
    } finally {
      // Invalidate a read that started before the native mutation settled. The
      // caller refreshes after this wait, so an acknowledged write cannot be
      // overwritten by its pre-mutation snapshot.
      entry.configurationRevision++;
      await entry.reading?.catch(() => undefined);
      if (entry.epoch === epoch && entry.controls) {
        const confirmed = harnessConfigurationStateSchema.safeParse(result);
        // A native permission write does not change Model, Fast or Thinking.
        // Other writes can affect multiple settings; only keep their confirmed values.
        const preservedNativeSettings =
          configuration.owner === "codex" && "permissionModeId" in setting
            ? {
                ...(configuration.effectiveModel
                  ? { effectiveModel: configuration.effectiveModel }
                  : {}),
                ...(configuration.effectiveThinkingOptionId
                  ? { effectiveThinkingOptionId: configuration.effectiveThinkingOptionId }
                  : {}),
              }
            : {};
        if (!("effectiveModel" in preservedNativeSettings) || confirmed.data?.effectiveModel)
          delete entry.controls.nativeModelWithoutTier;
        entry.controls.configuration = {
          ...(configuration.owner === "external"
            ? {
                owner: "external" as const,
                harnessId: configuration.harnessId,
                transportModelId: configuration.transportModelId,
                history: configuration.history,
              }
            : { owner: "codex" as const }),
          locked: true,
          ...preservedNativeSettings,
          ...(confirmed.success ? confirmed.data : {}),
        };
        if (entry.view) applyRemoteControls(entry, entry.view);
      }
    }
  }
  private syncArchives(): string[] {
    const ids = [...this.entries].filter(([, entry]) => entry.archived).map(([id]) => id);
    this.workspaces?.setRemoteArchives(ids);
    return this.workspaces?.archivedSessionIds() ?? ids;
  }
  private syncPins(): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const [hostId, threadIds] of this.peerPinnedIds) {
      if (!this.hosts.has(hostId)) continue;
      const archived = this.peerArchivedIds.get(hostId);
      for (const threadId of threadIds) {
        if (archived?.has(threadId)) continue;
        const sessionId = remoteSessionId(hostId, threadId);
        const entry = this.entries.get(sessionId);
        if (!entry || entry.archived || seen.has(sessionId)) continue;
        seen.add(sessionId);
        ids.push(sessionId);
      }
    }
    this.workspaces?.setRemotePins(ids);
    return this.workspaces?.pinnedSessionIds() ?? ids;
  }
  private dropPeerPinnedThreads(hostId: string, threadIds: readonly string[]): boolean {
    const existing = this.peerPinnedIds.get(hostId);
    if (!existing || existing.length === 0) return false;
    const removed = new Set(threadIds);
    const next = existing.filter((id) => !removed.has(id));
    if (next.length === existing.length) return false;
    this.peerPinnedIds.set(hostId, next);
    return true;
  }
  private summary(id: string, entry: Entry, descendantCounts?: ReadonlyMap<string, number>) {
    const attachmentsSupported =
      entry.online && this.peerAttachmentsSupported(entry.identity.hostId);
    const workspaceFilesSupported =
      entry.online && this.peerWorkspaceFilesSupported(entry.identity.hostId);
    const officePreviewSupported =
      entry.online && this.peerOfficePreviewSupported(entry.identity.hostId);
    const nativeDiscovery =
      entry.identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX) &&
      !entry.row.parentThreadId &&
      entry.row.canAcceptDirectInput !== false;
    const harnessIdentity =
      remoteHarnessIdentity(entry) ??
      (entry.row.modelProvider !== "codexhost" ? { id: "codex", name: "Codex" } : undefined);
    const host = this.hosts.get(entry.identity.hostId);
    const role = threadRoleSnapshotSchema.safeParse(entry.row.roleSnapshot);
    const threadTreeDescendantCount = entry.peerOwnershipAvailable
      ? ((descendantCounts ?? this.computeDescendantCounts()).get(id) ?? 0)
      : undefined;
    return {
      sessionId: id,
      cwd: "",
      updatedAt: threadRecencyMs(entry.row),
      running: entry.online && entry.row.status.type === "active",
      blank: false,
      agentAvailable: entry.online,
      projections: {
        kind: "cached",
        asOfSeq: 0,
        values: {
          title: threadListTitle({ ...entry.row, id: entry.identity.threadId }),
          remoteHost: {
            ...entry.identity,
            displayName: remoteHostDisplayName(host ?? { hostId: entry.identity.hostId }),
            state: entry.online ? "connected" : "disconnected",
            ...(host?.color !== undefined ? { color: host.color } : {}),
            filePreview: attachmentsSupported,
            workspaceFiles: workspaceFilesSupported,
            officePreview: officePreviewSupported,
          },
          ...(harnessIdentity ? { harnessIdentity } : {}),
          ...(role.success ? { roleSnapshot: role.data } : {}),
          ...(entry.peerOwnershipAvailable && entry.peerTreeParent !== undefined
            ? { threadTreeParent: entry.peerTreeParent }
            : entry.hadPeerTreeParent
              ? { threadTreeParent: null }
              : {}),
          ...(threadTreeDescendantCount !== undefined ? { threadTreeDescendantCount } : {}),
          threadReference: this.reference(entry),
          nativeConnection: { state: entry.online ? "connected" : "reconnecting" },
          nativeDiscovery,
          remoteHistoryError: entry.historyError ?? null,
          attachmentInput: { enabled: attachmentsSupported },
          ...(attachmentsSupported ? { imageLimits: WEB_IMAGE_LIMITS } : {}),
          sessionListMetadata: { blank: false, lastPromptAt: threadRecencyMs(entry.row) },
        },
      },
    };
  }
  private offlineEntries(predicate: (entry: Entry) => boolean): void {
    let descendantCounts: ReadonlyMap<string, number> | undefined;
    for (const entry of this.entries.values()) {
      if (!predicate(entry)) continue;
      if (
        descendantCounts === undefined &&
        entry.peerOwnershipAvailable &&
        ((entry.online && !this.closed) || entry.view !== undefined)
      ) {
        descendantCounts = this.computeDescendantCounts();
      }
      this.offline(entry, descendantCounts);
    }
  }
  private offline(entry: Entry, descendantCounts?: ReadonlyMap<string, number>): void {
    const changed = entry.online;
    entry.online = false;
    if (entry.identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
      delete entry.reading;
      delete entry.peerReadingKey;
      delete entry.peerReadDirty;
      delete entry.swrReading;
    }
    delete entry.publishedRunning;
    delete entry.peerInteractionsBootstrapped;
    if (changed) delete entry.usageRequest;
    delete entry.queueReading;
    if (changed) entry.view?.log.setProjection("queueState", { previewOnly: true, stale: true });
    const id = remoteSessionId(entry.identity.hostId, entry.identity.threadId);
    this.clearPending(id);
    entry.view?.log.setProjection("nativeInteractionError", null);
    entry.view?.log.setProjection("nativePermissions", null);
    const shouldEmit = changed && !this.closed;
    if (shouldEmit || entry.view) {
      const summary = this.summary(id, entry, descendantCounts);
      if (shouldEmit) this.events.emit("api-session/added", summary);
      entry.view?.log.setProjection("remoteHost", summary.projections.values.remoteHost);
      entry.view?.log.setProjection("attachmentInput", summary.projections.values.attachmentInput);
    }
    entry.view?.log.setProjection("nativeConnection", {
      state: "reconnecting",
      message: entry.identity.hostId.startsWith("remote-peer:")
        ? "Remote peer offline; check its connection."
        : "Remote Host offline; reconnect in Desktop.",
    });
  }
  private interactionsForPeer(hostId: string, source: PeerThreadSource): ChInteractions {
    const realtime = source.host.realtime;
    const existing = this.peerInteractions.get(hostId);
    if (existing && existing.realtime === realtime) return existing.interactions;
    existing?.interactions.clear();
    const interactions = new ChInteractions(
      realtime,
      this.events,
      (sessionId, message) => {
        this.entries.get(sessionId)?.view?.log.setProjection("nativeInteractionError", message);
      },
      {
        onQuestionAnswered: (event) => this.peerQuestionAnsweredHandler?.({ ...event, hostId }),
      },
    );
    this.peerInteractions.set(hostId, { realtime, interactions });
    return interactions;
  }
  private clearPeerInteractions(hostId: string, remove = false): void {
    const existing = this.peerInteractions.get(hostId);
    if (!existing) return;
    existing.interactions.clear();
    if (remove) this.peerInteractions.delete(hostId);
  }
  private clearPending(id: string): void {
    for (const [key, item] of this.pending)
      if (item.sessionId === id) {
        this.pending.delete(key);
        item.cancel();
      }
    let hostId = this.entries.get(id)?.identity.hostId;
    if (!hostId) {
      try {
        hostId = remoteSessionIdentity(id)?.hostId;
      } catch {
        hostId = undefined;
      }
    }
    this.cancelPeerInteractionRead(id);
    this.cancelPeerGroupStatusRead(id);
    if (hostId) this.peerInteractions.get(hostId)?.interactions.clearSession(id);
  }
  private cancelPeerInteractionRead(id: string): void {
    this.peerInteractionBootstrap.delete(id);
    const activeRead = this.peerInteractionReads.get(id);
    if (activeRead) {
      activeRead.cancelled = true;
      activeRead.dirty = false;
      this.peerInteractionReads.delete(id);
    }
  }
  private cancelPeerGroupStatusRead(id: string): void {
    const activeRead = this.peerGroupStatusReads.get(id);
    if (activeRead) {
      activeRead.cancelled = true;
      activeRead.dirty = false;
      this.peerGroupStatusReads.delete(id);
    }
  }
  private cancelPeerGroupStatusReadsForHost(hostId: string): void {
    for (const [id, activeRead] of this.peerGroupStatusReads) {
      if (activeRead.hostId !== hostId) continue;
      activeRead.cancelled = true;
      activeRead.dirty = false;
      this.peerGroupStatusReads.delete(id);
    }
  }
  private cancelAllPeerGroupStatusReads(): void {
    for (const activeRead of this.peerGroupStatusReads.values()) {
      activeRead.cancelled = true;
      activeRead.dirty = false;
    }
    this.peerGroupStatusReads.clear();
  }
  async read(
    id: string,
    force = false,
    options?: { swr?: boolean; expectedView?: ChThreadHistory },
  ): Promise<ChThreadView> {
    const identity = remoteSessionIdentity(id);
    if (!identity) throw new RpcError("remote/identity-invalid", "Remote identity required");
    let entry = this.entries.get(id);
    if (!entry) {
      await this.refresh();
      entry = this.entries.get(id);
    }
    if (!entry) throw new RpcError("remote/not-found", "Remote Thread not found");
    const current = entry;
    const requireCurrent = () => {
      const active = this.entries.get(id);
      if (this.closed || !active)
        throw new RpcError("remote/not-found", "Remote Thread is no longer available");
      if (active !== current)
        throw new RpcError(
          "remote/connection-changed",
          "Remote Thread changed during history read",
        );
    };
    requireCurrent();
    const peerSource = this.peers?.source(identity.hostId);
    if (peerSource) {
      return this.readPeer(id, current, peerSource, force, requireCurrent, options);
    }
    this.loadQueue(id, current);
    const configurationRevision = current.configurationRevision;
    const previousView = current.view;
    const previousReadOnly = previousView?.thread.canAcceptDirectInput === false;
    const existingReading = current.reading;
    if (existingReading) return existingReading;
    const desktopReading: Promise<ChThreadView> = (async () => {
      try {
        const before = JSON.stringify(this.summary(id, current));
        const snapshot = await readRemoteHistory(
          (operation) => this.invoke(operation),
          identity,
          current.view && current.epoch
            ? {
                thread: current.view.thread,
                epoch: current.epoch,
                fullReadAt: current.fullReadAt ?? 0,
                owner: current.controls?.configuration?.owner,
              }
            : undefined,
        );
        requireCurrent();
        if (snapshot.result.thread.id !== identity.threadId)
          throw new Error("Remote identity mismatch");
        if (configurationRevision !== current.configurationRevision) {
          const view = current.view;
          if (!view) throw new Error("Stale remote read has no current view");
          return view;
        }
        const sameEpoch = current.epoch === snapshot.epoch;
        if (current.epoch && current.epoch !== snapshot.epoch) {
          this.clearPending(id);
          this.retireView(current);
        }
        current.epoch = snapshot.epoch;
        current.fullReadAt = snapshot.fullReadAt;
        current.online = true;
        delete current.historyError;
        current.row = snapshot.result.thread;
        current.controls = mergeRemoteControls(
          current.controls,
          parseRemoteControls(snapshot),
          sameEpoch,
        );
        const row = { ...current.row, id, cwd: "" };
        const harnessId = viewHarnessId(current);
        if (current.view?.thread.turns.some((turn, index) => row.turns[index]?.id !== turn.id))
          this.retireView(current);
        if (!current.view || current.viewHarnessId !== harnessId) {
          if (current.view) this.retireView(current);
          current.view = this.createView(row, harnessId, current.viewOrigin, identity);
          current.viewHarnessId = harnessId;
        }
        try {
          current.view.update(row);
        } catch (error) {
          if (
            !(error instanceof RpcError) ||
            !["host/items-replaced", "host/history-changed"].includes(error.code)
          )
            throw error;
          this.retireView(current);
          current.view = this.createView(row, harnessId, current.viewOrigin, identity);
          current.viewHarnessId = harnessId;
          current.view.update(row);
        }
        current.row = { ...snapshot.result.thread, turns: current.view.thread.turns };
        for (const [key, value] of Object.entries(this.summary(id, current).projections.values))
          if (
            [
              "threadReference",
              "title",
              "nativeConnection",
              "nativeDiscovery",
              "attachmentInput",
              "remoteHost",
              "harnessIdentity",
              "remoteHistoryError",
            ].includes(key)
          )
            current.view.log.setProjection(key, value);
        current.view.log.setProjection("harnessIdentity", remoteHarnessIdentity(current) ?? null);
        applyRemoteControls(current, current.view);
        if (
          current.view !== previousView ||
          (current.view.thread.canAcceptDirectInput === false) !== previousReadOnly
        )
          this.loadQueue(id, current);
        this.loadUsage(id, current, current.view, snapshot.epoch);
        this.interactions(id, current, snapshot.requests);
        if (
          snapshot.interactionsAvailable === false ||
          snapshot.requests.some(
            (request) =>
              ![
                "item/commandExecution/requestApproval",
                "item/fileChange/requestApproval",
              ].includes(request.method),
          )
        )
          current.view.log.setProjection(
            "nativeInteractionError",
            "This Desktop connection requires answering its native interactions in Codex Desktop.",
          );
        const summary = this.summary(id, current);
        if (JSON.stringify(summary) !== before) this.events.emit("api-session/added", summary);
        if (!this.closed && current.publishedRunning !== summary.running) {
          current.publishedRunning = summary.running;
          this.events.emit("api-session/status", id, summary.running);
        }
        current.historyReadAt = Date.now();
        return current.view;
      } catch (error) {
        requireCurrent();
        if (error instanceof RpcError && error.code === "remote/offline") this.offline(current);
        else if (!this.closed) {
          if (error instanceof RpcError && error.code === "remote/connection-changed")
            this.clearPending(id);
          current.historyError = {
            code: error instanceof RpcError ? error.code : "remote/read-failed",
            message: error instanceof Error ? error.message : String(error),
          };
          current.view?.log.setProjection("remoteHistoryError", current.historyError);
          this.events.emit("api-session/added", this.summary(id, current));
        }
        throw error;
      }
    })().finally(() => {
      if (current.reading === desktopReading) delete current.reading;
    });
    current.reading = desktopReading;
    return desktopReading;
  }
  private readPeer(
    id: string,
    current: Entry,
    source: PeerThreadSource,
    force: boolean,
    requireCurrent: () => void,
    options?: { swr?: boolean; expectedView?: ChThreadHistory },
  ): Promise<ChThreadView> {
    const swr = options?.swr === true;
    const expectedView = options?.expectedView;
    const startResetRevision = this.peerResetRevisions.get(current.identity.hostId) ?? 0;
    if (
      current.reading &&
      current.peerReadingKey?.source === source &&
      current.peerReadingKey.resetRevision === startResetRevision
    ) {
      if (swr && !current.swrReading) {
        return current.reading.then(() => {
          if (this.closed) return expectedView ?? current.view!;
          if (expectedView && (current.view !== expectedView || !expectedView.log.hasFollowers)) {
            return expectedView;
          }
          return this.read(id, false, options);
        });
      }
      if (force && !swr) {
        current.peerReadDirty = true;
      }
      return current.reading;
    }
    const readingKey = { source, resetRevision: startResetRevision };
    current.peerReadingKey = readingKey;
    delete current.peerReadDirty;
    if (swr) current.swrReading = true;
    else delete current.swrReading;
    const MAX_PEER_DIRTY_REREADS = 4;
    let passForce = force;
    let passSwr = swr;
    let dirtyRereads = 0;
    const shouldDirtyReread = () =>
      current.peerReadDirty === true &&
      dirtyRereads < MAX_PEER_DIRTY_REREADS &&
      !this.closed &&
      this.entries.get(id) === current &&
      current.online &&
      current.peerReadingKey === readingKey &&
      this.peers?.source(current.identity.hostId) === source &&
      (this.peerResetRevisions.get(current.identity.hostId) ?? 0) === startResetRevision;
    const peerReading: Promise<ChThreadView> = (async () => {
      try {
        for (;;) {
          const passConfigurationRevision = current.configurationRevision;
          const before = JSON.stringify(this.summary(id, current));
          const MAX_VIEW_REBUILDS = 4;
          let history: ChThreadHistory;
          let refreshForce = passForce;
          let rebuilds = 0;
          let originAdvancedDuringRead = false;
          for (;;) {
            const startOrigin = current.viewOrigin;
            history = source.history(current.identity.threadId, id, startOrigin, {
              row: current.row,
              harnessId: viewHarnessId(current),
              onProjection: this.controlProjectionListener,
            });
            try {
              await history.refresh(refreshForce);
            } catch (error) {
              if (
                !(error instanceof RpcError) ||
                !["host/history-changed", "host/items-replaced"].includes(error.code)
              ) {
                if (!current.view) {
                  source.discard(current.identity.threadId);
                  history.retire();
                }
                throw error;
              }
              if (current.view) {
                this.retireView(current, source);
              } else {
                current.viewOrigin = Math.max(current.viewOrigin ?? 0, history.log.lastSeq + 2);
                source.discard(current.identity.threadId);
                history.retire();
              }
              if (++rebuilds > MAX_VIEW_REBUILDS) {
                throw new RpcError(
                  "remote/connection-changed",
                  "Remote Thread history changed repeatedly during read",
                );
              }
              refreshForce = true;
              continue;
            }
            requireCurrent();
            if (
              current.peerReadingKey !== readingKey ||
              this.peers?.source(current.identity.hostId) !== source ||
              (this.peerResetRevisions.get(current.identity.hostId) ?? 0) !== startResetRevision
            ) {
              throw new RpcError(
                "remote/connection-changed",
                "Remote Peer changed during history read",
              );
            }
            if (!history.isLoaded) {
              if (++rebuilds > MAX_VIEW_REBUILDS) {
                throw new RpcError(
                  "remote/connection-changed",
                  "Remote Thread history was invalidated repeatedly during read",
                );
              }
              refreshForce = true;
              continue;
            }
            // Retired catalog projections or control reconnect replays may advance `viewOrigin`
            // while this snapshot is in flight. Rebuild only when the loaded history tail falls
            // below the reserved floor (`viewOrigin - 1`); if the loaded turns already reached
            // or exceeded that floor, reuse this snapshot and rebroadcast catalog projections at
            // `history.log.lastSeq` below.
            if (
              current.view !== history &&
              current.viewOrigin !== undefined &&
              history.log.lastSeq < current.viewOrigin - 1
            ) {
              source.discard(current.identity.threadId);
              history.retire();
              if (++rebuilds > MAX_VIEW_REBUILDS) {
                throw new RpcError(
                  "remote/connection-changed",
                  "Remote Thread sequence watermark advanced repeatedly during history read",
                );
              }
              refreshForce = true;
              continue;
            }
            originAdvancedDuringRead =
              current.view !== history &&
              current.viewOrigin !== undefined &&
              current.viewOrigin !== startOrigin;
            break;
          }
          const hadPermissionCommand = selectableRemotePermissionModes(current) !== undefined;
          const snapshot = history.ownerSnapshot;
          const snapshotEpoch =
            snapshot?.cursor.epoch ??
            this.hosts.get(current.identity.hostId)?.epoch ??
            current.epoch;
          const sameEpoch = !current.epoch || !snapshotEpoch || current.epoch === snapshotEpoch;
          if (current.epoch && snapshotEpoch && current.epoch !== snapshotEpoch) {
            this.clearPending(id);
            delete current.controls;
            delete current.peerInspected;
          }
          if (snapshotEpoch) current.epoch = snapshotEpoch;
          current.online = true;
          delete current.historyError;
          if (snapshot) {
            current.row = peerThreadRow({ ...snapshot.thread, turns: [] }, current);
            current.peerDetailRevision = ++this.peerDetailRevision;
            if (current.row.roleSnapshot) current.peerRoleRevision = current.peerDetailRevision;
            if (current.row.status.type !== "active") delete current.peerInteractionsBootstrapped;
          }
          current.view = history;
          if (!passSwr || history.log.hasFollowers) current.historyReadAt = Date.now();
          delete current.retiredCatalogProjections;
          current.viewHarnessId = viewHarnessId(current);

          const startInspectRevision = current.peerInspectRevision ?? 0;
          const cachedConfiguration = current.controls?.configuration;
          const snapshotConfiguration = snapshot?.configuration;
          const snapshotConfigChanged =
            cachedConfiguration !== undefined &&
            snapshotConfiguration !== undefined &&
            ((snapshotConfiguration.effectiveModel !== undefined &&
              !sameHarnessModelRef(
                snapshotConfiguration.effectiveModel,
                cachedConfiguration.effectiveModel,
              )) ||
              (snapshotConfiguration.effectiveThinkingOptionId !== undefined &&
                snapshotConfiguration.effectiveThinkingOptionId !==
                  cachedConfiguration.effectiveThinkingOptionId) ||
              (snapshotConfiguration.effectivePermissionModeId !== undefined &&
                snapshotConfiguration.effectivePermissionModeId !==
                  cachedConfiguration.effectivePermissionModeId));
          const needsInspect =
            !current.peerInspected ||
            current.peerInspected.view !== history ||
            current.peerInspected.epoch !== current.epoch ||
            current.peerInspected.revision !== passConfigurationRevision ||
            snapshotConfigChanged;

          if (needsInspect) {
            const configuration = await source.host
              .request("codexhost/thread/inspect", { threadId: current.identity.threadId })
              .catch(() => undefined);
            const parsedConfig = threadInspectionSchema.safeParse(configuration);
            const harnessId = parsedConfig.success
              ? parsedConfig.data.owner === "codex"
                ? "codex"
                : parsedConfig.data.harnessId
              : (current.peerHarnessIdentity?.id ??
                (current.row.modelProvider !== "codexhost" ? "codex" : undefined));
            const [inspection, plugins] = harnessId
              ? await Promise.all([
                  source.catalog.inspect(harnessId, current.row.cwd).catch(() => undefined),
                  harnessId === "codex"
                    ? Promise.resolve(undefined)
                    : source.catalog.list().catch(() => undefined),
                ])
              : [undefined, undefined];
            requireCurrent();
            if (
              current.peerReadingKey !== readingKey ||
              current.view !== history ||
              !current.online ||
              this.peers?.source(current.identity.hostId) !== source ||
              (this.peerResetRevisions.get(current.identity.hostId) ?? 0) !== startResetRevision
            ) {
              return current.view ?? history;
            }
            if (passConfigurationRevision !== current.configurationRevision) {
              if (shouldDirtyReread()) {
                delete current.peerReadDirty;
                delete current.swrReading;
                dirtyRereads++;
                passForce = true;
                passSwr = false;
                continue;
              }
              return current.view ?? history;
            }
            if (
              !current.row.roleSnapshot &&
              parsedConfig.success &&
              parsedConfig.data.roleSnapshot &&
              (current.peerInspectRevision ?? 0) === startInspectRevision
            ) {
              current.row.roleSnapshot = parsedConfig.data.roleSnapshot;
              current.peerRoleRevision = ++this.peerDetailRevision;
            }
            const plugin = plugins?.find((p) => p.id === harnessId);
            const harness = plugin ? { id: plugin.id, name: plugin.name } : undefined;
            current.controls = mergeRemoteControls(
              current.controls,
              parseRemoteControls({
                configuration: parsedConfig.success
                  ? parsedConfig.data
                  : cachedConfiguration?.owner === "codex"
                    ? cachedConfiguration
                    : undefined,
                snapshotConfiguration,
                nativeSettings: snapshotConfiguration?.native,
                inspection,
                harness,
              }),
              sameEpoch,
            );
            if (current.epoch && (current.peerInspectRevision ?? 0) === startInspectRevision) {
              current.peerInspected = {
                view: history,
                epoch: current.epoch,
                revision: passConfigurationRevision,
              };
            }
            current.viewHarnessId = viewHarnessId(current);
          } else if (snapshotConfiguration?.native && cachedConfiguration?.owner === "codex") {
            current.controls = mergeRemoteControls(
              current.controls,
              parseRemoteControls({
                configuration: cachedConfiguration,
                snapshotConfiguration,
                nativeSettings: snapshotConfiguration.native,
              }),
              true,
            );
          }

          const summary = this.summary(id, current);
          for (const [key, value] of Object.entries(summary.projections.values)) {
            if (
              [
                "threadReference",
                "threadTreeParent",
                "threadTreeDescendantCount",
                "title",
                "nativeConnection",
                "nativeDiscovery",
                "attachmentInput",
                "imageLimits",
                "remoteHost",
                "harnessIdentity",
                "roleSnapshot",
                "remoteHistoryError",
              ].includes(key)
            ) {
              history.log.setProjection(key, value);
            }
          }
          history.log.setProjection("harnessIdentity", remoteHarnessIdentity(current) ?? null);
          if (originAdvancedDuringRead && this.controls.size > 0) {
            const tailSeq = Math.max(history.log.lastSeq, 0);
            for (const [key, value] of this.peerCatalogProjectionEntries(current, summary)) {
              for (const sink of this.controls) {
                sink.push({ type: "projection", sessionId: id, key, value, seq: tailSeq });
              }
            }
          }
          applyRemoteControls(current, history);
          if (hadPermissionCommand !== (selectableRemotePermissionModes(current) !== undefined))
            this.events.emit("commands/change", id);
          if (current.epoch) this.loadUsage(id, current, history, current.epoch);
          if (
            snapshot &&
            !this.closed &&
            current.peerReadingKey === readingKey &&
            current.online &&
            current.view === history &&
            this.peers?.source(current.identity.hostId) === source &&
            (!current.epoch || current.epoch === snapshot.cursor.epoch) &&
            (this.peerResetRevisions.get(current.identity.hostId) ?? 0) === startResetRevision
          ) {
            this.interactionsForPeer(current.identity.hostId, source).update(snapshot, id);
            if (current.row.status.type === "active") current.peerInteractionsBootstrapped = true;
          }
          if (JSON.stringify(summary) !== before) this.events.emit("api-session/added", summary);
          if (!this.closed && current.publishedRunning !== summary.running) {
            current.publishedRunning = summary.running;
            this.events.emit("api-session/status", id, summary.running);
          }
          if (!passSwr || history.log.hasFollowers) current.historyReadAt = Date.now();
          if (shouldDirtyReread()) {
            delete current.peerReadDirty;
            delete current.swrReading;
            dirtyRereads++;
            passForce = true;
            passSwr = false;
            continue;
          }
          return history;
        }
      } catch (error) {
        requireCurrent();
        // The Peer event stream owns connection state; history uses a separate HTTP request.
        if (current.peerReadingKey === readingKey && !this.closed) {
          const code = error instanceof RpcError ? error.code : "remote/read-failed";
          console.warn(
            "[remote-sessions] peer history read failed:",
            current.identity.hostId,
            code,
            error instanceof RpcError
              ? error.details
              : { errorType: error instanceof Error ? error.name : typeof error },
          );
          if (error instanceof RpcError && error.code === "remote/connection-changed")
            this.clearPending(id);
          current.historyError = {
            code,
            message: error instanceof Error ? error.message : String(error),
          };
          current.view?.log.setProjection("remoteHistoryError", current.historyError);
          this.events.emit("api-session/added", this.summary(id, current));
        }
        throw error;
      }
    })().finally(() => {
      if (current.peerReadingKey === readingKey) {
        delete current.reading;
        delete current.peerReadingKey;
        delete current.peerReadDirty;
        delete current.swrReading;
      }
    });
    current.reading = peerReading;
    return peerReading;
  }
  private async followPeer(
    sessionId: string,
    threadId: string,
    source: PeerThreadSource,
    sink: StreamSink,
    request: Parameters<ChThreadView["log"]["follow"]>[1],
  ): Promise<void> {
    if (sink.closed || this.closed) return;
    const unfollow = source.follow(threadId);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      unfollow();
    };
    sink.onClose(release);
    const entry = this.entries.get(sessionId);
    const cachedView =
      entry &&
      entry.online &&
      entry.peerFollowedOnce &&
      entry.view instanceof ChThreadHistory &&
      entry.view.isLoaded &&
      (!entry.reading || entry.swrReading)
        ? entry.view
        : undefined;
    if (cachedView) {
      entry!.historyReadAt = Date.now();
      this.unfollowedSince.delete(cachedView);
      // Push cached Peer history immediately (SWR) and reconcile in the background so
      // switching back to a recently visited Peer thread renders on tick 0.
      cachedView.log.follow(toolOutputSink(cachedView.log, sink), request);
      const onReconcileError = (error: unknown) => {
        if (sink.closed || this.closed) return;
        sink.fail(
          error instanceof RpcError ? error.code : "remote/read-failed",
          error instanceof Error
            ? error.message
            : "Remote peer is unavailable; refresh to reconnect.",
          error instanceof RpcError ? error.details : undefined,
        );
      };
      if (entry!.swrReading && entry!.reading) {
        void entry!.reading.catch(onReconcileError);
      } else {
        const reconcile = setImmediate(() => {
          if (
            sink.closed ||
            this.closed ||
            this.entries.get(sessionId) !== entry ||
            entry!.view !== cachedView ||
            !cachedView.log.hasFollowers ||
            this.peers?.source(entry!.identity.hostId) !== source
          )
            return;
          void this.read(sessionId, false, {
            swr: true,
            expectedView: cachedView,
          }).catch(onReconcileError);
        });
        sink.onClose(() => clearImmediate(reconcile));
      }
      return;
    }
    try {
      const view = await this.read(sessionId);
      if (sink.closed || this.closed) {
        release();
        return;
      }
      const latestEntry = this.entries.get(sessionId);
      if (latestEntry?.view === view) latestEntry.peerFollowedOnce = true;
      view.log.follow(toolOutputSink(view.log, sink), request);
    } catch (error) {
      release();
      throw error;
    }
  }
  private isArchiveDeletedReply(reply: unknown): boolean {
    return (
      typeof reply === "object" &&
      reply !== null &&
      "deleted" in reply &&
      (reply as { deleted?: unknown }).deleted === true
    );
  }
  private forgetDeletedPeerThread(
    hostId: string,
    threadId: string,
    source?: PeerThreadSource,
  ): boolean {
    const id = remoteSessionId(hostId, threadId);
    this.cancelPeerGroupStatusRead(id);
    const existing = this.entries.get(id);
    if (existing) {
      if (existing.view) {
        this.unfollowedSince.delete(existing.view);
        existing.view.retire();
      }
      this.entries.delete(id);
    }
    const peerSource = source ?? this.peers?.source(hostId);
    peerSource?.discard(threadId);
    peerSource?.forgetDeleted(threadId);
    const removedArchived = this.peerArchivedIds.get(hostId)?.delete(threadId) ?? false;
    if (this.dropPeerPinnedThreads(hostId, [threadId])) this.syncPins();
    this.events.emit("api-session/removed", id);
    return removedArchived;
  }
  private async archivePeer(
    source: PeerThreadSource,
    hostId: string,
    threadId: string,
    epoch: string,
    archived: boolean,
  ): Promise<{ deletedRoot: boolean }> {
    const peerArchived = this.peerArchivedIds.get(hostId) ?? new Set<string>();
    const updated: string[] = [];
    const deleted: string[] = [];
    let rootArchiveSeqBefore = 0;
    const rootDeletedSince = (): boolean => {
      if (!archived) return false;
      const deleted = source.lastDeletedSeq(threadId);
      return deleted !== undefined && deleted > rootArchiveSeqBefore;
    };
    const rootArchiveSuperseded = (): boolean => {
      if (!archived) return false;
      if (rootDeletedSince()) return true;
      const known = source.archiveState(threadId);
      if (known !== undefined && known.seq > rootArchiveSeqBefore && !known.archived) return true;
      const restored = source.lastRestoredSeq(threadId);
      return restored !== undefined && restored > rootArchiveSeqBefore;
    };
    const confirmRootOutcome = (outcome: ThreadArchiveOutcome): boolean => {
      if (outcome === "deleted") return true;
      if (outcome !== "archived") return false;
      return !rootArchiveSuperseded();
    };
    const setMemberArchived = async (memberId: string) => {
      const memberEntry = this.entries.get(remoteSessionId(hostId, memberId));
      const memberActive =
        memberEntry?.row.status.type === "active" ||
        memberEntry?.view?.thread.status.type === "active";
      if (archived && memberId !== threadId && memberActive)
        throw new RpcError("workspace/session-active", "Session is still running.", {
          activity: [],
        });
      if (memberId === threadId)
        rootArchiveSeqBefore = Math.max(
          source.archiveState(threadId)?.seq ?? 0,
          source.lastRestoredSeq(threadId) ?? 0,
          source.lastDeletedSeq(threadId) ?? 0,
        );
      const reply = await this.invoke({
        kind: "archive",
        hostId,
        threadId: memberId,
        epoch,
        archived,
      });
      if (archived && this.isArchiveDeletedReply(reply)) {
        deleted.push(memberId);
        return "deleted";
      }
      updated.push(memberId);
      return "archived";
    };
    try {
      await source.tree.archive(
        threadId,
        archived,
        peerArchived,
        setMemberArchived,
        undefined,
        confirmRootOutcome,
      );
    } catch (error) {
      if (updated.length === 0 && deleted.length === 0 && isMethodUnavailableError(error)) {
        await setMemberArchived(threadId);
      } else {
        throw error;
      }
    } finally {
      // A realtime restore or deletion of the root supersedes this write while descendants
      // run; keep the confirmed descendants, but do not write the stale root projection back.
      const supersededRoot = archived && updated.includes(threadId) && rootArchiveSuperseded();
      const deletedRoot = archived && updated.includes(threadId) && rootDeletedSince();
      const target = this.peerArchivedIds.get(hostId) ?? peerArchived;
      for (const memberId of updated) {
        if (supersededRoot && memberId === threadId) continue;
        if (archived) target.add(memberId);
        else target.delete(memberId);
        source.setArchived(memberId, archived);
        const memberEntry = this.entries.get(remoteSessionId(hostId, memberId));
        if (memberEntry) memberEntry.archived = archived;
      }
      if (supersededRoot) {
        target.delete(threadId);
        // A deleted root has no archive state left to restore.
        if (!deletedRoot) {
          source.setArchived(threadId, false);
          const rootEntry = this.entries.get(remoteSessionId(hostId, threadId));
          if (rootEntry) rootEntry.archived = false;
        }
      }
      this.peerArchivedIds.set(hostId, target);
      for (const memberId of deleted) {
        this.forgetDeletedPeerThread(hostId, memberId, source);
      }
      if (updated.length > 0 || deleted.length > 0) {
        this.syncArchives();
        if (
          archived &&
          updated.length > 0 &&
          this.dropPeerPinnedThreads(
            hostId,
            supersededRoot ? updated.filter((memberId) => memberId !== threadId) : updated,
          )
        ) {
          this.syncPins();
        }
      }
    }
    return { deletedRoot: deleted.includes(threadId) };
  }
  private loadQueue(id: string, entry: Entry): void {
    const { view, epoch } = entry;
    if (this.closed || this.entries.get(id) !== entry || !entry.online || !view || !epoch) return;
    const project = (key: "inbox" | "queueState", value: unknown) => {
      if (JSON.stringify(view.log.projections[key]) !== JSON.stringify(value))
        view.log.setProjection(key, value);
    };
    if (view.thread.canAcceptDirectInput === false) {
      project("queueState", { previewOnly: true });
      project("inbox", { "next-turn": [], "next-step": [] });
      return;
    }
    if (entry.queueReading) return;
    const isCurrent = () =>
      !this.closed &&
      this.entries.get(id) === entry &&
      entry.online &&
      entry.view === view &&
      entry.epoch === epoch &&
      entry.queueReading === loading;
    const loading = this.invoke({ kind: "queue", ...entry.identity, epoch })
      .then((raw) => {
        if (!isCurrent() || view.thread.canAcceptDirectInput === false) return;
        const queue = remoteQueueSnapshotSchema.parse(raw);
        project("queueState", {
          previewOnly: true,
          ...(queue.available && queue.canReorder ? { canReorder: true } : {}),
        });
        project("inbox", {
          "next-turn": (queue.available ? queue.items : []).map((item) => ({
            id: item.id,
            role: "user",
            content: [{ type: "text", text: item.preview }],
            source: { kind: "user", rpcId: item.clientUserMessageId },
          })),
          "next-step": [],
        });
      })
      .catch(() => {
        if (isCurrent() && view.thread.canAcceptDirectInput !== false)
          project("queueState", { previewOnly: true, stale: true });
      })
      .finally(() => {
        if (entry.queueReading === loading) delete entry.queueReading;
      });
    entry.queueReading = loading;
  }
  private refreshAfterDelivery(id: string, entry: Entry): void {
    if (!entry.view) return;
    // Queue receipts can confirm delivery even while history is unavailable.
    if (!this.peers?.source(entry.identity.hostId)) {
      void Promise.resolve(entry.queueReading).then(() => this.loadQueue(id, entry));
    }
    void Promise.allSettled([entry.reading])
      .then(() => {
        if (!this.closed && this.entries.get(id) === entry) return this.read(id);
      })
      .catch(() => undefined);
  }
  private loadUsage(
    id: string,
    entry: Entry,
    view: ChThreadView,
    epoch: string,
    force = false,
  ): void {
    const updatedAt = view.thread.updatedAt;
    const lastTurnId = view.thread.turns.at(-1)?.id;
    const previous = entry.usageRequest;
    if (
      previous?.view === view &&
      (previous.pending ||
        (!force &&
          previous.updatedAt === updatedAt &&
          previous.lastTurnId === lastTurnId &&
          Date.now() < previous.retryAt))
    ) {
      if (force && previous.pending) previous.dirty = true;
      return;
    }
    const request: NonNullable<Entry["usageRequest"]> = {
      view,
      updatedAt,
      lastTurnId,
      retryAt: 0,
      pending: true,
    };
    entry.usageRequest = request;
    const matchesHistory = () =>
      view.thread.updatedAt === updatedAt && view.thread.turns.at(-1)?.id === lastTurnId;
    const isCurrent = () =>
      !this.closed &&
      this.entries.get(id) === entry &&
      entry.online &&
      entry.view === view &&
      entry.epoch === epoch &&
      entry.usageRequest === request;
    void this.invoke({ kind: "usage", ...entry.identity, epoch })
      .then((raw) => {
        const parsed = threadUsageInspectionSchema.safeParse(raw);
        if (
          parsed.success &&
          parsed.data.threadId === entry.identity.threadId &&
          isCurrent() &&
          matchesHistory()
        )
          applyUsageProjections(view.log, parsed.data);
      })
      .catch(() => {
        // Usage is optional. Keep the last confirmed projection if the remote read fails.
      })
      .finally(() => {
        request.pending = false;
        request.retryAt = Date.now() + 30_000;
        const rerunForUpdate = request.dirty === true;
        delete request.dirty;
        // Re-fetch when history or a usage update event arrived while this request was in flight.
        if (isCurrent() && (rerunForUpdate || !matchesHistory()))
          this.loadUsage(id, entry, view, epoch, rerunForUpdate);
      });
  }
  private async trackPageRead<T>(
    id: string,
    view: ChThreadView,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    this.paging.set(view, (this.paging.get(view) ?? 0) + 1);
    this.unfollowedSince.delete(view);
    try {
      return await operation();
    } finally {
      const remaining = (this.paging.get(view) ?? 1) - 1;
      if (remaining > 0) this.paging.set(view, remaining);
      else this.paging.delete(view);
      const entry = this.entries.get(id);
      if (entry?.view === view) {
        entry.historyReadAt = Date.now();
        this.unfollowedSince.delete(view);
      }
    }
  }
  private hasPendingInteraction(id: string, entry: Entry): boolean {
    for (const item of this.pending.values()) {
      if (item.sessionId === id) return true;
    }
    return this.peerInteractions.get(entry.identity.hostId)?.interactions.hasPending(id) === true;
  }
  private isEntryActive(id: string, entry: Entry, view: ChThreadView): boolean {
    return (
      this.pendingFirstTurns.has(id) ||
      this.hasPendingInteraction(id, entry) ||
      (entry.online && (entry.row.status.type === "active" || view.thread.status.type === "active"))
    );
  }
  /** Drop remote/Peer views that stayed unfollowed, unread, and inactive for `IDLE_VIEW_MS`,
   * releasing both `RemoteSessions` and `PeerThreadSource.histories` while preserving `viewOrigin`
   * and retired catalog projection fingerprints for seamless reopening. */
  discardIdleViews(now = Date.now()): void {
    if (this.closed) return;
    for (const [id, entry] of this.entries) {
      const { view } = entry;
      if (!view) continue;
      if (
        view.log.hasFollowers ||
        (entry.reading && !entry.swrReading) ||
        (this.paging.get(view) ?? 0) > 0 ||
        this.isEntryActive(id, entry, view)
      ) {
        this.unfollowedSince.delete(view);
        continue;
      }
      let since = this.unfollowedSince.get(view);
      if (since === undefined) this.unfollowedSince.set(view, (since = now));
      // A follower that came and went between two checks still read the view.
      if (now - Math.max(since, entry.historyReadAt ?? 0) >= IDLE_VIEW_MS) {
        this.retireView(entry);
      }
    }
  }
  private retireView(entry: Entry, peerSource?: PeerThreadSource): void {
    if (!entry.view) return;
    this.unfollowedSince.delete(entry.view);
    entry.viewOrigin = Math.max(entry.viewOrigin ?? 0, entry.view.log.lastSeq + 2);
    entry.retiredCatalogProjections = this.captureCatalogFingerprints(entry.view.log.projections);
    if (typeof entry.view.log.projections.threadTreeParent === "string") {
      entry.hadPeerTreeParent = true;
    }
    (peerSource ?? this.peers?.source(entry.identity.hostId))?.discard(entry.identity.threadId);
    entry.view.retire();
    entry.view.log.reconnectFollowers();
    delete entry.view;
    delete entry.viewHarnessId;
    delete entry.historyReadAt;
    delete entry.peerFollowedOnce;
    delete entry.swrReading;
    delete entry.peerInspected;
    delete entry.usageRequest;
    delete entry.queueReading;
    if (entry.row.turns.length > 0) {
      entry.row = { ...entry.row, turns: [] };
    }
  }
  private createView(
    row: ChThread,
    harnessId: string,
    origin = 0,
    identity?: { hostId: string; threadId: string },
  ): ChThreadView {
    const projector =
      identity && this.usesSshFiles(identity.hostId)
        ? this.attachments.projector(identity.threadId)
        : undefined;
    const view = new ChThreadView(
      row,
      harnessId,
      (sessionId, key, value, seq) => {
        view.log.pushProjection(key, value, seq);
        if (WEB_FOLLOW_PROJECTION_KEYS.has(key)) return;
        for (const sink of this.controls)
          sink.push({ type: "projection", sessionId, key, value, seq });
      },
      0,
      origin,
      undefined,
      projector?.projectInput,
      projector?.projectImage,
      identity
        ? {
            compactToolOutputs: true,
            loadTurn: async (turnId) => {
              const snapshot = await readRemoteHistory((op) => this.invoke(op), identity);
              return snapshot.result.thread.turns.find((turn) => turn.id === turnId);
            },
          }
        : undefined,
    );
    return view;
  }
  private interactions(id: string, entry: Entry, requests: PendingRequest[]): void {
    const supported = requests.filter((request) =>
      ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(
        request.method,
      ),
    );
    const keyOf = (request: PendingRequest) => JSON.stringify([id, entry.epoch, request.id]);
    const keys = new Set(supported.map(keyOf));
    for (const [key, pending] of this.pending)
      if (pending.sessionId === id && !keys.has(key)) {
        this.pending.delete(key);
        pending.cancel();
      }
    for (const request of supported) {
      const key = keyOf(request);
      if (this.pending.has(key)) continue;
      const epoch = entry.epoch;
      if (!epoch) continue;
      const invocation = this.events.invoke(
        "approval/request",
        id,
        remoteApprovalPresentation(request, entry.row),
      );
      const pending = { sessionId: id, cancel: invocation.cancel };
      this.pending.set(key, pending);
      void invocation.result.then(
        async (answer) => {
          if (this.pending.get(key) !== pending) return;
          const decision = answer === "allowed-once" ? "accept" : "decline";
          try {
            await this.invoke({
              kind: "respond",
              ...entry.identity,
              epoch,
              requestId: request.id,
              result: { decision },
            });
          } catch (error) {
            entry.view?.log.setProjection("nativeInteractionError", String(error));
          }
          // Retain the key until the authoritative native pending list removes it.
        },
        () => {},
      );
    }
  }
  private async lookupPeerSummary(id: string, hostId: string): Promise<Entry | undefined> {
    if (this.peerEndpoint(hostId)?.state === "connecting") {
      await this.peers?.waitForInitialConnection?.(hostId);
    }
    const source = this.peers?.source(hostId);
    if (!source) return undefined;

    const requireOnline = () => {
      const peer = this.peerEndpoint(hostId);
      if (this.closed || (peer && peer.state !== "connected"))
        throw new RpcError("remote/offline", "Remote peer is not connected");
      return peer?.manifest?.epoch;
    };
    const epoch = requireOnline();
    const entry = this.entries.get(id);
    const host = this.hosts.get(hostId);
    if (
      entry?.online &&
      host?.online &&
      (epoch === undefined || host.epoch === epoch) &&
      this.isPeerSynced(host, source)
    )
      return entry;

    for (let attempt = 0; attempt < 2; attempt++) {
      let lookup = this.pendingPeerLookups.get(hostId);
      if (!lookup) {
        lookup = Promise.withResolvers<boolean>();
        this.pendingPeerLookups.set(hostId, lookup);
        this.queueHostRefresh(hostId);
      }
      const confirmed = await lookup.promise;
      const currentSource = this.peers?.source(hostId);
      if (!currentSource) return undefined;
      const currentEpoch = requireOnline();
      const currentHost = this.hosts.get(hostId);
      const tryDirectGroupMemberSnapshot = async (): Promise<Entry | undefined> => {
        // A room can bind a native Thread before its first Turn makes it catalog-visible
        // (or while the peer's full sidebar catalog refresh is still retrying).
        // Only registered group members get a targeted read for a missing catalog entry.
        if (!this.isRegisteredGroupMember(id)) {
          return undefined;
        }
        const identity = remoteSessionIdentity(id);
        if (
          !identity ||
          identity.hostId !== hostId ||
          this.peerArchivedIds.get(hostId)?.has(identity.threadId)
        ) {
          return undefined;
        }
        const resetRevision = this.peerResetRevisions.get(hostId) ?? 0;
        const snapshot = await source.host.realtime.snapshot(identity.threadId, {
          truncateToolOutput: true,
        });
        if (
          this.peers?.source(hostId) !== source ||
          requireOnline() !== currentEpoch ||
          (this.peerResetRevisions.get(hostId) ?? 0) !== resetRevision ||
          (currentEpoch !== undefined && snapshot.cursor.epoch !== currentEpoch) ||
          snapshot.thread.id !== identity.threadId
        ) {
          throw new RpcError(
            "remote/connection-changed",
            "Remote group Thread changed during lookup",
          );
        }
        return this.createUnlistedGroupMemberEntry(id, identity, snapshot);
      };
      if (
        confirmed &&
        currentSource === source &&
        currentHost?.online &&
        (currentEpoch === undefined || currentHost.epoch === currentEpoch) &&
        this.isPeerSynced(currentHost, source)
      ) {
        const listed = this.entries.get(id);
        if (listed) return listed;
        return tryDirectGroupMemberSnapshot();
      }
      if (
        currentSource === source &&
        currentHost?.online &&
        (currentEpoch === undefined || currentHost.epoch === currentEpoch)
      ) {
        const listed = this.entries.get(id);
        if (listed) return listed;
        const direct = await tryDirectGroupMemberSnapshot().catch((error: unknown) => {
          if (error instanceof RpcError && error.code === "remote/connection-changed") throw error;
          return undefined;
        });
        if (direct) return direct;
      }
      if (
        attempt === 0 &&
        confirmed &&
        currentSource === source &&
        currentHost?.online &&
        (currentEpoch === undefined || currentHost.epoch === currentEpoch)
      ) {
        continue;
      }
      throw new RpcError("remote/offline", "Remote peer catalog is unavailable");
    }
    throw new RpcError("remote/offline", "Remote peer catalog is unavailable");
  }

  private requirePeerSource(hostId: string): PeerThreadSource {
    if (this.closed) throw new RpcError("remote/offline", "Remote session gateway is closed");
    if (!hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
      throw new RpcError("remote/offline", "Remote peer is offline.");
    }
    const peer = this.peerEndpoint(hostId);
    if (peer !== undefined && peer.state !== "connected") {
      throw new RpcError("remote/offline", "Remote peer is offline.");
    }
    const host = this.hosts.get(hostId);
    if (peer === undefined && host !== undefined && !host.online) {
      throw new RpcError("remote/offline", "Remote peer is offline.");
    }
    const source = this.peers?.source(hostId);
    if (!source) {
      throw new RpcError("remote/offline", "Remote peer is offline.");
    }
    return source;
  }

  install(rpc: RpcRegistry, streams: StreamRegistry): void {
    rpc.routeSessions(async (method, args, next) => {
      if (method === WATCH_SETS_LIST_METHOD) return next();
      if (method === RELATED_THREADS_LIST_METHOD || method === RELATED_THREADS_READ_METHOD) {
        assertLocalRelatedRoute(args);
        return next();
      }
      if (method === "session/modelCatalog") {
        const catalogReq = requestOf<{
          hostId?: unknown;
          refresh?: unknown;
          harnessId?: unknown;
        }>(args);
        if (catalogReq.hostId !== undefined) {
          if (typeof catalogReq.hostId !== "string" || catalogReq.hostId.trim().length === 0) {
            throw new RpcError("remote/invalid-request", "Invalid remote hostId.");
          }
          if (catalogReq.hostId === "local") return next();
          const source = this.requirePeerSource(catalogReq.hostId);
          return source.catalog.models(
            catalogReq.refresh === true,
            typeof catalogReq.harnessId === "string" ? catalogReq.harnessId : undefined,
          );
        }
      }
      if (method === "codexhost/harness/inspect" && args.hostId !== undefined) {
        const rawHostId = args.hostId;
        if (typeof rawHostId !== "string" || rawHostId.trim().length === 0) {
          throw new RpcError("harness/invalid", "Invalid Harness inspection request");
        }
        const { hostId: _omitted, ...rest } = args;
        if (rawHostId === "local") {
          delete args.hostId;
          return next();
        }
        const params = harnessInspectParamsSchema.safeParse(rest);
        if (!params.success) {
          throw new RpcError("harness/invalid", "Invalid Harness inspection request");
        }
        const source = this.requirePeerSource(rawHostId);
        return source.catalog.inspect(params.data.harnessId, params.data.cwd, params.data.refresh);
      }
      if (method === "session/create") {
        const request = requestOf<{
          workspaceId?: string;
          cwd?: string;
          sessionId?: string;
          matchProjectDefault?: boolean;
        }>(args);
        if (
          typeof request.workspaceId === "string" &&
          request.workspaceId.startsWith("remote-workspace:")
        ) {
          if (request.cwd !== undefined)
            throw new RpcError(
              "remote/invalid-request",
              "Choose a remote project to create a new Thread.",
            );
          return this.createInProject(
            request.workspaceId,
            request.sessionId,
            request.matchProjectDefault,
          );
        }
      }
      if (method === "session/list") {
        return this.listRemoteSessions(args, next);
      }
      if (method === "session/search") {
        return this.search(args, next);
      }
      const request = requestOf<{
        sessionId?: string;
        address?: { sessionId?: string };
        agentId?: string;
      }>(args);
      const id = request.sessionId ?? request.address?.sessionId ?? request.agentId ?? args.agentId;
      if (typeof id !== "string" || !id.startsWith(PREFIX)) return next();
      if (
        method === "fileReferences/list" ||
        method === DROPPED_FOLDER_RESOLVE_METHOD ||
        method === WORKSPACE_FILE_WRITE_METHOD ||
        method.startsWith("codexhost/git/")
      )
        return next();
      const draft = this.drafts.get(id);
      if (method === "commands/list") {
        if (draft && !draft.canonicalId)
          return this.draftOnline(draft.target.hostId) && draft.permissionModes?.length
            ? [permissionCommand]
            : [];
        const threadId = draft?.canonicalId ?? id;
        let entry = this.entries.get(threadId);
        if (entry?.reading && !entry.controls) {
          await entry.reading.catch(() => undefined);
          entry = this.entries.get(threadId);
        }
        return entry && selectableRemotePermissionModes(entry) ? [permissionCommand] : [];
      }
      if (method === "session/openWorkspacePath") {
        throw new RpcError(
          "session/open-unavailable",
          "Remote sessions cannot open files on the Hub host.",
        );
      }
      if (method === "session/prompt") {
        const pending = this.pendingFirstTurns.get(id);
        const firstTurnDraft = pending ?? draft;
        const hostId = firstTurnDraft?.target.hostId ?? this.entries.get(id)?.identity.hostId;
        const input = request as Record<string, unknown>;
        if (hostId && this.usesSshFiles(hostId) && hasContentPartType(input.content, "file")) {
          const host = this.hosts.get(hostId);
          if (!host?.online || (!firstTurnDraft && !this.entries.get(id)?.online))
            throw new RpcError("remote/offline", "Reconnect this SSH project in Desktop.");
          return this.sshUploads.submit(
            firstTurnDraft?.id ?? id,
            host.epoch,
            input.content,
            (text, assertEpoch) => {
              const prompt = { ...input, content: [{ type: "text", text }] };
              if (!firstTurnDraft) return this.handle(method, id, prompt, assertEpoch);
              assertEpoch(firstTurnDraft.target.epoch);
              return this.firstTurn(firstTurnDraft, prompt);
            },
          );
        }
        if (pending) return this.firstTurn(pending, request as Record<string, unknown>);
      }
      if (draft) {
        draft.lastUsed = Date.now();
        const input = request as Record<string, unknown>;
        if (method === "session/prompt") return this.firstTurn(draft, input);
        if (draft.canonicalId) return this.handle(method, draft.canonicalId, input);
        switch (method) {
          case "session/modelCatalog":
            return draft.catalog(this.draftCatalogLoader(draft));
          case "session/projections":
            return this.draftSummary(draft).projections;
          case "codexhost/skills/list":
            return this.listDraftSkills(draft);
          case "codexhost/threadCommands":
            return this.inspectDraftCommands(draft);
          case "codexhost/executeThreadCommand":
            if (draft.target.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX))
              throw new RpcError("command/unavailable", "Commands require an existing Thread.");
            throw new RpcError(
              "remote/unsupported",
              "Direct command execution requires a remote Peer.",
            );
          case "codexhost/turnDiffs": {
            const parsed = webTurnDiffsRequestSchema.safeParse(input);
            if (!parsed.success)
              throw new RpcError("session/diff-invalid", "Invalid Turn diff request.");
            throw new RpcError("session/diff-not-found", "This Turn is not loaded.");
          }
          case "codexhost/threadMarkdown": {
            const parsed = webThreadMarkdownRequestSchema.safeParse(input);
            if (!parsed.success)
              throw new RpcError("session/markdown-invalid", "Invalid Thread Markdown request.");
            return { markdown: "", turnCount: 0 };
          }
          case "session/selectModel": {
            await draft.select(
              input,
              this.draftCatalogLoader(draft),
              this.draftPermissionLoader(draft),
            );
            this.publishDraft(draft);
            if (!draft.roleSlug) await this.rememberDraftSelection(draft);
            return {};
          }
          case "commands/execute": {
            const modeId =
              typeof input.line === "string"
                ? /^\/permission\s+(.+)$/u.exec(input.line)?.[1]?.trim()
                : undefined;
            if (!modeId) return undefined;
            if (!this.draftOnline(draft.target.hostId))
              throw new RpcError("remote/offline", "Reconnect this remote peer.");
            const mode = draft.selectPermission(modeId);
            this.publishDraft(draft, ["permissions"]);
            if (!draft.roleSlug) await this.rememberDraftSelection(draft, modeId);
            return { commandId: randomUUID(), result: { kind: "success", text: mode.label } };
          }
          case "workspace/deleteSession":
          case "session/delete": {
            this.drafts.delete(id);
            this.events.emit("api-session/removed", id);
            return {};
          }
          default:
            throw new RpcError(
              "remote/unsupported",
              "This operation needs a submitted remote Thread.",
            );
        }
      }
      return this.handle(method, id, request as Record<string, unknown>);
    });
    streams.routeSessions(async (endpoint, args, sink, next) => {
      if (endpoint === "session/control") {
        sink.onClose(() => this.controls.delete(sink));
        await next({
          ...sink,
          get closed() {
            return sink.closed;
          },
          push: (frame) => {
            sink.push(frame);
            if (
              !sink.closed &&
              typeof frame === "object" &&
              frame !== null &&
              "type" in frame &&
              frame.type === "baseline"
            ) {
              this.controls.add(sink);
              this.replayPeerControlProjections(sink);
            }
          },
        });
        return true;
      }
      if (endpoint === RELATED_THREADS_FOLLOW_METHOD) {
        assertLocalRelatedRoute(args);
        return false;
      }
      const request = requestOf<{ address?: { sessionId?: string } }>(args);
      const id = request.address?.sessionId;
      if (typeof id !== "string" || !id.startsWith(PREFIX)) return false;
      if (endpoint !== "session/follow")
        throw new RpcError("remote/unsupported", "This remote stream is unavailable");
      const draft = this.drafts.get(id);
      if (draft && !draft.canonicalId) {
        draft.lastUsed = Date.now();
        const online = this.draftOnline(draft.target.hostId);
        draft.follow(
          sink,
          online && this.peerAttachmentsSupported(draft.target.hostId),
          this.hosts.get(draft.target.hostId)?.color,
          online,
        );
        return true;
      }
      const threadId = draft?.canonicalId ?? id;
      const identity = remoteSessionIdentity(threadId);
      const peerSource = identity ? this.peers?.source(identity.hostId) : undefined;
      if (identity && peerSource) {
        await this.followPeer(threadId, identity.threadId, peerSource, sink, requestOf(args));
        return true;
      }
      await followRemoteHistory(
        () => this.read(threadId),
        sink,
        requestOf(args),
        this.followLifetime.signal,
        () => this.entries.get(threadId)?.historyError,
        (view) => this.entries.get(threadId)?.view === view,
        (view) => {
          const entry = this.entries.get(threadId);
          if (entry?.view === view) this.loadQueue(threadId, entry);
        },
      );
      return true;
    });
  }
  private requireOnlinePeerSource(hostId: string): PeerThreadSource {
    if (this.closed) throw new RpcError("remote/offline", "Remote session gateway is closed");
    const host = this.hosts.get(hostId);
    if (host && !host.online) {
      throw new RpcError("remote/offline", "Remote peer is offline.");
    }
    const peer = this.peerEndpoint(hostId);
    if (peer && peer.state !== "connected") {
      throw new RpcError("remote/offline", "Remote peer is offline.");
    }
    const peerSource = this.peers?.source(hostId);
    if (!peerSource) {
      throw new RpcError("remote/offline", "Remote peer is offline.");
    }
    return peerSource;
  }
  private async listDraftSkills(draft: RemoteProjectDraft): Promise<SkillsListResult> {
    if (!draft.target.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
      throw new RpcError("skills/unavailable", "Skills are unavailable for this remote host.");
    }
    if (draft.selection?.provider === "codex") {
      throw new RpcError("skills/unavailable", "Codex uses its native Skills.");
    }
    const peerSource = this.requireOnlinePeerSource(draft.target.hostId);
    return peerSource.listSkills({ cwd: draft.target.cwd });
  }
  private async listThreadSkills(id: string): Promise<SkillsListResult> {
    const identity = remoteSessionIdentity(id);
    if (!identity) throw new RpcError("remote/identity-invalid", "Remote identity required");
    if (!identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
      throw new RpcError("skills/unavailable", "Skills are unavailable for this remote host.");
    }
    let entry = this.entries.get(id);
    if (!entry) {
      await this.refresh(identity.hostId);
      entry = this.entries.get(id);
    }
    if (!entry) throw new RpcError("remote/not-found", "Remote Thread not found");
    if (!entry.online) throw new RpcError("remote/offline", "Remote peer is offline.");
    const peerSource = this.requireOnlinePeerSource(identity.hostId);
    if (entry.row.parentThreadId || entry.row.canAcceptDirectInput === false) {
      throw new RpcError("skills/unavailable", "Skills require an editable remote Thread.");
    }
    if (viewHarnessId(entry) === "codex") {
      throw new RpcError("skills/unavailable", "Codex uses its native Skills.");
    }
    return peerSource.listSkills({ threadId: hostThreadIdSchema.parse(identity.threadId) });
  }
  private async inspectDraftCommands(draft: RemoteProjectDraft): Promise<HarnessCommandCatalog> {
    if (!draft.target.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
      throw new RpcError("command/unavailable", "Commands are unavailable for this remote host.");
    }
    const harnessId = draft.selection?.provider;
    if (!harnessId) {
      return { commands: [] };
    }
    const peerSource = this.requireOnlinePeerSource(draft.target.hostId);
    return peerSource.inspectHarnessCommands(harnessId, draft.target.cwd);
  }
  private async peerCommandThread(id: string, hostId: string): Promise<PeerThreadSource> {
    let source = this.requireOnlinePeerSource(hostId);
    let entry = this.entries.get(id);
    if (!entry) {
      await this.refresh(hostId);
      source = this.requireOnlinePeerSource(hostId);
      entry = this.entries.get(id);
    }
    if (!entry) throw new RpcError("remote/not-found", "Remote Thread not found");
    if (!entry.online) throw new RpcError("remote/offline", "Remote peer is offline.");
    const epoch = source.host.manifestEpoch();
    if (entry.epoch !== undefined && epoch !== undefined && entry.epoch !== epoch)
      throw new RpcError("remote/connection-changed", "Remote peer changed before dispatch.");
    if (!isEditableThread(entry))
      throw new RpcError("command/unavailable", "Commands require an editable remote Thread.");
    return source;
  }
  private async search(
    args: Record<string, unknown>,
    next: () => Promise<unknown>,
  ): Promise<{
    items: Array<{ sessionId: string; snippet: string; [key: string]: unknown }>;
    hasMore: boolean;
  }> {
    type SearchItem = { sessionId: string; snippet: string; [key: string]: unknown };
    const req = requestOf<{ query?: unknown; hostId?: unknown; scope?: unknown }>(args);
    const rawQuery = req.query;
    const rawHostId = typeof req.hostId === "string" ? req.hostId.trim() : "";
    const rawScope = typeof req.scope === "string" ? req.scope.trim() : "";
    const needle = typeof rawQuery === "string" ? rawQuery.toLowerCase() : "";
    const limit = 20;

    if (rawScope === "messages") {
      if (rawHostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
        return { items: [], hasMore: false };
      }
      const local = (await next()) as {
        items?: SearchItem[];
        hasMore?: boolean;
      };
      const localItems = Array.isArray(local?.items) ? local.items : [];
      return {
        items: localItems.slice(0, limit),
        hasMore: local?.hasMore === true || localItems.length > limit,
      };
    }

    if (rawHostId === "local") {
      const local = (await next()) as {
        items?: SearchItem[];
        hasMore?: boolean;
      };
      const localItems = Array.isArray(local?.items) ? local.items : [];
      return {
        items: localItems.slice(0, limit),
        hasMore: local?.hasMore === true || localItems.length > limit,
      };
    }

    const remoteHostFilter = rawHostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)
      ? rawHostId
      : undefined;
    const local =
      remoteHostFilter === undefined
        ? ((await next()) as {
            items?: SearchItem[];
            hasMore?: boolean;
          })
        : undefined;
    const localItems = Array.isArray(local?.items) ? local.items : [];
    const localHasMore = local?.hasMore === true;
    const seen = new Set(localItems.map((item) => item.sessionId));
    const remoteMatches: Array<{ sessionId: string; snippet: string; updatedAt: number }> = [];
    for (const [id, entry] of this.entries) {
      if (seen.has(id)) continue;
      if (remoteHostFilter !== undefined && entry.identity.hostId !== remoteHostFilter) continue;
      const snippet = threadListTitle({ ...entry.row, id: entry.identity.threadId });
      if (snippet.toLowerCase().includes(needle)) {
        remoteMatches.push({ sessionId: id, snippet, updatedAt: threadRecencyMs(entry.row) });
      }
    }
    for (const draft of this.drafts.values()) {
      if (draft.canonicalId || seen.has(draft.id)) continue;
      if (remoteHostFilter !== undefined && draft.target.hostId !== remoteHostFilter) continue;
      const values = this.draftSummary(draft).projections.values as Record<string, unknown>;
      const title = values.title;
      if (typeof title === "string" && title.trim() && title.toLowerCase().includes(needle)) {
        remoteMatches.push({ sessionId: draft.id, snippet: title, updatedAt: draft.lastUsed });
      }
    }
    remoteMatches.sort((a, b) => b.updatedAt - a.updatedAt);
    if (remoteHostFilter !== undefined) {
      return {
        items: remoteMatches
          .slice(0, limit)
          .map(({ sessionId, snippet }) => ({ sessionId, snippet })),
        hasMore: remoteMatches.length > limit,
      };
    }
    if (localItems.length + remoteMatches.length <= limit) {
      return {
        items: [
          ...localItems,
          ...remoteMatches.map(({ sessionId, snippet }) => ({ sessionId, snippet })),
        ],
        hasMore: localHasMore,
      };
    }
    const minRemoteQuota = Math.min(remoteMatches.length, Math.floor(limit / 2));
    const maxLocalQuota = limit - minRemoteQuota;
    const localMessageCount = localItems.filter((item) => item.matchKind === "message").length;
    const localQuota = Math.min(
      localItems.length,
      maxLocalQuota,
      Math.max(
        Math.min(localMessageCount, maxLocalQuota),
        Math.floor(limit / 2),
        limit - remoteMatches.length,
      ),
    );
    const remoteQuota = Math.min(remoteMatches.length, limit - localQuota);
    return {
      items: [
        ...localItems.slice(0, localQuota),
        ...remoteMatches
          .slice(0, remoteQuota)
          .map(({ sessionId, snippet }) => ({ sessionId, snippet })),
      ],
      hasMore: true,
    };
  }
  private async handle(
    method: string,
    id: string,
    request: Record<string, unknown>,
    assertAttachmentEpoch?: (epoch: string) => void,
  ): Promise<unknown> {
    if (method === "codexhost/turnDiffs") {
      const parsed = webTurnDiffsRequestSchema.safeParse(request);
      if (!parsed.success) throw new RpcError("session/diff-invalid", "Invalid Turn diff request.");
      const view = this.entries.get(id)?.view ?? (await this.read(id));
      return {
        diffs: await this.trackPageRead(id, view, () =>
          view.turnDiffsAsync(parsed.data.turn, parsed.data.path),
        ),
      };
    }
    if (method === "codexhost/threadMarkdown") {
      const parsed = webThreadMarkdownRequestSchema.safeParse(request);
      if (!parsed.success)
        throw new RpcError("session/markdown-invalid", "Invalid Thread Markdown request.");
      const identity = remoteSessionIdentity(id);
      if (!identity) throw new RpcError("remote/identity-invalid", "Remote identity required");
      if (identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX) && this.peers !== undefined) {
        const source = this.requirePeerSource(identity.hostId);
        return source.readThreadMarkdown(identity.threadId);
      }
      const snapshot = await readRemoteHistory((op) => this.invoke(op), identity);
      return formatThreadAsMarkdown(snapshot.result.thread, snapshot.result.thread.turns);
    }
    if (method === "codexhost/skills/list") {
      return this.listThreadSkills(id);
    }
    if (method === "codexhost/threadCommands" || method === "codexhost/executeThreadCommand") {
      const identity = remoteSessionIdentity(id);
      if (!identity) throw new RpcError("remote/identity-invalid", "Remote identity required");
      const execute = method === "codexhost/executeThreadCommand";
      if (!identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
        if (execute)
          throw new RpcError(
            "remote/unsupported",
            "Direct command execution requires a remote Peer.",
          );
        throw new RpcError("command/unavailable", "Commands are unavailable for this remote host.");
      }
      const source = await this.peerCommandThread(id, identity.hostId);
      return execute
        ? source.executeThreadCommand(identity.threadId, request)
        : source.inspectThreadCommands(identity.threadId);
    }
    if (method === "session/attachment") {
      const identity = remoteSessionIdentity(id);
      if (!identity) throw new RpcError("remote/identity-invalid", "Remote identity required");
      if (
        !identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX) &&
        !this.usesSshFiles(identity.hostId)
      ) {
        throw new RpcError(
          "remote/unsupported",
          "This operation is unavailable for remote Threads",
        );
      }
      const attachmentId = typeof request.attachmentId === "string" ? request.attachmentId : "";
      if (!attachmentId) {
        throw new RpcError("session/attachment-not-found", "The referenced image is unavailable.");
      }
      const peer = await this.fileEndpoint(identity.hostId, identity.threadId);
      if (!this.attachments.supported(peer)) {
        throw new RpcError(
          "remote/attachments-unsupported",
          "Remote peer does not support attachments.",
        );
      }
      const view = this.entries.get(id)?.view ?? (await this.read(id));
      return this.attachments.readAttachment(peer, view, identity.threadId, attachmentId);
    }
    if (method === "session/prompt") {
      const identity = remoteSessionIdentity(id);
      if (!identity) throw new RpcError("remote/identity-invalid", "Remote identity required");
      const isPeer = identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX);
      if (!isPeer && hasContentPartType(request.content, "file")) {
        throw new RpcError(
          "remote/attachments-unsupported",
          "Remote attachments are not supported for this host.",
        );
      }
      if (isPeer && hasNonTextContentPart(request.content)) {
        const peer = this.peerEndpoint(identity.hostId);
        if (!this.attachments.supported(peer)) {
          throw new RpcError(
            "remote/attachments-unsupported",
            "Remote peer does not support attachments.",
          );
        }
        if (hasContentPartType(request.content, "image")) {
          throw new RpcError(
            "session/attachment-invalid",
            "Encoded image parts are not supported for remote peer sessions.",
            { reason: "REMOTE_ENCODED_IMAGE_UNSUPPORTED" },
          );
        }
        if (!this.entries.has(id)) await this.refresh();
        const entry = this.entries.get(id);
        if (!entry) throw new RpcError("remote/not-found", "Remote Thread not found");
        const pendingScope = entry.pendingUploadScope;
        try {
          const result = await this.attachments.prompt(peer, {
            threadId: identity.threadId,
            ...(pendingScope !== undefined ? { scope: pendingScope } : {}),
            ...(typeof request.requestId === "string" ? { requestId: request.requestId } : {}),
            ...(request.mode !== undefined ? { mode: request.mode as "queue" | "steer" } : {}),
            ...(request.expectedTurnId === null || typeof request.expectedTurnId === "string"
              ? { expectedTurnId: request.expectedTurnId }
              : {}),
            content: this.translatePeerOutboundContent(
              identity.hostId,
              request.content as RemotePeerPromptParams["content"],
            ),
          });
          if (pendingScope !== undefined && entry.pendingUploadScope === pendingScope) {
            delete entry.pendingUploadScope;
          }
          return result;
        } finally {
          this.refreshAfterDelivery(id, entry);
        }
      }
    }
    if (
      (method === "session/prompt" && request.mode !== undefined) ||
      method === "session/updateQueue" ||
      method === "codexhost/reorderQueue"
    ) {
      const identity = remoteSessionIdentity(id);
      if (!identity) throw new RpcError("remote/identity-invalid", "Remote identity required");
      if (!this.entries.has(id)) await this.refresh();
      const entry = this.entries.get(id);
      if (!entry) throw new RpcError("remote/not-found", "Remote Thread not found");
      const invoke = (operation: RemoteSessionOperation) => {
        if (this.entries.get(id) !== entry)
          throw new RpcError("remote/connection-changed", "Remote Thread changed before dispatch.");
        if (operation.kind === "delivery" || operation.kind === "prompt")
          assertAttachmentEpoch?.(operation.epoch);
        return this.invoke(operation);
      };
      const deliveryRequest =
        method === "session/prompt" &&
        identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX) &&
        Array.isArray(request.content)
          ? {
              ...request,
              content: this.translatePeerOutboundContent(identity.hostId, request.content),
            }
          : request;
      try {
        return await deliverRemoteInput(invoke, identity, method, deliveryRequest, async () => {
          const view = await this.read(id);
          if (this.entries.get(id) !== entry || !entry.epoch)
            throw new RpcError(
              "remote/connection-changed",
              "Remote Thread changed before dispatch.",
            );
          return {
            threadId: identity.threadId,
            status: view.thread.status.type,
            turnId: null,
            epoch: entry.epoch,
            ...(view.thread.canAcceptDirectInput === false ? { readOnly: true } : {}),
          };
        });
      } finally {
        this.refreshAfterDelivery(id, entry);
      }
    }
    if (method === "session/cancel") {
      const identity = remoteSessionIdentity(id);
      if (!identity) throw new RpcError("remote/identity-invalid", "Remote identity required");
      const status = await readRemoteThreadStatus((operation) => this.invoke(operation), identity);
      if (status.status !== "active" || status.turnId === null)
        throw new RpcError("remote/stop-unavailable", "No confirmed current Turn to interrupt");
      await this.invoke({
        kind: "interrupt",
        ...identity,
        epoch: status.epoch,
        turnId: status.turnId,
      });
      return { accepted: true };
    }
    if (
      method === "workspace/pinSession" ||
      method === "workspace/unpinSession" ||
      method === "workspace/reorderPinnedSession"
    ) {
      const identity = remoteSessionIdentity(id);
      if (!identity) throw new RpcError("remote/identity-invalid", "Remote identity required");
      if (!identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
        throw new RpcError(
          "remote/unsupported",
          "This operation is unavailable for remote Threads",
        );
      }
      const pinned = method === "workspace/pinSession";
      const move =
        method === "workspace/reorderPinnedSession"
          ? pinnedMove(request, (sessionId) => {
              const target = remoteSessionIdentity(sessionId);
              return target?.hostId === identity.hostId ? target.threadId : undefined;
            })
          : undefined;
      let source = this.requireOnlinePeerSource(identity.hostId);
      let entry = this.entries.get(id);
      if (!entry) {
        await this.refresh(identity.hostId);
        source = this.requireOnlinePeerSource(identity.hostId);
        entry = this.entries.get(id);
      }
      if (!entry) throw new RpcError("remote/not-found", "Remote Thread not found");
      if (!entry.online) throw new RpcError("remote/offline", "Remote peer is offline.");
      if (pinned && entry.archived) {
        throw new RpcError("remote/unsupported", "Unarchive this remote Thread before pinning it.");
      }
      this.pinWrites++;
      this.pinRevision++;
      let updatedPins: string[];
      try {
        updatedPins = move
          ? await source.reorderPinnedSession(move)
          : await source.pinSession(identity.threadId, pinned);
      } catch (error) {
        // pinRevision discarded any concurrent catalog read. Reconcile this Peer without replaying.
        if (move && !this.closed) this.queueHostRefresh(identity.hostId);
        if (isMethodUnavailableError(error)) {
          throw new RpcError(
            "remote/unsupported",
            move
              ? "This remote peer does not support pin reordering."
              : "This remote peer does not support pinning Threads.",
          );
        }
        throw error;
      } finally {
        this.pinWrites--;
        this.pinRevision++;
        if (!this.hasActiveWrites && !this.closed && !this.listing && this.hasPendingRefresh()) {
          this.refreshPending = false;
          void this.startRefresh().catch(() => undefined);
        }
      }
      if (!this.closed && this.hosts.has(identity.hostId)) {
        this.peerPinnedIds.set(identity.hostId, updatedPins);
      }
      return { pinnedSessionIds: this.syncPins() };
    }
    if (method === "workspace/deleteSession" || method === "session/delete") {
      const identity = remoteSessionIdentity(id);
      if (!identity) throw new RpcError("remote/identity-invalid", "Remote identity required");
      if (!identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
        throw new RpcError(
          "remote/unsupported",
          "Deleting Threads is unavailable for this remote host.",
        );
      }
      let source = this.requireOnlinePeerSource(identity.hostId);
      let entry = this.entries.get(id);
      if (!entry) {
        await this.refresh(identity.hostId);
        source = this.requireOnlinePeerSource(identity.hostId);
        entry = this.entries.get(id);
      }
      if (!entry) throw new RpcError("remote/not-found", "Remote Thread not found");
      if (!entry.online) throw new RpcError("remote/offline", "Remote peer is offline.");
      try {
        await source.deleteSession(identity.threadId);
      } catch (error) {
        if (isMethodUnavailableError(error)) {
          throw new RpcError(
            "remote/unsupported",
            "This remote peer does not support deleting Threads.",
          );
        }
        throw error;
      }
      if (this.entries.get(id) === entry) {
        entry.view?.retire();
        this.entries.delete(id);
      }
      const peerArchived = this.peerArchivedIds.get(identity.hostId);
      if (peerArchived?.delete(identity.threadId)) this.syncArchives();
      if (this.dropPeerPinnedThreads(identity.hostId, [identity.threadId])) this.syncPins();
      this.events.emit("api-session/removed", id);
      if (!this.closed) void this.refresh(identity.hostId).catch(() => undefined);
      return {};
    }
    if (method === "session/unarchive" || method === "workspace/unarchiveSession") {
      const identity = remoteSessionIdentity(id);
      if (!identity) throw new RpcError("remote/identity-invalid", "Remote identity required");
      let entry = this.entries.get(id);
      let epoch = this.hosts.get(identity.hostId)?.epoch ?? entry?.epoch;
      if (!epoch) {
        await this.refresh(identity.hostId);
        entry = this.entries.get(id);
        epoch = this.hosts.get(identity.hostId)?.epoch ?? entry?.epoch;
      }
      if (!epoch) {
        await this.read(id);
        entry = this.entries.get(id);
        epoch = entry?.epoch;
      }
      if (!epoch) throw new RpcError("remote/offline", "Remote connection changed");
      const peerSource = this.peers?.source(identity.hostId);
      const operation: RemoteSessionOperation = {
        kind: "archive",
        ...identity,
        epoch,
        archived: false,
      };
      this.archiveWrites++;
      this.archiveRevision++;
      try {
        if (peerSource && request.scope !== "single") {
          await this.archivePeer(peerSource, identity.hostId, identity.threadId, epoch, false);
        } else {
          await this.invoke(operation);
        }
      } finally {
        this.archiveWrites--;
        this.archiveRevision++;
        if (!this.hasActiveWrites && !this.closed && !this.listing && this.hasPendingRefresh()) {
          this.refreshPending = false;
          void this.startRefresh().catch(() => undefined);
        }
      }
      if (peerSource) {
        peerSource.setArchived(identity.threadId, false);
        this.peerArchivedIds.get(identity.hostId)?.delete(identity.threadId);
      }
      if (entry) {
        entry.archived = false;
        this.syncArchives();
      }
      await this.read(id).catch(() => undefined);
      return method === "workspace/unarchiveSession"
        ? { archivedSessionIds: this.syncArchives() }
        : { accepted: true };
    }
    const parsedToolOutput =
      method === "session/toolOutput" ? webToolOutputReferenceSchema.safeParse(request) : undefined;
    if (parsedToolOutput && !parsedToolOutput.success) {
      throw new RpcError("gateway/invalid", "Invalid tool output reference.");
    }
    const readOnly = [
      "session/projections",
      "session/page",
      "session/toolOutput",
      "session/modelCatalog",
    ].includes(method);
    const existingEntry = this.entries.get(id);
    if (method === "session/prompt") {
      const identity = remoteSessionIdentity(id);
      const peerSource = identity ? this.peers?.source(identity.hostId) : undefined;
      const knownEpoch =
        existingEntry?.epoch ?? (identity ? this.hosts.get(identity.hostId)?.epoch : undefined);
      if (peerSource && existingEntry && existingEntry.online && knownEpoch) {
        const text = this.translatePeerOutboundText(
          existingEntry.identity.hostId,
          remotePromptText(request.content),
        );
        if ((existingEntry.view?.thread ?? existingEntry.row).canAcceptDirectInput === false)
          throw new RpcError(
            "remote/send-rejected",
            "This remote Thread does not accept direct input.",
          );
        if (existingEntry.row.status.type === "active")
          throw new RpcError("remote/busy", "Wait for the remote turn or stop it before sending");
        existingEntry.epoch ??= knownEpoch;
        await this.invoke({
          kind: "prompt",
          ...existingEntry.identity,
          epoch: knownEpoch,
          text,
          ...(typeof request.requestId === "string" ? { requestId: request.requestId } : {}),
        });
        return { accepted: true };
      }
    }
    const needsPeerCatalogRefresh =
      method === "session/modelCatalog" &&
      existingEntry !== undefined &&
      this.peers?.source(existingEntry.identity.hostId) !== undefined &&
      !existingEntry.peerInspected;
    const cached = readOnly && !needsPeerCatalogRefresh ? existingEntry?.view : undefined;
    const view = cached ?? (await this.read(id));
    if (method === "session/projections") return view.log.projectionBaseline();
    if (method === "session/page") {
      const throughSeq = Number(request.throughSeq);
      const beforeSeq = typeof request.beforeSeq === "number" ? request.beforeSeq : undefined;
      const maxMessages = typeof request.maxMessages === "number" ? request.maxMessages : 20;
      const page = await this.trackPageRead(id, view, () =>
        view instanceof ChThreadHistory
          ? view.olderPage(throughSeq, beforeSeq, maxMessages)
          : view.log.page(throughSeq, beforeSeq, { maxMessages }),
      );
      return {
        ...page,
        records: toolOutputRecords(
          view.log,
          page.records as Array<{ type: "event"; event: WireEvent }>,
        ),
      };
    }
    if (parsedToolOutput?.success) {
      return this.trackPageRead(id, view, () => view.readToolOutput(parsedToolOutput.data));
    }
    const entry = this.entries.get(id);
    if (!entry?.epoch) throw new RpcError("remote/offline", "Remote connection changed");
    if (method === "session/modelCatalog") {
      const base = remoteModelCatalog(entry);
      const peerSource = this.peers?.source(entry.identity.hostId);
      if (!peerSource) return base;
      const peerCatalog = await peerSource.catalog.models().catch(() => undefined);
      if (!peerCatalog?.groups.length) return base;
      const bound = base.groups[0];
      const groups = bound
        ? peerCatalog.groups.some((group) => group.id === bound.id)
          ? peerCatalog.groups.map((group) => (group.id === bound.id ? bound : group))
          : [bound, ...peerCatalog.groups]
        : peerCatalog.groups;
      return {
        ...base,
        groups,
        ...(peerCatalog.harnessOrder ? { harnessOrder: peerCatalog.harnessOrder } : {}),
      };
    }
    if (method === "session/selectModel")
      return selectRemoteModel(
        id,
        entry,
        request,
        (target, setting) => this.configureRemote(target as Entry, setting),
        (sessionId) => this.read(sessionId),
      );
    if (method === "commands/execute")
      return executeRemoteCommand(
        id,
        entry,
        request,
        (target, setting) => this.configureRemote(target as Entry, setting),
        (sessionId) => this.read(sessionId),
      );
    const base = { ...entry.identity, epoch: entry.epoch };
    let operation: RemoteSessionOperation;
    switch (method) {
      case "session/prompt": {
        assertAttachmentEpoch?.(base.epoch);
        const text = this.translatePeerOutboundText(
          entry.identity.hostId,
          remotePromptText(request.content),
        );
        if (view.thread.canAcceptDirectInput === false)
          throw new RpcError(
            "remote/send-rejected",
            "This remote Thread does not accept direct input.",
          );
        if (entry.row.status.type === "active")
          throw new RpcError("remote/busy", "Wait for the remote turn or stop it before sending");
        operation = {
          kind: "prompt",
          ...base,
          text,
          ...(typeof request.requestId === "string" ? { requestId: request.requestId } : {}),
        };
        break;
      }
      case "session/rename":
        this.titleRequests.delete(id);
        operation = { kind: "rename", ...base, name: String(request.title ?? "") };
        break;
      case "session/archive":
      case "session/unarchive":
      case "workspace/archiveSession":
      case "workspace/unarchiveSession":
        operation = {
          kind: "archive",
          ...base,
          archived: method === "session/archive" || method === "workspace/archiveSession",
        };
        break;
      default:
        throw new RpcError(
          "remote/unsupported",
          "This operation is unavailable for remote Threads",
        );
    }
    if (operation.kind === "archive") {
      this.archiveWrites++;
      this.archiveRevision++;
    }
    const peerSource =
      operation.kind === "archive" ? this.peers?.source(entry.identity.hostId) : undefined;
    const usedArchivePeer = Boolean(
      operation.kind === "archive" && peerSource && request.scope !== "single",
    );
    let deletedArchiveRoot = false;
    try {
      if (operation.kind === "archive" && peerSource && request.scope !== "single") {
        ({ deletedRoot: deletedArchiveRoot } = await this.archivePeer(
          peerSource,
          entry.identity.hostId,
          entry.identity.threadId,
          entry.epoch,
          operation.archived,
        ));
      } else {
        const reply = await this.invoke(operation);
        if (
          operation.kind === "archive" &&
          operation.archived &&
          this.isArchiveDeletedReply(reply)
        ) {
          deletedArchiveRoot = true;
        }
      }
    } finally {
      if (operation.kind === "archive") {
        this.archiveWrites--;
        this.archiveRevision++;
        if (!this.hasActiveWrites && !this.closed && !this.listing && this.hasPendingRefresh()) {
          this.refreshPending = false;
          void this.startRefresh().catch(() => undefined);
        }
      }
    }
    if (operation.kind === "archive") {
      if (deletedArchiveRoot) {
        if (!usedArchivePeer) {
          this.forgetDeletedPeerThread(entry.identity.hostId, entry.identity.threadId, peerSource);
        }
        const archivedSessionIds = this.syncArchives();
        if (method === "workspace/archiveSession" || method === "workspace/unarchiveSession") {
          return { archivedSessionIds };
        }
        return { accepted: true };
      }
      if (!usedArchivePeer) {
        // Keep the confirmed row for undo even after it leaves the active catalog.
        entry.archived = operation.archived;
        if (peerSource) {
          peerSource.setArchived(entry.identity.threadId, operation.archived);
          const peerArchived = this.peerArchivedIds.get(entry.identity.hostId) ?? new Set<string>();
          if (operation.archived) peerArchived.add(entry.identity.threadId);
          else peerArchived.delete(entry.identity.threadId);
          this.peerArchivedIds.set(entry.identity.hostId, peerArchived);
        }
      }
      this.syncArchives();
      if (
        !usedArchivePeer &&
        operation.archived &&
        this.dropPeerPinnedThreads(entry.identity.hostId, [entry.identity.threadId])
      ) {
        this.syncPins();
      }
    }
    if (operation.kind === "prompt") {
      if (!this.peers?.source(entry.identity.hostId)) {
        void this.read(id).catch(() => undefined);
      }
      return { accepted: true };
    }
    // A failed read cannot turn an acknowledged mutation into a rejected write.
    await this.read(id).catch(() => undefined);
    if (method === "workspace/archiveSession" || method === "workspace/unarchiveSession")
      return { archivedSessionIds: this.syncArchives() };
    return method === "session/rename"
      ? { title: request.title, seq: view.log.lastSeq }
      : { accepted: true };
  }
  close(): void {
    this.closed = true;
    this.sshFiles?.close();
    for (const lookup of this.pendingPeerLookups.values()) lookup.resolve(false);
    this.pendingPeerLookups.clear();
    clearInterval(this.timer);
    clearInterval(this.idleViewTimer);
    for (const timer of this.peerChangeTimers.values()) clearTimeout(timer);
    this.peerChangeTimers.clear();
    this.peerTreeRetryAttempts.clear();
    this.peerResetRevisions.clear();
    this.syncedPeerSources.clear();
    this.inFlightPeerSources.clear();
    this.deferredPeerChanges.clear();
    this.followLifetime.abort();
    if (this.peers) {
      if (this.peers.onThreadChanged === this.peerHandlers.onThreadChanged)
        delete this.peers.onThreadChanged;
      if (this.peers.onThreadInteraction === this.peerHandlers.onThreadInteraction)
        delete this.peers.onThreadInteraction;
      if (this.peers.onThreadStatusChanged === this.peerHandlers.onThreadStatusChanged)
        delete this.peers.onThreadStatusChanged;
      if (
        this.peers.onThreadConfigurationChanged === this.peerHandlers.onThreadConfigurationChanged
      )
        delete this.peers.onThreadConfigurationChanged;
      if (this.peers.onUsageChanged === this.peerHandlers.onUsageChanged)
        delete this.peers.onUsageChanged;
      if (this.peers.onCatalogInspectionChanged === this.peerHandlers.onCatalogInspectionChanged)
        delete this.peers.onCatalogInspectionChanged;
      if (this.peers.onSkillsChanged === this.peerHandlers.onSkillsChanged)
        delete this.peers.onSkillsChanged;
      if (this.peers.onConnection === this.peerHandlers.onConnection)
        delete this.peers.onConnection;
      if (this.peers.onReset === this.peerHandlers.onReset) delete this.peers.onReset;
    }
    for (const id of this.entries.keys()) this.clearPending(id);
    for (const peer of this.peerInteractions.values()) peer.interactions.clear();
    this.peerInteractions.clear();
    for (const active of this.peerInteractionReads.values()) {
      active.cancelled = true;
      active.dirty = false;
    }
    this.peerInteractionReads.clear();
    this.peerInteractionBootstrap.clear();
    this.cancelAllPeerGroupStatusReads();
    for (const entry of this.entries.values()) entry.view?.log.reconnectFollowers();
    this.peerArchivedIds.clear();
    this.peerPinnedIds.clear();
    this.controls.clear();
    this.drafts.clear();
    this.titleRequests.clear();
  }
}
