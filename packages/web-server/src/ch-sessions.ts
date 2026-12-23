import type { WorkspaceFileApplication } from "./workspace-file-actions.ts";
import {
  projectHarnessId as resolveProjectHarnessId,
  registerProjectHarnessDefault,
} from "./project-harness-default.ts";
import { draftPermissionMode, type DraftConfiguration } from "./draft-configuration.ts";
/** CH-backed Web facade: canonical Threads are owned/persisted by CH, Web holds only rendering buffers. */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  CLIENT_THREAD_SECTION_MUTATIONS,
  NATIVE_CODEX_GOAL_METHOD,
  THREAD_ARCHIVE_CONFIRM_METHOD,
  THREAD_TREE_DETACH_METHOD,
  THREAD_SECTION_CAPABILITY,
  THREAD_STEER_STRICT_TARGET_FIELD,
  THREAD_STEER_STRICT_TARGET_PARAM,
  WEB_ACTIVE_TURN_PROJECTION,
  WEB_FOLLOW_PROJECTION_KEYS,
  WEB_HANDOFF_PROJECTION,
  catalogModelForRef,
  clientThreadSectionsSchema,
  type ClientThreadSections,
  clientThreadSectionMoveSchema,
  desktopProjectPathKey,
  clientThreadSectionMutationResultSchema,
  clientThreadTreeDetachResultSchema,
  webThreadMarkdownRequestSchema,
  webThreadTreeDetachRequestSchema,
  webTurnDiffsRequestSchema,
  webToolOutputReferenceSchema,
  encodeHarnessPluginRoute,
  harnessPluginRouteSchema,
  harnessModelSelectionStateSchema,
  harnessInspectParamsSchema,
  harnessModelRefFromKey,
  harnessModelRefKey,
  nativeCodexGoalResultSchema,
  nativeCodexGoalRequestSchema,
  nativeCodexGoalInvocation,
  queueReorderItemIdsSchema,
  sameHarnessModelRef,
  threadInspectionSchema,
  threadOwnershipSchema,
  threadArchiveConfirmResultSchema,
  threadUsageInspectionSchema,
  ROLES_GET_METHOD,
  roleModelToSelectionKey,
  roleSlugSchema,
  rolesGetResultSchema,
  threadRoleSnapshotSchema,
  type HarnessDisplayEntries,
  type HarnessInspection,
  type HarnessModelRef,
  type ThreadCatalogReadParams,
  type ThreadHandoffMetadata,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import type { ChHostClient, ChProjectSnapshot } from "./ch-host-client.ts";
import { ChHarnessCatalog, type ModelSelection } from "./ch-harness-catalog.ts";
import type { ChItemDeltaEvent, ChThread, ChTurn } from "./ch-thread-view.ts";
import { EXTERNAL_RESUME_TEXT, NATIVE_RESUME_INPUT } from "./ch-resume.ts";
import type { Inspection } from "./harnesses.ts";
import { nativePermissionView } from "./session-presentation.ts";
import {
  insideProjectFolder,
  nativeProjectRootOwners,
  projectGroupRoot,
} from "./ch-project-groups.ts";
import { projectRootTitles } from "./workspaces.ts";
import { threadListTitle } from "./ch-thread-title.ts";
import { readThreadMarkdown } from "./ch-thread-markdown.ts";
import { threadRecencyMs } from "./ch-thread-time.ts";
import { ChThreadHistory, isInitialHistoryUnavailable } from "./ch-thread-history.ts";
import { WebThreadStates, type UsageLoad } from "./web-thread-state.ts";
import { ChHarnessCommands, codexPlanCommand, permissionCommand } from "./ch-harness-commands.ts";
import { ChNativeGoals, goalCommand, goalReceipt, parseGoalArguments } from "./ch-native-goal.ts";
import { WebSkills } from "./skills.ts";
import { hostThreadIdSchema } from "@codexhost/shared-contracts";
import { ChThreadEditing } from "./ch-thread-edit.ts";
import { ChThreadRewind } from "./ch-thread-rewind.ts";
import { canEditQueuedInput, takeQueuedItemForEdit } from "./ch-queue-edit.ts";
import {
  editedNativeInput,
  imagePath,
  localImagePath,
  nativeUserInput,
} from "./native-user-input.ts";
import { forkChThread, forkUnavailable } from "./ch-thread-fork.ts";
import { handoffChThread, handoffUnavailable, readHandoffHistory } from "./ch-thread-handoff.ts";
import { ChPinnedThreads, pinnedMove } from "./ch-pinned-threads.ts";
import {
  classifyThreadVisibility,
  guardHiddenDirectSessionLookup,
} from "./related-threads-relation.ts";
import { SessionMessageSearchIndex, extractIndexableMessages } from "./session-message-search.ts";
import { ChThreadTree } from "./ch-thread-tree.ts";
import { type WebImages, WEB_IMAGE_INPUT, WEB_IMAGE_LIMITS } from "./web-images.ts";
import { ChAttachments } from "./ch-attachments.ts";
import { ChFileInputs, type FileUploadTiming } from "./ch-file-inputs.ts";
import { registerDroppedFolders } from "./dropped-folders.ts";
import { registerWorkspaceFileWrite } from "./workspace-file-write.ts";
import { WebFileReferences, type RemoteFileReferencesSearch } from "./file-references.ts";
import type { WorkspaceFileSearchCache } from "./workspace-file-search.ts";
import { type WebFiles, WEB_FILE_INPUT } from "./web-files.ts";
import { ChRealtime, type ChRealtimeThreadTrigger } from "./ch-realtime.ts";
import { ChInteractions } from "./ch-interactions.ts";
import { normalizeWebSelection, type WebHarnessPreferences } from "./harness-preferences.ts";
import { requestOf } from "./store.ts";
import {
  type EventHub,
  RpcError,
  type RpcRegistry,
  type StreamRegistry,
  type StreamSink,
} from "./transport.ts";
import type { ThreadSectionView, Workspaces } from "./workspaces.ts";
import { defaultProjections } from "./session-log.ts";
import { applyUsageProjections } from "./usage-projection.ts";
import { toolOutputRecords, toolOutputSink } from "./tool-output.ts";
import type { WireEvent } from "./session-log.ts";
import { SessionListTiming } from "./session-list-timing.ts";
import { readSessionPage, nextCatalogCursor, type CatalogPage } from "./ch-session-page.ts";
import { tryGenerateThreadTitle } from "./ch-thread-titles.ts";
import {
  REMOTE_CHILDREN_MAX_PAGE_SIZE,
  REMOTE_CHILDREN_PAGE_SIZE,
  encodeRemoteChildrenCursor,
  parseRemoteListCursor,
} from "./remote-session-list.ts";
import {
  collectThreadTreeDescendants,
  computeThreadTreeArchiveDescendantCounts,
  computeThreadTreeDescendantCounts,
  type ThreadTreeCountNode,
} from "./thread-tree-counts.ts";
import type { WebGroupsSidebarVisibility } from "./groups.ts";

type CatalogScope = NonNullable<ThreadCatalogReadParams["scope"]>;
type WorkspaceCatalog = { workspaceId: string; scope: CatalogScope };
type CatalogRefresh = CatalogPage & {
  workspaceItems?: Awaited<ReturnType<ChSessions["summary"]>>[];
  sectionFailure?: { error: unknown } | undefined;
};

function catalogOwnership(page: CatalogPage, rows: ReadonlyMap<string, ChThread>) {
  const ownership = new Map<string, string>();
  for (const item of page.ownership) {
    if (item.owner === "codex") ownership.set(item.threadId, "codex");
    else if (item.harnessId && rows.get(item.threadId)?.modelProvider === "codexhost")
      ownership.set(item.threadId, item.harnessId);
  }
  return ownership;
}

function globalProjectionValues(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).filter(([key]) => !WEB_FOLLOW_PROJECTION_KEYS.has(key)),
  );
}

/** Host active-state flags for list rows; empty for idle, failed, or loadless Threads. */
function activeFlagsOf(status: ChThread["status"]): readonly string[] {
  return Array.isArray(status.activeFlags)
    ? status.activeFlags.filter((flag): flag is string => typeof flag === "string")
    : [];
}

interface Draft {
  id: string;
  cwd?: string;
  projectId?: string;
  projectHarnessId?: string;
  selection: ModelSelection;
  permissionModeId?: string;
  codexPlanMode?: boolean;
  createdAt: number;
  canonicalId?: string;
  creating?: Promise<string>;
  /** Host-confirmed Thread awaiting project assignment; retries reuse it instead of starting another. */
  started?: { thread: ChThread; harnessId: string; nativeAutoTitle: boolean };
  titleRequested?: boolean;
  /** Agent Role the first prompt starts with; its Model choices are already in `selection`. */
  roleSlug?: string;
  /** True when thinking was explicitly cleared or rejected for the selected Model on a Role draft. */
  thinkingCleared?: boolean;
  /** True once the user explicitly selected a Role, Harness, or Model on this blank draft. */
  explicitSelection?: boolean;
  /** Custom Thread section the started Thread joins (New conversation from a section heading). */
  sectionId?: string;
}

interface OwnerConfigurationSnapshot {
  effectiveModel?: HarnessModelRef | undefined;
  effectiveThinkingOptionId?: string | undefined;
  effectivePermissionModeId?: string | undefined;
}

/** Absent and `null` both mean "no Role"; anything else must be a valid slug. */
function requestedRoleSlug(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  const parsed = roleSlugSchema.safeParse(value);
  if (!parsed.success) throw new RpcError("session/role-invalid", "Choose a valid Agent Role.");
  return parsed.data;
}

function modelSupportsThinkingOption(
  inspection: Extract<HarnessInspection, { status: "ready" }>,
  model: HarnessModelRef,
  thinkingOptionId: string,
): boolean {
  const catalogModel = catalogModelForRef(inspection.catalog, model);
  if (!catalogModel) return true;
  if (catalogModel.supportedThinkingOptionIds === undefined)
    return inspection.catalog.thinkingOptionsScope === "activeModel";
  if (!inspection.capabilities.configuration.selectThinkingOption) return false;
  return catalogModel.supportedThinkingOptionIds.some((id) => id === thinkingOptionId);
}

/**
 * Internal non-wire marker passed only by `peer-attachments-http.ts` so Peer prompt
 * replies can return the started `turnId` without altering the public Web `session/prompt`
 * `{ accepted: true }` response contract.
 */
export const PEER_PROMPT_INCLUDE_TURN_ID = Symbol("codexhost.peerPromptIncludeTurnId");

export class ChSessions {
  private readonly fileReferences: WebFileReferences;
  private readonly messageSearch: SessionMessageSearchIndex;
  readonly catalog: ChHarnessCatalog;
  private readonly historyMutationBusy = new Set<string>();
  private readonly editing = new ChThreadEditing(this.historyMutationBusy);
  private readonly rewinding = new ChThreadRewind(this.historyMutationBusy);
  private readonly pins: ChPinnedThreads;
  private readonly tree: ChThreadTree;
  private readonly attachments: ChAttachments | undefined;
  private readonly fileInputs: ChFileInputs | undefined;
  private rows = new Map<string, ChThread>();
  private publishedCatalog: Map<string, string> | undefined;
  private headCatalog:
    | {
        readonly epoch: string | undefined;
        readonly headIds: Set<string>;
        readonly nextCursor: string | null;
      }
    | undefined;
  private catalogDirty = true;
  private catalogMutationSeq = 0;
  private readonly publishedRunning = new Map<string, boolean>();
  private controlsGeneration = 0;
  private readonly controlsLoadedGeneration = new WeakMap<ChThreadHistory, number>();
  private readonly handoffs = new Map<string, ThreadHandoffMetadata | null>();
  /** Role identities confirmed by owner inspection, for reads whose Thread object omits them. */
  private readonly roleSnapshots = new Map<string, ThreadRoleSnapshot>();
  /** Latest confirmed Thread configuration, so initial views project modelSelection without waiting for Harness discovery. */
  private readonly ownerConfigurations = new Map<string, OwnerConfigurationSnapshot>();
  /** Loaded rows accumulate across partial official pages; drafts are not Host Threads. */
  private readonly threads = new WebThreadStates();
  private readonly nativeGoals: ChNativeGoals;
  private drafts = new Map<string, Draft>();
  private controls = new Set<StreamSink>();
  private readonly planChanges = new Set<string>();
  private refreshing: Promise<CatalogRefresh | undefined> | undefined;
  private refreshingCatalog = false;
  private refreshingArchives = false;
  private refreshingArchiveChanges: Map<string, boolean> | undefined;
  private refreshingDeletedIds: Set<string> | undefined;
  private archiveRevision = 0;
  /** Complete Host archived-ID set once confirmed for unloaded archive-count members. */
  private confirmedArchivedIds: Set<string> | undefined;
  private confirmingArchivedIds: Promise<void> | undefined;
  private readonly archiveChangesDuringConfirmation = new Map<string, boolean>();
  private readonly knownArchiveStateIds = new Set<string>();
  private archiveStateGeneration = 0;
  private refreshingProjectAssignments: Map<string, string> | undefined;
  private readonly archiveOperations = new Map<string, symbol>();
  private readonly queueOperations = new Map<string, Promise<void>>();
  private refreshingTiming: SessionListTiming | undefined;
  private catalogReadAt = -Infinity;
  private lastPeriodicSyncAt = -Infinity;
  private workspaceRevision = 0;
  private workspaceSync?: { catalog: number; rows: number; at: number };
  private timer?: NodeJS.Timeout;
  private idleViewTimer?: NodeJS.Timeout;
  private stopClientCountWatch: (() => void) | undefined;
  private closed = false;
  private readonly realtime: ChRealtime | undefined;
  private readonly skills: WebSkills;
  private readonly titleRequests = new Set<string>();
  private readonly interactions: ChInteractions | undefined;
  private readonly interactionReads = new Map<
    string,
    { dirty: boolean; cancelled: boolean; promise: Promise<void> }
  >();
  private readonly statusReads = new Map<
    string,
    { dirty: boolean; cancelled: boolean; promise: Promise<void> }
  >();
  private readonly syncedRunningInteractions = new Set<string>();
  private hostOnline = true;
  private hostEpoch: string | undefined;
  private hiddenGroupVisibilityProvider?: () => WebGroupsSidebarVisibility;
  private ensureHiddenGroupVisibility?: (() => Promise<WebGroupsSidebarVisibility>) | undefined;
  private fullArchivedScanned = false;
  private readonly pendingArchivedScanCursors = new Set<string>();
  constructor(
    private readonly host: ChHostClient,
    private readonly workspaces: Workspaces,
    private readonly events: EventHub,
    private readonly images?: WebImages,
    private readonly files?: WebFiles,
    displayEntries?: () => Promise<HarnessDisplayEntries>,
    private readonly preferences?: WebHarnessPreferences,
    harnesses?: ReadonlySet<string>,
    private readonly openFile?: (
      path: unknown,
      action?: "reveal",
      application?: string,
    ) => Promise<{ opened: true }>,
    fileSearchCache?: WorkspaceFileSearchCache,
    private readonly fileApplications?: (path: unknown) => Promise<WorkspaceFileApplication[]>,
    messageSearchPath?: string,
  ) {
    this.fileReferences = new WebFileReferences(
      (id) => this.fileWorkspaceRoot(id),
      undefined,
      fileSearchCache,
    );
    this.messageSearch = new SessionMessageSearchIndex(messageSearchPath ?? ":memory:");
    this.nativeGoals = new ChNativeGoals(host);
    this.catalog = new ChHarnessCatalog(host, events, displayEntries, preferences, harnesses);
    this.attachments = images
      ? new ChAttachments(images, files, (id) =>
          this.threads.harnessId(id) === "codex" ? this.threads.view(id)?.thread.cwd : undefined,
        )
      : undefined;
    this.fileInputs =
      files && images
        ? new ChFileInputs(files, images, async (id) => {
            id = this.id(id);
            if (this.closed) throw new RpcError("host/offline", "The Web connection is closed.");
            if (this.drafts.has(id)) return id;
            await this.readOwnership(id);
            if (!this.rows.has(id)) await this.refresh();
            const error = this.attachmentThreadError(id);
            if (error) throw error;
            return id;
          })
        : undefined;
    this.skills = new WebSkills(host, events, async (sessionId) => {
      if (this.closed || !this.hostOnline)
        throw new RpcError("host/offline", "The Host is disconnected.");
      const id = this.id(sessionId);
      const draft = this.drafts.get(id);
      if (draft && !draft.canonicalId) {
        if (draft.selection.provider === "codex")
          throw new RpcError("skills/unavailable", "Codex uses its native Skills.");
        return draft.cwd ? { cwd: draft.cwd } : {};
      }
      const owner = await this.readOwnership(id);
      const row = this.rows.get(id);
      if (owner.harnessId === "codex" || row?.parentThreadId || row?.canAcceptDirectInput === false)
        throw new RpcError(
          "skills/unavailable",
          "Skills require an editable local external Thread.",
        );
      return { threadId: hostThreadIdSchema.parse(id) };
    });
    this.pins = new ChPinnedThreads(host, workspaces);
    this.tree = new ChThreadTree(host, true);
    workspaces.setReferenceArchives([]);
    this.interactions = host.realtime
      ? new ChInteractions(host.realtime, events, (id, message) => {
          this.threads.view(id)?.log.setProjection("nativeInteractionError", message);
        })
      : undefined;
    this.realtime = host.realtime
      ? new ChRealtime(host.realtime, {
          thread: (id, trigger) => this.view(id, false, { trigger }),
          turnSeen: (id) => this.noteTurnSeen(id),
          delta: (event) => this.applyRealtimeDelta(event),
          interaction: (id) => this.reconcileBackgroundInteractions(id),
          status: (id) => this.reconcileBackgroundStatus(id),
          usage: (id) => {
            const view = this.threads.view(id);
            if (view) this.loadUsage(view, true);
          },
          catalog: async (reason, requireSections) => {
            if (
              reason === "hello" &&
              !requireSections &&
              !this.catalogDirty &&
              this.headCatalog?.epoch === this.hostEpoch
            ) {
              return;
            }
            await this.refreshing?.catch(() => undefined);
            await this.refresh(undefined, false, undefined, undefined, requireSections);
          },
          catalogInvalidated: () => {
            this.catalogDirty = true;
            this.catalogMutationSeq += 1;
            this.fullArchivedScanned = false;
            this.pendingArchivedScanCursors.clear();
          },
          sections: () => this.refreshSectionMove(),
          harnessInspection: () => {
            this.controlsGeneration += 1;
            for (const [, view] of this.threads.views()) {
              if (view.log.hasFollowers) this.loadUsage(view, true);
            }
          },
          archived: (id, archived) => {
            this.archiveOperations.delete(id);
            this.updateArchive(id, archived);
          },
          deleted: (id) => {
            this.forgetDeleted(id);
          },
          connection: (online) => {
            this.hostOnline = online;
            if (!online) {
              this.workspaceRevision++;
              this.catalogDirty = true;
              this.invalidateConfirmedArchivedIds();
              this.archiveOperations.clear();
              this.syncedRunningInteractions.clear();
              this.cancelAllStatusReads();
              this.interactions?.clear();
            }
            for (const [, view] of this.threads.views())
              view.log.setProjection("nativeConnection", {
                state: online ? "connected" : "reconnecting",
              });
          },
          reset: (epoch, full) => {
            this.invalidateConfirmedArchivedIds();
            this.catalogDirty = true;
            this.catalogMutationSeq += 1;
            this.fullArchivedScanned = false;
            this.pendingArchivedScanCursors.clear();
            this.controlsGeneration += 1;
            this.archiveOperations.clear();
            this.cancelAllStatusReads();
            if (full) this.syncedRunningInteractions.clear();
            if (full && this.hostEpoch === epoch) this.threads.forgetKnownTurns();
            if (this.hostEpoch && this.hostEpoch !== epoch) {
              this.headCatalog = undefined;
              this.publishedRunning.clear();
              this.syncedRunningInteractions.clear();
              this.interactions?.clear();
              for (const view of this.threads.newHostGeneration()) view.log.reconnectFollowers();
            }
            this.hostEpoch = epoch;
          },
          error: (id, error) => {
            if (error instanceof RpcError && error.code === "host/resync") return;
            this.threads.view(id)?.log.setProjection("nativeConnection", {
              state: "reconnecting",
              message: error instanceof Error ? error.message : "CH state is unavailable",
            });
          },
        })
      : undefined;
  }

  /** A Turn is known to exist: later empty or shell-only first pages are no longer a valid opening. */
  private noteTurnSeen(id: string): void {
    const state = this.threads.get(id);
    if (state?.nativeFirstHistory) state.nativeFirstHistory = "turnSeen";
  }

  /** The hinted read ended unreadable: followers of an already published page must re-open it by hand. */
  private endInitialHistoryFollow(id: string, error: RpcError): void {
    const state = this.threads.get(id);
    if (!state) return;
    delete state.followedOnce;
    state.view?.log.invalidate(String(error.code), error.message);
  }

  private applyRealtimeDelta(event: ChItemDeltaEvent): boolean {
    if (this.closed || !this.hostOnline) return false;
    if (this.hostEpoch && event.cursor.epoch !== this.hostEpoch) return false;
    const state = this.threads.get(event.threadId);
    if (!state?.view || !state.view.isLoaded || state.reading) return false;
    return state.view.applyItemDelta(event);
  }

  setHiddenGroupVisibilityProvider(
    provider: () => WebGroupsSidebarVisibility,
    ensureHydrated?: () => Promise<WebGroupsSidebarVisibility>,
  ): void {
    this.hiddenGroupVisibilityProvider = provider;
    this.ensureHiddenGroupVisibility = ensureHydrated;
  }

  private isIndexableMainThread(thread: ChThread): boolean {
    if (thread.ephemeral === true) return false;
    if (thread.canAcceptDirectInput === false) return false;
    if (classifyThreadVisibility(thread).visibility !== "ordinary") return false;
    if (this.hiddenGroupVisibilityProvider?.().hiddenIds.has(thread.id) === true) return false;
    return true;
  }

  private syncMessageSearch(view: ChThreadHistory): void {
    if (this.closed || !view.isLoaded) return;
    const id = view.thread.id;
    const row = this.rows.get(id) ?? view.thread;
    if (!this.isIndexableMainThread(row) || !this.isIndexableMainThread(view.thread)) {
      this.messageSearch.deleteSession(id);
      return;
    }
    const messages = extractIndexableMessages(view.log.events);
    const archived =
      row.archived === true ||
      view.thread.archived === true ||
      this.workspaces.localArchivedSessionIds().includes(id);
    const metadata = {
      sessionTitle: threadListTitle(row),
      archived,
    };
    if (view.hasMoreHistory) {
      this.messageSearch.mergeSession(id, messages, threadRecencyMs(row), metadata);
    } else {
      this.messageSearch.replaceSession(id, messages, threadRecencyMs(row), metadata);
    }
  }

  private buildCountNodes(
    archivedOverride?: ReadonlySet<string>,
    sectionedOverride?: ReadonlySet<string>,
  ): ThreadTreeCountNode[] {
    const archived = archivedOverride ?? new Set(this.workspaces.localArchivedSessionIds());
    const pinned = new Set(this.workspaces.localPinnedSessionIds());
    const sectioned = sectionedOverride ?? this.workspaces.sectionMemberIds();
    const ids = new Set<string>(this.rows.keys());
    for (const [childId, parentId] of this.tree.parentEntries()) {
      ids.add(childId);
      ids.add(parentId);
    }
    const nodes: ThreadTreeCountNode[] = [];
    for (const id of ids) {
      const row = this.rows.get(id);
      nodes.push({
        id,
        parentId: this.tree.parent(id),
        archived: archived.has(id) || row?.archived === true,
        pinned: pinned.has(id),
        sectioned: sectioned.has(id),
        subagent: Boolean(row?.parentThreadId),
      });
    }
    return nodes;
  }

  private computeDescendantCounts(
    archivedOverride?: ReadonlySet<string>,
    sectionedOverride?: ReadonlySet<string>,
  ): Map<string, number> {
    const visibility = this.hiddenGroupVisibilityProvider?.();
    return computeThreadTreeDescendantCounts(
      this.buildCountNodes(archivedOverride, sectionedOverride),
      {
        ...(visibility !== undefined
          ? {
              hiddenGroupMemberIds: visibility.hiddenIds,
              visibleGroupMemberIds: visibility.visibleIds,
            }
          : {}),
      },
    );
  }

  /**
   * Reachability graph of the whole-tree archive cascade: delegation edges plus discovered Fork edges.
   * Known archive state (the supplied/local archive set and a cached row's flag) wins; confirmed
   * Host archive IDs only fill in unloaded members the local catalog has never loaded.
   */
  private buildArchiveCountNodes(archivedOverride?: ReadonlySet<string>): ThreadTreeCountNode[] {
    const forkParents = this.archiveForkParents();
    const ids = new Set<string>(this.rows.keys());
    for (const [child, parent] of this.tree.parentEntries()) {
      ids.add(child);
      ids.add(parent);
    }
    for (const [child, parent] of Object.entries(forkParents)) {
      ids.add(child);
      ids.add(parent);
    }
    const archived = archivedOverride ?? new Set(this.workspaces.localArchivedSessionIds());
    const pinned = new Set(this.workspaces.localPinnedSessionIds());
    const nodes: ThreadTreeCountNode[] = [];
    for (const id of ids) {
      const row = this.rows.get(id);
      const delegationParent = this.tree.parent(id);
      const forkParent = forkParents[id];
      const parentId =
        delegationParent && delegationParent !== id
          ? delegationParent
          : forkParent && forkParent !== id
            ? forkParent
            : null;
      const confirmedArchived =
        this.confirmedArchivedIds?.has(id) === true && row?.archived !== false;
      nodes.push({
        id,
        parentId,
        archived: archived.has(id) || row?.archived === true || confirmedArchived,
        pinned: pinned.has(id),
        sectioned: false,
        subagent: Boolean(row?.parentThreadId),
      });
    }
    return nodes;
  }

  private computeArchiveDescendantCounts(
    archivedOverride?: ReadonlySet<string>,
  ): Map<string, number> {
    return computeThreadTreeArchiveDescendantCounts(this.buildArchiveCountNodes(archivedOverride));
  }

  private needsArchiveConfirmation(archived: ReadonlySet<string>): boolean {
    if (this.confirmedArchivedIds !== undefined) return false;
    const unloaded = (id: string) =>
      !this.rows.has(id) && !archived.has(id) && !this.knownArchiveStateIds.has(id);
    for (const [child, parent] of this.tree.parentEntries()) {
      if (unloaded(child) || unloaded(parent)) return true;
    }
    for (const [child, parent] of Object.entries(this.archiveForkParents())) {
      if (unloaded(child) || unloaded(parent)) return true;
    }
    return false;
  }

