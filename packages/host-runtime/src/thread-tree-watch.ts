import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { JsonObject, JsonRpcRequest, JsonValue } from "@codexhost/protocol-core";
import {
  THREAD_TREE_MAX_NODES,
  THREAD_TREE_SNAPSHOT_METHOD,
  THREAD_TREE_UNWATCH_METHOD,
  THREAD_TREE_WATCH_METHOD,
  harnessIdSchema,
  threadTreeSnapshotSchema,
  threadTreeUnwatchParamsSchema,
  threadTreeWatchParamsSchema,
  type ThreadTreeDelegation,
  type ThreadTreeNode,
  type ThreadTreeSnapshot,
  type HarnessId,
  type HostThreadId,
  type ThreadTreeStatus,
} from "@codexhost/shared-contracts";
import type { ClientChannelEvents } from "./client-channel-events.js";
import { rpcEnvelope, rpcError } from "./desktop-rpc.js";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import { isOfficialThreadMissing } from "./official-thread-read.js";
import { object, rpcId } from "./shared-thread-peer.js";
import type { SharedThreadBridge } from "./shared-thread-bridge.js";
import type { StoredThreadSummaryV1 } from "@codexhost/mapping-store";
import type { ThreadTree } from "./thread-tree.js";

/** A batch denied a read slot returns the first Thread it could not start. */
type ReadBatch = Promise<string | undefined>;

async function waitForInitialReads(reads: ReadBatch): ReadBatch {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => resolve(undefined), INITIAL_REPLY_BUDGET_MS);
  try {
    return await Promise.race([reads, promise]);
  } finally {
    clearTimeout(timer);
  }
}

const CODEX_HARNESS_ID = harnessIdSchema.parse("codex");
const COALESCE_MS = 250;
const INITIAL_READ_LIMIT = 32;
const INITIAL_READ_CONCURRENCY = 4;
const INITIAL_REPLY_BUDGET_MS = 200;
/** After a failed official request, reads wait this long, doubling with each failure. */
const OFFICIAL_RETRY_BASE_MS = 5_000;
const OFFICIAL_RETRY_MAX_MS = 300_000;

type ReadSource = "watch" | "snapshot" | "groups";

function retryDeadline(failures: number): number {
  const delay = Math.min(OFFICIAL_RETRY_MAX_MS, OFFICIAL_RETRY_BASE_MS * 2 ** (failures - 1));
  return Date.now() + delay;
}

export interface ThreadTreeHandoffEdgeInput {
  readonly targetThreadId: string;
  readonly handoff: {
    readonly sourceThreadId: string;
    readonly createdAtMs: number;
  };
}

export function limitTreeEdges(
  parents: Readonly<Record<string, string>>,
  handoffs: readonly ThreadTreeHandoffEdgeInput[] = [],
  delegations: Readonly<Record<string, ThreadTreeDelegation>> = {},
) {
  const ids = new Set<string>();
  const edges: Array<[string, string]> = [];
  const boundedDelegations: Array<[string, ThreadTreeDelegation]> = [];
  const boundedHandoffs: Array<[string, { sourceThreadId: string; createdAtMs: number }]> = [];
  let truncated = false;
  const parentEntries = Object.entries(parents);
  const delegationTime = (id: string) =>
    Object.hasOwn(delegations, id) ? delegations[id]?.createdAtMs : undefined;
  if (
    parentEntries.length > THREAD_TREE_MAX_NODES / 2 &&
    Object.keys(delegations).length > 0 &&
    new Set(parentEntries.flat()).size > THREAD_TREE_MAX_NODES
  ) {
    parentEntries.sort(
      ([left], [right]) =>
        (delegationTime(right) ?? -1) - (delegationTime(left) ?? -1) ||
        (left < right ? -1 : left > right ? 1 : 0),
    );
  }
  for (const [child, parent] of parentEntries) {
    const added = Number(!ids.has(child)) + Number(child !== parent && !ids.has(parent));
    if (ids.size + added > THREAD_TREE_MAX_NODES) {
      truncated = true;
      continue;
    }
    ids.add(child);
    ids.add(parent);
    edges.push([child, parent]);
    const createdAtMs = delegationTime(child);
    if (createdAtMs !== undefined) {
      boundedDelegations.push([child, { createdAtMs }]);
    }
  }
  const sortedHandoffs = [...handoffs].sort(
    (left, right) =>
      right.handoff.createdAtMs - left.handoff.createdAtMs ||
      String(left.targetThreadId).localeCompare(String(right.targetThreadId)),
  );
  const seenTargets = new Set<string>();
  for (const entry of sortedHandoffs) {
    const target = String(entry.targetThreadId);
    const source = String(entry.handoff.sourceThreadId);
    if (!target || !source || target === source || seenTargets.has(target)) continue;
    const added = Number(!ids.has(target)) + Number(!ids.has(source));
    if (ids.size + added > THREAD_TREE_MAX_NODES) {
      truncated = true;
      continue;
    }
    seenTargets.add(target);
    ids.add(target);
    ids.add(source);
    boundedHandoffs.push([
      target,
      {
        sourceThreadId: source,
        createdAtMs: Math.max(0, Math.trunc(entry.handoff.createdAtMs)),
      },
    ]);
  }
  return {
    ids,
    parents: Object.fromEntries(edges),
    delegations: Object.fromEntries(boundedDelegations),
    handoffs: Object.fromEntries(boundedHandoffs),
    truncated,
  };
}

