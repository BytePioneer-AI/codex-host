import { createHash, randomUUID } from "node:crypto";

import type {
  HostSubagentState,
  HostThreadSnapshot,
  HostTurnSnapshot,
} from "@codexhost/harness-adapter";
import type {
  StoredThreadRecordV1,
  StoredThreadSummaryV1,
  StoredTurnMappingV1,
} from "@codexhost/mapping-store";
import { projectHistoricalTurn, type JsonObject, type TodoPlan } from "@codexhost/protocol-core";
import { hostThreadIdSchema, type NativeSessionRef } from "@codexhost/shared-contracts";

import { withoutInjectedText } from "./external-thread-side-chat.js";
import { normalizeTurnTiming, type ExternalThreadStore } from "./external-thread-repository.js";

const GENERIC_SUBAGENT_TOOL_TITLES = new Set([
  "invoke_subagent",
  "send_message",
  "swarm",
  "run swarm",
]);

function isGenericSubagentToolTitle(title: string | null | undefined): boolean {
  if (typeof title !== "string") return true;
  const trimmed = title.trim();
  return trimmed.length === 0 || GENERIC_SUBAGENT_TOOL_TITLES.has(trimmed.toLowerCase());
}

function childCreateRequest(
  parent: Pick<StoredThreadRecordV1, "hostThreadId" | "harnessId">,
  nativeRef: NativeSessionRef,
  id: string,
) {
  const key = createHash("sha256")
    .update(JSON.stringify([parent.hostThreadId, parent.harnessId, nativeRef.nativeSessionId, id]))
    .digest("hex");
  return `subagent:${key}`;
}

/** Indexed for current records; legacy metadata is scanned at most once per Snapshot. */
function subagentMaterializer(
  store: ExternalThreadStore,
  parent: StoredThreadRecordV1,
  previousParent?: StoredThreadRecordV1,
  onChanged?: (record: StoredThreadRecordV1) => void,
) {
  if (
    previousParent &&
    (previousParent.hostThreadId !== parent.hostThreadId ||
      previousParent.harnessId !== parent.harnessId)
  ) {
    throw new Error("Subagent Session replacement must stay in the same Host Thread");
  }
  const previousRef = previousParent?.nativeSessionRef;
  let legacy:
    | Promise<{
        byRequest: Map<string, StoredThreadSummaryV1>;
        children: Map<string, StoredThreadSummaryV1[]>;
      }>
    | undefined;
  const legacyRecords = () =>
    (legacy ??= (
      store.listSubagentThreads ? store.listSubagentThreads() : store.listThreadSummaries()
    ).then((records) => {
      const byRequest = new Map<string, StoredThreadSummaryV1>();
      const children = new Map<string, StoredThreadSummaryV1[]>();
      for (const record of records) {
        if (!record.subagent || record.harnessId !== parent.harnessId || !record.nativeSessionRef)
          continue;
        const owner = {
          hostThreadId: record.subagent.parentHostThreadId,
          harnessId: record.harnessId,
        };
        const key = childCreateRequest(
          owner,
          record.nativeSessionRef,
          record.subagent.nativeSubagentId,
        );
        if (!byRequest.has(key) || record.state === "ready") byRequest.set(key, record);
        const siblings = children.get(owner.hostThreadId) ?? [];
        siblings.push(record);
        children.set(owner.hostThreadId, siblings);
      }
      return { byRequest, children };
    }));
  const rebind = async (
    existing: StoredThreadSummaryV1,
    owner: StoredThreadRecordV1,
    visited = new Set<string>(),
  ): Promise<StoredThreadRecordV1> => {
    if (
      !previousRef ||
      !owner.nativeSessionRef ||
      !existing.subagent ||
      visited.has(existing.hostThreadId)
    ) {
      throw new Error("Invalid retained Subagent Session tree");
    }
    visited.add(existing.hostThreadId);
    const rebound = await store.rebindSubagentSession({
      hostThreadId: existing.hostThreadId,
      parentHostThreadId: owner.hostThreadId,
      previousNativeSessionRef: previousRef,
      nativeSessionRef: owner.nativeSessionRef,
      createRequestId: childCreateRequest(
        owner,
        owner.nativeSessionRef,
        existing.subagent.nativeSubagentId,
      ),
    });
    // Retaining a child also retains that child's read-only native descendants.
    for (const descendant of (await legacyRecords()).children.get(existing.hostThreadId) ?? []) {
      if (
        descendant.state === "ready" &&
        descendant.nativeSessionRef?.nativeSessionId === previousRef.nativeSessionId
      ) {
        await rebind(descendant, rebound, visited);
      }
    }
    return rebound;
  };

  return async (child: HostSubagentState): Promise<StoredThreadRecordV1 | null> => {
    if (!child.nativeSubagentId || !parent.nativeSessionRef || parent.state !== "ready")
      return null;
    const nativeRef = parent.nativeSessionRef;
    const createRequestId = childCreateRequest(parent, nativeRef, child.nativeSubagentId);
    const previousRequest =
      previousRef && previousRef.nativeSessionId !== nativeRef.nativeSessionId
        ? childCreateRequest(parent, previousRef, child.nativeSubagentId)
        : undefined;
    let existing = await store.getThreadByCreateRequest(createRequestId);
    if (!existing && previousRequest)
      existing = await store.getThreadByCreateRequest(previousRequest);
    if (!existing) {
      const { byRequest } = await legacyRecords();
      const matched =
        byRequest.get(createRequestId) ??
        (previousRequest ? byRequest.get(previousRequest) : undefined);
      if (matched) existing = await store.getThread(matched.hostThreadId);
    }
    if (existing?.state === "ready") {
      const upgraded =
        existing.nativeSessionRef?.nativeSessionId === nativeRef.nativeSessionId &&
        isGenericSubagentToolTitle(existing.title) &&
        !isGenericSubagentToolTitle(child.description) &&
        child.description.trim().length > 0
          ? await store
              .setTitle(existing.hostThreadId, child.description.trim(), {
                expectedTitle: existing.title,
              })
              .catch(() => existing)
          : existing;
      if (upgraded.nativeSessionRef?.nativeSessionId === nativeRef.nativeSessionId) {
        if (upgraded.title !== existing.title) onChanged?.(upgraded);
        return upgraded;
      }
      if (!previousRef) throw new Error("Subagent belongs to a different Native Session");
      // Only children retained in a validated rollback Snapshot are rebound. Native
      // Session IDs remain part of ordinary lookup, so later reused IDs cannot
      // accidentally select children removed by a previous rollback.
      const rebound = await rebind(upgraded, parent);
      onChanged?.(rebound);
      return rebound;
    }

    // MappingStore atomically deduplicates overlapping live/history creation.
    const provisional =
      existing ??
      (await store.createProvisional({
        hostThreadId: hostThreadIdSchema.parse(randomUUID()),
        createRequestId,
        harnessId: parent.harnessId,
        cwd: parent.cwd,
        title: child.description,
        transportModelId: parent.transportModelId,
        ephemeral: parent.ephemeral,
        historyMode: "paginated",
        subagent: {
          parentHostThreadId: parent.hostThreadId,
          nativeSubagentId: child.nativeSubagentId,
          ...(child.role ? { role: child.role } : {}),
        },
      }));
    if (provisional.state === "ready") return provisional;
    const committed = await store.commitReady({
      hostThreadId: provisional.hostThreadId,
      nativeSessionRef: nativeRef,
    });
    onChanged?.(committed);
    return committed;
  };
}

