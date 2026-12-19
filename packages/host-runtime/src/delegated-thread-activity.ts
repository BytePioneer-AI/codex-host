import type { JsonObject } from "@codexhost/protocol-core";

/** Interaction kinds that keep a delegated child Thread in `needsYou` on status surfaces. */
export type DelegatedThreadPendingKind = "approval" | "plan-review" | "question";

export type DelegatedThreadActiveFlag = "waitingOnApproval" | "waitingOnUserInput";

export interface DelegatedThreadActivityState {
  readonly running: boolean;
  readonly pendingKind?: DelegatedThreadPendingKind | undefined;
}

export type DelegatedThreadActivityListener = (
  threadId: string,
  state: DelegatedThreadActivityState | undefined,
) => void;

/**
 * Live state of delegated child Threads shared by the Host connections of one process.
 * The connection that owns a child's runtime publishes here; sibling connections use it
 * to project the same list status without opening a second copy of the child Session.
 */
export class DelegatedThreadActivity {
  readonly #states = new Map<string, DelegatedThreadActivityState>();
  readonly #listeners = new Set<DelegatedThreadActivityListener>();

  get(threadId: string): DelegatedThreadActivityState | undefined {
    return this.#states.get(threadId);
  }

  /** Publish the owning connection's latest state; drops entries with neither fact. */
  update(
    threadId: string,
    state: {
      readonly running: boolean;
      readonly pendingKind?: DelegatedThreadPendingKind | undefined;
    },
  ): void {
    const pendingKind = state.pendingKind;
    const next: DelegatedThreadActivityState | undefined =
      state.running || pendingKind !== undefined
        ? {
            running: state.running || pendingKind !== undefined,
            ...(pendingKind === undefined ? {} : { pendingKind }),
          }
        : undefined;
    const previous = this.#states.get(threadId);
    if (previous?.running === next?.running && previous?.pendingKind === next?.pendingKind) return;
    if (next === undefined) this.#states.delete(threadId);
    else this.#states.set(threadId, next);
    for (const listener of [...this.#listeners]) {
      try {
        listener(threadId, next);
      } catch {
        /* An observer must not break the owning connection's lifecycle update. */
      }
    }
  }

  clear(threadId: string): void {
    this.update(threadId, { running: false });
  }

  subscribe(listener: DelegatedThreadActivityListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
}

/** Host list flags for a shared delegated-child state. */
export function delegatedThreadActiveFlags(
  state: DelegatedThreadActivityState | undefined,
): DelegatedThreadActiveFlag[] {
  if (state?.pendingKind === "approval") return ["waitingOnApproval"];
  if (state?.pendingKind === "question" || state?.pendingKind === "plan-review")
    return ["waitingOnUserInput"];
  return [];
}

/**
 * Overlay Host-known activity onto official Thread list rows. Official Codex can report a
 * delegated child as `notLoaded` until a client resumes it even while its Turn is running.
 */
export function overlayDelegatedOfficialRows(
  rows: readonly JsonObject[],
  activity: DelegatedThreadActivity | undefined,
): JsonObject[] {
  if (!activity) return [...rows];
  return rows.map((row) => {
    if (typeof row.id !== "string") return row;
    const state = activity.get(row.id);
    if (state === undefined) return row;
    const current = row.status;
    const currentFlags =
      typeof current === "object" &&
      current !== null &&
      !Array.isArray(current) &&
      Array.isArray((current as JsonObject).activeFlags)
        ? ((current as JsonObject).activeFlags as unknown[]).filter(
            (flag): flag is string => typeof flag === "string",
          )
        : [];
    const flags = [...new Set([...currentFlags, ...delegatedThreadActiveFlags(state)])];
    return { ...row, status: { type: "active", activeFlags: flags } };
  });
}