  /**
   * Confirm complete Host archive state before publishing archive descendant counts. Ordinary
   * catalog pages omit archived native rows, so an unloaded Codex descendant archived before
   * this process started would otherwise look live. The complete read runs only while the count
   * graph contains an unloaded member with unknown archive state; its result stays cached until
   * local mutations and archive notifications update it or a Host reset invalidates it.
   */
  private async confirmUnloadedArchiveMembers(
    archivedOverride?: ReadonlySet<string>,
  ): Promise<void> {
    if (this.confirmedArchivedIds !== undefined) return;
    const archived = archivedOverride ?? new Set(this.workspaces.localArchivedSessionIds());
    if (!this.needsArchiveConfirmation(archived)) return;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const generation = this.archiveStateGeneration;
      let pending = this.confirmingArchivedIds;
      if (pending === undefined) {
        pending = this.readConfirmedArchivedIds(generation).finally(() => {
          if (this.confirmingArchivedIds === pending) this.confirmingArchivedIds = undefined;
        });
        this.confirmingArchivedIds = pending;
      }
      await pending;
      if (this.confirmedArchivedIds !== undefined || this.archiveStateGeneration === generation)
        return;
    }
  }

  private async readConfirmedArchivedIds(generation: number): Promise<void> {
    try {
      const archivedIds = await this.tree.readArchivedIds();
      if (this.archiveStateGeneration !== generation) {
        this.archiveChangesDuringConfirmation.clear();
        return;
      }
      const confirmed = new Set(archivedIds);
      // Local mutations that landed during the read win over its older snapshot.
      for (const [id, archived] of this.archiveChangesDuringConfirmation) {
        if (archived) confirmed.add(id);
        else confirmed.delete(id);
      }
      this.archiveChangesDuringConfirmation.clear();
      this.confirmedArchivedIds = confirmed;
    } catch {
      // Best effort: a failed complete read keeps the previous archive-count behavior.
      this.archiveChangesDuringConfirmation.clear();
    }
  }

  /**
   * Merge a catalog snapshot into the confirmed archive cache. Notifications received while
   * the snapshot read was in flight supersede its archived/live evidence and are applied last.
   */
  private syncConfirmedArchivedIds(
    archived: Iterable<string>,
    live: Iterable<string>,
    archiveChanges: ReadonlyMap<string, boolean>,
    deletedIds: ReadonlySet<string>,
  ): void {
    const confirmed = this.confirmedArchivedIds;
    if (confirmed === undefined) return;
    for (const id of archived) {
      if (!archiveChanges.has(id) && !deletedIds.has(id)) confirmed.add(id);
    }
    for (const id of live) {
      if (!archiveChanges.has(id) && !deletedIds.has(id)) confirmed.delete(id);
    }
    for (const [id, isArchived] of archiveChanges) {
      if (isArchived) confirmed.add(id);
      else confirmed.delete(id);
    }
    for (const id of deletedIds) confirmed.delete(id);
  }

  private invalidateConfirmedArchivedIds(): void {
    this.archiveStateGeneration += 1;
    this.confirmedArchivedIds = undefined;
    this.knownArchiveStateIds.clear();
    this.archiveChangesDuringConfirmation.clear();
  }

  /** Whether an archive cascade must skip this descendant because it or its native subagents run. */
  private async archiveDescendantActive(memberId: string): Promise<boolean> {
    if (this.rows.get(memberId)?.status.type === "active") return true;
    const stack = [memberId];
    const seen = new Set<string>();
    const confirmedIdle = new Set<string>();
    while (stack.length > 0) {
      const parentId = stack.pop()!;
      if (seen.has(parentId)) continue;
      seen.add(parentId);
      if (
        parentId !== memberId &&
        !confirmedIdle.has(parentId) &&
        (await this.descendantActive(parentId))
      )
        return true;
      const raw = this.threads.view(parentId)?.log.projections.subagentCatalog;
      if (Array.isArray(raw)) {
        for (const entry of raw) {
          if (typeof entry !== "object" || entry === null) continue;
          const childId = (entry as { id?: unknown }).id;
          if (typeof childId !== "string") continue;
          if (this.rows.get(childId)?.status.type === "active") return true;
          stack.push(childId);
        }
        continue;
      }
      // An unloaded member has no subagentCatalog projection, so read its direct native
      // subagents from the Host before deciding the descendant is idle.
      for (const child of await this.listNativeSubagentChildren(parentId)) {
        if (child.active || this.rows.get(child.id)?.status.type === "active") return true;
        confirmedIdle.add(child.id);
        stack.push(child.id);
      }
    }
    return false;
  }

  /**
   * Confirm one descendant's own status. Catalog entries carry no status, so a subagent
   * without a cached row is read from the Host; a cached row is trusted without another read.
   */
  private async descendantActive(id: string): Promise<boolean> {
    const cached = this.rows.get(id);
    if (cached !== undefined) return cached.status.type === "active";
    try {
      const reply = await this.host.request<{ thread?: { status?: { type?: unknown } } }>(
        "thread/read",
        { threadId: id, includeTurns: false },
      );
      return reply?.thread?.status?.type === "active";
    } catch {
      // Best effort: an unreadable subagent keeps the existing idle behavior.
      return false;
    }
  }

  /**
   * Direct native subagent children of an unloaded member via Host `thread/list`.
   * A Host failure keeps the previous behavior (treat the member as having no known
   * active subagent) instead of failing the whole archive cascade.
   */
  private async listNativeSubagentChildren(
    parentId: string,
  ): Promise<Array<{ id: string; active: boolean }>> {
    const children: Array<{ id: string; active: boolean }> = [];
    const seenCursors = new Set<string>();
    const maxPages = 5;
    let cursor: string | undefined;
    try {
      for (let page = 0; page < maxPages; page += 1) {
        const reply = await this.host.request<{ data?: unknown; nextCursor?: unknown }>(
          "thread/list",
          {
            parentThreadId: parentId,
            sourceKinds: ["subAgentThreadSpawn"],
            archived: false,
            limit: 100,
            sortKey: "recency_at",
            sortDirection: "desc",
            modelProviders: [],
            ...(cursor === undefined ? {} : { cursor }),
          },
        );
        if (!Array.isArray(reply?.data)) break;
        for (const entry of reply.data) {
          if (typeof entry !== "object" || entry === null) continue;
          const id = (entry as { id?: unknown }).id;
          if (typeof id !== "string") continue;
          const status = (entry as { status?: unknown }).status;
          const type =
            typeof status === "object" && status !== null
              ? (status as { type?: unknown }).type
              : undefined;
          children.push({ id, active: type === "active" });
        }
        const next = reply.nextCursor;
        if (typeof next !== "string" || next.length === 0 || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
    } catch {
      // Best-effort fallback; see the method comment.
    }
    return children;
  }

  private id(id: string): string {
    return this.drafts.get(id)?.canonicalId ?? id;
  }
  private attachmentThreadError(id: string): RpcError | undefined {
    if (!this.threads.hasHarness(id))
      return new RpcError("session/not-found", "CH Thread not found.");
    if ((this.rows.get(id) ?? this.threads.view(id)?.thread)?.parentThreadId)
      return new RpcError("subagent/attachment-invalid", "Subagent file uploads are unavailable.");
    return undefined;
  }
  private runQueuedOperation<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queueOperations.get(threadId) ?? Promise.resolve();
    const current = previous.then(work, work);
    const tracked = current
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.queueOperations.get(threadId) === tracked) this.queueOperations.delete(threadId);
      });
    this.queueOperations.set(threadId, tracked);
    return current;
  }
  private async acknowledgeQueueMutation(threadId: string) {
    try {
      await this.view(threadId);
    } catch {
      // A failed projection read cannot undo an acknowledged queue mutation.
      this.realtime?.invalidate(threadId);
    }
    return { accepted: true };
  }
  async refreshProjects(): Promise<void> {
    await this.refreshing?.catch(() => undefined);
    await this.refresh();
  }
  /** Assign a conversation to a native project, confirmed by Codex before Web shows the move. */
  async assignNativeProject(sessionId: string, projectId: string): Promise<void> {
    const draft = this.drafts.get(sessionId);
    if (draft && !draft.canonicalId) {
      if (draft.creating)
        throw new RpcError(
          "session/busy",
          "This conversation is starting; move it once it starts.",
        );
      draft.projectId = projectId;
      this.workspaceRevision++;
      return;
    }
    const threadId = this.id(sessionId);
    const updated = await this.host.request<{ thread: ChThread }>("thread/metadata/update", {
      threadId,
      projectId,
    });
    if (updated.thread.projectId !== projectId)
      throw new RpcError(
        "workspace/assignment-unconfirmed",
        "Codex did not confirm the conversation's project.",
      );
    this.refreshingProjectAssignments?.set(threadId, projectId);
    const row = this.rows.get(threadId);
    if (row) row.projectId = projectId;
    this.catalogDirty = true;
    this.catalogMutationSeq += 1;
  }
  /** A `scope` reads an explicit page on until it reaches a Thread of that folder. */
  private async refresh(
    timing?: SessionListTiming,
    includeArchived = false,
    cursor?: string,
    workspace?: WorkspaceCatalog,
    requireSections = false,
    sectionSnapshot?: ClientThreadSections | null,
  ): Promise<CatalogRefresh | undefined> {
    if (this.closed) return;
    if (
      this.refreshing &&
      (cursor !== undefined ||
        !this.refreshingCatalog ||
        includeArchived !== this.refreshingArchives)
    ) {
      const stage = this.refreshingCatalog ? "catalog_wait" : "workspace_wait";
      const pending = this.refreshing.catch(() => undefined);
      await (timing ? timing.measure(stage, () => pending) : pending);
      return this.refresh(timing, includeArchived, cursor, workspace, requireSections);
    }
    const mode = this.refreshing ? "joined" : "started";
    if (!this.refreshing) {
      this.refreshingCatalog = cursor === undefined;
      this.refreshingArchives = includeArchived;
      this.refreshingTiming = new SessionListTiming();
      const archiveChanges = new Map<string, boolean>();
      this.refreshingArchiveChanges = archiveChanges;
      const deletedIds = new Set<string>();
      this.refreshingDeletedIds = deletedIds;
      this.refreshingProjectAssignments = new Map();
      const load = workspace
        ? this.listWorkspacePage(
            this.refreshingTiming,
            includeArchived,
            archiveChanges,
            deletedIds,
            cursor,
            workspace,
          )
        : this.listAll(
            this.refreshingTiming,
            includeArchived,
            archiveChanges,
            deletedIds,
            cursor,
            sectionSnapshot,
          );
      this.refreshing = load.finally(() => {
        this.refreshing = undefined;
        this.refreshingCatalog = false;
        this.refreshingArchives = false;
        this.refreshingArchiveChanges = undefined;
        this.refreshingDeletedIds = undefined;
        this.refreshingProjectAssignments = undefined;
        this.refreshingTiming = undefined;
      });
    }
    const pending = this.refreshing;
    const catalogTiming = this.refreshingTiming;
    try {
      const result = await (timing ? timing.measure("catalog_wait", () => pending) : pending);
      if (requireSections && result?.sectionFailure) throw result.sectionFailure.error;
      return result;
    } finally {
      if (timing && catalogTiming) timing.catalog = { mode, ...catalogTiming.snapshot() };
    }
  }
  /** An invalidation cannot join a catalog read that began before it. */
  private async refreshAfterCurrent(): Promise<void> {
    await this.refreshing?.catch(() => undefined);
    await this.refresh();
  }

  private lastSectionReadWarning: string | undefined;

  private warnThreadSectionFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (this.lastSectionReadWarning === message) return;
    this.lastSectionReadWarning = message;
    console.warn(`[session/list] thread sections unavailable: ${message}`);
  }

  private async readThreadSections() {
    const raw = await this.host.request<Record<string, unknown>>("codexhost/thread/sections/list", {
      [THREAD_SECTION_CAPABILITY]: true,
      requireComplete: true,
    });
    const snapshot = clientThreadSectionsSchema.parse(raw);
    if (snapshot.complete === false)
      throw new RpcError("host/sections-incomplete", "Complete Thread sections are unavailable.");
    this.lastSectionReadWarning = undefined;
    return snapshot;
  }

  private async refreshSectionMove(move?: { threadId: string; sectionId: string | null }) {
    // Publish after any catalog read already in flight, never over its older section snapshot.
    while (this.refreshing) await this.refreshing.catch(() => undefined);
    if (this.closed) return;
    const archiveRevision = this.archiveRevision;
    const read = this.readThreadSections();
    this.refreshing = read.then(
      () => undefined,
      () => undefined,
    );
    let snapshot: ClientThreadSections | null | undefined;
    try {
      snapshot = await read;
      if (this.closed) return;
      if (this.archiveRevision !== archiveRevision) snapshot = undefined;
      else if (this.applySectionMove(snapshot, move)) return;
    } catch (error) {
      const unsupported =
        error instanceof RpcError &&
        (error.code === "host/method-unavailable" ||
          ("hostCode" in error.details && error.details.hostCode === -32601));
      if (unsupported) snapshot = null;
      else {
        if (!this.closed) this.workspaces.invalidateThreadSectionCatalog();
        this.warnThreadSectionFailure(error);
        if (!move) throw error;
      }
    } finally {
      this.refreshing = undefined;
    }
    await this.refresh(undefined, false, undefined, undefined, !move, snapshot);
  }

  private applySectionMove(
    snapshot: ClientThreadSections,
    move?: { threadId: string; sectionId: string | null },
  ): boolean {
    const archived = new Set(this.workspaces.localArchivedSessionIds());
    const sections: Array<Omit<ThreadSectionView, "workspaceIds">> = [];
    const capability = snapshot[THREAD_SECTION_CAPABILITY];
    const referenced = this.workspaces.sectionMemberIds();
    let destination: string | null = null;
    for (const { id, name, appearance, threads } of snapshot.sections) {
      const threadIds: string[] = [];
      for (const thread of threads) {
        if (thread.archived === true) continue;
        if (
          typeof thread.id !== "string" ||
          archived.has(thread.id) ||
          !referenced.has(thread.id) ||
          !this.publishedCatalog?.has(thread.id) ||
          !this.threads.hasHarness(thread.id)
        )
          return false;
        threadIds.push(thread.id);
        if (thread.id === move?.threadId) destination = id;
      }
      sections.push(
        capability && appearance !== undefined
          ? { id, name, appearance, threadIds }
          : { id, name, threadIds },
      );
    }
    return (
      (!move || destination === move.sectionId) &&
      this.workspaces.applyThreadSectionMove(
        sections,
        capability,
        move?.threadId,
        snapshot.officialUnavailable,
      )
    );
  }

  /** Direct reads and scoped pages can change membership without a catalog event. */
  private setRow(id: string, row: ChThread): void {
    const previous = this.rows.get(id);
    if (
      !previous ||
      previous.cwd !== row.cwd ||
      previous.projectId !== row.projectId ||
      previous.workspaceKind !== row.workspaceKind
    )
      this.workspaceRevision++;
    this.rows.set(id, row);
  }

  private refreshPins(): Promise<string[]> {
    return this.pins.refresh().catch((error: unknown) => {
      this.workspaceRevision++;
      console.error("[session/list] native pins unavailable", error);
      return this.workspaces.localPinnedSessionIds();
    });
  }
  private async listWorkspacePage(
    timing: SessionListTiming,
    includeArchived: boolean,
    archiveChanges: ReadonlyMap<string, boolean>,
    deletedIds: ReadonlySet<string>,
    cursor: string | undefined,
    { workspaceId, scope }: WorkspaceCatalog,
  ): Promise<CatalogRefresh | undefined> {
    const [{ page }] = await Promise.all([
      readSessionPage(this.host, timing, includeArchived, cursor, async () => [], scope),
      timing.measure("thread_tree", () => this.tree.refresh()),
    ]);
    const target = this.workspaces.get(workspaceId);
    if (this.closed || !target) return;
    const candidates = page.threads.filter((row) =>
      "projectId" in scope
        ? row.projectId === scope.projectId ||
          scope.legacyThreadIds.includes(row.id) ||
          (row.cwd &&
            scope.rootPaths?.some(
              (root) => desktopProjectPathKey(root) === desktopProjectPathKey(row.cwd),
            ))
        : row.cwd &&
          insideProjectFolder(scope.cwd, row.cwd) &&
          !scope.excludeCwds.some((root) => insideProjectFolder(root, row.cwd)),
    );
    if (candidates.length === 0) return { ...page, workspaceItems: [] };
    const projects = await timing.measure("projects", () =>
      this.host.projects(candidates.map((row) => row.id)),
    );
    const projectFor = this.nativeProjectResolver(projects);
    const indexed = new Map(page.threads.map((row) => [row.id, row]));
    const ownership = catalogOwnership(page, indexed);
    const members = new Map<string, ChThread>();
    for (const row of candidates) {
      if (!ownership.has(row.id)) continue;
      const moved = this.refreshingProjectAssignments?.get(row.id);
      if (moved !== undefined) row.projectId = moved;
      if (target.projectId) {
        if (!projects.nativeProjects) continue;
        const projectId = projectFor(row);
        if (projectId !== target.projectId) continue;
      } else {
        if (
          !row.cwd ||
          (row.workspaceKind === "projectless" &&
            !row.projectId &&
            !projects.assignments[row.id]) ||
          projectGroupRoot(projects, row.id, row.cwd) !== target.path
        )
          continue;
      }
      members.set(row.id, row);
    }
    const rows = new Map(members);
    const archived = new Set<string>(page.archivedThreadIds);
    await this.tree.supplement(rows, async (id) => {
      const scanned = indexed.get(id);
      if (scanned && ownership.has(id)) return scanned;
      const { thread, harnessId } = await this.readThread(id);
      ownership.set(id, harnessId);
      if (thread.archived === true) archived.add(id);
      return thread;
    });
    if (this.closed || !this.workspaces.get(workspaceId)) return;
    for (const [id, row] of members) {
      if (deletedIds.has(id)) {
        members.delete(id);
        rows.delete(id);
        continue;
      }
      const moved = this.refreshingProjectAssignments?.get(id);
      if (target.projectId && moved !== undefined && moved !== target.projectId) {
        members.delete(id);
        continue;
      }
      const harnessId = ownership.get(id);
      if (!harnessId) continue;
      this.setRow(id, row);
      this.threads.setHarness(id, harnessId);
    }
    this.workspaces.addCatalogMembers(workspaceId, [...members.keys()]);
    const localArchives = new Set(this.workspaces.localArchivedSessionIds());
    const included = this.tree.withAncestors(members.keys());
    for (const [id, row] of rows) {
      if (!included.has(id) || deletedIds.has(id)) continue;
      // A supplemented ancestor may omit archive state on thread/read.
      const isArchived =
        archived.has(id) || (!indexed.has(id) && (row.archived ?? localArchives.has(id)));
      if (archiveChanges.get(id) ?? isArchived) localArchives.add(id);
      else localArchives.delete(id);
    }
    for (const id of deletedIds) localArchives.delete(id);
    this.workspaces.setReferenceArchives([...localArchives].sort());
    const descendantCounts = this.computeDescendantCounts(localArchives);
    await this.confirmUnloadedArchiveMembers(localArchives);
    const archiveCounts = this.computeArchiveDescendantCounts(localArchives);
    await this.publishArchiveCountUpdates(members.keys(), localArchives);
    const workspaceItems = await timing.measure("summaries", () =>
      Promise.all(
        [...rows.values()]
          .filter(
            (row) =>
              !deletedIds.has(row.id) &&
              included.has(row.id) &&
              (includeArchived || !localArchives.has(row.id)),
          )
          .map((row) => this.summary(row, ownership.get(row.id), descendantCounts, archiveCounts)),
      ),
    );
    return { ...page, workspaceItems };
  }

  private async listAll(
    timing: SessionListTiming,
    includeArchived: boolean,
    archiveChanges: ReadonlyMap<string, boolean>,
    deletedIds: ReadonlySet<string>,
    cursor?: string,
    sectionSnapshot?: ClientThreadSections | null,
  ): Promise<CatalogRefresh | undefined> {
    const startEpoch = this.hostEpoch;
    const startCatalogMutationSeq = this.catalogMutationSeq;
    const startWorkspaceRevision = this.workspaceRevision;
    const known = new Set(this.rows.keys());
    let sectionFailure: CatalogRefresh["sectionFailure"];
    let sectionsUnsupported = false;
    const [{ page: snapshot }, definitions, , sections] = await Promise.all([
      readSessionPage(this.host, timing, includeArchived, cursor, () => this.refreshPins()),
      timing.measure("project_definitions", () => this.host.projects([])),
      timing.measure("thread_tree", () => this.tree.refresh()),
      timing.measure("thread_sections", async () => {
        if (sectionSnapshot === null) {
          sectionsUnsupported = true;
          return undefined;
        }
        try {
          return sectionSnapshot ?? (await this.readThreadSections());
        } catch (error) {
          sectionsUnsupported =
            error instanceof RpcError &&
            (error.code === "host/method-unavailable" ||
              ("hostCode" in error.details && error.details.hostCode === -32601));
          if (!sectionsUnsupported) {
            sectionFailure = { error };
            this.warnThreadSectionFailure(error);
          }
          return undefined;
        }
      }),
    ]);
    if (this.closed) return;
    const found = new Map(snapshot.threads.map((row) => [row.id, row]));
    const headIds =
      cursor === undefined && !includeArchived ? this.tree.withAncestors(found.keys()) : null;
    const snapshotArchives = new Set<string>(snapshot.archivedThreadIds);
    const archivedIds = new Set(this.workspaces.localArchivedSessionIds());
    for (const id of snapshotArchives) archivedIds.add(id);
    for (const id of found.keys()) if (!snapshotArchives.has(id)) archivedIds.delete(id);
    const ownership = catalogOwnership(snapshot, found);
    const threadSectionsV1 = sections?.[THREAD_SECTION_CAPABILITY];
    const threadSections = sections?.sections.map(({ id, name, appearance, threads }) => {
      const threadIds: string[] = [];
      for (const thread of threads) {
        const threadId = thread.id;
        if (typeof threadId !== "string" || thread.archived === true) continue;
        if (found.has(threadId)) {
          if (!ownership.has(threadId)) continue;
        } else if (thread.modelProvider === "codexhost") {
          // Official continuation pages omit External rows; their head-page ownership still applies.
          const harnessId = cursor === undefined ? undefined : this.threads.harnessId(threadId);
          if (!harnessId || harnessId === "codex") continue;
        } else {
          const row = thread as unknown as ChThread;
          found.set(threadId, row);
          ownership.set(threadId, "codex");
        }
        if (thread.archived === false && !snapshotArchives.has(threadId))
          archivedIds.delete(threadId);
        threadIds.push(threadId);
      }
      return threadSectionsV1 && appearance !== undefined
        ? { id, name, threadIds, appearance }
        : { id, name, threadIds };
    });
    timing.count("ownershipIds", ownership.size);
    timing.count(
      "archivedRows",
      snapshot.threads.filter((row) => snapshotArchives.has(row.id)).length,
    );
    timing.count(
      "unarchivedRows",
      snapshot.threads.filter((row) => !snapshotArchives.has(row.id)).length,
    );
    const rows = new Map([...found].filter(([id]) => ownership.has(id) && !deletedIds.has(id)));
    for (const [id, row] of this.rows) {
      const harnessId = this.threads.harnessId(id);
      if (found.has(id) || !harnessId || deletedIds.has(id)) continue;
      // Omission from an official page is not deletion or archive evidence.
      // External metadata is complete on the head page, so missing rows may leave only when cursor is undefined.
      if (
        cursor === undefined &&
        harnessId !== "codex" &&
        known.has(id) &&
        !archiveChanges.has(id) &&
        (includeArchived || !archivedIds.has(id))
      )
        continue;
      rows.set(id, row);
      ownership.set(id, harnessId);
    }
    await this.tree.supplement(rows, async (id) => {
      const { thread, harnessId } = await this.readThread(id);
      ownership.set(id, harnessId);
      if (thread.archived === true) archivedIds.add(id);
      return thread;
    });
    const assignments = await timing.measure("projects", () =>
      this.host.projects([...rows.keys()]),
    );
    // Across an empty-catalog fallback, use definitions and assignments from the same read.
    const projectDefinitions =
      definitions.nativeProjectsEmpty || assignments.nativeProjectsEmpty
        ? assignments
        : definitions;
    const pinnedProjects = assignments.pinnedProjects ?? projectDefinitions.pinnedProjects;
    const projects = {
      ...assignments,
      projects: projectDefinitions.projects,
      ...(pinnedProjects !== undefined ? { pinnedProjects } : {}),
    };
    if (this.closed) return;
    for (const id of deletedIds) {
      rows.delete(id);
      ownership.delete(id);
      archivedIds.delete(id);
    }
    // A Host-confirmed move supersedes project metadata from this in-flight read.
    for (const [id, projectId] of this.refreshingProjectAssignments ?? []) {
      const row = rows.get(id);
      if (row) row.projectId = projectId;
    }
    this.syncConfirmedArchivedIds(
      snapshotArchives,
      [...found.keys()].filter((id) => !snapshotArchives.has(id)),
      archiveChanges,
      deletedIds,
    );
    const previousRows = this.rows;
    this.threads.replaceHarnesses(ownership);
    this.rows = rows;
    if (this.host.realtime && this.hostOnline && !this.closed) {
      this.syncBackgroundRunningInteractions();
    }
    timing.count("visibleRows", rows.size);
    await this.syncWorkspace(timing, projects);
    if (this.closed) return;
    const projectedSections =
      threadSections &&
      (!this.workspaces.usesNativeProjects ||
        projects.nativeProjects ||
        projects.nativeProjectsEmpty)
        ? threadSections
        : undefined;
    const before = this.publishedCatalog;
    const sectionIds = projectedSections
      ? new Set(projectedSections.flatMap(({ threadIds }) => threadIds))
      : this.workspaces.sectionMemberIds();
    if (!projectedSections)
      for (const id of sectionIds) if (!before?.has(id)) sectionIds.delete(id);
    await timing.measure("catalog_publish", () =>
      this.publishCatalogChanges(
        timing,
        previousRows,
        headIds,
        sectionIds,
        archivedIds,
        archiveChanges,
        deletedIds,
      ),
    );
    if (this.closed) return;
    // Project members resolve to Workspaces, which exist once their roots are synced.
    if (projectedSections) {
      const archived = new Set(this.workspaces.localArchivedSessionIds());
      this.workspaces.setReferenceThreadSections(
        projectedSections.map((section) => ({
          ...section,
          threadIds: section.threadIds.filter(
            (id) => !archived.has(id) && !deletedIds.has(id) && this.publishedCatalog?.has(id),
          ),
        })),
        projectDefinitions.projects,
        projectDefinitions.sectionProjects,
        threadSectionsV1,
        sections?.officialUnavailable,
      );
    } else if (sectionsUnsupported || (threadSections && !threadSectionsV1)) {
      this.workspaces.setReferenceThreadSections(undefined);
    } else {
      this.workspaces.invalidateThreadSectionCatalog();
    }
    const pageIds = new Set(snapshot.threads.map(({ id }) => id));
    for (const id of sectionIds) {
      const row = rows.get(id);
      if (
        row &&
        this.publishedCatalog?.has(id) &&
        (cursor === undefined || !before?.has(id)) &&
        !pageIds.has(id)
      )
        snapshot.threads.push(row);
    }
    if (cursor === undefined && includeArchived) {
      this.fullArchivedScanned = false;
      this.pendingArchivedScanCursors.clear();
    }
    if (cursor === undefined && !includeArchived) {
      this.headCatalog = {
        epoch: this.hostEpoch,
        headIds: new Set(snapshot.threads.map((row) => row.id)),
        nextCursor: nextCatalogCursor(snapshot, false),
      };
      if (this.hostEpoch === startEpoch && this.catalogMutationSeq === startCatalogMutationSeq) {
        this.catalogDirty = false;
      }
    }
    if (includeArchived) {
      const nextArchivedCursor = nextCatalogCursor(snapshot, true);
      const cleanScan =
        !this.catalogDirty &&
        this.hostEpoch === startEpoch &&
        this.catalogMutationSeq === startCatalogMutationSeq;
      if (cursor === undefined) {
        if (nextArchivedCursor === null && cleanScan) {
          this.fullArchivedScanned = true;
        } else if (nextArchivedCursor !== null) {
          this.pendingArchivedScanCursors.add(nextArchivedCursor);
        }
      } else if (this.pendingArchivedScanCursors.delete(cursor)) {
        if (nextArchivedCursor === null && cleanScan) {
          this.fullArchivedScanned = true;
        } else if (nextArchivedCursor !== null) {
          this.pendingArchivedScanCursors.add(nextArchivedCursor);
        }
      }
    }
    this.catalogReadAt = Date.now();
    this.workspaceSync = {
      catalog: startCatalogMutationSeq,
      rows: startWorkspaceRevision,
      at: this.catalogReadAt,
    };
    return { ...snapshot, sectionFailure };
  }
  private async syncWorkspace(
    timing = new SessionListTiming(),
    snapshot?: ChProjectSnapshot,
  ): Promise<void> {
    const projects =
      snapshot ??
      (await timing.measure("projects", () => this.host.projects([...this.rows.keys()])));
    timing.count("projects", projects.projects.length);
    if (this.closed) return;
    timing.measureSync("workspace_sync", () => {
      const groups = new Map<string, string | undefined>();
      if (projects.nativeProjects) {
        const roots = nativeProjectRootOwners(projects.projects);
        const projectFor = this.nativeProjectResolver(projects, roots);
        for (const row of this.rows.values()) groups.set(row.id, projectFor(row));
        for (const draft of this.drafts.values())
          if (!draft.canonicalId) groups.set(draft.id, draft.projectId);
        this.workspaces.syncNativeProjects(projects.projects, groups, projects.assignments, roots);
        this.workspaces.setReferencePinnedProjects(projects.projects, projects.pinnedProjects);
        return;
      }
      if (this.workspaces.usesNativeProjects) {
        // A confirmed empty catalog retires the old rows while keeping native mode active.
        if (projects.nativeProjectsEmpty) {
          this.workspaces.syncNativeProjects([], groups, {}, new Map());
          this.workspaces.setReferencePinnedProjects();
        }
        return;
      }
      const references: Array<{ sessionId: string; cwd: string; title?: string }> = [];
      const rootTitles = projectRootTitles(projects.projects);
      const knownProjectRoots = new Set<string>();
      for (const project of projects.projects) {
        for (const rootPath of project.rootPaths) knownProjectRoots.add(rootPath);
      }
      const projectless = new Set(projects.projectless.filter((id) => !projects.assignments[id]));
      for (const row of this.rows.values()) {
        if (row.workspaceKind === "projectless" && !row.projectId && !projects.assignments[row.id])
          projectless.add(row.id);
        const root =
          row.cwd && !projectless.has(row.id)
            ? projectGroupRoot(projects, row.id, row.cwd)
            : undefined;
        groups.set(row.id, root);
        if (root) {
          // Only the project's first root keeps the native project name; other
          // roots fall back to their folder name so titles never duplicate.
          // Conflicting titles fall back to the full path, matching Workspaces.
          const title = knownProjectRoots.has(root) ? rootTitles.get(resolve(root)) : undefined;
          references.push({
            sessionId: row.id,
            cwd: root,
            ...(title !== undefined ? { title } : {}),
          });
        }
      }
      for (const draft of this.drafts.values()) {
        if (draft.canonicalId) continue;
        groups.set(draft.id, draft.cwd);
        if (!draft.cwd) projectless.add(draft.id);
      }
      timing.count("workspaceReferences", references.length);
      this.workspaces.syncReferencedSessions(references, groups, projectless, projects.projects);
      this.workspaces.setReferencePinnedProjects(projects.projects, projects.pinnedProjects);
    });
  }
  private nativeProjectResolver(
    projects: ChProjectSnapshot,
    roots = nativeProjectRootOwners(projects.projects),
  ): (row: ChThread) => string | undefined {
    const known = new Set(projects.projects.map((project) => project.id));
    const projectless = new Set(projects.projectless);
    return (row) => {
      const explicit = [row.projectId, projects.assignments[row.id]].find(
        (id): id is string => typeof id === "string" && known.has(id),
      );
      if (explicit || !row.cwd || row.workspaceKind === "projectless" || projectless.has(row.id))
        return explicit;
      return roots.get(desktopProjectPathKey(row.cwd))?.projectId;
    };
  }
  private archiveForkParent(
    row: ChThread,
    harnessId = this.threads.harnessId(row.id),
  ): string | null {
    return harnessId === "codex" &&
      !row.parentThreadId &&
      typeof row.forkedFromId === "string" &&
      !this.workspaces.isPinnedSession(row.id)
      ? row.forkedFromId
      : null;
  }
  /** Discovered local Codex Fork edges merged into the complete tree cascade. */
  private archiveForkParents(): Record<string, string> {
    const parents: Record<string, string> = {};
    for (const row of this.rows.values()) {
      const parent = this.archiveForkParent(row);
      if (parent && parent !== row.id) parents[row.id] = parent;
    }
    return parents;
  }
  /** Only fields used by the list summary; projections have their own
   * streams. Re-emitting every row makes each browser rebuild its entire
   * catalog thousands of times and starves interactive history frames.
   */
  private catalogKey(
    row: ChThread,
    descendantCounts?: ReadonlyMap<string, number>,
    archiveCounts?: ReadonlyMap<string, number>,
  ): string {
    return JSON.stringify([
      threadListTitle(row),
      this.tree.continuation(row.id),
      row.cwd,
      threadRecencyMs(row),
      row.status.type,
      activeFlagsOf(row.status),
      row.parentThreadId ?? null,
      this.tree.parent(row.id),
      descendantCounts?.get(row.id) ?? 0,
      archiveCounts?.get(row.id) ?? 0,
      this.archiveForkParent(row),
      row.canAcceptDirectInput !== false,
      row.codexhostImportSource ?? null,
      this.threads.harnessId(row.id),
      this.roleSnapshotOf(row),
    ]);
  }
  private roleSnapshotOf(row: ChThread): ThreadRoleSnapshot | null {
    const parsed = threadRoleSnapshotSchema.safeParse(row.roleSnapshot);
    return parsed.success ? parsed.data : (this.roleSnapshots.get(row.id) ?? null);
  }
  private catalogProjections(
    row: ChThread,
    descendantCounts?: ReadonlyMap<string, number>,
    archiveCounts?: ReadonlyMap<string, number>,
  ) {
    return {
      title: threadListTitle(row),
      codexhostHandoffTarget: this.tree.continuation(row.id),
      threadTreeParent: this.tree.parent(row.id),
      threadTreeDescendantCount:
        (descendantCounts ?? this.computeDescendantCounts()).get(row.id) ?? 0,
      threadTreeArchiveDescendantCount:
        (archiveCounts ?? this.computeArchiveDescendantCounts()).get(row.id) ?? 0,
      archiveForkParent: this.archiveForkParent(row),
      codexhostImportSource: row.codexhostImportSource ?? null,
      roleSnapshot: this.roleSnapshotOf(row),
      activeFlags: activeFlagsOf(row.status),
    };
  }
  private publishDroppedCatalog(
    row: ChThread,
    descendantCounts?: ReadonlyMap<string, number>,
    archiveCounts?: ReadonlyMap<string, number>,
  ): number | undefined {
    const seq = this.threads.reserveDroppedProjectionSeq(row.id);
    if (seq === undefined) return;
    for (const [key, value] of Object.entries(
      this.catalogProjections(row, descendantCounts, archiveCounts),
    ))
      for (const sink of this.controls)
        sink.push({ type: "projection", sessionId: row.id, key, value, seq });
    return seq;
  }

  /**
   * Refresh catalog projections for rows whose archive reachability changed,
   * walking delegation and discovered Fork parents so already-sent Fork-parent
   * counts (including a cached 0) advance when a new row is discovered.
   */
  private async publishArchiveCountUpdates(
    seedIds: Iterable<string>,
    archivedOverride?: ReadonlySet<string>,
  ): Promise<void> {
    await this.confirmUnloadedArchiveMembers(archivedOverride);
    const counts = this.computeDescendantCounts(archivedOverride);
    const archiveCounts = this.computeArchiveDescendantCounts(archivedOverride);
    const forkParents = this.archiveForkParents();
    const seeds = new Set(seedIds);
    const stack = [...seeds];
    const visited = new Set<string>();
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const delegationParent = this.tree.parent(id);
      const forkParent = forkParents[id];
      const parent =
        delegationParent && delegationParent !== id
          ? delegationParent
          : forkParent && forkParent !== id
            ? forkParent
            : null;
      if (parent !== null && !visited.has(parent)) stack.push(parent);
      const row = this.rows.get(id);
      if (!row) continue;
      const published = this.publishedCatalog?.get(id);
      const key = this.catalogKey(row, counts, archiveCounts);
      if (published === key) continue;
      this.threads
        .view(id)
        ?.log.setProjection("threadTreeArchiveDescendantCount", archiveCounts.get(id) ?? 0);
      if (this.controls.size > 0) this.publishDroppedCatalog(row, counts, archiveCounts);
      // Only refresh already-published parents/ancestors; newly discovered seed rows stay local.
      if (published !== undefined && !seeds.has(id) && !this.closed && row.archived !== true)
        this.events.emit(
          "api-session/added",
          await this.summary(row, undefined, counts, archiveCounts),
        );
      if (published !== undefined && !seeds.has(id)) this.publishedCatalog?.set(id, key);
    }
  }
  private async publishCatalogChanges(
    timing: SessionListTiming,
    previousRows: ReadonlyMap<string, ChThread>,
    headIds: ReadonlySet<string> | null,
    sectionIds: ReadonlySet<string>,
    archivedIds: Set<string>,
    archiveChanges: ReadonlyMap<string, boolean>,
    deletedIds: ReadonlySet<string>,
  ): Promise<void> {
    const before = this.publishedCatalog;
    const next = new Map<string, string>();
    const changed: ChThread[] = [];
    await this.confirmUnloadedArchiveMembers(archivedIds);
    const descendantCounts = this.computeDescendantCounts(archivedIds, sectionIds);
    const archiveCounts = this.computeArchiveDescendantCounts(archivedIds);
    for (const row of this.rows.values()) {
      const priorKey = before?.get(row.id);
      const sectionMember = sectionIds.has(row.id);
      if (!sectionMember) {
        if (headIds === null) {
          if (priorKey === undefined) continue;
        } else if (!headIds.has(row.id)) {
          continue;
        }
      }
      const key = this.catalogKey(row, descendantCounts, archiveCounts);
      next.set(row.id, key);
      // The first head is delivered by session/list; section frames have no summaries.
      if (priorKey !== key && (before || sectionMember)) changed.push(row);
    }
    const publishedSummaries = await Promise.all(
      changed.map((row) => this.summary(row, undefined, descendantCounts, archiveCounts)),
    );
    if (this.closed) return;
    // Notifications received during catalog, ancestor, or summary reads supersede their archive state.
    for (const [id, archived] of archiveChanges) {
      if (archived) archivedIds.add(id);
      else archivedIds.delete(id);
    }
    for (const id of deletedIds) {
      archivedIds.delete(id);
      next.delete(id);
    }
    for (const id of archivedIds) next.delete(id);
    timing.measureSync("archive_sync", () =>
      this.workspaces.setReferenceArchives([...archivedIds].sort()),
    );
    this.publishedCatalog = next;
    // Previously opened Threads retain sequenced browser projections even after
    // unfollow. Cached catalog hints cannot replace them. Push the authoritative
    // metadata through the existing control stream without rereading any history.
    const lateChanges = archiveChanges.size > 0 || deletedIds.size > 0;
    const finalCounts = lateChanges
      ? this.computeDescendantCounts(archivedIds, sectionIds)
      : descendantCounts;
    const finalArchiveCounts = lateChanges
      ? this.computeArchiveDescendantCounts(archivedIds)
      : archiveCounts;
    if (lateChanges) {
      // Late notifications change descendant and archive counts for rows that stay visible.
      // Rebuild their stored keys and summaries from the final counts so the emitted
      // catalog agrees with the reconciliation instead of the superseded snapshot.
      const summaryIndex = new Map(
        publishedSummaries.map((summary, index) => [summary.sessionId, index]),
      );
      const pending: Array<{ row: ChThread; index: number | undefined }> = [];
      for (const [id, key] of next) {
        const row = this.rows.get(id);
        if (!row) continue;
        const finalKey = this.catalogKey(row, finalCounts, finalArchiveCounts);
        if (finalKey === key) continue;
        next.set(id, finalKey);
        pending.push({ row, index: summaryIndex.get(id) });
      }
      if (pending.length > 0) {
        const rebuilt = await Promise.all(
          pending.map(({ row }) => this.summary(row, undefined, finalCounts, finalArchiveCounts)),
        );
        if (this.closed) return;
        for (const [position, { row, index }] of pending.entries()) {
          const summary = rebuilt[position]!;
          if (index === undefined) {
            summaryIndex.set(row.id, publishedSummaries.length);
            publishedSummaries.push(summary);
          } else {
            publishedSummaries[index] = summary;
          }
        }
      }
    }
    for (const [id, row] of this.rows) {
      const log = this.threads.view(id)?.log;
      if (!log) continue;
      for (const [key, value] of Object.entries(
        this.catalogProjections(row, finalCounts, finalArchiveCounts),
      ))
        log.setProjection(key, value);
    }
    // A Thread whose view was dropped has no journal to publish through, yet browsers
    // keep its sequenced values. Advance the reserved sequence below its next view.
    if (this.controls.size > 0) {
      for (const { sessionId } of publishedSummaries) {
        if (!next.has(sessionId)) continue;
        const row = this.rows.get(sessionId);
        if (row) this.publishDroppedCatalog(row, finalCounts, finalArchiveCounts);
      }
    }
    const emittedAddedIds = new Set<string>();
    for (const row of publishedSummaries) {
      if (!next.has(row.sessionId)) continue;
      emittedAddedIds.add(row.sessionId);
      const previousRow = previousRows.get(row.sessionId);
      const previousRunning =
        this.publishedRunning.get(row.sessionId) ??
        (previousRow ? previousRow.status.type === "active" : undefined);
      this.publishedRunning.set(row.sessionId, row.running);
      this.events.emit("api-session/added", row);
      if (previousRunning !== undefined && previousRunning !== row.running) {
        this.events.emit("api-session/status", row.sessionId, row.running);
      }
    }
    for (const [id, row] of this.rows) {
      if (emittedAddedIds.has(id) || deletedIds.has(id) || archivedIds.has(id)) continue;
      const running = row.status.type === "active";
      const previousRunning =
        this.publishedRunning.get(id) ??
        (previousRows.has(id) ? previousRows.get(id)!.status.type === "active" : undefined);
      if (previousRunning !== undefined && previousRunning !== running) {
        this.publishedRunning.set(id, running);
        this.events.emit("api-session/status", id, running);
      }
    }
    // Cached history can slide out of a head page without being deleted.
    if (before)
      for (const id of before.keys())
        if (!this.rows.has(id)) {
          this.handoffs.delete(id);
          this.roleSnapshots.delete(id);
          this.ownerConfigurations.delete(id);
          this.events.emit("api-session/removed", id);
        }
  }
  private async readOwnership(id: string) {
    const resolved = this.id(id);
    if (resolved.startsWith("draft-"))
      throw new RpcError("session/not-found", "Draft Session is no longer available.");
    const reply = await this.host.request<{ threads: unknown[] }>(
      "codexhost/thread/ownership/list",
      { threadIds: [resolved] },
    );
    const ownership = threadOwnershipSchema.parse(reply.threads[0]);
    if (ownership.threadId !== resolved)
      throw new RpcError("session/ownership-unconfirmed", "CH did not confirm Thread ownership.");
    return {
      owner: ownership.owner,
      harnessId: ownership.owner === "codex" ? "codex" : ownership.harnessId,
    };
  }
  private async owner(id: string) {
    const resolved = this.id(id);
    if (resolved.startsWith("draft-"))
      throw new RpcError("session/not-found", "Draft Session is no longer available.");
    const inspection = threadInspectionSchema.parse(
      await this.host.request("codexhost/thread/inspect", { threadId: resolved }),
    );
    this.handoffs.set(resolved, inspection.handoff ?? null);
    if (
      inspection.effectiveModel !== undefined ||
      inspection.effectiveThinkingOptionId !== undefined ||
      inspection.effectivePermissionModeId !== undefined
    ) {
      this.ownerConfigurations.set(resolved, {
        effectiveModel: inspection.effectiveModel,
        effectiveThinkingOptionId: inspection.effectiveThinkingOptionId,
        effectivePermissionModeId: inspection.effectivePermissionModeId,
      });
    }
    if (inspection.roleSnapshot) {
      this.roleSnapshots.set(resolved, inspection.roleSnapshot);
      const view = this.threads.view(resolved);
      if (view && !threadRoleSnapshotSchema.safeParse(view.thread.roleSnapshot).success)
        view.log.setProjection("roleSnapshot", inspection.roleSnapshot);
    }
    return {
      ...inspection,
      harnessId: inspection.owner === "codex" ? "codex" : inspection.harnessId,
    };
  }
  private view(
    id: string,
    reuseIdle = false,
    options?: {
      swr?: boolean;
      expectedView?: ChThreadHistory;
      trigger?: ChRealtimeThreadTrigger | undefined;
      deferUsage?: boolean;
    },
  ): Promise<ChThreadHistory> {
    id = this.id(id);
    const swr = options?.swr === true;
    const expectedView = options?.expectedView;
    const state = this.threads.get(id);
    const existing = state?.reading;
    if (existing) {
      if (reuseIdle) return existing;
      if (swr) {
        if (state?.swrReading && (!expectedView || state.view === expectedView)) return existing;
        return existing.then(() => {
          if (this.closed) return expectedView ?? this.threads.view(id)!;
          const current = this.threads.view(id);
          if (expectedView && (current !== expectedView || !expectedView.log.hasFollowers)) {
            return expectedView;
          }
          return this.view(id, false, options);
        });
      }
      return existing.then(() => this.view(id, false, options));
    }
    const cached = state?.view;
    const row = this.rows.get(id);
    if (
      reuseIdle &&
      !this.realtime &&
      cached &&
      row &&
      row.status.type !== "active" &&
      cached.thread.status.type !== "active" &&
      row.updatedAt === cached.thread.updatedAt &&
      Date.now() - (state?.historyReadAt ?? 0) < 30_000
    )
      return Promise.resolve(cached);
    const reading = this.readView(id, !reuseIdle, swr, options)
      .catch((error: unknown) => {
        if (
          !this.closed &&
          error instanceof Error &&
          "code" in error &&
          (error.code === "host/resync" || error.code === -32094)
        ) {
          this.finishReading(id, reading);
          const resynced = this.threads.get(id);
          if (resynced) delete resynced.nativeFirstHistory;
          if (swr && expectedView && !expectedView.log.hasFollowers) return expectedView;
          return this.view(id, reuseIdle, options);
        }
        if (isInitialHistoryUnavailable(error)) this.endInitialHistoryFollow(id, error);
        throw error;
      })
      .finally(() => this.finishReading(id, reading));
    const tracked = this.threads.ensure(id);
    tracked.reading = reading;
    if (swr) tracked.swrReading = true;
    else delete tracked.swrReading;
    return reading;
  }
  private finishReading(id: string, reading: Promise<ChThreadHistory>): void {
    const state = this.threads.get(id);
    if (state?.reading !== reading) return;
    delete state.reading;
    delete state.swrReading;
    this.threads.prune(id);
  }
  private async readView(
    id: string,
    force: boolean,
    swr = false,
    options?: {
      trigger?: ChRealtimeThreadTrigger | undefined;
      deferUsage?: boolean;
    },
  ): Promise<ChThreadHistory> {
    const configurationRevision = this.threads.get(id)?.configurationRevision ?? 0;
    let row = this.rows.get(id) ?? this.threads.view(id)?.thread;
    let harnessId = this.threads.harnessId(id);
    if (!row || !harnessId) {
      const owner = await this.readOwnership(id);
      harnessId = owner.harnessId;
      if (!harnessId)
        throw new RpcError("session/ownership-unconfirmed", "CH did not confirm Thread ownership.");
      row ??= (
        await this.host.request<{ thread: ChThread }>("thread/read", {
          threadId: id,
          includeTurns: false,
        })
      ).thread;
      if (row.id !== id || (owner.owner === "external" && row.modelProvider !== "codexhost"))
        throw new RpcError("session/ownership-unconfirmed", "CH did not confirm Thread identity.");
      this.threads.setHarness(id, harnessId);
    }
    if (harnessId === "codex") await this.realtime?.waitForFollow(id);
    let view = this.threads.view(id);
    if (!view) {
      const prewarmedCompletedTurns = new Set<string>();
      const prewarmedKeys = new Set<string>();
      const prewarmNewImages = (turns: readonly ChTurn[]): Promise<void> => {
        if (!this.attachments) return Promise.resolve();
        const deltaTurns: ChTurn[] = [];
        for (const turn of turns) {
          const isFinished = turn.status !== "inProgress" && turn.status !== "running";
          if (isFinished && prewarmedCompletedTurns.has(turn.id)) continue;
          const newItems: ChTurn["items"] = [];
          for (const item of turn.items) {
            if (item.type === "userMessage" && Array.isArray(item.content)) {
              let hasUnseen = false;
              for (const part of nativeUserInput(item.content)) {
                if (part.type !== "nativeImage") continue;
                const path = imagePath(part.source);
                if (!path) continue;
                const key = `user:${path}`;
                if (!prewarmedKeys.has(key)) {
                  prewarmedKeys.add(key);
                  hasUnseen = true;
                }
              }
              if (hasUnseen) newItems.push(item);
            } else if (item.type === "imageView" && typeof item.path === "string") {
              const path = localImagePath(item.path);
              if (!path) continue;
              const key = `view:${turn.id}:${item.id}:${path}`;
              if (!prewarmedKeys.has(key)) {
                prewarmedKeys.add(key);
                newItems.push(item);
              }
            }
          }
          if (isFinished) prewarmedCompletedTurns.add(turn.id);
          if (newItems.length > 0) deltaTurns.push({ ...turn, items: newItems });
        }
        if (deltaTurns.length === 0) return Promise.resolve();
        return this.attachments.prewarm(id, deltaTurns);
      };
      const history: ChThreadHistory = new ChThreadHistory(
        this.host,
        row,
        harnessId,
        (sessionId, key, value, seq) => {
          if (WEB_FOLLOW_PROJECTION_KEYS.has(key)) {
            history.log.pushProjection(key, value, seq);
          } else {
            for (const sink of this.controls)
              sink.push({ type: "projection", sessionId, key, value, seq });
          }
        },
        this.threads.originFor(id),
        this.attachments
          ? (content) => this.attachments?.project(id, content) ?? content
          : undefined,
        this.attachments
          ? (path, projectionKey) => this.attachments?.projectImageView(id, path, projectionKey)
          : undefined,
        {
          firstHistory: () => this.threads.get(id)?.nativeFirstHistory,
          canEditQueueItem: (input, projected, allowsAttachments) =>
            canEditQueuedInput(input, projected, allowsAttachments, {
              ...(this.images ? { images: this.images } : {}),
              ...(this.files ? { files: this.files } : {}),
            }),
          ...(this.attachments
            ? {
                prewarmImages: prewarmNewImages,
              }
            : {}),
        },
      );
      view = history;
      view.log.setProjection("threadReference", { hostId: "local" });
      view.log.setProjection("threadTreeParent", this.tree.parent(id));
      view.log.setProjection("codexhostHandoffTarget", this.tree.continuation(id));
      await this.confirmUnloadedArchiveMembers();
      view.log.setProjection(
        "threadTreeDescendantCount",
        this.computeDescendantCounts().get(id) ?? 0,
      );
      view.log.setProjection(
        "threadTreeArchiveDescendantCount",
        this.computeArchiveDescendantCounts().get(id) ?? 0,
      );
      if (this.images) {
        view.log.setProjection("attachmentInput", this.files ? WEB_FILE_INPUT : WEB_IMAGE_INPUT);
        view.log.setProjection("imageLimits", WEB_IMAGE_LIMITS);
      }
      this.threads.ensure(id).view = view;
    }
    const wasLoaded = view.isLoaded;
    const previousStatus = wasLoaded ? view.thread.status.type : undefined;
    const previousLastSeq = wasLoaded ? view.log.lastSeq : undefined;
    const previousConfig = wasLoaded
      ? JSON.stringify(view.ownerSnapshot?.configuration ?? null)
      : undefined;
    const MAX_UNLOADED_REFRESH_RETRIES = 4;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await view.refresh(force || attempt > 0);
      } catch (error) {
        if (
          error instanceof RpcError &&
          (error.code === "host/history-changed" || error.code === "host/items-replaced")
        ) {
          console.warn(
            `[ch] rebuilding history follow: thread=${id} harness=${harnessId} reason=${String(error.code)}`,
          );
          // Browsers retain per-key projection watermarks across Thread reopening.
          // Rebuilt history must not make fresh queue/control values look stale.
          this.threads.discardView(id, view);
          view.log.reconnectFollowers();
          return this.readView(id, true, false, options);
        }
        throw error;
      }
      if (this.threads.view(id) !== view)
        throw new RpcError("host/resync", "Host snapshot was superseded by a new generation");
      if (view.isLoaded) {
        // The hinted read validated this page; a non-empty one ends the first-turn scope.
        const state = this.threads.get(id);
        if (state && view.thread.turns.length > 0) delete state.nativeFirstHistory;
        break;
      }
      if (this.closed || attempt >= MAX_UNLOADED_REFRESH_RETRIES) {
        throw new RpcError(
          "host/disconnected",
          "Host snapshot was invalidated repeatedly before history loaded",
        );
      }
    }
    view.log.setProjection(
      "archiveForkParent",
      this.archiveForkParent(this.rows.get(id) ?? view.thread),
    );
    view.log.setProjection(
      "nativeDiscovery",
      !view.thread.parentThreadId && view.thread.canAcceptDirectInput !== false,
    );
    const lastTurn = view.thread.turns.at(-1);
    view.log.setProjection(
      "codexhostResumableTurnId",
      !view.thread.parentThreadId &&
        view.thread.canAcceptDirectInput !== false &&
        !view.thread.archived &&
        !view.ownerSnapshot?.activeTurnId &&
        view.thread.status.type === "idle" &&
        lastTurn?.status === "interrupted"
        ? lastTurn.id
        : null,
    );
    view.log.setProjection("roleSnapshot", this.roleSnapshotOf(view.thread));
    if (view.ownerSnapshot) {
      this.handoffs.set(id, view.ownerSnapshot.handoff ?? null);
      view.log.setProjection(WEB_HANDOFF_PROJECTION, view.ownerSnapshot.handoff ?? null);
    } else if (this.handoffs.has(id)) {
      view.log.setProjection(WEB_HANDOFF_PROJECTION, this.handoffs.get(id) ?? null);
    }
    if ((this.threads.get(id)?.configurationRevision ?? 0) === configurationRevision) {
      const mode = view.ownerSnapshot?.configuration.codexCollaborationMode;
      this.projectCodexPlanMode(
        view,
        harnessId === "codex" &&
          !view.thread.parentThreadId &&
          view.thread.canAcceptDirectInput !== false &&
          mode !== undefined
          ? mode === "plan"
          : null,
      );
      const snapshotConfig = view.ownerSnapshot?.configuration;
      const hasConfirmedSnapshotConfig =
        snapshotConfig !== undefined &&
        (snapshotConfig.effectiveModel !== undefined ||
          snapshotConfig.effectiveThinkingOptionId !== undefined ||
          snapshotConfig.effectivePermissionModeId !== undefined);
      const ownerConfig = hasConfirmedSnapshotConfig
        ? snapshotConfig
        : this.ownerConfigurations.get(id);
      if (ownerConfig) {
        if (hasConfirmedSnapshotConfig) {
          this.ownerConfigurations.set(id, {
            effectiveModel: ownerConfig.effectiveModel,
            effectiveThinkingOptionId: ownerConfig.effectiveThinkingOptionId,
            effectivePermissionModeId: ownerConfig.effectivePermissionModeId,
          });
        }
        this.projectOwnerConfiguration(view, harnessId, ownerConfig);
      }
    }
    if (view.ownerSnapshot && this.hostOnline && !this.closed) {
      this.syncedRunningInteractions.add(id);
      this.interactions?.update(view.ownerSnapshot);
    }
    if (this.realtime)
      view.log.setProjection("nativeConnection", {
        state: this.hostOnline ? "connected" : "reconnecting",
      });
    // Background SWR reconciliation must not extend idle eviction after all followers left.
    if (!swr || view.log.hasFollowers) {
      this.threads.ensure(id).historyReadAt = Date.now();
    }
    const name = await this.catalog.name(harnessId);
    if (this.threads.view(id) !== view)
      throw new RpcError("host/resync", "Host snapshot was superseded by a new generation");
    view.log.setProjection("harnessIdentity", { id: harnessId, name });
    const trigger = options?.trigger;
    const fromRealtime = trigger !== undefined;
    const statusChanged = !wasLoaded || previousStatus !== view.thread.status.type;
    const turnCompleted = trigger?.turnCompleted === true || view.lastUpdateFinishedInProgressTurn;
    const configChanged =
      !wasLoaded ||
      trigger?.configChanged === true ||
      trigger?.reset === true ||
      previousConfig !== JSON.stringify(view.ownerSnapshot?.configuration ?? null);
    const goalNeedsRefresh =
      !wasLoaded ||
      !fromRealtime ||
      statusChanged ||
      turnCompleted ||
      trigger.goalChanged ||
      trigger.statusChanged ||
      trigger.reset;
    if (this.currentGoalView(view)) {
      if (goalNeedsRefresh) void this.nativeGoals.refresh(view, () => this.currentGoalView(view));
    } else {
      view.log.setProjection("codexGoal", null);
    }
    const controlsNeedRefresh =
      !fromRealtime ||
      this.controlsLoadedGeneration.get(view) !== this.controlsGeneration ||
      configChanged ||
      statusChanged ||
      turnCompleted ||
      trigger.turnStarted ||
      trigger.statusChanged ||
      trigger.reset;
    if (controlsNeedRefresh) {
      this.controlsLoadedGeneration.set(view, this.controlsGeneration);
      this.loadControls(
        view,
        harnessId,
        configChanged || trigger?.reset === true,
        configurationRevision,
      );
    }
    this.cancelStatusRead(id);
    const historyAdvanced =
      wasLoaded && previousLastSeq !== undefined && view.log.lastSeq > previousLastSeq;
    if (turnCompleted || (wasLoaded && (statusChanged || historyAdvanced))) {
      this.loadUsage(view, true);
    } else if (!wasLoaded && !options?.deferUsage) {
      this.loadUsage(view, false);
    }
    // History and running state must converge even when a live status notification
    // was missed. Broadcast only when the running status actually flips.
    const running = view.thread.status.type === "active";
    if (!this.closed && this.publishedRunning.get(id) !== running) {
      this.publishedRunning.set(id, running);
      this.events.emit("api-session/status", id, running);
    }
    this.syncMessageSearch(view);
    return view;
  }
  private loadUsage(view: ChThreadHistory, force: boolean): void {
    const id = view.thread.id;
    const active = this.threads.get(id)?.usage;
    if (active?.view === view) {
      if (force) active.dirty = true;
      return;
    }
    if (!force && Date.now() - (this.threads.get(id)?.usageReadAt ?? 0) < 30_000) return;
    const state: UsageLoad = {
      view,
      dirty: false,
      operation: Promise.resolve(),
    };
    const isCurrent = () =>
      !this.closed && this.threads.view(id) === view && this.threads.get(id)?.usage === state;
    this.threads.ensure(id).usage = state;
    state.operation = (async () => {
      try {
        while (isCurrent()) {
          state.dirty = false;
          try {
            const result = threadUsageInspectionSchema.parse(
              await this.host.request("codexhost/thread/usage/inspect", { threadId: id }),
            );
            if (!isCurrent()) return;
            applyUsageProjections(view.log, result);
            this.threads.ensure(id).usageReadAt = Date.now();
          } catch {
            // Preserve the latest confirmed projection. Only a pending invalidation retries.
          }
          if (!state.dirty) return;
        }
      } finally {
        const current = this.threads.get(id);
        if (current?.usage === state) delete current.usage;
      }
    })();
  }
  private projectOwnerConfiguration(
    view: ChThreadHistory,
    harnessId: string,
    owner: OwnerConfigurationSnapshot,
  ): void {
    view.log.setProjection("permissions", {
      currentValue: owner.effectivePermissionModeId ?? "",
    });
    const selection = {
      provider: harnessId,
      model: owner.effectiveModel ? harnessModelRefKey(owner.effectiveModel) : "harness",
      ...(owner.effectiveThinkingOptionId
        ? { reasoningEffort: owner.effectiveThinkingOptionId }
        : {}),
    };
    view.log.setProjection("modelSelection", { lastUsed: selection, next: selection });
  }
  private loadControls(
    view: ChThreadHistory,
    harnessId: string,
    force: boolean,
    configurationRevision: number,
  ): void {
    const id = view.thread.id;
    if ((this.threads.get(id)?.configurationRevision ?? 0) !== configurationRevision) return;
    if (!force && this.threads.get(id)?.controls) return;
    const loading: Promise<void> = (async () => {
      const isCurrent = () =>
        !this.closed &&
        this.threads.view(id) === view &&
        this.threads.get(id)?.controls === loading &&
        (this.threads.get(id)?.configurationRevision ?? 0) === configurationRevision;
      // Decouple confirmed Thread configuration from Harness discovery so slow or
      // failing `catalog.inspect` never delays or hides modelSelection.
      const ownerTask = view.ownerSnapshot
        ? Promise.resolve()
        : this.owner(id)
            .then((owner) => {
              if (!isCurrent()) return;
              view.log.setProjection(WEB_HANDOFF_PROJECTION, owner.handoff ?? null);
              this.projectOwnerConfiguration(view, harnessId, owner);
            })
            .catch(() => {
              // Preserve confirmed configuration on failure; later reads retry.
              this.controlsLoadedGeneration.delete(view);
            });
      const inspectTask = this.catalog
        .inspect(harnessId, view.thread.cwd)
        .then((inspection: HarnessInspection) => {
          if (!isCurrent()) return;
          const target = view.editableMessage();
          view.log.setProjection("sentMessageEdit", {
            seq:
              target &&
              inspection.status === "ready" &&
              inspection.capabilities.history.rollbackLastTurn &&
              !view.thread.parentThreadId &&
              view.thread.canAcceptDirectInput !== false &&
              editedNativeInput(target.input, "", target.turnId)
                ? target.seq
                : null,
          });
          view.setRewindCapabilities(
            inspection.status === "ready"
              ? {
                  fork: inspection.capabilities.history.fork,
                  rollbackLastTurn: inspection.capabilities.history.rollbackLastTurn,
                }
              : null,
          );
          view.log.setProjection(
            "nativePermissions",
            nativePermissionView(harnessId, inspection as Inspection, true),
          );
        })
        .catch(() => {
          // Controls remain absent on failure; history stays usable and later reads retry.
          this.controlsLoadedGeneration.delete(view);
        });
      await Promise.all([ownerTask, inspectTask]);
    })().finally(() => {
      const current = this.threads.get(id);
      if (current && current.controls === loading) delete current.controls;
    });
    this.threads.ensure(id).controls = loading;
  }
  private async summary(
    row: ChThread,
    harnessId = this.threads.harnessId(row.id),
    descendantCounts?: ReadonlyMap<string, number>,
    archiveCounts?: ReadonlyMap<string, number>,
  ) {
    if (!harnessId)
      throw new RpcError("session/ownership-unconfirmed", "CH did not confirm Thread ownership.");
    if (archiveCounts === undefined) await this.confirmUnloadedArchiveMembers();
    const projections = this.threads.view(row.id)?.log.projections ?? {};
    // List readers use connection hints and child navigation, not full controls.
    const hintKeys = [
      "nativeConnection",
      "nativeInteractionError",
      "subagentCatalog",
      WEB_HANDOFF_PROJECTION,
      ...(row.parentThreadId ? ["subagent", "subagentTiming", "tokenUsage"] : []),
    ];
    const values = {
      ...Object.fromEntries(
        hintKeys
          .filter((key) => Object.hasOwn(projections, key))
          .map((key) => [key, projections[key]]),
      ),
      ...(this.handoffs.has(row.id) && !Object.hasOwn(projections, WEB_HANDOFF_PROJECTION)
        ? { [WEB_HANDOFF_PROJECTION]: this.handoffs.get(row.id) ?? null }
        : {}),
      threadTreeParent: this.tree.parent(row.id),
      threadTreeDescendantCount:
        (descendantCounts ?? this.computeDescendantCounts()).get(row.id) ?? 0,
      threadTreeArchiveDescendantCount:
        (archiveCounts ?? this.computeArchiveDescendantCounts()).get(row.id) ?? 0,
      archiveForkParent: this.archiveForkParent(row, harnessId),
      nativeDiscovery: !row.parentThreadId && row.canAcceptDirectInput !== false,
      threadReference: { hostId: "local" },
      title: threadListTitle(row),
      codexhostHandoffTarget: this.tree.continuation(row.id),
      codexhostImportSource: row.codexhostImportSource ?? null,
      roleSnapshot: this.roleSnapshotOf(row),
      activeFlags: activeFlagsOf(row.status),
      harnessIdentity: { id: harnessId, name: await this.catalog.name(harnessId) },
      sessionListMetadata: { blank: false, lastPromptAt: threadRecencyMs(row) },
    };
    return {
      sessionId: row.id,
      cwd: row.cwd,
      updatedAt: threadRecencyMs(row),
      running: row.status.type === "active",
      blank: false,
      agentAvailable: true,
      ...(row.parentThreadId ? { parentSessionId: row.parentThreadId, origin: "subagent" } : {}),
      projections: { kind: "cached", asOfSeq: 0, values },
    };
  }
  private async supportsCodexPlanMode(): Promise<boolean> {
    if (!this.realtime) return false;
    const result = await this.host
      .request<{ data?: { mode?: string }[] }>("collaborationMode/list", {})
      .catch(() => undefined);
    return (
      Array.isArray(result?.data) &&
      result.data.some((entry) => entry?.mode === "plan") &&
      result.data.some((entry) => entry?.mode === "default")
    );
  }
  private codexPlanSelection(sessionId: string): boolean | undefined {
    const draft = this.drafts.get(sessionId);
    if (draft && !draft.canonicalId)
      return draft.selection.provider === "codex" ? draft.codexPlanMode === true : undefined;
    const projected = this.threads.view(this.id(sessionId))?.log.projections.codexPlanMode;
    return typeof projected === "boolean" ? projected : undefined;
  }
  private projectCodexPlanMode(view: ChThreadHistory, active: boolean | null): void {
    const previous = view.log.projections.codexPlanMode;
    view.log.setProjection("codexPlanMode", active);
    if (previous !== undefined && (typeof previous === "boolean") !== (active !== null))
      this.events.emit("commands/change", view.thread.id);
  }
  private async selectCodexPlanMode(id: string, active: boolean): Promise<void> {
    const mode = active ? "plan" : "default";
    if (this.planChanges.has(id))
      throw new RpcError("session/busy", "Codex is already changing plan mode.");
    this.planChanges.add(id);
    const epoch = this.hostEpoch;
    try {
      const confirmed = await this.host.request<{ mode?: string }>(
        "codexhost/thread/collaboration-mode/select",
        { threadId: id, mode },
      );
      if (this.closed || epoch !== this.hostEpoch || confirmed?.mode !== mode)
        throw new RpcError(
          "session/plan-unconfirmed",
          "Codex did not confirm the mode. Refresh the conversation.",
        );
      const state = this.threads.ensure(id);
      state.configurationRevision = (state.configurationRevision ?? 0) + 1;
      if (state.view) this.projectCodexPlanMode(state.view, active);
    } finally {
      this.planChanges.delete(id);
      this.realtime?.invalidate(id);
    }
  }
  private async draftSummary(draft: Draft, includeControls = true, includeClearedRole = false) {
    // Finish asynchronous reads before constructing a coherent draft snapshot.
    let controls;
    do {
      const provider = draft.selection.provider;
      const [inspection, supportsPlan, name] = await Promise.all([
        includeControls ? this.catalog.inspect(provider, draft.cwd) : undefined,
        includeControls && provider === "codex" ? this.supportsCodexPlanMode() : false,
        this.catalog.name(provider),
      ]);
      controls = { provider, inspection, supportsPlan, name };
    } while (controls.provider !== draft.selection.provider);
    const { inspection, supportsPlan, name } = controls;
    return {
      sessionId: draft.id,
      cwd: draft.cwd,
      updatedAt: draft.createdAt,
      running: false,
      blank: true,
      agentAvailable: true,
      projections: {
        kind: "cached",
        asOfSeq: 0,
        values: {
          ...(includeControls
            ? {
                ...defaultProjections(),
                ...(this.images
                  ? {
                      attachmentInput: this.files ? WEB_FILE_INPUT : WEB_IMAGE_INPUT,
                      imageLimits: WEB_IMAGE_LIMITS,
                    }
                  : {}),
                modelSelection: { lastUsed: null, next: draft.selection },
                codexPlanMode:
                  draft.selection.provider === "codex" && supportsPlan
                    ? draft.codexPlanMode === true
                    : null,
                draftRoleSlug: draft.roleSlug ?? null,
                draftSelectionExplicit: draft.explicitSelection === true,
              }
            : draft.roleSlug !== undefined || includeClearedRole
              ? { draftRoleSlug: draft.roleSlug ?? null }
              : {}),
          harnessIdentity: {
            id: draft.selection.provider,
            name,
          },
          ...(inspection
            ? {
                nativePermissions: nativePermissionView(
                  draft.selection.provider,
                  inspection as Inspection,
                  false,
                ),
                permissions: {
                  currentValue: draft.permissionModeId ?? "",
                },
              }
            : {}),
        },
      },
    };
  }
  private async create(
    args: Record<string, unknown>,
    configuration?: DraftConfiguration,
  ): Promise<{ sessionId: string; agentPreset: string }> {
    const request = requestOf<{
      cwd?: string;
      workspaceId?: string;
      sessionId?: string;
      matchProjectDefault?: boolean;
      roleSlug?: unknown;
      initialModel?: { harnessId?: string; model?: string };
    }>(args);
    const roleSlug = configuration ? undefined : requestedRoleSlug(request.roleSlug);
    const initial = request.initialModel;
    if (
      initial !== undefined &&
      (initial === null ||
        typeof initial !== "object" ||
        Array.isArray(initial) ||
        request.sessionId !== undefined ||
        roleSlug !== undefined ||
        [initial.harnessId, initial.model].some(
          (value) => value !== undefined && (typeof value !== "string" || !value.trim()),
        ))
    )
      throw new RpcError("session/model-unavailable", "Invalid initial Model selection.");
    const workspace = request.workspaceId ? this.workspaces.get(request.workspaceId) : undefined;
    const cwd = request.cwd ?? workspace?.path;
    const byCwd = cwd ? this.workspaces.byPath(resolve(cwd)) : undefined;
    const projectId =
      workspace?.projectId ??
      (cwd && this.workspaces.usesNativeProjects ? byCwd?.projectId : undefined);
    const project = workspace ?? byCwd;
    const projectHarnessId =
      !configuration && project
        ? resolveProjectHarnessId(this.workspaces, project.workspaceId)
        : undefined;
    if ((request.workspaceId !== undefined || request.cwd !== undefined) && !cwd)
      throw new RpcError("workspace/invalid-path", "Choose a valid computer working directory.");
    const id = request.sessionId ?? `draft-${randomUUID()}`;
    const existing = this.drafts.get(id);
    if (
      existing &&
      !existing.canonicalId &&
      !existing.creating &&
      !existing.started &&
      existing.cwd === cwd &&
      existing.projectId === projectId
    ) {
      // Reusing a blank candidate for a new draft must match the project default; restoring keeps its own.
      // A requested Role (or an explicit `null`/project-default request) must match the candidate's Role.
      if (
        !configuration &&
        (typeof roleSlug === "string"
          ? existing.roleSlug !== roleSlug
          : (roleSlug === null || request.matchProjectDefault === true) &&
            existing.roleSlug !== undefined)
      )
        throw new RpcError("session/writer-held", "Start a new draft with this Agent Role.", {
          sessionId: id,
        });
      if (!configuration && request.matchProjectDefault && typeof roleSlug !== "string") {
        if (existing.projectHarnessId !== projectHarnessId)
          throw new RpcError("session/writer-held", "Start a new draft with the project default.", {
            sessionId: id,
          });
        if (projectHarnessId !== undefined) {
          const preferences = this.preferences?.get().catch(() => undefined);
          const expected = (
            await this.catalog.models(false, undefined, preferences, projectHarnessId)
          ).default;
          if (this.closed) throw new RpcError("session/closed", "Web sessions are closing.");
          if (
            this.drafts.get(id) !== existing ||
            existing.canonicalId ||
            existing.creating ||
            existing.started
          )
            throw new RpcError("session/busy", "This Session already exists; start a new draft.");
          if (
            (project
              ? resolveProjectHarnessId(this.workspaces, project.workspaceId)
              : undefined) !== projectHarnessId ||
            existing.selection.provider !== expected?.provider
          )
            throw new RpcError(
              "session/writer-held",
              "Start a new draft with the project default.",
              { sessionId: id },
            );
        }
      }
      return { sessionId: id, agentPreset: "standard" };
    }
    if (existing || this.rows.has(id))
      throw new RpcError("session/busy", "This Session already exists; start a new draft.");
    const preferences = configuration ? undefined : this.preferences?.get().catch(() => undefined);
    const roleResolved =
      !configuration && typeof roleSlug === "string"
        ? await this.roleSelection(roleSlug, preferences, cwd)
        : undefined;
    const catalog =
      configuration || roleResolved
        ? undefined
        : await this.catalog.models(
            false,
            undefined,
            preferences,
            initial?.harnessId ?? projectHarnessId,
          );
    let selection = configuration?.selection ?? roleResolved?.selection ?? catalog?.default;
    if (initial?.harnessId !== undefined && selection?.provider !== initial.harnessId) {
      throw new RpcError("host/no-harness", "The requested Harness has no available models.");
    }
    if (
      initial?.model !== undefined &&
      selection !== undefined &&
      initial.model !== selection.model
    ) {
      const model = catalog?.groups
        .find((group) => group.id === selection?.provider)
        ?.models.find(
          (candidate) =>
            candidate.id === initial.model ||
            candidate.fastModel === initial.model ||
            candidate.ultrafastModel === initial.model,
        );
      if (model === undefined)
        throw new RpcError("session/model-unavailable", "The requested Model is unavailable.");
      selection = {
        provider: selection.provider,
        model: initial.model,
        ...(model.reasoning?.defaultEffort === undefined
          ? {}
          : { reasoningEffort: model.reasoning.defaultEffort }),
      };
    }
    if (!selection)
      throw new RpcError(
        "host/no-harness",
        "No models are available. Re-detect the Harness in Connections to authorize access.",
      );
    const draft: Draft = {
      id,
      ...(cwd ? { cwd } : {}),
      ...(projectId ? { projectId } : {}),
      ...(projectHarnessId ? { projectHarnessId } : {}),
      ...(typeof roleSlug === "string" ? { roleSlug } : {}),
      ...(typeof roleSlug === "string" ||
      initial?.harnessId !== undefined ||
      initial?.model !== undefined
        ? { explicitSelection: true }
        : {}),
      ...(roleResolved?.thinkingCleared ? { thinkingCleared: true } : {}),
      selection,
      createdAt: Date.now(),
    };
    if (configuration) {
      if (configuration.permissionModeId) draft.permissionModeId = configuration.permissionModeId;
    } else {
      const config = (await preferences)?.values.newThread?.byHarness[selection.provider];
      const inspection = await this.catalog.inspect(selection.provider, cwd);
      const permissionModeId = draftPermissionMode(
        selection.provider,
        inspection,
        config?.permissionModeId,
      );
      if (permissionModeId) draft.permissionModeId = permissionModeId;
    }
    if (this.closed) throw new RpcError("session/closed", "Web sessions are closing.");
    if (this.drafts.has(id)) return this.create(args, configuration);
    this.drafts.set(id, draft);
    this.workspaceRevision++;
    if (cwd && selection.provider !== "codex") this.skills.prepare(cwd);
    if (this.workspaces.usesNativeProjects) {
      this.workspaces.updateNativeProjectMember(id, projectId);
    } else {
      if (cwd) this.workspaces.attachReferencedSession(id, cwd);
      this.workspaces.addDraftReference(id, cwd);
    }
    this.events.emit("api-session/added", await this.draftSummary(draft, false));
    return { sessionId: id, agentPreset: "standard" };
  }
  /** Draft selection from a Role: its Harness, its Model or that Harness's new-thread default. */
  private async roleSelection(
    slug: string,
    preferences: Parameters<ChHarnessCatalog["models"]>[2],
    cwd?: string,
  ): Promise<{ selection: ModelSelection; thinkingCleared: boolean }> {
    const { role } = rolesGetResultSchema.parse(
      await this.host.request(ROLES_GET_METHOD, { slug }),
    );
    if (!role)
      throw new RpcError("session/role-not-found", "This Agent Role no longer exists.", {
        roleSlug: slug,
      });
    const catalog = await this.catalog.models(false, undefined, preferences, role.harnessId);
    const fallback = catalog.default;
    if (fallback?.provider !== role.harnessId)
      throw new RpcError(
        "host/no-harness",
        "The Agent Role's Harness has no available models. Re-detect it in Connections.",
        { harnessId: role.harnessId },
      );
    const key = role.model ? roleModelToSelectionKey(role.model) : fallback.model;
    const normalized = await normalizeWebSelection(
      this.host,
      role.harnessId,
      harnessModelRefFromKey(key),
      role.thinkingOptionId,
      { cwd },
    );
    const model = normalized.model ? harnessModelRefKey(normalized.model) : key;
    const thinking = normalized.thinkingOptionId;
    const catalogModel = catalog.groups
      .find((group) => group.id === role.harnessId)
      ?.models.find(
        (candidate) =>
          candidate.id === model ||
          candidate.fastModel === model ||
          candidate.ultrafastModel === model,
      );
    const roleThinkingSupported =
      thinking !== undefined &&
      (catalogModel === undefined ||
        (role.harnessId !== "codex" && catalogModel.reasoning !== undefined) ||
        catalogModel.deferredThinkingValidation ||
        (catalogModel.reasoning?.efforts.some((option) => option.id === thinking) ?? false));
    const roleThinking = roleThinkingSupported ? thinking : undefined;
    const thinkingCleared = role.thinkingOptionId !== undefined && !roleThinkingSupported;
    const reasoningEffort =
      roleThinking ??
      (role.thinkingOptionId === undefined && model === fallback.model
        ? fallback.reasoningEffort
        : undefined);
    return {
      selection: {
        provider: role.harnessId,
        model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      },
      thinkingCleared,
    };
  }
  /** Materialize a source-neutral draft without reading or writing global defaults. */
  async prepareDraft(
    request: { sessionId: string; cwd?: string },
    configuration: DraftConfiguration,
  ): Promise<void> {
    await this.create({ request }, configuration);
    const draft = this.drafts.get(request.sessionId);
    if (
      !draft ||
      draft.creating ||
      draft.started ||
      draft.canonicalId ||
      draft.cwd !== request.cwd ||
      this.closed
    )
      throw new RpcError("session/busy", "Draft is already in use.");
    draft.selection = { ...configuration.selection };
    delete draft.thinkingCleared;
    delete draft.permissionModeId;
    if (configuration.permissionModeId) draft.permissionModeId = configuration.permissionModeId;
  }

  private async commit(draft: Draft, prompt: string): Promise<string> {
    if (draft.canonicalId) return draft.canonicalId;
    if (!draft.creating) {
      const creating = this.startThread(draft, prompt);
      draft.creating = creating;
      // Only a failed project assignment reopens the draft: the retry reuses the started Thread.
      creating.catch(() => {
        if (draft.started && draft.creating === creating) delete draft.creating;
      });
    }
    // No automatic retry after creation failure: the Host may already have allocated an identity.
    return draft.creating;
  }

  private async startThread(draft: Draft, prompt: string): Promise<string> {
    if (!draft.started) {
      const plugin = (await this.catalog.list()).some(
        (item) => item.id === draft.selection.provider,
      );
      const result = await this.host.request<{ thread: ChThread }>("thread/start", {
        historyMode: "paginated",
        ...(draft.roleSlug ? { roleSlug: draft.roleSlug } : {}),
        ...(draft.projectId ? { projectId: draft.projectId } : {}),
        ...(draft.cwd
          ? { cwd: draft.cwd }
          : { projectlessWorkspace: { prompt: prompt.slice(0, 16_384) } }),
        ...(draft.roleSlug && draft.thinkingCleared && !draft.selection.reasoningEffort
          ? { thinkingOptionId: null }
          : {}),
        ...(plugin
          ? {
              model: encodeHarnessPluginRoute(
                harnessPluginRouteSchema.parse({
                  harnessId: draft.selection.provider,
                  model: harnessModelRefFromKey(draft.selection.model),
                  ...(draft.selection.reasoningEffort
                    ? { thinkingOptionId: draft.selection.reasoningEffort }
                    : {}),
                  ...(draft.permissionModeId ? { permissionModeId: draft.permissionModeId } : {}),
                }),
              ),
            }
          : {
              model: harnessModelRefFromKey(draft.selection.model),
              ...(draft.selection.reasoningEffort
                ? { config: { model_reasoning_effort: draft.selection.reasoningEffort } }
                : {}),
              ...(draft.permissionModeId ? { permissions: draft.permissionModeId } : {}),
            }),
      });
      // Older Desktop CDP bridges may rewrite the explicit route. Confirm the
      // owner before binding the draft or sending any input; a rejected creating
      // promise fences retries without deleting a possibly allocated Session.
      const owner = await this.owner(result.thread.id);
      if (owner.harnessId !== draft.selection.provider)
        throw new RpcError(
          "session/harness-mismatch",
          `CH created a ${owner.harnessId} Thread instead of ${draft.selection.provider}. No message was sent. Update the Desktop bridge or use the Host client channel, then start a new conversation.`,
          {
            threadId: result.thread.id,
            expectedHarnessId: draft.selection.provider,
            actualHarnessId: owner.harnessId,
          },
        );
      draft.started = {
        thread: result.thread,
        harnessId: owner.harnessId,
        nativeAutoTitle: owner.owner === "external" && owner.nativeAutoTitle === true,
      };
    }
    const { thread, harnessId } = draft.started;
    if (draft.projectId && thread.projectId !== draft.projectId) {
      const updated = await this.host.request<{ thread: ChThread }>("thread/metadata/update", {
        threadId: thread.id,
        projectId: draft.projectId,
      });
      if (updated.thread.projectId !== draft.projectId)
        throw new RpcError(
          "workspace/assignment-unconfirmed",
          "Codex did not confirm the conversation's project.",
        );
      thread.projectId = updated.thread.projectId;
      this.refreshingProjectAssignments?.set(thread.id, draft.projectId);
    }
    if (draft.codexPlanMode !== undefined) {
      await this.selectCodexPlanMode(thread.id, draft.codexPlanMode);
      delete draft.codexPlanMode;
    }
    draft.canonicalId = thread.id;
    this.files?.bind(draft.id, thread.id);
    this.setRow(thread.id, thread);
    this.threads.setHarness(thread.id, harnessId);
    if (harnessId === "codex" && this.realtime)
      this.threads.ensure(thread.id).nativeFirstHistory = "new";
    this.workspaces.detachSession(draft.id);
    if (this.workspaces.usesNativeProjects) {
      this.workspaces.updateNativeProjectMember(thread.id, draft.projectId);
    } else if (draft.cwd) {
      this.workspaces.selectReferenceWorkspace(draft.cwd);
      this.workspaces.attachReferencedSession(thread.id, thread.cwd);
      this.workspaces.addDraftReference(thread.id, draft.cwd);
    } else {
      this.workspaces.addDraftReference(thread.id, undefined);
    }
    this.events.emit("api-session/added", await this.summary(thread));
    if (!this.workspaces.isArchived(thread.id)) {
      this.publishedCatalog?.set(thread.id, this.catalogKey(thread));
      this.headCatalog?.headIds.add(thread.id);
    }
    this.events.emit("codexhost/session-bound", draft.id, thread.id);
    // Navigation reads the retained draft during binding; remove its row only afterward.
    // Keep the alias for in-flight requests, without deleting the native Thread.
    this.events.emit("api-session/removed", draft.id);
    if (draft.sectionId) void this.placeStartedThreadInSection(thread.id, draft.sectionId);
    return thread.id;
  }

  /**
   * Append a just-started Thread to the section its draft was created from.
   * Runs after binding so the first prompt is never held back; a failure leaves
   * the Thread where Codex put it, which the sidebar already shows.
   */
  private async placeStartedThreadInSection(threadId: string, sectionId: string): Promise<void> {
    if (
      this.closed ||
      !this.workspaces.hasThreadSection(sectionId) ||
      this.workspaces.isArchived(threadId) ||
      this.workspaces.isPinnedSession(threadId)
    )
      return;
    try {
      await this.host.request("codexhost/thread/sections/move", {
        threadId,
        sectionId,
        beforeThreadId: null,
      });
      await this.refreshSectionMove({ threadId, sectionId }).catch(() => undefined);
    } catch (error) {
      console.warn("[ch-sessions] could not place the new Thread in its section:", error);
    }
  }

  /**
   * Working directory of one Host-confirmed local Thread.
   *
   * Drafts and remote Threads have no local directory
   * here: file access reports them unavailable rather than inventing one.
   * @param sessionId - Session identity the browser addressed.
   * @returns the Host-recorded directory, or undefined when this Thread has none.
   */
  localWorkspaceRoot(sessionId: string): string | undefined {
    const id = this.id(sessionId);
    if (this.drafts.has(id)) return undefined;
    return this.rows.get(id)?.cwd ?? this.threads.view(id)?.thread.cwd;
  }

  /**
   * Resolve a Host-confirmed local Thread's working directory, loading its metadata
   * from the Host if this Web process has not listed it yet (e.g. headless Peer startup
   * or older catalog pages). Never creates a Thread and never resolves drafts.
   */
  async ensureLocalWorkspaceRoot(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (signal?.aborted) return undefined;
    const existing = this.localWorkspaceRoot(sessionId);
    if (existing !== undefined) return existing;
    if (
      this.closed ||
      !sessionId ||
      sessionId.startsWith("web-remote:") ||
      sessionId.startsWith("remote-control:") ||
      sessionId.startsWith("draft-")
    ) {
      return undefined;
    }
    const id = this.id(sessionId);
    if (this.drafts.has(id)) return undefined;
    try {
      const { thread, harnessId } = await this.readThread(id);
      if (this.closed || signal?.aborted) return undefined;
      this.setRow(thread.id, thread);
      this.threads.setHarness(thread.id, harnessId);
      return thread.cwd;
    } catch {
      return undefined;
    }
  }

  /**
   * Terminal cwd for a known local Session, including an unsubmitted draft.
   * Missing cwd uses the Web service user's home without assigning a workspace
   * or creating a Thread. Unknown identities do not acquire an execution scope.
   * @param sessionId - Session identity the browser addressed.
   * @returns the saved cwd or home directory, or undefined for an unknown Session.
   */
  terminalWorkspaceRoot(sessionId: string): string | undefined {
    const id = this.id(sessionId);
    const session = this.drafts.get(id) ?? this.rows.get(id);
    return session === undefined ? undefined : session.cwd || homedir();
  }

  /** A browser-supplied Session ID alone must not grant a project-link exception. */
  markdownImageCwd(sessionId: string, path: string): string | undefined {
    const id = this.id(sessionId);
    if (this.threads.harnessId(id) !== "codex") return undefined;
    const view = this.threads.view(id);
    return view?.isLoaded ? view.markdownImageCwd(path) : undefined;
  }

  /** Workspace files are also available before a draft creates its native Thread. */
  fileWorkspaceRoot(sessionId: string): string | undefined {
    const id = this.id(sessionId);
    return this.drafts.get(id)?.cwd ?? this.localWorkspaceRoot(id);
  }

  setRemoteFileSearch(search: RemoteFileReferencesSearch | undefined): void {
    this.fileReferences.setRemoteSearch(search);
  }

  uploadFile(
    id: string,
    chunks: AsyncIterable<Uint8Array>,
    name?: string,
    imageMediaType?: string,
    timing?: FileUploadTiming,
  ) {
    if (!this.fileInputs)
      throw new RpcError("session/attachment-invalid", "File uploads are unavailable.");
    return this.fileInputs.upload(id, chunks, name, imageMediaType, timing);
  }

  /** Draft input support for the Web composition; it does not create a Thread. */
  draftInputCapabilities(): Record<string, unknown> {
    return this.images
      ? {
          attachmentInput: this.files ? WEB_FILE_INPUT : WEB_IMAGE_INPUT,
          imageLimits: WEB_IMAGE_LIMITS,
        }
      : {};
  }

  /** Release a Web upload placeholder only; a native or in-flight Thread is never discarded. */
  discardUnsubmittedDraft(id: string): void {
    const draft = this.drafts.get(id);
    if (!draft) return;
    if (draft.canonicalId || draft.creating || draft.started)
      throw new RpcError("session/busy", "A submitted Thread cannot change Session source.");
    this.drafts.delete(id);
    this.workspaceRevision++;
  }

  /** Reconcile pending approvals/questions for a hidden attached Side Chat without opening a history view. */
  reconcileSideChatInteractions(threadId: string): void {
    void this.reconcileBackgroundInteractions(threadId);
  }

  /** Reconcile pending interactions for an unwatched Thread via a bounded snapshot without creating a history view. */
  private reconcileBackgroundInteractions(threadId: string): Promise<void> {
    if (this.closed || !this.hostOnline || !this.host.realtime || !this.interactions) {
      return Promise.resolve();
    }
    const active = this.interactionReads.get(threadId);
    if (active) {
      active.dirty = true;
      return active.promise;
    }
    const realtime = this.host.realtime;
    const state = { dirty: true, cancelled: false, promise: Promise.resolve() };
    this.interactionReads.set(threadId, state);
    state.promise = (async () => {
      try {
        while (state.dirty && !state.cancelled && !this.closed && this.hostOnline) {
          state.dirty = false;
          const startEpoch = this.hostEpoch;
          let snapshot;
          try {
            snapshot = await realtime.snapshot(threadId, { truncateToolOutput: true });
          } catch {
            return;
          }
          if (
            state.cancelled ||
            this.closed ||
            !this.hostOnline ||
            this.refreshingDeletedIds?.has(threadId)
          ) {
            return;
          }
          if (
            (startEpoch !== undefined && snapshot.cursor.epoch !== startEpoch) ||
            (this.hostEpoch !== undefined && snapshot.cursor.epoch !== this.hostEpoch)
          ) {
            continue;
          }
          this.interactions?.update(snapshot);
          if (this.rows.get(threadId)?.status.type === "active") {
            this.syncedRunningInteractions.add(threadId);
          }
        }
      } finally {
        if (this.interactionReads.get(threadId) === state) {
          this.interactionReads.delete(threadId);
        }
      }
    })();
    return state.promise;
  }

  private syncBackgroundRunningInteractions(): void {
    for (const row of this.rows.values()) {
      if (row.status.type === "active") {
        if (
          !this.syncedRunningInteractions.has(row.id) &&
          !this.interactionReads.has(row.id) &&
          !this.threads.view(row.id)
        ) {
          void this.reconcileBackgroundInteractions(row.id);
        }
      } else {
        const wasSyncedRunning = this.syncedRunningInteractions.delete(row.id);
        if (
          wasSyncedRunning &&
          this.interactions?.hasPending(row.id) &&
          !this.threads.view(row.id)
        ) {
          void this.reconcileBackgroundInteractions(row.id);
        }
      }
    }
  }

  private cancelStatusRead(id: string): void {
    const activeRead = this.statusReads.get(id);
    if (!activeRead) return;
    activeRead.cancelled = true;
    activeRead.dirty = false;
    this.statusReads.delete(id);
  }

  private cancelAllStatusReads(): void {
    for (const activeRead of this.statusReads.values()) {
      activeRead.cancelled = true;
      activeRead.dirty = false;
    }
    this.statusReads.clear();
  }

  /** Reconcile live running status for an unwatched known Thread without loading full history. */
  private reconcileBackgroundStatus(threadId: string): Promise<void> {
    if (
      this.closed ||
      !this.hostOnline ||
      !this.rows.has(threadId) ||
      this.refreshingDeletedIds?.has(threadId)
    ) {
      return Promise.resolve();
    }
    const active = this.statusReads.get(threadId);
    if (active) {
      active.dirty = true;
      return active.promise;
    }
    const state = { dirty: true, cancelled: false, promise: Promise.resolve() };
    this.statusReads.set(threadId, state);
    state.promise = (async () => {
      try {
        while (state.dirty && !state.cancelled && !this.closed && this.hostOnline) {
          state.dirty = false;
          if (!this.rows.has(threadId)) return;
          const startEpoch = this.hostEpoch;
          let reply: { thread: ChThread };
          try {
            reply = await this.host.request<{ thread: ChThread }>("thread/read", {
              threadId,
              includeTurns: false,
            });
          } catch {
            return;
          }
          if (
            state.cancelled ||
            this.closed ||
            !this.hostOnline ||
            this.refreshingDeletedIds?.has(threadId)
          ) {
            return;
          }
          if (
            startEpoch !== undefined &&
            this.hostEpoch !== undefined &&
            this.hostEpoch !== startEpoch
          ) {
            continue;
          }
          const previous = this.rows.get(threadId);
          if (!previous) return;
          const thread = reply.thread;
          this.setRow(threadId, thread);
          const running = thread.status.type === "active";
          const previousRunning =
            this.publishedRunning.get(threadId) ?? previous.status.type === "active";
          this.publishedRunning.set(threadId, running);
          if (previousRunning !== running) {
            this.events.emit("api-session/status", threadId, running);
          }
          if (this.publishedCatalog?.has(threadId) && thread.archived !== true) {
            await this.confirmUnloadedArchiveMembers();
            const counts = this.computeDescendantCounts();
            const archiveCounts = this.computeArchiveDescendantCounts();
            const key = this.catalogKey(thread, counts, archiveCounts);
            if (this.publishedCatalog.get(threadId) !== key) {
              const summary = await this.summary(thread, undefined, counts, archiveCounts).catch(
                () => undefined,
              );
              if (
                summary &&
                !state.cancelled &&
                !this.closed &&
                this.rows.get(threadId) === thread
              ) {
                this.publishedCatalog.set(threadId, key);
                if (this.controls.size > 0)
                  this.publishDroppedCatalog(thread, counts, archiveCounts);
                this.events.emit("api-session/added", summary);
              }
            }
          }
          if (
            !running &&
            this.syncedRunningInteractions.delete(threadId) &&
            this.interactions?.hasPending(threadId) &&
            !this.threads.view(threadId)
          ) {
            void this.reconcileBackgroundInteractions(threadId);
          }
        }
      } finally {
        if (this.statusReads.get(threadId) === state) {
          this.statusReads.delete(threadId);
        }
      }
    })();
    return state.promise;
  }

  private forgetDeleted(id: string): void {
    this.refreshingDeletedIds?.add(id);
    this.archiveOperations.delete(id);
    this.queueOperations.delete(id);
    this.titleRequests.delete(id);
    this.syncedRunningInteractions.delete(id);
    this.publishedRunning.delete(id);
    this.cancelStatusRead(id);
    const activeRead = this.interactionReads.get(id);
    if (activeRead) {
      activeRead.cancelled = true;
      activeRead.dirty = false;
      this.interactionReads.delete(id);
    }
    this.interactions?.clearSession(id);
    if (this.rows.delete(id)) this.workspaceRevision++;
    this.handoffs.delete(id);
    this.roleSnapshots.delete(id);
    this.ownerConfigurations.delete(id);
    this.threads.delete(id);
    this.tree.forget(id);
    const archived = this.workspaces.localArchivedSessionIds();
    if (archived.includes(id))
      this.workspaces.setReferenceArchives(archived.filter((item) => item !== id));
    const pinned = this.workspaces.localPinnedSessionIds();
    if (pinned.includes(id)) this.workspaces.setReferencePins(pinned.filter((item) => item !== id));
    this.workspaces.forgetSession(id);
    this.messageSearch.deleteSession(id);
    this.publishedCatalog?.delete(id);
    this.headCatalog?.headIds.delete(id);
    this.publishedRunning.delete(id);
    if (this.confirmedArchivedIds !== undefined) this.confirmedArchivedIds.delete(id);
    else if (this.confirmingArchivedIds !== undefined)
      this.archiveChangesDuringConfirmation.set(id, false);
    this.knownArchiveStateIds.delete(id);
    this.events.emit("api-session/removed", id);
  }

  private async deleteSession(sessionId: string): Promise<void> {
    const draft = this.drafts.get(sessionId);
    if (draft && !draft.canonicalId) {
      this.discardUnsubmittedDraft(sessionId);
      this.events.emit("api-session/removed", sessionId);
      return;
    }
    const id = this.id(sessionId);
    await this.host.request("thread/delete", { threadId: id });
    this.forgetDeleted(id);
    await this.refresh().catch(() => undefined);
  }

  private updateArchive(id: string, archived: boolean): void {
    this.archiveRevision++;
    this.knownArchiveStateIds.add(id);
    if (this.confirmedArchivedIds !== undefined) {
      if (archived) this.confirmedArchivedIds.add(id);
      else this.confirmedArchivedIds.delete(id);
    } else if (this.confirmingArchivedIds !== undefined) {
      this.archiveChangesDuringConfirmation.set(id, archived);
    }
    if (archived) delete this.threads.get(id)?.nativeFirstHistory;
    this.refreshingArchiveChanges?.set(id, archived);
    const ids = new Set(this.workspaces.localArchivedSessionIds());
    if (archived) {
      ids.add(id);
      this.publishedCatalog?.delete(id);
    } else {
      ids.delete(id);
      // A restored Thread that stayed cached from an earlier archived page must not keep
      // looking archived to count and catalog projections that read the row as a fallback.
      const row = this.rows.get(id);
      if (row?.archived === true) row.archived = false;
      if (this.rows.has(id)) this.headCatalog?.headIds.add(id);
    }
    this.workspaces.setReferenceArchives([...ids].sort());
    this.messageSearch.updateSessionMetadata(id, { archived });
  }

  private async setArchived(
    sessionId: string,
    archived: boolean,
    rejectActive = false,
  ): Promise<"archived" | "deleted" | "superseded"> {
    const id = this.id(sessionId);
    const operation = Symbol();
    this.archiveOperations.set(id, operation);
    try {
      if (this.drafts.has(id))
        throw new RpcError(
          "session/not-started",
          "Send the first message before archiving this Thread.",
        );
      // Registered descendants may have become active since their cached row; both
      // unloaded rows and registered descendants refresh from the Host before the check.
      const read =
        !this.threads.hasHarness(id) || rejectActive ? await this.readThread(id) : undefined;
      if (read) {
        this.setRow(id, read.thread);
        if (!this.threads.hasHarness(id)) this.threads.setHarness(id, read.harnessId);
      }
      if (rejectActive && (await this.archiveDescendantActive(id)))
        throw new RpcError("workspace/session-active", "Session is still running.", {
          activity: [],
        });
      const owner = read?.ownership ?? (await this.readOwnership(id));
      if (this.archiveOperations.get(id) !== operation) {
        return archived && !this.threads.hasHarness(id) ? "deleted" : "superseded";
      }
      let reply: unknown;
      try {
        reply = await this.host.request(archived ? "thread/archive" : "thread/unarchive", {
          threadId: id,
        });
      } catch (error) {
        if (
          !archived ||
          owner.owner !== "codex" ||
          !(error instanceof RpcError) ||
          error.code !== "host/rejected" ||
          !("hostCode" in error.details) ||
          error.details.hostCode !== -32600
        )
          throw error;
        if (error.message === `no rollout found for thread id ${id}`) {
          // Drain older catalog merges before the final, native-only confirmation.
          await this.refreshing?.catch(() => undefined);
          if (this.archiveOperations.get(id) !== operation) throw error;
          const confirmation = await this.host
            .request(THREAD_ARCHIVE_CONFIRM_METHOD, { threadId: id })
            .then((value) => threadArchiveConfirmResultSchema.safeParse(value))
            .catch(() => undefined);
          if (
            !confirmation?.success ||
            !confirmation.data.confirmed ||
            this.archiveOperations.get(id) !== operation
          )
            throw error;
          this.updateArchive(id, true);
          return "archived";
        }
        if (error.message !== `thread not loaded: ${id}`) throw error;
        // The Host owns this Thread but cannot load it, so the row may be stale. Archive
        // counts as "nothing to archive" only when read-only probes agree the Thread is
        // gone from every catalog branch; anything unconfirmed keeps surfacing the rejection.
        if (!(await this.confirmedVanishedRow(id, operation))) throw error;
        this.forgetDeleted(id);
        return "deleted";
      }
      if (
        archived &&
        typeof reply === "object" &&
        reply !== null &&
        "deleted" in reply &&
        (reply as { deleted?: unknown }).deleted === true
      ) {
        this.forgetDeleted(id);
        return "deleted";
      }
      // A failed read cannot reject an acknowledged mutation. Newer operations
      // and realtime notifications, however, supersede this completion.
      await this.refreshing?.catch(() => undefined);
      if (this.archiveOperations.get(id) === operation) {
        this.updateArchive(id, archived);
        return "archived";
      }
      return archived && !this.threads.hasHarness(id) ? "deleted" : "superseded";
    } finally {
      if (this.archiveOperations.get(id) === operation) this.archiveOperations.delete(id);
    }
  }

  /**
   * Read-only absence check for a `thread not loaded` archive rejection: the Host must reject
   * the read with that same shape and both official catalog branches must be scanned to their
   * end without listing the Thread before a stale row may be forgotten. A successful read, a
   * partial scan, or any other failure keeps the row.
   */
  private async confirmedVanishedRow(id: string, operation: symbol): Promise<boolean> {
    const absent = await this.host
      .request("thread/read", { threadId: id, includeTurns: false })
      .then(
        () => false,
        (error: unknown) =>
          error instanceof RpcError &&
          error.code === "host/rejected" &&
          "hostCode" in error.details &&
          error.details.hostCode === -32600 &&
          error.message === `thread not loaded: ${id}`,
      );
    if (!absent || this.archiveOperations.get(id) !== operation) return false;
    // Drain older catalog merges, then re-check the operation identity before concluding.
    await this.refreshing?.catch(() => undefined);
    if (this.archiveOperations.get(id) !== operation) return false;
    try {
      const listed = await this.catalogBeyondFirstPageLists(id);
      // The scan is unbounded, so the operation identity is checked again after the last wait.
      return !listed && this.archiveOperations.get(id) === operation;
    } catch {
      return false;
    }
  }

  /**
   * Full scan of both official catalog branches; absence only holds once neither branch lists
   * the Thread. Repeated cursors and incomplete scans fail closed (like archive IDs in the
   * thread tree).
   */
  private async catalogBeyondFirstPageLists(id: string): Promise<boolean> {
    const seen: { live: Set<string>; archived: Set<string> } = {
      live: new Set(),
      archived: new Set(),
    };
    let cursors: { live: string | null; archived: string | null } | undefined;
    for (;;) {
      const params =
        cursors === undefined
          ? { includeArchived: true }
          : {
              includeArchived: true,
              officialCursor: { live: cursors.live, archived: cursors.archived },
            };
      const page = await this.host.request<{
        threads: Array<{ id: unknown }>;
        officialCursor?: { live: string | null; archived?: string | null };
      }>("codexhost/thread/catalog/read", params);
      if (page.threads.some((row) => row.id === id)) return true;
      if (page.officialCursor === undefined)
        throw new RpcError("host/catalog-invalid", "Host catalog cursor is missing.");
      const live = page.officialCursor.live ?? null;
      const archived = page.officialCursor.archived ?? null;
      for (const branch of ["live", "archived"] as const) {
        const next = branch === "live" ? live : archived;
        if (next == null) continue;
        if (seen[branch].has(next))
          throw new RpcError("host/catalog-invalid", "Host catalog cursor did not advance.");
        seen[branch].add(next);
      }
      cursors = { live, archived };
      if (live === null && archived === null) return false;
    }
  }

  /** Read-only alias resolution for parent-scoped related-thread queries (no rows/view mutation). */
  resolveCanonicalId(id: string): string {
    return this.id(id);
  }

  /** Whether the local Host realtime connection is currently online. */
  isHostOnline(): boolean {
    return !this.closed && this.hostOnline;
  }

  /** Resolve display name for a Harness ID via the shared catalog. */
  harnessDisplayName(harnessId: string): Promise<string> {
    return this.catalog.name(harnessId).catch(() => harnessId);
  }

  private async readThread(id: string) {
    const [owner, { thread }] = await Promise.all([
      this.readOwnership(id),
      this.host.request<{ thread: ChThread & { archived?: boolean } }>("thread/read", {
        threadId: id,
        includeTurns: false,
      }),
    ]);
    if (thread.id !== id || (owner.owner === "external" && thread.modelProvider !== "codexhost"))
      throw new RpcError("session/ownership-unconfirmed", "Thread identity was not confirmed.");
    return { thread, harnessId: owner.harnessId, ownership: owner };
  }

  register(rpc: RpcRegistry, streams: StreamRegistry): void {
    this.fileReferences.register(rpc);
    registerDroppedFolders(rpc, (id) => this.fileWorkspaceRoot(id));
    registerWorkspaceFileWrite(
      rpc,
      async (id, signal) =>
        this.fileWorkspaceRoot(id) ?? (await this.ensureLocalWorkspaceRoot(id, signal)),
    );
    this.fileInputs?.register(rpc);
    rpc.register("codexhost/turnDiffs", async (args) => {
      const parsed = webTurnDiffsRequestSchema.safeParse(requestOf(args));
      if (!parsed.success) throw new RpcError("session/diff-invalid", "Invalid Turn diff request.");
      const { sessionId, turn, path } = parsed.data;
      const id = this.id(sessionId);
      await this.readOwnership(id);
      const view = this.threads.view(id) ?? (await this.view(id, true));
      return {
        diffs: await this.threads.trackPageRead(view.thread.id, view, () =>
          view.turnDiffsAsync(turn, path),
        ),
      };
    });
    rpc.register("codexhost/threadMarkdown", async (args) => {
      const parsed = webThreadMarkdownRequestSchema.safeParse(requestOf(args));
      if (!parsed.success)
        throw new RpcError("session/markdown-invalid", "Invalid Thread Markdown request.");
      const id = this.id(parsed.data.sessionId);
      if (this.drafts.has(id)) return { markdown: "", turnCount: 0 };
      await this.readOwnership(id);
      return readThreadMarkdown(this.host, id);
    });
    rpc.register("codexhost/detachThreadParent", async (args) => {
      const parsed = webThreadTreeDetachRequestSchema.safeParse(requestOf(args));
      if (!parsed.success)
        throw new RpcError("session/detach-invalid", "Invalid detach Thread request.");
      const id = this.id(parsed.data.sessionId);
      if (this.drafts.has(id)) return { detached: false, previousParentThreadId: null };
      let priorRow = this.rows.get(id);
      let priorHarness = this.threads.harnessId(id);
      let raw: unknown;
      try {
        raw = await this.host.request(THREAD_TREE_DETACH_METHOD, { threadId: id });
      } catch (error) {
        if (error instanceof RpcError) {
          const hostCode = (error.details as { hostCode?: unknown } | undefined)?.hostCode;
          if (hostCode === -32601)
            throw new RpcError(
              "session/detach-unsupported",
              "Host does not support detaching delegated Threads.",
            );
          if (/remote peer/i.test(error.message))
            throw new RpcError("session/detach-peer-forbidden", error.message);
        }
        throw error;
      }
      const result = clientThreadTreeDetachResultSchema.parse(raw);
      priorRow = this.rows.get(id) ?? priorRow;
      priorHarness = this.threads.harnessId(id) ?? priorHarness;
      const hadCatalog = this.publishedCatalog !== undefined;
      let refreshed = false;
      await this.refreshProjects()
        .then(() => {
          refreshed = true;
        })
        .catch(() => undefined);
      if (
        result.detached &&
        refreshed &&
        !this.closed &&
        (!hadCatalog || !this.publishedCatalog?.has(id))
      ) {
        const archived = new Set(this.workspaces.localArchivedSessionIds());
        if (!archived.has(id)) {
          let row = this.rows.get(id) ?? priorRow;
          let harnessId = this.threads.harnessId(id) ?? priorHarness;
          if (!row || !harnessId) {
            const loaded = await this.readThread(id).catch(() => undefined);
            if (loaded && loaded.thread.archived !== true) {
              row = loaded.thread;
              harnessId = loaded.harnessId;
            }
          }
          if (row && harnessId && !this.closed) {
            const restored = !this.rows.has(id);
            if (restored) this.setRow(id, row);
            if (!this.threads.hasHarness(id)) this.threads.setHarness(id, harnessId);
            if (restored) await this.syncWorkspace().catch(() => undefined);
            const currentArchived = new Set(this.workspaces.localArchivedSessionIds());
            if (!this.closed && !currentArchived.has(id)) {
              await this.confirmUnloadedArchiveMembers(currentArchived);
              const descendantCounts = this.computeDescendantCounts(currentArchived);
              const archiveCounts = this.computeArchiveDescendantCounts(currentArchived);
              const log = this.threads.view(id)?.log;
              if (log) {
                for (const [key, value] of Object.entries(
                  this.catalogProjections(row, descendantCounts, archiveCounts),
                ))
                  log.setProjection(key, value);
              } else {
                this.publishDroppedCatalog(row, descendantCounts, archiveCounts);
              }
              this.events.emit(
                "api-session/added",
                await this.summary(row, harnessId, descendantCounts, archiveCounts),
              );
            }
          }
        }
      }
      return result;
    });
    rpc.register("codexhost/resumeInterruptedTurn", async (args) => {
      const { sessionId, turnId } = requestOf<{ sessionId: string; turnId: string }>(args);
      if (typeof sessionId !== "string" || !sessionId || typeof turnId !== "string" || !turnId)
        throw new RpcError("session/resume-invalid", "Expected a Thread and an interrupted Turn.");
      const view = await this.view(sessionId);
      if (view.log.projections.codexhostResumableTurnId !== turnId)
        throw new RpcError("session/turn-changed", "This Turn is no longer available to resume.");
      const threadId = view.thread.id;
      await this.host.request("turn/start", {
        threadId,
        turnTrigger: "resume_interrupted_task",
        input: [
          this.threads.harnessId(threadId) === "codex"
            ? NATIVE_RESUME_INPUT
            : { type: "text", text: EXTERNAL_RESUME_TEXT, text_elements: [] },
        ],
      });
      if (view.log.projections.codexhostResumableTurnId === turnId)
        view.log.setProjection("codexhostResumableTurnId", null);
      if (!this.realtime) await this.view(threadId).catch(() => undefined);
      return { accepted: true };
    });
    rpc.register("codexhost/editMessage", async (args) => {
      const request = requestOf<{ sessionId: string; atSeq: number; text: string }>(args);
      if (
        typeof request.sessionId !== "string" ||
        !request.sessionId ||
        !Number.isSafeInteger(request.atSeq) ||
        request.atSeq < 0 ||
        typeof request.text !== "string" ||
        !request.text.trim()
      )
        throw new RpcError("session/edit-invalid", "Invalid sent message edit.");
      const id = this.id(request.sessionId);
      if (this.drafts.has(id))
        throw new RpcError("session/not-started", "This message has not been sent.");
      return this.editing.edit({
        host: this.host,
        threadId: id,
        seq: request.atSeq,
        text: request.text,
        displayed: this.threads.view(id),
        read: () => this.view(id),
        reconcile: async () => {
          // Reopen from Host even after a rejected/unknown write; never synthesize a truncated log.
          const old = this.threads.view(id);
          if (old) {
            this.threads.discardView(id, old);
            old.log.reconnectFollowers();
          }
          await this.view(id);
        },
      });
    });
    rpc.register("codexhost/rewindMessage", async (args) => {
      const request = requestOf<{ sessionId: string; atSeq: number } | null>(args);
      if (
        typeof request !== "object" ||
        request === null ||
        typeof request.sessionId !== "string" ||
        !request.sessionId ||
        !Number.isSafeInteger(request.atSeq) ||
        request.atSeq < 0
      )
        throw new RpcError("session/rewind-invalid", "Invalid message rewind request.");
      const id = this.id(request.sessionId);
      if (this.drafts.has(id))
        throw new RpcError("session/not-started", "This message has not been sent.");
      return this.rewinding.rewind({
        host: this.host,
        threadId: id,
        seq: request.atSeq,
        displayed: this.threads.view(id),
        read: () => this.view(id),
        reconcile: async (confirmedRewind) => {
          // Reopen from Host even after a rejected/unknown write; never synthesize a truncated log.
          const old = this.threads.view(id);
          const previousTurnIds = old ? old.thread.turns.map((turn) => turn.id) : [];
          if (old) {
            this.threads.discardView(id, old);
            old.log.reconnectFollowers();
          }
          const reopened = await this.view(id);
          const currentTurnIds = new Set(reopened.thread.turns.map((turn) => turn.id));
          const historyShortened =
            confirmedRewind || previousTurnIds.some((turnId) => !currentTurnIds.has(turnId));
          if (historyShortened && reopened.hasMoreHistory) {
            this.messageSearch.deleteSession(id);
            this.syncMessageSearch(reopened);
          }
        },
      });
    });
    rpc.register("workspace/reorderPinnedSession", async (args) => {
      const local = new Set(this.workspaces.localPinnedSessionIds());
      const move = pinnedMove(requestOf(args), (id) => (local.has(id) ? id : undefined));
      try {
        await this.pins.sync(move);
      } catch (error) {
        // A lost reply may follow a successful write. Read back without replaying it.
        await this.pins.sync().catch(() => undefined);
        throw error;
      }
      return { pinnedSessionIds: this.workspaces.pinnedSessionIds() };
    });
    for (const [method, pinned] of [
      ["workspace/pinSession", true],
      ["workspace/unpinSession", false],
    ] as const) {
      rpc.register(method, async (args) => {
        const { sessionId } = requestOf<{ sessionId: string }>(args);
        const id = this.id(sessionId);
        if (this.drafts.has(id))
          throw new RpcError(
            "host/pin-draft",
            "Send the first message before pinning this Thread.",
          );
        if (!this.threads.hasHarness(id)) await this.refresh();
        await this.readOwnership(id);
        if (!this.threads.hasHarness(id))
          throw new RpcError("session/not-found", "This Thread is not in the shared catalog.");
        await this.pins.sync({ threadId: id, pinned });
        await this.refresh().catch(() => undefined);
        return { pinnedSessionIds: this.workspaces.pinnedSessionIds() };
      });
    }
    for (const [method, mutation] of [
      ["workspace/createThreadSection", CLIENT_THREAD_SECTION_MUTATIONS.create],
      ["workspace/updateThreadSection", CLIENT_THREAD_SECTION_MUTATIONS.update],
      ["workspace/deleteThreadSection", CLIENT_THREAD_SECTION_MUTATIONS.delete],
    ] as const) {
      rpc.register(method, async (args) => {
        const params = mutation.params.safeParse(requestOf(args));
        if (!params.success)
          throw new RpcError("workspace/section-invalid", "Invalid Thread section request.");
        const value = await this.host
          .request(mutation.method, params.data)
          .catch((error: unknown) => {
            if (error instanceof RpcError) {
              const { code, details } = error;
              const hostCode = "hostCode" in details ? details.hostCode : undefined;
              // Only the shared channel can prove a disconnect happened before the write was sent.
              if (
                (code === "host/disconnected" &&
                  !("requestNotSent" in details && details.requestNotSent === true)) ||
                code === "host/resync" ||
                code === "remote/offline" ||
                (code === "host/rejected" && (hostCode === -32093 || hostCode === -32094))
              )
                return { status: "unknown" };
            }
            throw error;
          });
        const result = clientThreadSectionMutationResultSchema.safeParse(value);
        if (
          method === "workspace/deleteThreadSection" &&
          result.success &&
          result.data.status === "confirmed"
        ) {
          this.workspaces.pruneDeletedSection(result.data.sectionId);
        }
        // An invalid response also cannot confirm or reject an already-submitted write.
        await this.refreshAfterCurrent().catch(() => undefined);
        return result.success ? result.data : { status: "unknown" };
      });
    }
    rpc.register("workspace/setDraftSection", (args) => {
      const input = requestOf<{ sessionId?: unknown; sectionId?: unknown }>(args);
      const { sessionId, sectionId } = input;
      if (
        typeof sessionId !== "string" ||
        !sessionId ||
        (sectionId !== null && (typeof sectionId !== "string" || !sectionId))
      )
        throw new RpcError("workspace/section-invalid", "Invalid draft section.");
      const draft = this.drafts.get(sessionId);
      if (!draft || draft.creating || draft.started || draft.canonicalId)
        throw new RpcError(
          "workspace/section-unavailable",
          "This conversation has already started or is no longer a draft.",
        );
      if (sectionId !== null && !this.workspaces.hasThreadSection(sectionId))
        throw new RpcError("workspace/section-unavailable", "This section is unavailable.");
      if (sectionId === null) delete draft.sectionId;
      else draft.sectionId = sectionId;
      return { sectionId };
    });
    rpc.register("workspace/moveSessionToSection", async (args) => {
      const input = requestOf<{
        sessionId: string;
        sectionId: string | null;
        beforeSessionId?: string | null;
        expectedSourceSectionId?: string;
      }>(args);
      const move = clientThreadSectionMoveSchema.safeParse({
        threadId: input.sessionId,
        sectionId: input.sectionId,
        beforeThreadId: input.beforeSessionId,
        expectedSourceSectionId: input.expectedSourceSectionId,
      });
      if (!move.success)
        throw new RpcError("workspace/section-invalid", "Invalid Thread section move.");
      const { sectionId, beforeThreadId, expectedSourceSectionId } = move.data;
      const id = this.id(move.data.threadId);
      const before = typeof beforeThreadId === "string" ? this.id(beforeThreadId) : beforeThreadId;
      if (typeof before === "string" && (sectionId === null || before === id))
        throw new RpcError("workspace/section-invalid", "Invalid Thread section anchor.");
      if (
        this.drafts.has(id) ||
        !this.threads.hasHarness(id) ||
        this.rows.get(id)?.parentThreadId ||
        this.workspaces.isArchived(id) ||
        this.workspaces.isPinnedSession(id) ||
        (sectionId !== null && !this.workspaces.hasThreadSection(sectionId))
      )
        throw new RpcError(
          "workspace/section-unavailable",
          "This Thread or section is unavailable for a move.",
        );
      await this.host.request("codexhost/thread/sections/move", {
        threadId: id,
        sectionId,
        ...(before === undefined ? {} : { beforeThreadId: before }),
        ...(expectedSourceSectionId === undefined ? {} : { expectedSourceSectionId }),
      });
      await this.refreshSectionMove({ threadId: id, sectionId }).catch(() => undefined);
      return { sectionId };
    });
    rpc.register("session/list", async (args, context) => {
      const {
        includeArchived = false,
        cursor,
        sessionId,
        workspaceId,
        parentSessionId,
        limit,
        refresh = false,
      } = requestOf<{
        includeArchived?: boolean;
        cursor?: string;
        sessionId?: string;
        workspaceId?: string;
        parentSessionId?: string;
        limit?: number;
        refresh?: boolean;
      }>(args);
      if (
        workspaceId !== undefined &&
        (typeof workspaceId !== "string" || !workspaceId || cursor === undefined)
      )
        throw new RpcError("session/list-invalid", "workspaceId only continues a cursor page.");
      if (sessionId !== undefined) {
        if (
          typeof sessionId !== "string" ||
          !sessionId ||
          cursor !== undefined ||
          parentSessionId !== undefined
        )
          throw new RpcError("session/list-invalid", "Invalid direct-link identity.");
        const draft = this.drafts.get(sessionId);
        if (draft && !draft.canonicalId)
          return {
            items: [await this.draftSummary(draft, false)],
            archivedSessionIds: this.workspaces.archivedSessionIds(),
          };
        const id = this.id(sessionId);
        if (id.startsWith("draft-"))
          throw new RpcError("session/not-found", "Draft Session is no longer available.");
        await Promise.all([this.tree.refresh(), this.refreshPins()]);
        const { thread, harnessId } = await this.readThread(id);
        // Protect main directory/recents/tree counts from hidden subagent or Side Chat IDs
        // before mutating rows, harness registry, ancestor tree, or archive caches.
        guardHiddenDirectSessionLookup(thread);
        this.setRow(thread.id, thread);
        this.threads.setHarness(thread.id, harnessId);
        const direct = new Map([[thread.id, thread]]);
        await this.tree.supplement(direct, async (ancestorId) => {
          const ancestor = await this.readThread(ancestorId);
          this.setRow(ancestorId, ancestor.thread);
          this.threads.setHarness(ancestorId, ancestor.harnessId);
          if (ancestor.thread.archived === true) this.updateArchive(ancestorId, true);
          return ancestor.thread;
        });
        await this.confirmUnloadedArchiveMembers();
        const counts = this.computeDescendantCounts();
        const archiveCounts = this.computeArchiveDescendantCounts();
        await this.publishArchiveCountUpdates([thread.id, ...direct.keys()]);
        // Catalog/organization refreshes reconcile project grouping for these retained rows.
        return {
          items: await Promise.all(
            [...direct.values()].map((row) => this.summary(row, undefined, counts, archiveCounts)),
          ),
          archivedSessionIds: this.workspaces.archivedSessionIds(),
        };
      }
      if (typeof includeArchived !== "boolean")
        throw new RpcError("session/list-invalid", "includeArchived must be a boolean.");
      const timing = context.sessionListTiming ?? new SessionListTiming();
      if (cursor !== undefined && typeof cursor !== "string")
        throw new RpcError("session/list-invalid", "cursor must be a string.");
      if (parentSessionId !== undefined) {
        if (typeof parentSessionId !== "string" || !parentSessionId || workspaceId !== undefined) {
          throw new RpcError("session/list-invalid", "Invalid parentSessionId request.");
        }
        if (
          limit !== undefined &&
          (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0)
        ) {
          throw new RpcError("session/list-invalid", "limit must be a positive integer.");
        }
        const canonicalParentId = this.id(parentSessionId);
        if (canonicalParentId.startsWith("draft-")) {
          return {
            items: [],
            archivedSessionIds: this.workspaces.archivedSessionIds(),
            nextCursor: null,
          };
        }
        let offset = 0;
        let afterId: string | undefined;
        if (cursor !== undefined) {
          const parsedCursor = parseRemoteListCursor(cursor);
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
          afterId = parsedCursor.afterId;
        } else {
          await timing.measure("thread_tree", () => this.tree.refresh());
        }
        const pageSize = Math.min(
          typeof limit === "number" ? limit : REMOTE_CHILDREN_PAGE_SIZE,
          REMOTE_CHILDREN_MAX_PAGE_SIZE,
        );
        const localArchives = new Set(this.workspaces.localArchivedSessionIds());
        const visibility = this.hiddenGroupVisibilityProvider?.();
        const descendants = collectThreadTreeDescendants(
          this.buildCountNodes(localArchives),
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
        // Stable descending ID order ensures cursor continuations never skip or duplicate
        // descendants as `this.rows` grows or newly discovered archived rows are filtered out.
        descendants.sort((left, right) => right.localeCompare(left));
        let index =
          afterId !== undefined
            ? descendants.findIndex((id) => id.localeCompare(afterId) < 0)
            : Math.max(0, Math.min(offset, descendants.length));
        if (index === -1) index = descendants.length;
        const selected = new Map<string, ChThread>();
        let lastProcessedId = afterId;
        let discoveredArchived = false;
        const isTransientReadError = (error: unknown): boolean =>
          error instanceof RpcError &&
          (error.code === "host/disconnected" ||
            error.code === "host/resync" ||
            error.code === "remote/offline" ||
            error.code === "remote/timeout" ||
            error.code === "host/timeout");
        while (index < descendants.length && selected.size < pageSize) {
          const remaining = pageSize - selected.size;
          const chunk = descendants.slice(index, index + remaining);
          index += chunk.length;
          const missingIds: string[] = [];
          for (const id of chunk) {
            lastProcessedId = id;
            const row = this.rows.get(id);
            if (row && this.threads.hasHarness(id)) {
              const isArchived = localArchives.has(id) || row.archived === true;
              if (includeArchived || !isArchived) selected.set(id, row);
            } else {
              missingIds.push(id);
            }
          }
          if (missingIds.length > 0) {
            let cursorIdx = 0;
            let transientError: unknown;
            await Promise.all(
              Array.from({ length: Math.min(4, missingIds.length) }, async () => {
                while (cursorIdx < missingIds.length && transientError === undefined) {
                  const id = missingIds[cursorIdx++];
                  if (id === undefined) break;
                  try {
                    const { thread, harnessId } = await this.readThread(id);
                    this.setRow(id, thread);
                    this.threads.setHarness(id, harnessId);
                    if (thread.archived === true) {
                      if (!localArchives.has(id)) discoveredArchived = true;
                      localArchives.add(id);
                      this.updateArchive(id, true);
                    }
                    if (includeArchived || !localArchives.has(id)) {
                      selected.set(id, thread);
                    }
                  } catch (error: unknown) {
                    if (isTransientReadError(error)) {
                      transientError ??= error;
                      break;
                    }
                    // Confirmed missing or unconfirmable descendants are skipped without aborting.
                  }
                }
              }),
            );
            if (transientError !== undefined) throw transientError;
          }
        }
        if (discoveredArchived && !selected.has(canonicalParentId)) {
          const parentRow = this.rows.get(canonicalParentId);
          if (parentRow && this.threads.hasHarness(canonicalParentId)) {
            selected.set(canonicalParentId, parentRow);
          }
        }
        await this.tree.supplement(selected, async (ancestorId) => {
          const cached = this.rows.get(ancestorId);
          if (cached && this.threads.hasHarness(ancestorId)) return cached;
          const ancestor = await this.readThread(ancestorId);
          this.setRow(ancestorId, ancestor.thread);
          this.threads.setHarness(ancestorId, ancestor.harnessId);
          if (ancestor.thread.archived === true) {
            localArchives.add(ancestorId);
            this.updateArchive(ancestorId, true);
          }
          return ancestor.thread;
        });
        const archivedSessionIds = this.workspaces.archivedSessionIds();
        const archived = new Set(archivedSessionIds);
        await this.confirmUnloadedArchiveMembers(localArchives);
        const counts = this.computeDescendantCounts(localArchives);
        const archiveCounts = this.computeArchiveDescendantCounts(localArchives);
        if (discoveredArchived) {
          this.threads
            .view(canonicalParentId)
            ?.log.setProjection("threadTreeDescendantCount", counts.get(canonicalParentId) ?? 0);
          this.threads
            .view(canonicalParentId)
            ?.log.setProjection(
              "threadTreeArchiveDescendantCount",
              archiveCounts.get(canonicalParentId) ?? 0,
            );
        }
        const items = await timing.measure("summaries", () =>
          Promise.all(
            [...selected.values()]
              .filter(
                (row) =>
                  this.threads.hasHarness(row.id) && (includeArchived || !archived.has(row.id)),
              )
              .map((row) => this.summary(row, undefined, counts, archiveCounts)),
          ),
        );
        timing.count("resultRows", items.length);
        return {
          items,
          archivedSessionIds,
          nextCursor:
            index < descendants.length
              ? encodeRemoteChildrenCursor({
                  parentSessionId: canonicalParentId,
                  includeArchived,
                  offset: index,
                  ...(lastProcessedId !== undefined ? { afterId: lastProcessedId } : {}),
                })
              : null,
        };
      }
      // Routine head-page reads serve directly from the live-synced memory catalog
      // reconciled via ChRealtime instead of firing 5+1 concurrent Host RPCs per list call.
      const canServeFromMemory =
        this.realtime !== undefined &&
        this.hostOnline &&
        !refresh &&
        !includeArchived &&
        cursor === undefined &&
        workspaceId === undefined &&
        !this.catalogDirty &&
        !this.refreshing &&
        this.headCatalog !== undefined &&
        this.headCatalog.epoch === this.hostEpoch;
      if (canServeFromMemory) {
        this.syncBackgroundRunningInteractions();
        const headIds = new Set(this.headCatalog!.headIds);
        for (const sectionMemberId of this.workspaces.sectionMemberIds()) {
          if (this.publishedCatalog?.has(sectionMemberId)) headIds.add(sectionMemberId);
        }
        const pageIds = this.tree.withAncestors(headIds);
        const archivedSessionIds = this.workspaces.archivedSessionIds();
        const archived = new Set(archivedSessionIds);
        const localArchives = new Set(this.workspaces.localArchivedSessionIds());
        await this.confirmUnloadedArchiveMembers(localArchives);
        const counts = this.computeDescendantCounts(localArchives);
        const archiveCounts = this.computeArchiveDescendantCounts(localArchives);
        const items = await timing.measure("summaries", async () => [
          ...(await Promise.all(
            [...this.rows.values()]
              .filter((row) => pageIds.has(row.id) && !archived.has(row.id))
              .map((row) => this.summary(row, undefined, counts, archiveCounts)),
          )),
          ...(await Promise.all(
            [...this.drafts.values()]
              .filter((d) => !d.canonicalId)
              .map((d) => this.draftSummary(d, false)),
          )),
        ]);
        timing.count("resultRows", items.length);
        return {
          items,
          archivedSessionIds,
          nextCursor: this.headCatalog!.nextCursor,
        };
      }
      // Explicit pages are request-local and are never joined to another browser's refresh.
      // A Workspace's page reads on until it reaches one of that Workspace's Threads.
      const scope =
        workspaceId === undefined ? undefined : this.workspaces.catalogScope(workspaceId);
      if (workspaceId !== undefined && scope === undefined)
        return {
          items: [],
          archivedSessionIds: this.workspaces.archivedSessionIds(),
          nextCursor: null,
        };
      const page = await this.refresh(
        timing,
        includeArchived,
        cursor,
        workspaceId !== undefined && scope ? { workspaceId, scope } : undefined,
      );
      if (workspaceId !== undefined) {
        const items = page?.workspaceItems ?? [];
        timing.count("resultRows", items.length);
        return {
          items,
          archivedSessionIds: this.workspaces.archivedSessionIds(),
          nextCursor: page ? nextCatalogCursor(page, includeArchived) : null,
        };
      }
      const pageIds = this.tree.withAncestors(page?.threads.map((row) => row.id) ?? []);
      const archivedSessionIds = this.workspaces.archivedSessionIds();
      const archived = new Set(archivedSessionIds);
      const localArchives = new Set(this.workspaces.localArchivedSessionIds());
      await this.confirmUnloadedArchiveMembers(localArchives);
      const counts = this.computeDescendantCounts(localArchives);
      const archiveCounts = this.computeArchiveDescendantCounts(localArchives);
      const items = await timing.measure("summaries", async () => [
        ...(await Promise.all(
          [...this.rows.values()]
            .filter((row) => pageIds.has(row.id) && (includeArchived || !archived.has(row.id)))
            .map((row) => this.summary(row, undefined, counts, archiveCounts)),
        )),
        ...(await Promise.all(
          [...this.drafts.values()]
            .filter((d) => !d.canonicalId)
            .map((d) => this.draftSummary(d, false)),
        )),
      ]);
      timing.count("resultRows", items.length);
      return {
        items,
        archivedSessionIds,
        nextCursor: page ? nextCatalogCursor(page, includeArchived) : null,
      };
    });
    rpc.register("session/create", (args) => this.create(args));
    registerProjectHarnessDefault(rpc, this.workspaces, this.catalog);
    rpc.register("codexhost/harness/inspect", (args) => {
      const params = harnessInspectParamsSchema.safeParse(args);
      if (!params.success)
        throw new RpcError("harness/invalid", "Invalid Harness inspection request");
      return this.catalog.inspect(params.data.harnessId, params.data.cwd, params.data.refresh);
    });
    rpc.register("session/fork", async (args) => {
      const request = requestOf<{ sessionId: string; atSeq?: number }>(args);
      if (
        typeof request.sessionId !== "string" ||
        !request.sessionId ||
        (request.atSeq !== undefined && (!Number.isSafeInteger(request.atSeq) || request.atSeq < 0))
      )
        throw new RpcError("session/fork-invalid", "Invalid fork request.");
      const id = this.id(request.sessionId);
      if (this.drafts.has(id))
        return forkUnavailable(id, "Send a message before forking this session.");
      const displayed = this.threads.view(id);
      if (request.atSeq !== undefined && !displayed)
        return forkUnavailable(id, "Fork history expired. Reopen the conversation.");
      const view = await this.view(id);
      if (request.atSeq !== undefined && view !== displayed)
        return forkUnavailable(id, "Fork history changed. Reopen the conversation.");
      const result = await forkChThread(this.host, view, request.atSeq);
      // A failed catalog read must not turn a confirmed fork into a rejected write.
      // The next list/notification refresh will reconcile the canonical child.
      await this.refresh().catch(() => undefined);
      return result;
    });
    rpc.register("session/handoff", async (args) => {
      const request = requestOf<{
        sessionId: string;
        atSeq?: number;
        targetHarnessId: string;
        targetModel?: string;
        targetThinkingOptionId?: string;
        targetRoleSlug?: string;
        rebindGroupMembers?: boolean;
        rebindWatches?: boolean;
        expectedGroupMember?: { roomId?: unknown; memberId?: unknown };
      }>(args);
      const rawExpected = request.expectedGroupMember;
      let expectedGroupMember: { roomId: string; memberId: string } | undefined;
      if (rawExpected !== undefined) {
        if (typeof rawExpected !== "object" || rawExpected === null || Array.isArray(rawExpected)) {
          throw new RpcError("session/handoff-invalid", "Invalid handoff request.");
        }
        const keys = Object.keys(rawExpected);
        if (
          keys.some((key) => key !== "roomId" && key !== "memberId") ||
          typeof rawExpected.roomId !== "string" ||
          !rawExpected.roomId.trim() ||
          typeof rawExpected.memberId !== "string" ||
          !rawExpected.memberId.trim()
        ) {
          throw new RpcError("session/handoff-invalid", "Invalid handoff request.");
        }
        expectedGroupMember = { roomId: rawExpected.roomId, memberId: rawExpected.memberId };
      }
      if (
        typeof request.sessionId !== "string" ||
        !request.sessionId ||
        typeof request.targetHarnessId !== "string" ||
        !request.targetHarnessId.trim() ||
        (request.atSeq !== undefined &&
          (!Number.isSafeInteger(request.atSeq) || request.atSeq < 0)) ||
        (request.targetModel !== undefined &&
          (typeof request.targetModel !== "string" || !request.targetModel.trim())) ||
        (request.targetThinkingOptionId !== undefined &&
          (typeof request.targetThinkingOptionId !== "string" ||
            !request.targetThinkingOptionId.trim())) ||
        (request.targetRoleSlug !== undefined &&
          (typeof request.targetRoleSlug !== "string" || !request.targetRoleSlug.trim())) ||
        (request.rebindGroupMembers !== undefined &&
          typeof request.rebindGroupMembers !== "boolean") ||
        (request.rebindWatches !== undefined && typeof request.rebindWatches !== "boolean")
      )
        throw new RpcError("session/handoff-invalid", "Invalid handoff request.");
      const id = this.id(request.sessionId);
      if (this.drafts.has(id))
        return handoffUnavailable(id, "Send a message before handing off this session.");
      const displayed = this.threads.view(id);
      if (request.atSeq !== undefined && !displayed)
        return handoffUnavailable(id, "Handoff history expired. Reopen the conversation.");
      const view = await this.view(id);
      if (request.atSeq !== undefined && view !== displayed)
        return handoffUnavailable(id, "Handoff history changed. Reopen the conversation.");
      const result = await handoffChThread(this.host, view, {
        ...(request.atSeq !== undefined ? { atSeq: request.atSeq } : {}),
        targetHarnessId: request.targetHarnessId,
        ...(request.targetModel !== undefined ? { targetModel: request.targetModel } : {}),
        ...(request.targetThinkingOptionId !== undefined
          ? { targetThinkingOptionId: request.targetThinkingOptionId }
          : {}),
        ...(request.targetRoleSlug !== undefined ? { targetRoleSlug: request.targetRoleSlug } : {}),
        ...(request.rebindGroupMembers !== undefined
          ? { rebindGroupMembers: request.rebindGroupMembers }
          : {}),
        ...(request.rebindWatches !== undefined ? { rebindWatches: request.rebindWatches } : {}),
        ...(expectedGroupMember !== undefined ? { expectedGroupMember } : {}),
      });
      this.handoffs.set(result.sessionId, result.handoff);
      // A failed catalog read must not turn a confirmed handoff into a rejected write.
      await this.refresh().catch(() => undefined);
      return result;
    });
    rpc.register("session/handoff/history", (args) => {
      const request = requestOf<{ sessionId: string; beforeTurn?: number }>(args);
      return readHandoffHistory(this.host, request.sessionId, request.beforeTurn);
    });
    rpc.register("session/modelCatalog", async (args) => {
      const request = requestOf<
        { sessionId?: string; refresh?: true; harnessId?: string } | undefined
      >(args);
      const refresh = request?.refresh === true;
      if (typeof request?.sessionId === "string" && request.sessionId.length > 0) {
        const draft = this.drafts.get(request.sessionId);
        if (!draft || draft.canonicalId) {
          const owner = await this.owner(request.sessionId).catch(() => undefined);
          const targetHarnessId = request?.harnessId ?? (refresh ? owner?.harnessId : undefined);
          if (owner?.owner === "external" && owner.catalog && owner.catalog.models.length > 0) {
            return this.catalog.sessionModels(
              owner.harnessId,
              owner.catalog,
              owner.effectiveModel,
              refresh,
              targetHarnessId,
            );
          }
          return this.catalog.models(refresh, targetHarnessId);
        }
      }
      return this.catalog.models(refresh, request?.harnessId);
    });
    rpc.register("session/selectModel", async (args) => {
      const { roleSlug: rawRoleSlug, ...request } = requestOf<
        ModelSelection & { sessionId: string; roleSlug?: unknown }
      >(args);
      const model = harnessModelRefFromKey(request.model);
      const draft = this.drafts.get(request.sessionId);
      if (draft && !draft.canonicalId) {
        const roleSlug = requestedRoleSlug(rawRoleSlug);
        if (draft.creating || draft.started)
          throw new RpcError("session/busy", "Draft creation is in progress.");
        const before = draft.selection;
        let inspection: HarnessInspection | undefined;
        if (before.provider !== request.provider) {
          const config = await this.preferences
            ?.configuration(request.provider)
            .catch(() => undefined);
          inspection = await this.catalog.inspect(request.provider, draft.cwd);
          if (draft.creating || draft.started || draft.selection !== before)
            throw new RpcError("session/busy", "Draft selection changed.");
          const permissionModeId = draftPermissionMode(
            request.provider,
            inspection,
            config?.permissionModeId,
          );
          delete draft.codexPlanMode;
          delete draft.permissionModeId;
          if (permissionModeId) draft.permissionModeId = permissionModeId;
        } else if (request.reasoningEffort) {
          inspection = await this.catalog
            .inspect(request.provider, draft.cwd)
            .catch(() => undefined);
          if (draft.creating || draft.started || draft.selection !== before)
            throw new RpcError("session/busy", "Draft selection changed.");
        }
        const fromRole =
          typeof roleSlug === "string" ||
          (roleSlug === undefined && draft.roleSlug && before.provider === request.provider);
        const normalized =
          typeof roleSlug === "string" || request.reasoningEffort
            ? await normalizeWebSelection(
                this.host,
                request.provider,
                model,
                request.reasoningEffort ?? undefined,
                { cwd: draft.cwd },
              )
            : undefined;
        if (draft.creating || draft.started || draft.selection !== before)
          throw new RpcError("session/busy", "Draft selection changed.");
        const selectedModel = typeof roleSlug === "string" ? (normalized?.model ?? model) : model;
        let reasoningEffort = request.reasoningEffort
          ? (normalized?.thinkingOptionId ?? request.reasoningEffort)
          : undefined;
        if (
          reasoningEffort &&
          inspection?.status === "ready" &&
          !modelSupportsThinkingOption(inspection, selectedModel, reasoningEffort) &&
          (request.provider === "codex" ||
            (!fromRole &&
              inspection.catalog.thinkingOptions.some(({ id }) => id === reasoningEffort)) ||
            !catalogModelForRef(inspection.catalog, selectedModel)?.supportedThinkingOptionIds
              ?.length)
        )
          reasoningEffort = undefined;
        const nextSelection: ModelSelection = {
          provider: request.provider,
          model: harnessModelRefKey(selectedModel),
          ...(reasoningEffort ? { reasoningEffort } : {}),
        };
        const hadRole = draft.roleSlug !== undefined;
        const previousRoleSlug = draft.roleSlug;
        const explicitThinkingClear =
          (request.reasoningEffort as string | null | undefined) === null ||
          request.reasoningEffort === "" ||
          (request.reasoningEffort !== undefined && reasoningEffort === undefined) ||
          (before.reasoningEffort !== undefined && reasoningEffort === undefined);
        draft.selection = nextSelection;
        draft.explicitSelection = true;
        if (typeof roleSlug === "string") draft.roleSlug = roleSlug;
        else if (roleSlug === null || before.provider !== request.provider) delete draft.roleSlug;
        if (nextSelection.reasoningEffort !== undefined || draft.roleSlug === undefined) {
          delete draft.thinkingCleared;
        } else if (explicitThinkingClear) {
          draft.thinkingCleared = true;
        } else if (draft.roleSlug !== previousRoleSlug) {
          delete draft.thinkingCleared;
        }
        if (before.provider !== request.provider) this.events.emit("commands/change");
        // A Role's Model choices must not overwrite the user's per-Harness new-thread defaults.
        if (!draft.roleSlug)
          await this.preferences
            ?.remember(request.provider, {
              model,
              thinkingOptionId: nextSelection.reasoningEffort,
              permissionModeId: draft.permissionModeId,
            })
            .catch(() =>
              this.events.emit(
                "codexhost/preferences-error",
                "New session defaults could not be saved.",
              ),
            );
        this.events.emit(
          "api-session/added",
          await this.draftSummary(draft, false, hadRole && draft.roleSlug === undefined),
        );
        for (const sink of this.controls) {
          const s = await this.draftSummary(draft);
          for (const [key, value] of Object.entries(s.projections.values))
            sink.push({ type: "projection", sessionId: draft.id, key, value, seq: 0 });
        }
        return {};
      }
      const owner = await this.owner(request.sessionId);
      if (owner.harnessId !== request.provider)
        throw new RpcError(
          "session/model-unavailable",
          "Start a new conversation to change Harness.",
        );
      const id = this.id(request.sessionId);
      const hostEpoch = this.hostEpoch;
      const publish = (value: unknown) => {
        const configuration = harnessModelSelectionStateSchema.parse(value);
        if (!configuration.effectiveModel)
          throw new RpcError("session/model-unavailable", "Host did not confirm the Model.");
        if (this.closed || this.hostEpoch !== hostEpoch) return configuration;
        const state = this.threads.ensure(id);
        // Reads started before this acknowledgement cannot replace its confirmed state.
        state.configurationRevision = (state.configurationRevision ?? 0) + 1;
        const selection = {
          provider: owner.harnessId,
          model: harnessModelRefKey(configuration.effectiveModel),
          ...(configuration.effectiveThinkingOptionId
            ? { reasoningEffort: configuration.effectiveThinkingOptionId }
            : {}),
        };
        const previousConfig = this.ownerConfigurations.get(id);
        this.ownerConfigurations.set(id, {
          effectiveModel: configuration.effectiveModel,
          effectiveThinkingOptionId: configuration.effectiveThinkingOptionId,
          effectivePermissionModeId: previousConfig?.effectivePermissionModeId,
        });
        state.view?.log.setProjection("modelSelection", { lastUsed: selection, next: selection });
        return configuration;
      };
      const switchedModel = !sameHarnessModelRef(owner.effectiveModel, model);
      // Unchanged native settings may not emit a confirmation notification.
      const configuration = publish(
        owner.owner === "codex" && !switchedModel
          ? {
              effectiveModel: owner.effectiveModel,
              effectiveThinkingOptionId: owner.effectiveThinkingOptionId,
            }
          : await this.host.request("codexhost/thread/model/select", {
              threadId: id,
              model,
            }),
      );
      // The live Host resolves historical IDs against the actual Session, including after a switch.
      const thinking = request.reasoningEffort;
      if (thinking && thinking !== configuration.effectiveThinkingOptionId)
        publish({
          ...configuration,
          ...harnessModelSelectionStateSchema.parse(
            await this.host.request("codexhost/thread/thinking/select", {
              threadId: id,
              thinkingOptionId: thinking,
            }),
          ),
        });
      return {};
    });
    rpc.register("session/prompt", async (args) => {
      const request = requestOf<{
        sessionId: string;
        requestId?: string;
        content: Array<{ type: string; text?: string }>;
        mode?: string;
        expectedTurnId?: string | null;
      }>(args);
      if (!this.images && request.content.some((part) => part.type !== "text"))
        throw new RpcError(
          "session/attachment-invalid",
          "Shared CH input currently accepts text only.",
        );
      const draft = this.drafts.get(request.sessionId);
      if (
        nativeCodexGoalInvocation.test(
          request.content
            .filter((part) => part.type === "text")
            .map((part) => part.text ?? "")
            .join("\n")
            .trim(),
        ) &&
        (await this.goalScope(request.sessionId)) !== "other"
      )
        throw new RpcError(
          "goal/command-required",
          "Submit /goal as a command on a local Codex Thread with native goals enabled.",
        );
      if (this.planChanges.has(this.id(request.sessionId)))
        throw new RpcError("session/busy", "Wait for Codex to confirm plan mode before sending.");
      const resolvedSessionId = this.id(request.sessionId);
      const cachedHarnessId =
        !draft || draft.canonicalId ? this.threads.harnessId(resolvedSessionId) : undefined;
      const existingOwner =
        cachedHarnessId !== undefined
          ? {
              owner: (cachedHarnessId === "codex" ? "codex" : "external") as "codex" | "external",
              harnessId: cachedHarnessId,
            }
          : !draft || draft.canonicalId
            ? await this.owner(request.sessionId)
            : undefined;
      let steerTurnId: string | undefined;
      if (request.mode === "steer") {
        const view = existingOwner && (await this.view(request.sessionId, true));
        const activeTurnId = view ? view.log.projections[WEB_ACTIVE_TURN_PROJECTION] : null;
        if (
          !existingOwner ||
          !view ||
          typeof activeTurnId !== "string" ||
          (request.expectedTurnId !== undefined && request.expectedTurnId !== activeTurnId)
        )
          throw new RpcError("remote/turn-changed", "The selected Turn has ended or changed.");
        if (
          existingOwner.owner === "external" &&
          view.thread[THREAD_STEER_STRICT_TARGET_FIELD] !== true
        )
          throw new RpcError(
            "remote/steer-unavailable",
            "This Host does not support steering with a confirmed Turn target.",
          );
        steerTurnId = activeTurnId;
      }
      // Validate/save before creating a native Thread. Only native path context crosses the Host channel.
      const prepared = this.fileInputs
        ? await this.fileInputs.prepare(this.id(request.sessionId), request.content)
        : {
            input: this.images?.prepare(request.content) ?? request.content,
            presentation: this.images?.presentation(request.content) ?? request.content,
          };
      const { input: preparedInput, presentation } = prepared;
      // Use native text inputs so Desktop can also render queue entries when
      // connected to an older Host that forwards their shape unchanged.
      const input = preparedInput.map((part) =>
        part.type === "text" ? { text_elements: [], ...part } : part,
      );
      const threadId = draft
        ? await this.commit(
            draft,
            request.content
              .filter((part) => part.type === "text")
              .map((part) => part.text ?? "")
              .join("\n"),
          )
        : this.id(request.sessionId);
      const postCommitHarnessId = this.threads.harnessId(threadId);
      const owner =
        existingOwner ??
        (postCommitHarnessId !== undefined
          ? {
              owner: (postCommitHarnessId === "codex" ? "codex" : "external") as
                "codex" | "external",
              harnessId: postCommitHarnessId,
            }
          : await this.owner(threadId));
      if (this.planChanges.has(threadId))
        throw new RpcError("session/busy", "Wait for Codex to confirm plan mode before sending.");
      let startedTurnId: string | undefined;
      if (steerTurnId) {
        await this.host.request("turn/steer", {
          threadId,
          expectedTurnId: steerTurnId,
          input,
          ...(owner.owner === "external" ? { [THREAD_STEER_STRICT_TARGET_PARAM]: true } : {}),
          ...(request.requestId ? { clientUserMessageId: request.requestId } : {}),
        });
        startedTurnId = steerTurnId;
      } else {
        const startedRaw = await this.host.request("turn/start", {
          threadId,
          input,
          ...(request.mode === "queue"
            ? { delivery: "queue", presentationInput: presentation }
            : {}),
          ...(request.requestId ? { clientUserMessageId: request.requestId } : {}),
        });
        if (typeof startedRaw === "object" && startedRaw !== null) {
          const rec = startedRaw as Record<string, unknown>;
          const turn =
            typeof rec.turn === "object" && rec.turn !== null
              ? (rec.turn as Record<string, unknown>)
              : undefined;
          if (typeof turn?.id === "string" && turn.id.length > 0) {
            startedTurnId = turn.id;
          } else if (typeof rec.turnId === "string" && rec.turnId.length > 0) {
            startedTurnId = rec.turnId;
          }
        }
      }
      if (startedTurnId) this.noteTurnSeen(threadId);
      // Record only accepted user submissions, including continuations of existing Threads.
      const row = this.rows.get(threadId);
      const confirmedProjectId = row?.projectId;
      const project =
        row?.workspaceKind === "projectless"
          ? undefined
          : ((this.workspaces.usesNativeProjects && confirmedProjectId
              ? this.workspaces.byProjectId(confirmedProjectId)
              : undefined) ?? this.workspaces.ownerOf(threadId));
      if (project) {
        try {
          this.workspaces.rememberHarness(project.workspaceId, owner.harnessId);
        } catch {
          // Sending already succeeded; a preference failure must not invite a duplicate send.
          this.events.emit(
            "codexhost/preferences-error",
            "The project's last Harness could not be saved.",
          );
        }
      }
      if (draft && !draft.started?.nativeAutoTitle && !draft.titleRequested) {
        draft.titleRequested = true;
        const row = this.rows.get(threadId);
        if (row) {
          this.titleRequests.add(threadId);
          const prompt = request.content
            .filter((part) => part.type === "text")
            .map((part) => part.text ?? "")
            .join("\n");
          void tryGenerateThreadTitle(
            this.host,
            row,
            prompt,
            owner.owner === "external",
            () => !this.closed && this.titleRequests.has(threadId),
          )
            .then(async (changed) => {
              if (changed && !this.closed) await this.refresh();
            })
            .catch(() => undefined)
            .finally(() => this.titleRequests.delete(threadId));
        }
      }
      this.fileInputs?.accepted(threadId, request.content);
      // Return HTTP 200 immediately once Host accepts the submission; live views
      // reconcile via ChRealtime (or asynchronously for already-opened legacy CDP views).
      if (this.realtime) {
        this.realtime.invalidate(threadId);
      } else if (this.threads.view(threadId)) {
        void this.view(threadId).catch(() => undefined);
      }
      const includeTurnId =
        (args as Record<PropertyKey, unknown>)[PEER_PROMPT_INCLUDE_TURN_ID] === true;
      return includeTurnId && startedTurnId !== undefined
        ? { accepted: true, turnId: startedTurnId }
        : { accepted: true };
    });
    rpc.register("session/toolOutput", async (args) => {
      const parsed = webToolOutputReferenceSchema.safeParse(requestOf(args));
      if (!parsed.success) throw new RpcError("gateway/invalid", "Invalid tool output reference.");
      const ref = parsed.data;
      const id = this.id(ref.sessionId);
      await this.readOwnership(id);
      const existingView = this.threads.view(id);
      const view = existingView?.isLoaded ? existingView : await this.view(id, true);
      return this.threads.trackPageRead(view.thread.id, view, () => view.readToolOutput(ref));
    });
    rpc.register("session/attachment", async (args) => {
      const { sessionId, attachmentId } = requestOf<{ sessionId: string; attachmentId: string }>(
        args,
      );
      const view = await this.view(sessionId, true);
      if (!this.attachments)
        throw new RpcError("session/attachment-not-found", "Image previews are unavailable.");
      return this.attachments.readAsync(
        view,
        attachmentId,
        view.ownerSnapshot?.queue?.items.map((item) => item.input),
      );
    });
    rpc.register("session/updateQueue", async (args) => {
      const request = requestOf<{
        sessionId: string;
        itemId: string;
        action:
          | { kind: "edit"; content: Array<{ type: string; text?: string }> }
          | { kind: "remove" }
          | { kind: "steer" };
      }>(args);
      const threadId = this.id(request.sessionId);
      if (this.drafts.has(threadId))
        throw new RpcError("session/queue-item-not-found", "Queued message is no longer pending.");
      return this.runQueuedOperation(threadId, async () => {
        await this.readOwnership(threadId);
        if (request.action.kind === "edit") {
          await this.host.request("thread/queue/update", {
            threadId,
            queuedSubmissionId: request.itemId,
            input: request.action.content.map((part) =>
              part.type === "text" ? { text_elements: [], ...part } : part,
            ),
            presentationInput: request.action.content,
          });
        } else if (request.action.kind === "remove") {
          const result = await this.host.request<{ deleted: boolean }>("thread/queue/delete", {
            threadId,
            queuedSubmissionId: request.itemId,
          });
          if (!result.deleted)
            throw new RpcError(
              "session/queue-item-not-found",
              "Queued message is no longer pending.",
            );
        } else {
          await this.host.request("codexhost/thread/queue/send-now", {
            threadId,
            itemId: request.itemId,
          });
        }
        return this.acknowledgeQueueMutation(threadId);
      });
    });
    rpc.register("codexhost/reorderQueue", async (args) => {
      const request = requestOf<{ sessionId?: unknown; itemIds?: unknown } | null>(args);
      const session = hostThreadIdSchema.safeParse(request?.sessionId);
      const ids = queueReorderItemIdsSchema.safeParse(request?.itemIds);
      if (!session.success || !ids.success)
        throw new RpcError("session/queue-reorder-invalid", "Invalid queued message order.");
      const threadId = this.id(session.data);
      return this.runQueuedOperation(threadId, async () => {
        await this.owner(threadId);
        const view = await this.view(threadId, true);
        if (view.thread.canAcceptDirectInput === false || !view.ownerSnapshot?.queue)
          throw new RpcError(
            "session/queue-reorder-unsupported",
            "This queue cannot be reordered.",
          );
        await this.host.request("thread/queue/reorder", {
          threadId,
          queuedSubmissionIds: ids.data,
        });
        return this.acknowledgeQueueMutation(threadId);
      });
    });
    rpc.register("codexhost/editQueueItem", async (args) => {
      const request = requestOf<{ sessionId?: unknown; itemId?: unknown; revision?: unknown }>(
        args,
      );
      if (
        typeof request.sessionId !== "string" ||
        !request.sessionId ||
        typeof request.itemId !== "string" ||
        !request.itemId ||
        typeof request.revision !== "string" ||
        !request.revision
      )
        throw new RpcError("session/queue-edit-invalid", "Invalid queued message edit request.");
      const threadId = this.id(request.sessionId);
      if (this.drafts.has(threadId))
        throw new RpcError("session/queue-item-not-found", "Queued message is no longer pending.");
      const itemId = request.itemId;
      const revision = request.revision;
      return this.runQueuedOperation(threadId, async () => {
        if (this.closed) throw new RpcError("host/offline", "The Web connection is closed.");
        const ownership = await this.readOwnership(threadId);
        if (!this.rows.has(threadId) && !this.threads.view(threadId)) await this.refresh();
        const row = this.rows.get(threadId) ?? this.threads.view(threadId)?.thread;
        if (!row)
          throw new RpcError(
            "session/not-found",
            "Open this Thread before editing its queued messages.",
          );
        if (row.canAcceptDirectInput === false)
          throw new RpcError("session/queue-edit-unsupported", "This Thread is read-only.");
        const allowsAttachments = Boolean(
          this.fileInputs && !row.parentThreadId && !this.attachmentThreadError(threadId),
        );
        if (ownership.owner === "codex")
          await this.host.request("thread/resume", { threadId, excludeTurns: true });
        return takeQueuedItemForEdit({
          host: this.host,
          threadId,
          itemId,
          revision,
          allowsAttachments,
          ...(this.fileInputs ? { fileInputs: this.fileInputs } : {}),
          refreshView: async () => {
            await this.view(threadId, true);
          },
          invalidateView: () => {
            this.realtime?.invalidate(threadId);
          },
        });
      });
    });
    rpc.register("session/cancel", async (args) => {
      const { sessionId } = requestOf<{ sessionId: string }>(args);
      const view = await this.view(sessionId);
      const turnId =
        view.ownerSnapshot?.activeTurnId ??
        view.thread.turns.find((value) => value.status === "inProgress")?.id;
      if (!turnId) {
        if (view.thread.status.type === "active")
          throw new RpcError(
            "session/stop-unavailable",
            "CH reports active work, but no interruptible parent Turn is available.",
          );
        return { accepted: true };
      }
      await this.host.request("turn/interrupt", {
        threadId: this.id(sessionId),
        turnId,
      });
      return { accepted: true };
    });
    rpc.register("session/rename", async (args) => {
      const request = requestOf<{ sessionId: string; title: string }>(args);
      const id = this.id(request.sessionId);
      this.titleRequests.delete(id);
      await this.readOwnership(id);
      await this.host.request("thread/name/set", {
        threadId: id,
        name: request.title,
      });
      const existing = this.threads.view(id);
      if (existing) {
        const view = await this.view(id).catch(() => existing);
        this.messageSearch.updateSessionMetadata(id, { sessionTitle: request.title });
        return { title: request.title, seq: view.log.lastSeq };
      }
      const cachedRow = this.rows.get(id);
      if (cachedRow) {
        const updated = { ...cachedRow, name: request.title };
        this.setRow(id, updated);
        this.messageSearch.updateSessionMetadata(id, { sessionTitle: request.title });
        await this.confirmUnloadedArchiveMembers();
        const counts = this.computeDescendantCounts();
        const archiveCounts = this.computeArchiveDescendantCounts();
        const seq = this.publishDroppedCatalog(updated, counts, archiveCounts) ?? 0;
        this.publishedCatalog?.set(id, this.catalogKey(updated, counts, archiveCounts));
        this.events.emit(
          "api-session/added",
          await this.summary(updated, undefined, counts, archiveCounts),
        );
        return { title: request.title, seq };
      }
      this.messageSearch.updateSessionMetadata(id, { sessionTitle: request.title });
      return { title: request.title, seq: 0 };
    });
    rpc.register("session/search", async (args) => {
      const req = requestOf<{ query?: unknown; scope?: unknown }>(args);
      const rawQuery = typeof req.query === "string" ? req.query : "";
      const messagesOnly = req.scope === "messages";
      const limit = 20;
      const hiddenVisibility =
        (await this.ensureHiddenGroupVisibility?.()) ?? this.hiddenGroupVisibilityProvider?.();
      const archivedIds = new Set(this.workspaces.localArchivedSessionIds());
      const fullScanConfirmed = this.fullArchivedScanned && !this.catalogDirty;
      const ghostIds = new Set<string>();

      type SessionSearchItemPayload =
        | {
            sessionId: string;
            snippet: string;
            role: "user" | "assistant";
            messageId?: string;
            matchKind: "message";
            sessionTitle?: string;
            archived?: boolean;
            updatedAt?: number;
          }
        | { sessionId: string; snippet: string };

      const messageHits: SessionSearchItemPayload[] = [];
      let messageHasMore = false;

      if (rawQuery.trim().length > 0) {
        const fts = this.messageSearch.search(rawQuery, {
          limit,
          allowSession: (sessionId) => {
            if (hiddenVisibility?.hiddenIds.has(sessionId) === true) return false;
            const row = this.rows.get(sessionId);
            if (row !== undefined) {
              return this.isIndexableMainThread(row);
            }
            if (fullScanConfirmed && !archivedIds.has(sessionId)) {
              return false;
            }
            return true;
          },
          onRejectedSession: (sessionId) => {
            if (hiddenVisibility?.hiddenIds.has(sessionId) === true) {
              ghostIds.add(sessionId);
              return;
            }
            const row = this.rows.get(sessionId);
            if (row !== undefined) {
              if (!this.isIndexableMainThread(row)) ghostIds.add(sessionId);
              return;
            }
            if (fullScanConfirmed && !archivedIds.has(sessionId)) {
              ghostIds.add(sessionId);
            }
          },
        });
        messageHasMore = fts.hasMore;
        for (const hit of fts.items) {
          const row = this.rows.get(hit.sessionId);
          const sessionTitle = row !== undefined ? threadListTitle(row) : hit.sessionTitle;
          const archived =
            (row !== undefined ? row.archived === true : hit.archived === true) ||
            archivedIds.has(hit.sessionId);
          const updatedAt = row !== undefined ? threadRecencyMs(row) : hit.updatedAt;
          messageHits.push({
            sessionId: hit.sessionId,
            snippet: hit.snippet,
            role: hit.role,
            ...(hit.messageId !== undefined ? { messageId: hit.messageId } : {}),
            matchKind: "message",
            ...(messagesOnly
              ? {
                  ...(sessionTitle !== undefined ? { sessionTitle } : {}),
                  archived,
                  ...(updatedAt !== undefined ? { updatedAt } : {}),
                }
              : {}),
          });
        }
        if (ghostIds.size > 0) {
          queueMicrotask(() => {
            if (this.closed) return;
            for (const ghostId of ghostIds) {
              this.messageSearch.deleteSession(ghostId);
            }
          });
        }
      }

      if (messagesOnly) {
        return {
          items: messageHits,
          hasMore: messageHasMore,
        };
      }

      const needle = rawQuery.toLowerCase();
      const titleHits: SessionSearchItemPayload[] = [];
      const titleSeen = new Set<string>();
      for (const row of this.rows.values()) {
        if (!this.isIndexableMainThread(row)) continue;
        const snippet = threadListTitle(row);
        if (snippet.toLowerCase().includes(needle)) {
          titleSeen.add(row.id);
          titleHits.push({ sessionId: row.id, snippet });
        }
      }
      const combined = [
        ...titleHits,
        ...messageHits.filter((item) => !titleSeen.has(item.sessionId)),
      ];
      return {
        items: combined.slice(0, limit),
        hasMore: messageHasMore || combined.length > limit,
      };
    });
    rpc.register("session/projections", async (args) => {
      const { sessionId } = requestOf<{ sessionId: string }>(args);
      const draft = this.drafts.get(sessionId);
      return draft && !draft.canonicalId
        ? (await this.draftSummary(draft)).projections
        : (await this.view(sessionId, true)).log.projectionBaseline();
    });
    rpc.register("session/page", async (args) => {
      const req = requestOf<{
        address: { sessionId: string };
        throughSeq: number;
        beforeSeq?: number;
        maxMessages?: number;
      }>(args);
      const existingView = this.threads.view(this.id(req.address.sessionId));
      const view = existingView?.isLoaded
        ? existingView
        : await this.view(req.address.sessionId, true);
      const page = await this.threads.trackPageRead(view.thread.id, view, () =>
        view.olderPage(req.throughSeq, req.beforeSeq, req.maxMessages),
      );
      this.syncMessageSearch(view);
      return {
        ...page,
        records: toolOutputRecords(
          view.log,
          page.records as Array<{ type: "event"; event: WireEvent }>,
        ),
      };
    });
    const isRemoteHostCaller = (context: {
      relay: boolean;
      auth?: { local: boolean } | undefined;
      loopback?: boolean | undefined;
    }): boolean =>
      context.relay ||
      (context.auth !== undefined ? !context.auth.local : context.loopback === false);

    rpc.register("session/workspacePathApplications", async (args, context) => {
      // Like opening, the list describes the Host desktop; relayed and remote callers do not see it.
      if (isRemoteHostCaller(context) || !this.fileApplications) return [];
      const { path } = requestOf<{ path: unknown }>(args);
      return this.fileApplications(path);
    });
    rpc.register("session/openWorkspacePath", async (args, context) => {
      if (isRemoteHostCaller(context))
        throw new RpcError(
          "session/open-unavailable",
          "Remote connections cannot open Host files.",
        );
      const request = requestOf<{
        sessionId?: string;
        path: string;
        action?: string;
        application?: string;
      }>(args);
      if (
        typeof request.sessionId !== "string" ||
        request.sessionId.length === 0 ||
        request.sessionId.startsWith("web-remote:") ||
        request.sessionId.startsWith("remote-control:")
      ) {
        throw new RpcError(
          "session/open-unavailable",
          "Opening Host files requires a local session.",
        );
      }
      const workspaceRoot =
        this.fileWorkspaceRoot(request.sessionId) ??
        (await this.ensureLocalWorkspaceRoot(request.sessionId));
      if (workspaceRoot === undefined) {
        throw new RpcError(
          "session/open-unavailable",
          "Opening Host files requires a known local session.",
        );
      }
      if (request.action !== undefined && request.action !== "reveal")
        throw new RpcError("session/open-unavailable", "Unsupported open action.");
      if (!this.openFile)
        throw new RpcError("session/open-unavailable", "The native launcher is unavailable.");
      return this.openFile(
        request.path,
        request.action,
        request.action === "reveal" ? undefined : request.application,
      );
    });
    for (const [method, archived] of [
      ["workspace/archiveSession", true],
      ["workspace/unarchiveSession", false],
      ["session/archive", true],
      ["session/unarchive", false],
    ] as const)
      rpc.register(method, async (args) => {
        const { sessionId, scope } = requestOf<{
          sessionId: string;
          scope?: "single" | "tree";
        }>(args);
        const id = this.id(sessionId);
        if (scope !== undefined && scope !== "single" && scope !== "tree")
          throw new RpcError("session/archive-invalid", "Invalid archive scope.");
        this.archiveOperations.delete(id);
        let partialError: RpcError | undefined;
        try {
          if (scope === "single") {
            const outcome = await this.setArchived(id, archived);
            if (
              outcome !== "deleted" &&
              this.workspaces.localArchivedSessionIds().includes(id) !== archived
            )
              throw new RpcError(
                "session/archive-unconfirmed",
                "The requested archive state was not confirmed.",
              );
          } else {
            try {
              await this.tree.archive(
                id,
                archived,
                new Set(this.workspaces.localArchivedSessionIds()),
                (member) => this.setArchived(member, archived, archived && member !== id),
                this.archiveForkParents(),
                // A restore or newer root operation can supersede the root outcome while
                // descendants are still running; omit it so the client falls back to its snapshot.
                (outcome) =>
                  outcome === "deleted" ||
                  (this.workspaces.localArchivedSessionIds().includes(id) &&
                    !this.archiveOperations.has(id)),
              );
            } catch (error) {
              if (!(error instanceof RpcError) || error.code !== "session/archive-partial")
                throw error;
              partialError = error;
            }
          }
        } finally {
          await this.refresh().catch(() => undefined);
        }
        if (partialError !== undefined) {
          const details = partialError.details as Record<string, unknown>;
          if (
            details.parentArchived === true &&
            !(
              this.workspaces.localArchivedSessionIds().includes(id) &&
              !this.archiveOperations.has(id)
            )
          ) {
            const rest = { ...details };
            delete rest.parentArchived;
            throw new RpcError(partialError.code, partialError.message, rest);
          }
          throw partialError;
        }
        return method.startsWith("workspace/")
          ? { archivedSessionIds: this.workspaces.archivedSessionIds() }
          : {};
      });
    for (const method of ["workspace/deleteSession", "session/delete"] as const)
      rpc.register(method, async (args) => {
        const { sessionId } = requestOf<{ sessionId: string }>(args);
        await this.deleteSession(sessionId);
        return {};
      });
    streams.register("session/control", async (_args, sink) => {
      const projections: Record<string, unknown> = {};
      for (const draft of this.drafts.values())
        if (!draft.canonicalId) {
          const summary = await this.draftSummary(draft);
          if (!draft.canonicalId) projections[draft.id] = summary.projections;
        }
      if (sink.closed || this.closed) return;
      // Draft metadata can yield. Capture live state and subscribe only after
      // it settles, in one synchronous step: the client requires the baseline
      // before any delta, and changes during preparation belong in that baseline.
      for (const [id, view] of this.threads.views()) {
        const baseline = view.log.projectionBaseline();
        projections[id] = {
          ...baseline,
          values: globalProjectionValues(baseline.values),
        };
      }
      const wasIdle = !this.hasActiveClients();
      this.controls.add(sink);
      sink.onClose(() => this.controls.delete(sink));
      if (wasIdle) this.syncIfStaleOnClientConnect();
      sink.push({ type: "baseline", value: { projections } });
      // Dropped views stay out of `baseline` so `ProjectionStore.seed` does not
      // clear non-catalog global projections; replay current catalog values as
      // live frames above the retired sequence watermark instead.
      const droppedIds = this.threads.droppedViewIds();
      if (droppedIds.length > 0) await this.confirmUnloadedArchiveMembers();
      const droppedDescendantCounts =
        droppedIds.length > 0 ? this.computeDescendantCounts() : undefined;
      const droppedArchiveCounts =
        droppedIds.length > 0 ? this.computeArchiveDescendantCounts() : undefined;
      for (const id of droppedIds) {
        if (sink.closed) break;
        const row = this.rows.get(id);
        const seq = row ? this.threads.reserveDroppedProjectionSeq(id) : undefined;
        if (!row || seq === undefined) continue;
        for (const [key, value] of Object.entries(
          this.catalogProjections(row, droppedDescendantCounts, droppedArchiveCounts),
        ))
          sink.push({ type: "projection", sessionId: id, key, value, seq });
      }
    });
    streams.register("session/follow", async (args, sink) => {
      const request = requestOf<{ address: { sessionId: string }; assistantStream?: boolean }>(
        args,
      );
      const draft = this.drafts.get(request.address.sessionId);
      if (draft && !draft.canonicalId) {
        const summary = await this.draftSummary(draft);
        sink.push({
          type: "snapshot",
          header: {
            version: 4,
            id: draft.id,
            createdAt: draft.createdAt,
            cwd: draft.cwd,
            isSeeded: false,
            agentPreset: "standard",
          },
          cursor: -1,
          records: [],
          hasMore: false,
          projections: summary.projections,
          assistantStream: { revision: 0 },
        });
        return;
      }
      const threadId = this.id(request.address.sessionId);
      const unfollow = this.realtime?.follow(threadId);
      sink.onClose(() => unfollow?.());
      const cachedState = this.threads.get(threadId);
      const cachedView =
        this.realtime &&
        cachedState?.followedOnce &&
        cachedState.view?.isLoaded &&
        (!cachedState.reading || cachedState.swrReading)
          ? cachedState.view
          : undefined;
      const scheduleFollowUsage = (targetView: ChThreadHistory) => {
        const usageTimer = setImmediate(() => {
          if (
            sink.closed ||
            this.closed ||
            this.threads.view(threadId) !== targetView ||
            !targetView.log.hasFollowers
          )
            return;
          this.loadUsage(targetView, false);
        });
        sink.onClose(() => clearImmediate(usageTimer));
      };
      if (cachedView) {
        const followAt = Date.now();
        cachedState!.historyReadAt = followAt;
        scheduleFollowUsage(cachedView);
        cachedView.log.follow(toolOutputSink(cachedView.log, sink), request);
        // Push the cached window immediately (SWR) and reconcile against Host in the background
        // so changes made while unfollowed stream in cursor order without blocking first paint.
        const onReconcileError = (error: unknown) => {
          if (sink.closed || this.closed) return;
          sink.fail(
            error instanceof RpcError ? error.code : "host/disconnected",
            error instanceof Error ? error.message : "CH is unavailable; refresh to reconnect.",
            error instanceof RpcError ? error.details : undefined,
          );
        };
        if (cachedState?.swrReading && cachedState.reading) {
          void cachedState.reading.catch(onReconcileError);
        } else {
          // Schedule via setImmediate so rapid switch-away / immediate sink close cancels
          // cleanly before issuing a Host snapshot, matching prefetchOlder().
          const reconcile = setImmediate(() => {
            if (
              sink.closed ||
              this.closed ||
              this.threads.view(threadId) !== cachedView ||
              !cachedView.log.hasFollowers
            )
              return;
            void this.view(request.address.sessionId, false, {
              swr: true,
              expectedView: cachedView,
            }).catch(onReconcileError);
          });
          sink.onClose(() => clearImmediate(reconcile));
        }
        const prefetch = setImmediate(() => {
          if (!sink.closed && !this.closed) void cachedView.prefetchOlder().catch(() => {});
        });
        sink.onClose(() => clearImmediate(prefetch));
        return;
      }
      // A read started before follow can miss changes made before subscription.
      // Reconcile after that read instead of adopting its potentially stale queue.
      const view = await this.view(request.address.sessionId, !this.realtime, {
        deferUsage: true,
      });
      // Reopening a Thread must not retain a snapshot that went stale while it
      // had no realtime follower. The initial open already has a read in flight.
      const tracked = this.threads.get(view.thread.id);
      if (tracked && tracked.view === view) tracked.followedOnce = true;
      scheduleFollowUsage(view);
      view.log.follow(toolOutputSink(view.log, sink), request);
      // Publish first; prefetch just one older page, never drain all history.
      const prefetch = setImmediate(() => {
        if (!sink.closed && !this.closed) void view.prefetchOlder().catch(() => {});
      });
      sink.onClose(() => clearImmediate(prefetch));
      if (this.realtime) return;
      let busy = false;
      const poll = setInterval(() => {
        if (busy || sink.closed) return;
        busy = true;
        void this.view(view.thread.id, true)
          .catch(() => sink.fail("host/disconnected", "CH is unavailable; refresh to reconnect."))
          .finally(() => {
            busy = false;
          });
      }, 1500);
      poll.unref();
      sink.onClose(() => clearInterval(poll));
    });
    let previousEventClients = this.events.clientCount;
    this.stopClientCountWatch = this.events.onClientCountChange((count) => {
      const becameActive = previousEventClients === 0 && count > 0;
      previousEventClients = count;
      if (becameActive) this.syncIfStaleOnClientConnect();
    });
    this.timer = setInterval(() => {
      if (!this.hasActiveClients()) return;
      this.runPeriodicSync();
    }, 10000);
    this.timer.unref();
    this.idleViewTimer = setInterval(() => {
      this.threads.discardIdleViews(
        Date.now(),
        (id) =>
          this.rows.get(id)?.status.type === "active" || Boolean(this.interactions?.hasPending(id)),
      );
    }, 60_000);
    this.idleViewTimer.unref();
  }

  private currentGoalView(view: ChThreadHistory): boolean {
    const id = view.thread.id;
    const row = this.rows.get(id) ?? view.thread;
    return (
      !this.closed &&
      this.hostOnline &&
      this.threads.view(id) === view &&
      this.threads.harnessId(id) === "codex" &&
      !this.workspaces.isArchived(id) &&
      !row.archived &&
      !row.parentThreadId &&
      row.canAcceptDirectInput !== false &&
      !view.thread.archived &&
      !view.thread.parentThreadId &&
      view.thread.canAcceptDirectInput !== false
    );
  }

  private async supportsDraftGoals(): Promise<boolean> {
    const features = await this.host.request<{ data?: { name: string; enabled: boolean }[] }>(
      "experimentalFeature/list",
      {},
    );
    return features.data?.some((feature) => feature.name === "goals" && feature.enabled) === true;
  }

  private async goalScope(sessionId: string): Promise<"local" | "draft" | "unavailable" | "other"> {
    const draft = this.drafts.get(sessionId);
    if (draft && !draft.canonicalId)
      return draft.selection.provider !== "codex"
        ? "other"
        : this.closed || !this.hostOnline
          ? "unavailable"
          : "draft";
    const id = this.id(sessionId);
    if (!id || id.startsWith("draft-") || id.startsWith("web-remote:")) return "other";
    let harness = this.threads.harnessId(id);
    if (!harness && this.hostOnline && !this.closed) {
      const reply = await this.host
        .request<{ threads: unknown[] }>("codexhost/thread/ownership/list", { threadIds: [id] })
        .catch(() => undefined);
      const owner = threadOwnershipSchema.safeParse(reply?.threads?.[0]);
      if (owner.success && owner.data.threadId === id && owner.data.owner === "codex")
        harness = "codex";
    }
    if (harness !== "codex") return "other";
    const row = this.rows.get(id) ?? this.threads.view(id)?.thread;
    return this.closed ||
      !this.hostOnline ||
      row?.parentThreadId ||
      row?.archived ||
      this.workspaces.isArchived(id) ||
      row?.canAcceptDirectInput === false
      ? "unavailable"
      : "local";
  }

  registerCommands(rpc: RpcRegistry): void {
    this.skills.register(rpc);
    const native = new ChHarnessCommands(this.host, async (sessionId) => {
      const id = this.id(sessionId);
      if (
        typeof sessionId !== "string" ||
        !sessionId ||
        (this.drafts.has(sessionId) && !this.drafts.get(sessionId)?.canonicalId)
      )
        throw new RpcError("command/unavailable", "Commands require an existing Thread.");
      if (this.closed || !this.hostOnline)
        throw new RpcError("host/offline", "The Host is disconnected.");
      const [, { thread }] = await Promise.all([
        this.readOwnership(id),
        this.host.request<{ thread: ChThread }>("thread/read", {
          threadId: id,
          includeTurns: false,
        }),
      ]);
      if (thread.id !== id || thread.parentThreadId || thread.canAcceptDirectInput === false)
        throw new RpcError("command/unavailable", "Commands require an editable local Thread.");
      return thread;
    });
    rpc.register("codexhost/threadCommands", (args) => {
      const { sessionId } = requestOf<{ sessionId: string }>(args);
      const draft = this.drafts.get(sessionId);
      if (draft && !draft.canonicalId) {
        const harnessId = draft.selection.provider;
        if (!harnessId)
          throw new RpcError("command/unavailable", "Select an Agent before inspecting commands.");
        if (this.closed || !this.hostOnline)
          throw new RpcError("host/offline", "The Host is disconnected.");
        return native.inspectDraft(harnessId, draft.cwd);
      }
      return native.inspect(sessionId);
    });
    rpc.register("codexhost/executeThreadCommand", (args) => {
      const { sessionId, commandId } = requestOf<{ sessionId: string; commandId: string }>(args);
      return native.execute(sessionId, commandId);
    });
    rpc.register("permissionPresets/catalog", () => ({
      options: [],
      defaultOptions: [],
      defaultPreset: "",
    }));
    // /model is a client-owned contribution backed by the model-selection API,
    // not an executable Host command. Advertising it here breaks the menu roster.
    rpc.register("commands/list", async (args) => {
      const id = String(args.agentId ?? "");
      const commands =
        this.codexPlanSelection(id) !== undefined &&
        !this.closed &&
        this.hostOnline &&
        (await this.supportsCodexPlanMode()) &&
        this.codexPlanSelection(id) !== undefined
          ? [permissionCommand, codexPlanCommand]
          : [permissionCommand];
      try {
        const scope = await this.goalScope(id);
        if (
          scope === "draft" &&
          (await this.supportsDraftGoals()) &&
          (await this.goalScope(id)) === "draft"
        )
          return [...commands, goalCommand];
        if (scope === "local") {
          const state = nativeCodexGoalResultSchema.safeParse(
            await this.host.request(NATIVE_CODEX_GOAL_METHOD, {
              threadId: this.id(id),
              action: "get",
            }),
          );
          if (state.success) return [...commands, goalCommand];
        }
      } catch {
        // An older Host, a disabled feature, or an unavailable Thread has no Goal row.
      }
      return commands;
    });
    rpc.register("commands/execute", async (args) => {
      const id = String(args.agentId ?? "");
      const line = String(args.line ?? "").trim();
      const draft = this.drafts.get(id);
      const plan = /^\/plan(?:\s+([\s\S]*))?$/u.exec(line.trim());
      if (plan) {
        const threadId = this.id(id);
        const unboundDraft = draft && !draft.canonicalId ? draft : undefined;
        const current = this.codexPlanSelection(id);
        // External Harness slash commands have their own route and catalogs.
        if (current === undefined) return undefined;
        if (Array.isArray(args.submittedAttachments) && args.submittedAttachments.length > 0)
          throw new RpcError("session/plan-attachments", "Remove attachments before using /plan.");
        if (!this.realtime || this.closed || !this.hostOnline)
          throw new RpcError(
            "session/plan-unavailable",
            "The native Codex connection is unavailable.",
          );
        const action = plan[1];
        if (action !== undefined && action !== "on" && action !== "off")
          throw new RpcError("session/plan-argument", "Use /plan, /plan on, or /plan off.");
        if (unboundDraft) {
          if (!(await this.supportsCodexPlanMode()))
            throw new RpcError(
              "session/plan-unavailable",
              "This Codex version does not support plan mode.",
            );
          if (
            this.drafts.get(id) !== unboundDraft ||
            this.closed ||
            !this.hostOnline ||
            unboundDraft.creating ||
            unboundDraft.canonicalId ||
            unboundDraft.selection.provider !== "codex"
          )
            throw new RpcError("session/busy", "Draft selection changed.");
          const active = action === undefined ? !unboundDraft.codexPlanMode : action === "on";
          unboundDraft.codexPlanMode = active;
          for (const sink of this.controls)
            sink.push({
              type: "projection",
              sessionId: id,
              key: "codexPlanMode",
              value: active,
              seq: 0,
            });
        } else {
          await this.selectCodexPlanMode(
            threadId,
            action === undefined ? !current : action === "on",
          );
        }
        return { commandId: randomUUID(), result: { kind: "success" } };
      }
      if (nativeCodexGoalInvocation.test(line)) {
        const scope = await this.goalScope(id);
        if (scope === "other") return undefined;
        if (scope === "unavailable")
          throw new RpcError("goal/unavailable", "Goals require an editable local Codex Thread.");
        if (Array.isArray(args.submittedAttachments) && args.submittedAttachments.length)
          throw new RpcError("goal/attachments", "/goal only accepts text.");
        const operation = parseGoalArguments(line.slice("/goal".length).trim());
        let threadId = this.id(id);
        if (scope === "draft") {
          const draft = this.drafts.get(id);
          if (operation.action !== "create")
            throw new RpcError("goal/objective-required", "Enter an objective: /goal <objective>.");
          const validated = nativeCodexGoalRequestSchema.safeParse({ threadId: id, ...operation });
          if (!validated.success)
            throw new RpcError(
              "goal/invalid-arguments",
              validated.error.issues[0]?.message ?? "Invalid goal objective.",
            );
          if (!(await this.supportsDraftGoals()))
            throw new RpcError(
              "goal/unavailable",
              "Native goals are not enabled in this Codex version.",
            );
          if (
            !draft ||
            this.drafts.get(id) !== draft ||
            draft.selection.provider !== "codex" ||
            this.closed ||
            !this.hostOnline ||
            draft.creating ||
            draft.started
          )
            throw new RpcError("session/busy", "Draft selection changed.");
          threadId = await this.commit(draft, operation.objective!);
        }
        const view = await this.view(threadId, true);
        const read = operation.action === "get" ? this.nativeGoals.beginRead(view) : undefined;
        const { goal } = nativeCodexGoalResultSchema.parse(
          await this.host
            .request(NATIVE_CODEX_GOAL_METHOD, { threadId, ...operation })
            .catch((error: unknown) => {
              if (
                error instanceof RpcError &&
                (error.code === "host/method-unavailable" ||
                  ("hostCode" in error.details && error.details.hostCode === -32601) ||
                  /goals feature is disabled|ephemeral thread does not support goals/iu.test(
                    error.message,
                  ))
              )
                throw new RpcError(
                  "goal/unavailable",
                  "This Codex Thread does not support native goals.",
                );
              throw error;
            }),
        );
        const commandId = randomUUID();
        if (this.currentGoalView(view)) this.nativeGoals.confirm(view, goal, read);
        const visible = operation.action === "get" ? view.log.projections.codexGoal : undefined;
        const text = goalReceipt(
          visible ? (visible as { goal: typeof goal }).goal : goal,
          operation.action === "clear",
        );
        const log = view?.log;
        log?.append("command/run", { commandId, name: "goal", source: { kind: "user" } });
        log?.append("command/done", { commandId, kind: "success", text });
        return { commandId, result: { kind: "success", text } };
      }
      const match = /^\/permission\s+(.+)$/u.exec(line);
      if (!match) return undefined;
      const modeId = match[1] ?? "";
      const harnessId =
        draft && !draft.canonicalId
          ? draft.selection.provider
          : (await this.readOwnership(id)).harnessId;
      const inspection = await this.catalog.inspect(
        harnessId,
        draft?.cwd ?? this.rows.get(this.id(id))?.cwd,
      );
      const mode =
        inspection.status === "ready"
          ? inspection.permissionModes?.modes.find((value) => value.id === modeId)
          : undefined;
      if (!mode)
        throw new RpcError(
          "session/permission-unavailable",
          "Mode not advertised by this Harness.",
        );
      if (draft && !draft.canonicalId) {
        if (draft.creating || draft.started || draft.selection.provider !== harnessId)
          throw new RpcError("session/busy", "Draft selection changed.");
        const modelRef = harnessModelRefFromKey(draft.selection.model);
        const before = draft.selection;
        let selectionChanged = false;
        if (
          before.reasoningEffort &&
          inspection.status === "ready" &&
          !modelSupportsThinkingOption(inspection, modelRef, before.reasoningEffort)
        ) {
          const normalized = await normalizeWebSelection(
            this.host,
            harnessId,
            modelRef,
            before.reasoningEffort,
            { cwd: draft.cwd },
          );
          if (draft.creating || draft.started || draft.selection !== before)
            throw new RpcError("session/busy", "Draft selection changed.");
          if (
            normalized.thinkingOptionId &&
            normalized.thinkingOptionId !== before.reasoningEffort
          ) {
            draft.selection = { ...before, reasoningEffort: normalized.thinkingOptionId };
            selectionChanged = true;
          } else if (
            !draft.roleSlug &&
            inspection.catalog.thinkingOptions.some(({ id }) => id === before.reasoningEffort)
          ) {
            const { reasoningEffort: _unsupported, ...rest } = before;
            draft.selection = rest;
            selectionChanged = true;
          }
        }
        draft.permissionModeId = modeId;
        if (!draft.roleSlug)
          await this.preferences
            ?.remember(harnessId, {
              model: modelRef,
              thinkingOptionId: draft.selection.reasoningEffort,
              permissionModeId: modeId,
            })
            .catch(() =>
              this.events.emit(
                "codexhost/preferences-error",
                "New session defaults could not be saved.",
              ),
            );
        for (const sink of this.controls) {
          sink.push({
            type: "projection",
            sessionId: id,
            key: "permissions",
            value: { currentValue: modeId },
            seq: 0,
          });
          if (selectionChanged)
            sink.push({
              type: "projection",
              sessionId: id,
              key: "modelSelection",
              value: { lastUsed: null, next: draft.selection },
              seq: 0,
            });
        }
      } else {
        await this.host.request("codexhost/thread/permission-mode/select", {
          threadId: this.id(id),
          permissionModeId: modeId,
        });
        await this.view(id);
      }
      return { commandId: randomUUID(), result: { kind: "success", text: mode.label } };
    });
  }
  registerImport(rpc: RpcRegistry): void {
    rpc.register("codexhost/importSources", () =>
      this.host.request("codexhost/harness/session-import/sources", {}),
    );
    rpc.register("codexhost/importCandidates", (args) =>
      this.host.request("codexhost/harness/session-import/list", requestOf(args)),
    );
    rpc.register("codexhost/import", async (args) => {
      const result = await this.host.request<{ threadId: string }>(
        "codexhost/harness/session-import/import",
        requestOf(args),
      );
      // The Host mapping is committed; a failed catalog read cannot reject that write.
      await this.refresh().catch(() => undefined);
      return result;
    });
  }
  async importRecent(limit: number): Promise<number> {
    void limit;
    throw new RpcError("host/import-explicit", "CH imports must be explicitly selected.");
  }
  private hasActiveClients(): boolean {
    return this.events.clientCount > 0 || this.controls.size > 0 || this.threads.hasFollowers();
  }

  private syncIfStaleOnClientConnect(): void {
    if (this.catalogReadAt === -Infinity) return;
    if (Date.now() - Math.max(this.catalogReadAt, this.lastPeriodicSyncAt) >= 10_000) {
      this.runPeriodicSync(true);
    }
  }

  private runPeriodicSync(reconnect = false): void {
    if (this.closed || this.refreshing || (this.realtime && !this.hostOnline)) return;
    const now = Date.now();
    if (!this.realtime || !this.headCatalog) {
      this.lastPeriodicSyncAt = now;
      void this.refresh().catch(() => undefined);
    } else {
      const catalog = this.catalogMutationSeq;
      const rows = this.workspaceRevision;
      const last = this.workspaceSync;
      // Native global-state file edits need not emit a Client Channel event.
      if (!reconnect && last?.catalog === catalog && last.rows === rows && now - last.at < 60_000)
        return;
      this.lastPeriodicSyncAt = now;
      this.refreshing = this.syncWorkspace()
        .then(async () => {
          if (this.closed) return undefined;
          await this.pins.refresh();
          this.workspaceSync = { catalog, rows, at: Date.now() };
          return undefined;
        })
        .finally(() => {
          this.refreshing = undefined;
        });
      void this.refreshing.catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    this.stopClientCountWatch?.();
    this.stopClientCountWatch = undefined;
    this.catalog.close();
    this.fileReferences.close();
    this.messageSearch.close();
    this.skills.close();
    this.closed = true;
    this.archiveOperations.clear();
    this.queueOperations.clear();
    this.titleRequests.clear();
    this.pins.close();
    this.realtime?.close();
    this.syncedRunningInteractions.clear();
    this.interactionReads.clear();
    this.cancelAllStatusReads();
    this.interactions?.clear();
    clearInterval(this.timer);
    clearInterval(this.idleViewTimer);
    this.host.close();
    for (const sink of this.controls) sink.end();
  }
}