/** The same native child must have one Host identity in live events and restored history. */
export async function materializeExternalSubagent(
  store: ExternalThreadStore,
  parent: StoredThreadRecordV1,
  child: HostSubagentState,
  onChanged?: (record: StoredThreadRecordV1) => void,
): Promise<StoredThreadRecordV1 | null> {
  return subagentMaterializer(store, parent, undefined, onChanged)(child);
}

/** null retains the ordinary projector's fallback ID; "unlinked" omits only the card's receiver. */
type SnapshotChildResolver = (
  child: HostSubagentState,
) => Promise<Pick<StoredThreadRecordV1, "hostThreadId"> | null | "unlinked">;

export async function projectExternalTurn(
  record: StoredThreadRecordV1,
  turnId: StoredTurnMappingV1["hostTurnId"],
  turn: HostTurnSnapshot,
  materialize: SnapshotChildResolver,
  historicalPlans?: Map<string, TodoPlan>,
  storedTiming?: { startedAtMs?: number; completedAtMs?: number },
): Promise<JsonObject> {
  const items = await Promise.all(
    turn.items.map(async (entry) => {
      if (entry.item.type !== "subagentDelegation") return entry;
      const subagents = await Promise.all(
        entry.item.subagents.map(async (child) => {
          const stored = await materialize(child);
          if (stored === "unlinked") return null;
          return stored ? { ...child, subagentId: stored.hostThreadId } : child;
        }),
      );
      return {
        ...entry,
        item: { ...entry.item, subagents: subagents.filter((child) => child !== null) },
      };
    }),
  );
  const injected = record.injectedTurnPrefixes?.find(({ hostTurnId }) => hostTurnId === turnId);
  const resolvedTiming = normalizeTurnTiming(turn) ?? normalizeTurnTiming(storedTiming);
  return projectHistoricalTurn(
    {
      threadId: record.hostThreadId,
      turnId,
      cwd: record.cwd,
      snapshot: {
        ...turn,
        ...(resolvedTiming ?? {}),
        input: withoutInjectedText(turn.input, injected),
        items,
      },
    },
    historicalPlans,
  );
}