export function limitTreeParents(parents: Readonly<Record<string, string>>) {
  const { ids, parents: boundedParents, truncated } = limitTreeEdges(parents);
  return { ids, parents: boundedParents, truncated };
}

function normalizeTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value < 1e12 ? value * 1_000 : value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed);
  }
  return undefined;
}

function officialStatus(status: unknown): ThreadTreeStatus {
  if (!object(status)) return "unknown";
  if (status.type === "idle") return "idle";
  if (status.type !== "active") return "unknown";
  return Array.isArray(status.activeFlags) &&
    status.activeFlags.some((flag) => flag === "waitingOnApproval" || flag === "waitingOnUserInput")
    ? "waiting"
    : "running";
}

const MAX_ATTACHMENT_DEPTH = 16;

type OfficialNode = {
  status?: ThreadTreeStatus;
  title?: string;
  archived?: boolean;
  attachedToThreadId?: string;
  updatedAtMs?: number;
  turnId?: string;
};

function attachedThreadSource(thread: unknown): string | undefined {
  if (!object(thread)) return undefined;
  if (typeof thread.attachedToThreadId === "string" && thread.attachedToThreadId.length > 0) {
    return thread.attachedToThreadId;
  }
  return undefined;
}

function cyclicParentChildren(
  parents: ReadonlyMap<string, string>,
  starts: ReadonlySet<string>,
): Set<string> {
  const checked = new Set<string>();
  const cyclic = new Set<string>();
  for (const start of starts) {
    if (checked.has(start)) continue;
    const chain: string[] = [];
    const positions = new Map<string, number>();
    let current: string | undefined = start;
    while (current !== undefined && !checked.has(current)) {
      const position = positions.get(current);
      if (position !== undefined) {
        for (const child of chain.slice(position)) cyclic.add(child);
        break;
      }
      positions.set(current, chain.length);
      chain.push(current);
      current = parents.get(current);
    }
    for (const child of chain) checked.add(child);
  }
  return cyclic;
}

export function projectDesktopTreeEdges(input: {
  parents: Readonly<Record<string, string>>;
  delegations: Readonly<Record<string, ThreadTreeDelegation>>;
  external: ReadonlyMap<string, Pick<StoredThreadSummaryV1, "attachedToThreadId">>;
  official: ReadonlyMap<string, Pick<OfficialNode, "attachedToThreadId">>;
  read: ReadonlySet<string>;
  shared?: Pick<SharedThreadBridge, "knowsTreeOwner"> | undefined;
}) {
  const directSource = (id: string): string | undefined =>
    input.external.get(id)?.attachedToThreadId ?? input.official.get(id)?.attachedToThreadId;
  const resolveAttached = (startId: string): { attached: boolean; sourceId?: string } => {
    const first = directSource(startId);
    if (first === undefined) return { attached: false };
    const seen = new Set<string>([startId]);
    let current = first;
    for (let depth = 0; depth < MAX_ATTACHMENT_DEPTH; depth += 1) {
      if (seen.has(current)) return { attached: true };
      seen.add(current);
      const next = directSource(current);
      if (next === undefined) return { attached: true, sourceId: current };
      current = next;
    }
    return { attached: true };
  };
  // Shared snapshots include placeholders for native endpoints of stored edges.
  const isConfirmed = (id: string): boolean =>
    input.external.has(id) || input.official.has(id) || Boolean(input.shared?.knowsTreeOwner(id));

  const extraReadCandidates = new Set<string>();
  const resolvedParents = new Map<string, string>();
  const remappedChildren = new Set<string>();
  for (const [child, parent] of Object.entries(input.parents)) {
    if (resolveAttached(child).attached) continue;
    const attachment = resolveAttached(parent);
    if (!attachment.attached) {
      resolvedParents.set(child, parent);
      continue;
    }
    const { sourceId } = attachment;
    if (sourceId !== undefined && isConfirmed(sourceId)) {
      resolvedParents.set(child, sourceId);
      remappedChildren.add(child);
    } else if (sourceId !== undefined && !input.read.has(sourceId)) {
      extraReadCandidates.add(sourceId);
    }
  }

  const cyclic = cyclicParentChildren(resolvedParents, remappedChildren);
  const finalParents: Array<[string, string]> = [];
  const finalDelegations: Array<[string, ThreadTreeDelegation]> = [];
  for (const [child, parent] of resolvedParents) {
    if (remappedChildren.has(child) && cyclic.has(child)) continue;
    finalParents.push([child, parent]);
    if (Object.hasOwn(input.delegations, child)) {
      const entry = input.delegations[child];
      if (entry) finalDelegations.push([child, entry]);
    }
  }
  return {
    parents: Object.fromEntries(finalParents),
    delegations: Object.fromEntries(finalDelegations),
    extraReadCandidates: [...extraReadCandidates],
  };
}

