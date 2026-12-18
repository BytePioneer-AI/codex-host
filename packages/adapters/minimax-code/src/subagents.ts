import type {
  HostEvent,
  HostSubagentDelegationItem,
  HostSubagentState,
  HostSubagentStatus,
} from "@codexhost/harness-adapter";
import type { HostTurnId } from "@codexhost/shared-contracts";
import { isSessionId, nativeId, record } from "./native.js";
import { itemId } from "./projection.js";

export const DELEGATION_UPDATE = "mcode/session/delegation_update";
const MAX_TRACKED_CHILDREN = 2048;
const INVALIDATION_DELAY_MS = 250;

function subagentStatus(status: string): HostSubagentStatus | undefined {
  switch (status) {
    case "pending":
    case "queued":
      return "pending";
    case "started":
    case "running":
      return "running";
    case "completed":
    case "succeeded":
      return "completed";
    case "failed":
      return "failed";
    case "aborted":
    case "cancelled":
    case "canceled":
    case "interrupted":
      return "interrupted";
  }
}

export function subagentState(
  id: string,
  description: unknown,
  role: unknown,
  background: boolean,
  nativeStatus: string,
  summary?: unknown,
): HostSubagentState {
  const status = subagentStatus(nativeStatus);
  return {
    subagentId: id,
    nativeSubagentId: id,
    description: typeof description === "string" && description.trim() ? description : "Subagent",
    ...(nativeId(role) ? { role } : {}),
    background,
    status: status ?? "pending",
    ...(!status
      ? { resultSummary: `MiniMax Code status: ${nativeStatus}` }
      : typeof summary === "string" && summary.trim()
        ? { resultSummary: summary.slice(0, 2000) }
        : {}),
  };
}

export function taskResultState(update: Record<string, unknown>): HostSubagentState | undefined {
  if (update.name !== "task" || (update.status !== "completed" && update.status !== "failed"))
    return;
  const details = record(record(update.rawOutput)?.details);
  const id = details?.sub_session_id;
  if (!isSessionId(id) || typeof details?.status !== "string") return;
  const input = record(update.rawInput);
  return subagentState(
    id,
    input?.description,
    details.agent_name ?? input?.agent_name,
    input?.run_in_background === true,
    details.status,
    details.final_text,
  );
}

export function delegationItem(
  firstChildId: string,
  subagents: HostSubagentState[],
): HostSubagentDelegationItem {
  return {
    type: "subagentDelegation",
    itemId: itemId("subagent", firstChildId),
    operation: "spawn",
    subagents,
  };
}

function remember<T>(map: Map<string, T>, id: string, value: T): void {
  if (!map.has(id) && map.size >= MAX_TRACKED_CHILDREN) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(id, value);
}

type Observation = { status: string; updatedAtMs: number; createdAtMs: number | undefined };
type Child = {
  turnId: HostTurnId;
  state: HostSubagentState;
  observation: Observation | undefined;
  summary: string | undefined;
  dirty: boolean;
};

/** The snapshot describes the whole tree; only a native `task` result identifies a spawn on this live Turn. */
export class MiniMaxSubagents {
  readonly #observations = new Map<string, Observation>();
  readonly #children = new Map<string, Child>();
  #group: { turnId: HostTurnId; item: HostSubagentDelegationItem } | undefined;
  #refresh: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(readonly emit: (event: HostEvent) => void) {}