export function projectExternalSnapshot(
  store: ExternalThreadStore,
  record: StoredThreadRecordV1,
  snapshot: HostThreadSnapshot,
  previousParent?: StoredThreadRecordV1,
  onChanged?: (record: StoredThreadRecordV1) => void,
): Promise<{ turns: JsonObject[]; historicalPlans: ReadonlyMap<string, TodoPlan> }> {
  return projectSnapshotTurns(
    record,
    snapshot,
    subagentMaterializer(store, record, previousParent, onChanged),
  );
}

/** Render existing child identities only. A native child may never be created or rebound by the viewer. */
export async function projectExistingExternalSnapshot(
  store: ExternalThreadStore,
  record: StoredThreadRecordV1,
  snapshot: HostThreadSnapshot,
): Promise<Awaited<ReturnType<typeof projectExternalSnapshot>> | null> {
  const ref = record.nativeSessionRef;
  if (!ref) return null;
  let allKnown = true;
  let legacy: Promise<StoredThreadSummaryV1[]> | undefined;
  let claimedIds: Promise<Set<string>> | undefined;
  const genuinelyMissing = async (nativeId: string, displayId: string) => {
    if (!record.subagent || record.attachedToThreadId) return false;
    // Only an independent subagent may retain its body without a nested Host record.
    // Neither ID can claim an existing Host Thread, another owner in this native Session,
    // or an unfinished/stale child of this owner. Never use displayId to establish a link.
    claimedIds ??= store.listThreadSummaries({ readonly: true }).then((rows) => {
      const ids = new Set<string>();
      for (const row of rows) {
        ids.add(row.hostThreadId);
        if (
          row.subagent &&
          (row.subagent.parentHostThreadId === record.hostThreadId ||
            (row.harnessId === record.harnessId &&
              row.nativeSessionRef?.nativeSessionId === ref.nativeSessionId))
        ) {
          ids.add(row.subagent.nativeSubagentId);
        }
      }
      return ids;
    });
    const ids = await claimedIds;
    return !ids.has(nativeId) && !ids.has(displayId);
  };
  const resolved = new Map<StoredThreadRecordV1["hostThreadId"], number>();
  const projection = await projectSnapshotTurns(record, snapshot, async (child) => {
    // A spawn can fail before any child exists. Keep the tool card, but never use its
    // call/display ID as a receiverThreadId or as a key in agentsStates.
    if (!child.nativeSubagentId) return "unlinked";
    const matches = (item: StoredThreadSummaryV1) =>
      item.state === "ready" &&
      item.harnessId === record.harnessId &&
      item.nativeSessionRef?.nativeSessionId === ref.nativeSessionId &&
      item.subagent?.parentHostThreadId === record.hostThreadId &&
      item.subagent.nativeSubagentId === child.nativeSubagentId;
    let stored: StoredThreadSummaryV1 | null = await store.getThreadByCreateRequest(
      childCreateRequest(record, ref, child.nativeSubagentId),
    );
    if (!stored) {
      legacy ??= store.listSubagentThreads
        ? store.listSubagentThreads(record.hostThreadId)
        : store.listThreadSummaries({ readonly: true });
      const candidates = (await legacy).filter(matches);
      if (
        candidates.length === 0 &&
        (await genuinelyMissing(child.nativeSubagentId, child.subagentId))
      )
        return "unlinked";
      stored = candidates.length === 1 ? candidates[0]! : null;
    }
    if (!stored || !matches(stored)) {
      allKnown = false;
      return null;
    }
    resolved.set(stored.hostThreadId, stored.revision);
    return stored;
  });
  if (!allKnown) return null;
  for (const [id, revision] of resolved) {
    if ((await store.getThread(id))?.revision !== revision) return null;
  }
  return projection;
}

async function projectSnapshotTurns(
  record: StoredThreadRecordV1,
  snapshot: HostThreadSnapshot,
  materialize: SnapshotChildResolver,
): Promise<{ turns: JsonObject[]; historicalPlans: ReadonlyMap<string, TodoPlan> }> {
  const turns: JsonObject[] = [];
  const historicalPlans = new Map<string, TodoPlan>();
  for (const [index, turn] of snapshot.turns.entries()) {
    const mapping = record.turnMappings[index];
    if (!mapping) throw new Error("External Snapshot mapping is incomplete");
    const resolved =
      turn.outcome.status === "unknown" && mapping.liveOutcome
        ? { ...turn, outcome: { status: mapping.liveOutcome } }
        : turn;
    turns.push(
      await projectExternalTurn(
        record,
        mapping.hostTurnId,
        resolved,
        materialize,
        historicalPlans,
        record.turnTimes?.[mapping.hostTurnId],
      ),
    );
  }
  return { turns, historicalPlans };
}