export class ThreadTreeWatch {
  readonly #subscriptions = new Set<string>();
  readonly #ready = new Set<string>();
  readonly #official = new Map<string, OfficialNode>();
  readonly #read = new Set<string>();
  /** In-flight group reads, flagged when a tree request skips the same Thread. */
  readonly #pendingSeatReads = new Map<string, boolean>();
  readonly #interactions = new Map<string | number, string>();
  readonly #stopEvents: () => void;
  #archiveDirectory: string | undefined;
  #stopOwner: (() => void) | undefined;
  #owner: ThreadTreeSnapshot | null = null;
  #closed = false;
  #revision = 0;
  #timer: NodeJS.Timeout | undefined;
  #readsInFlight = 0;
  #rescanOnReadSlot = false;
  #officialGeneration = 0;
  #officialFailures = 0;
  #officialRetryAt = 0;
  #officialRetryTimer: NodeJS.Timeout | undefined;
  #webRetryId: string | undefined;
  #seats: { nodes: Map<string, ThreadTreeNode | undefined>; notify(): void } | undefined;
  #seatFailures = 0;
  #seatRetryAt = 0;
  #seatRetryTimer: NodeJS.Timeout | undefined;
  /** Read batches still in flight, and the official reads that have updated a node so far. */
  readonly #readBatches = new Set<ReadBatch>();
  #officialUpdates = 0;
  #lastOfficialUpdate: string | undefined;
  #last: string | undefined;
  #pushInFlight = false;
  #dirty = false;
  #structureDirty = true;
  #structureEpoch = 0;
  #cachedStructure:
    | {
        readonly external: Map<string, StoredThreadSummaryV1>;
        readonly bounded: ReturnType<typeof limitTreeEdges>;
      }
    | undefined;
  #pendingOfficialIds: string[] = [];
  readonly #pendingOfficialSet = new Set<string>();

