import type { TodoItem } from "@deepseek-ai/dsh-tool-todo/client";

/** Stable snapshot signature for a todo list; changes on any content, status, or order update. */
export function todoSnapshotSignature(todos: readonly TodoItem[]): string {
  return JSON.stringify(todos.map((item) => [item.status, item.content]));
}

/** Session-scoped in-memory tracker for dismissed TodoPanel snapshots. */
export class TodoDismissStore {
  private readonly dismissedBySession = new Map<string, string>();
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getDismissedSignature(sessionId: string): string | undefined {
    return this.dismissedBySession.get(sessionId);
  }

  dismiss(sessionId: string, signature: string): void {
    if (this.dismissedBySession.get(sessionId) === signature) return;
    this.dismissedBySession.set(sessionId, signature);
    this.emit();
  }

  /**
   * Drop a stale dismissal once the session observes a different non-empty snapshot.
   * Empty snapshots are ignored so transient loading gaps across session switches
   * do not undo an active dismissal.
   */
  reconcile(sessionId: string, currentSignature: string | undefined): void {
    if (currentSignature === undefined) return;
    const dismissed = this.dismissedBySession.get(sessionId);
    if (dismissed === undefined || dismissed === currentSignature) return;
    this.dismissedBySession.delete(sessionId);
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const todoDismissStore = new TodoDismissStore();