  taskResult(turnId: HostTurnId, parent: string, update: Record<string, unknown>): boolean {
    if (this.#closed || (this.#group?.item.subagents.length ?? 0) >= MAX_TRACKED_CHILDREN)
      return false;
    let state = taskResultState(update);
    const id = state?.subagentId;
    if (!state || !id || id === parent || this.#children.has(id)) return false;
    const observation = this.#observations.get(id);
    this.#observations.delete(id);
    const summary = record(record(update.rawOutput)?.details)?.final_text;
    const nativeSummary =
      typeof summary === "string" && summary.trim() ? summary.slice(0, 2000) : undefined;
    // `started` only acknowledges a background spawn; the snapshot may already know its outcome.
    if (state.status === "running" && observation) {
      state = subagentState(
        id,
        state.description,
        state.role,
        state.background,
        observation.status,
        state.resultSummary,
      );
    }
    const child = { turnId, state, observation, summary: nativeSummary, dirty: false };
    remember(this.#children, id, child);
    const previous = this.#group;
    const item = previous
      ? { ...previous.item, subagents: [...previous.item.subagents, state] }
      : delegationItem(id, [state]);
    this.#group = { turnId, item };
    if (previous) this.#replace(turnId, item);
    else this.emit({ type: "item.started", turnId, item });
    this.#invalidate(child);
    return true;
  }

  /** Updates session-wide delegation state; returns true only for a new observation on a child spawned by `activeTurnId`. */
  observe(parent: string, params: unknown, activeTurnId?: HostTurnId): boolean {
    if (this.#closed) return false;
    let activeProgress = false;
    const data = record(params);
    const snapshot = record(data?.snapshot);
    if (
      data?.sessionId !== parent ||
      snapshot?.schemaVersion !== 1 ||
      snapshot.rootSessionId !== parent ||
      !Array.isArray(snapshot.members)
    )
      return false;
    for (const raw of snapshot.members) {
      const member = record(raw);
      const id = member?.sessionId;
      if (
        !isSessionId(id) ||
        id === parent ||
        member?.parentSessionId !== parent ||
        typeof member.status !== "string" ||
        typeof member.updatedAtMs !== "number" ||
        !Number.isSafeInteger(member.updatedAtMs)
      )
        continue;
      const child = this.#children.get(id);
      const previous = child?.observation ?? this.#observations.get(id);
      const createdAtMs =
        typeof member.createdAtMs === "number" && Number.isSafeInteger(member.createdAtMs)
          ? member.createdAtMs
          : previous?.createdAtMs;
      const observation = { status: member.status, updatedAtMs: member.updatedAtMs, createdAtMs };
      if (
        previous &&
        (observation.updatedAtMs < previous.updatedAtMs ||
          (observation.updatedAtMs === previous.updatedAtMs &&
            observation.status === previous.status &&
            observation.createdAtMs === previous.createdAtMs))
      )
        continue;
      if (!child) {
        remember(this.#observations, id, observation);
        continue;
      }
      child.observation = observation;
      if (activeTurnId !== undefined && child.turnId === activeTurnId) activeProgress = true;
      const status = subagentStatus(member.status);
      const resultSummary = status ? child.summary : `MiniMax Code status: ${member.status}`;
      if (
        (status ?? "pending") !== child.state.status ||
        resultSummary !== child.state.resultSummary
      ) {
        const { resultSummary: _previousSummary, ...state } = child.state;
        child.state = {
          ...state,
          status: status ?? "pending",
          ...(resultSummary !== undefined ? { resultSummary } : {}),
        };
        const group = this.#group;
        if (group?.turnId === child.turnId) {
          group.item = {
            ...group.item,
            subagents: group.item.subagents.map((state) =>
              state.subagentId === id ? child.state : state,
            ),
          };
          this.#replace(child.turnId, group.item);
        } else {
          this.emit({
            type: "subagent.state.changed",
            nativeSubagentId: id,
            status: child.state.status,
            ...(resultSummary !== undefined ? { resultSummary } : {}),
          });
        }
      }
      this.#invalidate(child);
    }
    return activeProgress;
  }

  finish(turnId: HostTurnId): void {
    if (this.#group?.turnId !== turnId) return;
    this.emit({
      type: "item.completed",
      turnId,
      snapshot: { item: this.#group.item, outcome: { status: "succeeded" } },
    });
    this.#group = undefined;
  }

  childCreatedAtMs(id: string): number | undefined {
    return (
      this.#children.get(id)?.observation?.createdAtMs ?? this.#observations.get(id)?.createdAtMs
    );
  }

  close(): void {
    this.#closed = true;
    this.#group = undefined;
    clearTimeout(this.#refresh);
    this.#refresh = undefined;

    this.#observations.clear();
  }

  #replace(turnId: HostTurnId, item: HostSubagentDelegationItem): void {
    this.emit({
      type: "item.updated",
      turnId,
      itemId: item.itemId,
      update: { type: "subagents.replace", subagents: item.subagents },
    });
  }

  #invalidate(child: Child): void {
    child.dirty = true;
    this.#refresh ??= setTimeout(() => this.#flush(), INVALIDATION_DELAY_MS).unref();
  }

  #flush(): void {
    clearTimeout(this.#refresh);
    this.#refresh = undefined;
    for (const [id, child] of this.#children) {
      if (!child.dirty) continue;
      child.dirty = false;
      this.emit({ type: "subagent.transcript.changed", nativeSubagentId: id });
    }
  }
}