  constructor(
    private readonly options: {
      codexHome: string;
      tree: Pick<ThreadTree, "readWithDelegations">;
      repository: Pick<ExternalThreadRepository, "listSummaries"> &
        Partial<Pick<ExternalThreadRepository, "listThreadHandoffs">>;
      events: ClientChannelEvents;
      shared?: SharedThreadBridge | undefined;
      externalOnly?: boolean | undefined;
      localStatus(id: string): ThreadTreeStatus | undefined;
      waiting(id: string): boolean;
      readOfficial(id: string): Promise<JsonObject>;
      send(message: JsonObject): Promise<void>;
      diagnose(error: unknown): void;
    },
  ) {
    this.#stopEvents = options.events.subscribe((event) => {
      if (
        event.type === "sections-changed" ||
        (event.type === "changed" &&
          /tree\/changed|pins\/changed|name\/updated|title|archiv|turn\/(started|completed)|status\/changed|questions\/updated|serverRequest\/resolved/u.test(
            event.method,
          ))
      )
        this.changed();
    });
  }

  observe(value: JsonValue, official = false): void {
    if (!object(value) || !object(value.params) || typeof value.method !== "string") return;
    const { method, params } = value;
    if (typeof params.threadId !== "string") return;
    const id = params.threadId;
    if (method === "thread/deleted") {
      this.forget(id);
      return;
    }
    const turn = object(params.turn) ? params.turn : {};
    if (official) {
      const before = this.#official.get(id);
      if (method === "thread/status/changed") {
        this.#official.set(id, {
          ...before,
          status: officialStatus(params.status),
          updatedAtMs: Date.now(),
        });
      } else if (method === "turn/started") {
        this.#official.set(id, {
          ...before,
          status: "running",
          updatedAtMs: Date.now(),
          ...(typeof turn.id === "string" ? { turnId: turn.id } : {}),
        });
      } else if (method === "turn/completed" && (!before?.turnId || before.turnId === turn.id)) {
        const next: OfficialNode = { ...before, status: "idle", updatedAtMs: Date.now() };
        delete next.turnId;
        this.#official.set(id, next);
        for (const [requestId, threadId] of this.#interactions)
          if (threadId === id) this.#interactions.delete(requestId);
      } else if (method === "thread/closed") {
        this.#official.set(id, { ...before, status: "unknown" });
        for (const [requestId, threadId] of this.#interactions)
          if (threadId === id) this.#interactions.delete(requestId);
      } else if (method === "thread/name/updated" && typeof params.threadName === "string") {
        this.#official.set(id, { ...before, title: params.threadName });
      } else if (method === "thread/archived" || method === "thread/unarchived") {
        this.#official.set(id, { ...before, archived: method === "thread/archived" });
      } else if (
        rpcId(value.id) &&
        /requestApproval|requestUserInput|elicitation\/request|review\/request/u.test(method)
      ) {
        this.#interactions.set(value.id, id);
        this.#official.set(id, { ...before, status: "running" });
      } else if (method === "serverRequest/resolved" && rpcId(params.requestId)) {
        this.resolveOfficial(params.requestId);
      }
      if (this.#official.get(id) !== before && this.#refreshSeat(id)) this.#seats?.notify();
    }
    if (
      /^turn\/(started|completed)$|^thread\/(closed|status\/changed|name\/updated|archived|unarchived)$|requestApproval|requestUserInput|review\/request|serverRequest\/resolved/u.test(
        method,
      )
    ) {
      const metadataOnly =
        official &&
        this.#cachedStructure !== undefined &&
        this.#cachedStructure.bounded.ids.has(id) &&
        method !== "thread/archived" &&
        method !== "thread/unarchived";
      if (metadataOnly) this.#notifyMetadataChanged();
      else this.changed();
    }
  }

  resolveOfficial(id: string | number): void {
    const threadId = this.#interactions.get(id);
    if (threadId !== undefined) {
      this.#interactions.delete(id);
      if (this.#refreshSeat(threadId)) this.#seats?.notify();
      if (this.#cachedStructure?.bounded.ids.has(threadId)) {
        this.#notifyMetadataChanged();
      } else {
        this.changed();
      }
    }
  }

  /** A deleted Thread: drop what was read about it, so snapshots stop carrying it. */
  forget(id: string): void {
    this.#official.delete(id);
    this.#read.delete(id);
    this.#pendingSeatReads.delete(id);
    for (const [requestId, threadId] of this.#interactions)
      if (threadId === id) this.#interactions.delete(requestId);
    if (this.#refreshSeat(id)) this.#seats?.notify();
    this.changed();
  }

  resetOfficial(): void {
    // The read cooldown stays: native Codex that crashes on start stops right after the failed
    // request that set it. officialReady() ends it.
    this.#officialGeneration++;
    this.#clearOfficialRetry();
    this.#official.clear();
    this.#read.clear();
    this.#pendingSeatReads.clear();
    this.#interactions.clear();
    this.#pendingOfficialIds = [];
    this.#pendingOfficialSet.clear();
    this.#cachedStructure = undefined;
    this.changed();
    if (this.#refreshSeats()) this.#seats?.notify();
  }

  /** Native Codex became ready: end the read cooldown, so official Threads are read at once. */
  officialReady(): void {
    this.#officialFailures = 0;
    this.#officialRetryAt = 0;
    // Consume this failure once. Only a successful read restores the automatic retry.
    const retrySeats = this.#seatRetryAt !== 0;
    this.#seatRetryAt = 0;
    clearTimeout(this.#seatRetryTimer);
    this.#seatRetryTimer = undefined;
    this.#resumeTree();
    if (retrySeats) this.#notifyUnreadSeats();
  }

  async handle(request: JsonRpcRequest): Promise<boolean> {
    if (
      request.method !== THREAD_TREE_WATCH_METHOD &&
      request.method !== THREAD_TREE_UNWATCH_METHOD
    )
      return false;
    if (request.method === THREAD_TREE_UNWATCH_METHOD) {
      const result = threadTreeUnwatchParamsSchema.safeParse(request.params);
      if (result.success) this.release(result.data.subscriptionId);
      await this.options.send(
        result.success
          ? rpcEnvelope(request, { result: {} })
          : rpcError(request, -32602, "Invalid Thread tree subscription"),
      );
      return true;
    }
    if (!threadTreeWatchParamsSchema.safeParse(request.params ?? {}).success) {
      await this.options.send(rpcError(request, -32602, "Invalid Thread tree watch parameters"));
      return true;
    }
    if (this.#closed) return true;
    const subscriptionId = randomUUID();
    this.#subscriptions.add(subscriptionId);
    this.#stopOwner ??= this.options.shared?.watchTree((snapshot) => {
      this.#owner = snapshot;
      this.changed();
    });
    try {
      const snapshot = await this.#snapshot(true);
      if (this.#subscriptions.has(subscriptionId)) {
        await this.options.send(rpcEnvelope(request, { result: { subscriptionId, snapshot } }));
        if (this.#subscriptions.has(subscriptionId)) {
          this.#ready.add(subscriptionId);
          this.changed();
        }
      }
    } catch (error) {
      this.release(subscriptionId);
      await this.options.send(rpcError(request, -32603, "Could not read Thread tree"));
      this.options.diagnose(error);
    }
    return true;
  }

  release(id: string): void {
    this.#subscriptions.delete(id);
    this.#ready.delete(id);
    if (this.#subscriptions.size) return;
    this.#stopOwner?.();
    this.#stopOwner = undefined;
    this.#owner = null;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#webRetryId === undefined) this.#clearOfficialRetry();
    this.#rescanOnReadSlot = false;
    this.#last = undefined;
    this.#cachedStructure = undefined;
    this.#structureDirty = true;
    this.#pendingOfficialIds = [];
    this.#pendingOfficialSet.clear();
  }

  close(): void {
    this.#closed = true;
    this.#clearOfficialRetry();
    clearTimeout(this.#seatRetryTimer);
    this.#seatRetryTimer = undefined;
    this.#seats = undefined;
    this.#pendingSeatReads.clear();
    for (const id of this.#subscriptions) this.release(id);
    this.#stopEvents();
  }

  /** On-demand read for Web extension clients without creating a long-lived desktop subscription. */
  async readSnapshot(): Promise<ThreadTreeSnapshot> {
    if (this.#closed) {
      return {
        revision: this.#revision,
        parents: {},
        handoffs: {},
        nodes: {},
        truncated: false,
      };
    }
    return threadTreeSnapshotSchema.parse(await this.#snapshot(true, true));
  }

  /** Project the latest local group seats without reading or changing tree edges. */
  async readNodes(
    threads: ReadonlyMap<string, HarnessId | undefined>,
    external: ReadonlyMap<string, StoredThreadSummaryV1>,
    onMetadataReady: () => void,
  ): Promise<ThreadTreeSnapshot["nodes"]> {
    if (this.#closed) return {};
    const seats = { nodes: new Map<string, ThreadTreeNode | undefined>(), notify: onMetadataReady };
    this.#seats = seats;
    const candidates: string[] = [];
    for (const [id, harness] of threads) {
      if (external.has(id) || (harness && harness !== CODEX_HARNESS_ID)) continue;
      if (this.options.shared?.knowsTreeOwner(id)) continue;
      seats.nodes.set(id, undefined);
      if (!this.#read.has(id)) candidates.push(id);
    }
    const deferred =
      candidates.length && Date.now() >= this.#seatRetryAt
        ? await waitForInitialReads(this.#startReads(candidates, "groups"))
        : undefined;
    const nodes = this.#buildNodes(threads.keys(), external, threads);
    for (const id of seats.nodes.keys()) seats.nodes.set(id, nodes[id]);
    if (seats.nodes.size && (this.#readBatches.size || deferred)) {
      this.#notifyAfterReads((updatedId) => {
        if (this.#seats !== seats || (!updatedId && !deferred)) return;
        if (updatedId && this.#refreshSeats()) seats.notify();
        else if (candidates.length && Date.now() >= this.#seatRetryAt) this.#notifyUnreadSeats();
      });
    } else if (
      this.#seats === seats &&
      candidates.length > INITIAL_READ_LIMIT &&
      this.#read.has(candidates[0]!) &&
      Date.now() >= this.#seatRetryAt
    ) {
      // The next refresh skips cached IDs and can read the next bounded wave.
      onMetadataReady();
    }
    return nodes;
  }

  #notifyUnreadSeats(): void {
    if (!this.#seats) return;
    for (const id of this.#seats.nodes.keys()) {
      if (!this.#read.has(id)) {
        this.#seats.notify();
        return;
      }
    }
  }

  #refreshSeats(): boolean {
    if (!this.#seats) return false;
    let changed = false;
    for (const id of this.#seats.nodes.keys()) {
      if (this.#refreshSeat(id, true)) changed = true;
    }
    return changed;
  }

  #refreshSeat(id: string, includeTimestamp = false): boolean {
    const seats = this.#seats;
    const before = seats?.nodes.get(id);
    if (!seats || !before) return false;
    let waiting = false;
    for (const threadId of this.#interactions.values()) {
      if (threadId === id) {
        waiting = true;
        break;
      }
    }
    const node = this.#buildNode(id, waiting);
    seats.nodes.set(id, node);
    // Repeated status/turn events stamp Date.now() even if nothing visible changed.
    return (
      before.status !== node.status ||
      before.archived !== node.archived ||
      before.title !== node.title ||
      (includeTimestamp && before.updatedAtMs !== node.updatedAtMs)
    );
  }

  changed(): void {
    this.#structureEpoch += 1;
    this.#structureDirty = true;
    this.#cachedStructure = undefined;
    this.#schedulePush();
  }

  #notifyMetadataChanged(): void {
    this.#schedulePush();
  }

  #schedulePush(): void {
    if (!this.#subscriptions.size || this.#timer) return;
    if (this.#pushInFlight) {
      this.#dirty = true;
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#pushInFlight = true;
      void this.#push()
        .catch(this.options.diagnose)
        .finally(() => {
          this.#pushInFlight = false;
          if (this.#dirty) {
            this.#dirty = false;
            this.#schedulePush();
          }
        });
    }, COALESCE_MS);
    this.#timer.unref();
  }

  async #push(): Promise<void> {
    const subscribers = [...this.#ready];
    if (!subscribers.length) return;
    const snapshot = await this.#snapshot(false);
    const fingerprint = JSON.stringify({ ...snapshot, revision: 0 });
    if (fingerprint === this.#last) return;
    this.#last = fingerprint;
    await Promise.all(
      subscribers
        .filter((id) => this.#subscriptions.has(id))
        .map((subscriptionId) =>
          this.options.send({
            method: THREAD_TREE_SNAPSHOT_METHOD,
            params: { subscriptionId, snapshot },
          }),
        ),
    );
  }

  async #snapshot(initial: boolean, onDemand = false) {
    if (!initial && !onDemand && !this.#structureDirty && this.#cachedStructure !== undefined) {
      return this.#buildSnapshotFromStructure(
        this.#cachedStructure.external,
        this.#cachedStructure.bounded,
      );
    }
    const structureEpoch = this.#structureEpoch;
    const [{ parents: rawParents, delegations: rawDelegations }, records, storedHandoffs] =
      await Promise.all([
        this.options.tree.readWithDelegations(),
        this.options.repository.listSummaries(),
        this.options.repository.listThreadHandoffs?.() ?? Promise.resolve([]),
      ]);
    const external = new Map(records.map((record) => [String(record.hostThreadId), record]));
    const projectEdges = () =>
      onDemand
        ? { parents: rawParents, delegations: rawDelegations, extraReadCandidates: [] as string[] }
        : projectDesktopTreeEdges({
            parents: rawParents,
            delegations: rawDelegations,
            external,
            official: this.#official,
            read: this.#read,
            shared: this.options.shared,
          });
    const projectedInitial = projectEdges();
    const isDeletedExternalEndpoint = (id: string, harnessId: string | undefined): boolean =>
      harnessId !== undefined &&
      harnessId !== "codex" &&
      !external.has(id) &&
      !this.options.shared?.knowsTreeOwner(id) &&
      !(this.#owner && Object.hasOwn(this.#owner.nodes, id));
    const handoffRecords: ThreadTreeHandoffEdgeInput[] = storedHandoffs.filter((entry) => {
      const target = String(entry.targetThreadId);
      const source = String(entry.handoff.sourceThreadId);
      return (
        !isDeletedExternalEndpoint(source, entry.handoff.sourceHarnessId) &&
        !isDeletedExternalEndpoint(target, entry.handoff.targetHarnessId)
      );
    });
    if (this.#owner?.handoffs) {
      const seen = new Set(handoffRecords.map((entry) => String(entry.targetThreadId)));
      for (const [target, info] of Object.entries(this.#owner.handoffs)) {
        if (seen.has(target)) continue;
        handoffRecords.push({
          targetThreadId: target,
          handoff: {
            sourceThreadId: String(info.sourceThreadId),
            createdAtMs: info.createdAtMs,
          },
        });
      }
    }
    let bounded = limitTreeEdges(
      projectedInitial.parents,
      handoffRecords,
      projectedInitial.delegations,
    );
    let deferred: string | undefined;
    // The externalOnly Host also answers on-demand reads for Web extensions, which need the
    // titles and states of official Threads. After a failed request, reads wait out the cooldown.
    if ((!this.options.externalOnly || onDemand) && Date.now() < this.#officialRetryAt) {
      this.#scheduleOfficialRetry();
    } else if (!this.options.externalOnly || onDemand) {
      const candidates = [
        ...new Set([...bounded.ids, ...projectedInitial.extraReadCandidates]),
      ].filter(
        (id) =>
          !external.has(id) && !this.options.shared?.knowsTreeOwner(id) && this.#needsTreeRead(id),
      );
      const reads = this.#startReads(candidates, onDemand ? "snapshot" : "watch");
      if (initial) {
        deferred = await waitForInitialReads(reads);
        const projectedAfterReads = projectEdges();
        if (
          !onDemand &&
          projectedAfterReads.extraReadCandidates.length > 0 &&
          Date.now() >= this.#officialRetryAt
        ) {
          await waitForInitialReads(
            this.#startReads(projectedAfterReads.extraReadCandidates, "watch"),
          );
        }
        const projectedFinal = projectEdges();
        if (
          JSON.stringify(projectedFinal.parents) !== JSON.stringify(projectedInitial.parents) ||
          JSON.stringify(projectedFinal.delegations) !==
            JSON.stringify(projectedInitial.delegations)
        ) {
          bounded = limitTreeEdges(
            projectedFinal.parents,
            handoffRecords,
            projectedFinal.delegations,
          );
        }
      }
    }
    // Desktop pushes do not reach Web. A full pool also leaves Web waiting for a refresh,
    // even when none of the occupying reads produce metadata.
    if (onDemand && (this.#readBatches.size || deferred)) {
      this.#notifyAfterReads((updatedId) => {
        if (deferred !== undefined) {
          this.#scheduleOfficialRetry(deferred);
          if (this.#webRetryId === undefined) return;
        }
        if (updatedId !== undefined) {
          this.options.events.changed(updatedId, "codexhost/thread/tree/changed");
        }
      });
    }
    if (!onDemand && this.#structureEpoch === structureEpoch) {
      this.#cachedStructure = { external, bounded };
      this.#structureDirty = false;
    }
    return this.#buildSnapshotFromStructure(external, bounded);
  }

  #startReads(ids: string[], source: ReadSource): ReadBatch {
    const reads = this.#readInitial(ids, source);
    this.#readBatches.add(reads);
    void reads.finally(() => this.#readBatches.delete(reads)).catch(() => undefined);
    return reads;
  }

  #notifyAfterReads(notify: (updatedId: string | undefined) => void): void {
    const generation = this.#officialGeneration;
    const updates = this.#officialUpdates;
    void Promise.allSettled(this.#readBatches).then(() => {
      if (!this.#closed && generation === this.#officialGeneration) {
        notify(this.#officialUpdates !== updates ? this.#lastOfficialUpdate : undefined);
      }
    });
  }

  #buildSnapshotFromStructure(
    external: ReadonlyMap<string, StoredThreadSummaryV1>,
    bounded: ReturnType<typeof limitTreeEdges>,
  ) {
    return {
      revision: ++this.#revision,
      parents: bounded.parents,
      ...(Object.keys(bounded.delegations).length ? { delegations: bounded.delegations } : {}),
      handoffs: bounded.handoffs,
      nodes: this.#buildNodes(bounded.ids, external),
      truncated: bounded.truncated,
    };
  }

  #buildNodes(
    ids: Iterable<string>,
    external: ReadonlyMap<string, StoredThreadSummaryV1>,
    harnesses?: ReadonlyMap<string, HarnessId | undefined>,
  ) {
    const waiting = new Set(this.#interactions.values());
    return Object.fromEntries(
      Array.from(ids, (id) => {
        const node = this.#buildNode(id, waiting.has(id), external.get(id), harnesses?.get(id));
        return [id, node] as const;
      }),
    );
  }

  #buildNode(id: string, waiting: boolean, record?: StoredThreadSummaryV1, harness?: HarnessId) {
    const local = this.options.localStatus(id);
    const owner =
      this.#owner && Object.hasOwn(this.#owner.nodes, id)
        ? this.#owner.nodes[id as HostThreadId]
        : undefined;
    const shared =
      this.options.shared?.knowsTreeOwner(id) ||
      (record && this.options.shared?.options.delegateCreates && local === undefined);
    const observed = this.#official.get(id);
    const title = record?.title || owner?.title || observed?.title;
    const harnessId = record?.harnessId ?? owner?.harnessId ?? harness ?? CODEX_HARNESS_ID;
    const status = shared
      ? (owner?.status ?? "unknown")
      : waiting || this.options.waiting(id)
        ? "waiting"
        : (local ?? (record ? "idle" : (observed?.status ?? "unknown")));
    const updatedAtMs =
      normalizeTimestampMs(record?.updatedAt) ?? owner?.updatedAtMs ?? observed?.updatedAtMs;
    return {
      harnessId,
      ...(title ? { title } : {}),
      status,
      archived: record?.archived ?? (shared ? owner?.archived : observed?.archived) ?? false,
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    } satisfies ThreadTreeNode;
  }

  async #officialArchived(thread: JsonObject): Promise<boolean | undefined> {
    if (typeof thread.archived === "boolean") return thread.archived;
    if (typeof thread.path !== "string" || !path.isAbsolute(thread.path)) return;
    const compare = (value: string): string => {
      const stripped = process.platform === "win32" ? value.replace(/^\\\\\?\\/u, "") : value;
      return process.platform === "win32" ? stripped.toLowerCase() : stripped;
    };
    const directory = path.dirname(path.normalize(thread.path));
    if (compare(path.basename(directory)) !== "archived_sessions") return;
    const archiveDirectory = path.resolve(this.options.codexHome, "archived_sessions");
    if (compare(directory) === compare(archiveDirectory)) return true;
    const resolvedArchive =
      this.#archiveDirectory ?? (await realpath(archiveDirectory).catch(() => null)) ?? null;
    if (resolvedArchive === null) return;
    this.#archiveDirectory = resolvedArchive;
    const target = compare(resolvedArchive);
    if (compare(directory) === target) return true;
    const resolvedDirectory = await realpath(directory).catch(() => null);
    if (resolvedDirectory !== null && compare(resolvedDirectory) === target) return true;
  }

  async #recordOfficialRead(
    id: string,
    thread: JsonObject,
    generation: number,
  ): Promise<{ updated: boolean; edgeChanged: boolean }> {
    const archived = await this.#officialArchived(thread);
    if (!this.#read.has(id) || this.#closed || generation !== this.#officialGeneration) {
      return { updated: false, edgeChanged: false };
    }
    const before = this.#official.get(id);
    const updatedAtMs =
      normalizeTimestampMs(thread.updatedAt) ?? normalizeTimestampMs(thread.createdAt);
    const attachedToThreadId = attachedThreadSource(thread);
    const newlyConfirmedSource =
      before === undefined &&
      [...this.#official.values()].some((entry) => entry.attachedToThreadId === id);
    const edgeChanged =
      newlyConfirmedSource ||
      (attachedToThreadId !== undefined && before?.attachedToThreadId !== attachedToThreadId);
    this.#official.set(id, {
      ...(typeof thread.name === "string" ? { title: thread.name } : {}),
      ...(archived === undefined ? {} : { archived }),
      ...(updatedAtMs === undefined ? {} : { updatedAtMs }),
      ...before,
      ...(attachedToThreadId ? { attachedToThreadId } : {}),
      status: before?.status ?? officialStatus(thread.status),
    });
    this.#officialUpdates += 1;
    this.#lastOfficialUpdate = id;
    return { updated: true, edgeChanged };
  }

  #clearOfficialRetry(): void {
    clearTimeout(this.#officialRetryTimer);
    this.#officialRetryTimer = undefined;
    this.#webRetryId = undefined;
  }

  #resumeTree(): void {
    const id = this.#webRetryId;
    this.#clearOfficialRetry();
    // The channel event also invalidates the Desktop tree through our subscription.
    if (id !== undefined) this.options.events.changed(id, "codexhost/thread/tree/changed");
    else this.changed();
  }

  #scheduleOfficialRetry(webThreadId?: string): void {
    // One event refreshes the whole Web tree, even without a Desktop subscription.
    this.#webRetryId ??= webThreadId;
    if (this.#officialRetryTimer) return;
    if (
      this.#webRetryId === undefined &&
      (this.options.externalOnly || !this.#subscriptions.size)
    ) {
      return;
    }
    const remaining = this.#officialRetryAt - Date.now();
    if (remaining <= 0) {
      this.#resumeTree();
      return;
    }
    this.#officialRetryTimer = setTimeout(() => {
      this.#officialRetryTimer = undefined;
      // Another in-flight batch may have extended the cooldown.
      this.#scheduleOfficialRetry();
    }, remaining);
    this.#officialRetryTimer.unref();
  }

  #scheduleSeatRetry(): void {
    if (Date.now() < this.#seatRetryAt) return;
    this.#seatRetryAt = retryDeadline(++this.#seatFailures);
    // groups-changed triggers another list request. Allow one automatic retry until a read succeeds.
    if (this.#seatFailures > 1 || this.#seatRetryTimer) return;
    this.#seatRetryTimer = setTimeout(() => {
      this.#seatRetryTimer = undefined;
      this.#notifyUnreadSeats();
    }, OFFICIAL_RETRY_BASE_MS);
    this.#seatRetryTimer.unref();
  }

  #needsTreeRead(id: string): boolean {
    if (!this.#read.has(id)) return true;
    if (this.#pendingSeatReads.has(id)) this.#pendingSeatReads.set(id, true);
    return false;
  }

  #enqueueOfficialReads(ids: readonly string[]): void {
    for (const id of ids) {
      if (!this.#needsTreeRead(id) || this.#pendingOfficialSet.has(id)) continue;
      this.#pendingOfficialSet.add(id);
      this.#pendingOfficialIds.push(id);
    }
  }

  async #readInitial(ids: string[], source: ReadSource): ReadBatch {
    const allowEmptySubscriptions = source !== "watch";
    const seats = source === "groups";
    const generation = this.#officialGeneration;
    const initialWave = ids.slice(0, INITIAL_READ_LIMIT);
    const overflow = ids.slice(INITIAL_READ_LIMIT);
    if (!allowEmptySubscriptions && overflow.length > 0) {
      this.#enqueueOfficialReads(overflow);
    }
    const drainWave = async (
      wave: string[],
    ): Promise<{ failed: boolean; updated: boolean; edgeChanged: boolean; exhausted: boolean }> => {
      if (wave.length === 0) {
        return { failed: false, updated: false, edgeChanged: false, exhausted: false };
      }
      let failed = false;
      let updated = false;
      let edgeChanged = false;
      const count = Math.max(0, INITIAL_READ_CONCURRENCY - this.#readsInFlight);
      if (count === 0) {
        if (!allowEmptySubscriptions && this.#subscriptions.size > 0) {
          this.#enqueueOfficialReads(wave);
          this.#rescanOnReadSlot = true;
        }
        return { failed: false, updated: false, edgeChanged: false, exhausted: true };
      }
      await Promise.all(
        Array.from({ length: Math.min(count, wave.length) }, async () => {
          this.#readsInFlight++;
          try {
            while (
              !this.#closed &&
              (this.#subscriptions.size > 0 || allowEmptySubscriptions) &&
              generation === this.#officialGeneration
            ) {
              // During a cooldown, set by this batch or another one, no new request goes out. A batch
              // with a failed request sends nothing more, even once the cooldown has ended.
              if (failed || Date.now() < (seats ? this.#seatRetryAt : this.#officialRetryAt)) break;
              const id = wave.shift();
              if (!id) break;
              if (seats ? this.#read.has(id) : !this.#needsTreeRead(id)) continue;
              this.#read.add(id);
              if (seats) this.#pendingSeatReads.set(id, false);
              const response = await this.options.readOfficial(id).catch(() => null);
              // Native Codex can reject archived sessions before returning rollout metadata.
              const reply: JsonObject | null =
                object(response?.error) &&
                typeof response.error.message === "string" &&
                response.error.message.startsWith(`session ${id} is archived.`)
                  ? { result: { thread: { id, archived: true } } }
                  : response;
              if (generation !== this.#officialGeneration || this.#closed) break;
              const treeWaiting = seats && this.#pendingSeatReads.get(id);
              if (seats) this.#pendingSeatReads.delete(id);
              const error = reply?.error;
              if (reply === null || (object(error) && !isOfficialThreadMissing(error.message))) {
                // A group list can also be waiting on a tree read of the same Thread.
                this.#read.delete(id);
                if (this.#seats?.nodes.has(id)) this.#scheduleSeatRetry();
                if (!failed) {
                  failed = true;
                  if (!seats) {
                    this.#officialRetryAt = retryDeadline(++this.#officialFailures);
                    this.#scheduleOfficialRetry();
                  }
                }
                // A group retry only wakes group listeners. Let the tree retry independently.
                if (treeWaiting) this.#scheduleOfficialRetry(id);
                continue;
              }
              const thread = object(reply.result) ? reply.result.thread : null;
              if (!object(thread) || thread.id !== id) continue;
              const outcome = await this.#recordOfficialRead(id, thread, generation);
              if (outcome.updated) {
                updated = true;
                // A read that lands during a cooldown keeps the backoff growing.
                if (!seats && Date.now() >= this.#officialRetryAt) this.#officialFailures = 0;
              }
              if (outcome.edgeChanged) edgeChanged = true;
            }
          } finally {
            this.#readsInFlight--;
          }
        }),
      );
      return { failed, updated, edgeChanged, exhausted: false };
    };

    const first = await drainWave(initialWave);
    if (
      seats &&
      !first.failed &&
      !first.exhausted &&
      generation === this.#officialGeneration &&
      Date.now() >= this.#seatRetryAt
    ) {
      this.#seatFailures = 0;
      this.#seatRetryAt = 0;
      clearTimeout(this.#seatRetryTimer);
      this.#seatRetryTimer = undefined;
    }
    if (this.#subscriptions.size > 0 && generation === this.#officialGeneration) {
      if (first.edgeChanged) this.changed();
      else if (first.updated) this.#notifyMetadataChanged();
    }
    if (allowEmptySubscriptions || first.failed || first.exhausted) {
      if (
        (this.#rescanOnReadSlot || generation !== this.#officialGeneration) &&
        this.#readsInFlight === 0
      ) {
        this.#rescanOnReadSlot = false;
        this.changed();
      }
      return first.exhausted ? ids[0] : undefined;
    }

    // Drain queued remaining waves incrementally without rebuilding the entire tree or
    // querying ThreadPins.list() between waves; coalesce into a single broadcast at wave/drain end.
    let totalUpdated = false;
    let totalEdgeChanged = false;
    while (
      !this.#closed &&
      this.#subscriptions.size > 0 &&
      generation === this.#officialGeneration &&
      Date.now() >= this.#officialRetryAt &&
      this.#pendingOfficialIds.length > 0
    ) {
      const nextWave: string[] = [];
      while (nextWave.length < INITIAL_READ_LIMIT && this.#pendingOfficialIds.length > 0) {
        const nextId = this.#pendingOfficialIds.shift()!;
        this.#pendingOfficialSet.delete(nextId);
        if (this.#needsTreeRead(nextId)) nextWave.push(nextId);
      }
      if (nextWave.length === 0) break;
      const result = await drainWave(nextWave);
      if (result.updated) totalUpdated = true;
      if (result.edgeChanged) totalEdgeChanged = true;
      if (result.failed || result.exhausted) break;
    }
    if (this.#subscriptions.size > 0 && generation === this.#officialGeneration) {
      if (totalEdgeChanged) this.changed();
      else if (totalUpdated) this.#notifyMetadataChanged();
    }
    if (
      (this.#rescanOnReadSlot || generation !== this.#officialGeneration) &&
      this.#readsInFlight === 0
    ) {
      this.#rescanOnReadSlot = false;
      this.changed();
    }
  }
}
