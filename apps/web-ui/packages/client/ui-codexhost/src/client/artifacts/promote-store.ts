/** Reactive lookup cache mapping HTML UI Card IDs to their promoted Artifact summaries. */
import { useEffect, useSyncExternalStore } from "react";
import type { ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import { listArtifactsBySourceUiCards, promoteFromUiCard } from "./artifacts-api-extra.ts";
import { artifactsStore } from "./artifacts-store.ts";

function scopeKey(cardId: string, hostId?: string): string {
  const normalized = hostId?.trim();
  return !normalized || normalized === "local" ? cardId : `${normalized}:${cardId}`;
}

export interface PromotedCardEntry {
  readonly artifact: ArtifactSummary | null;
  readonly promoting: boolean;
  readonly checked: boolean;
}

class PromotedUiCardsStore {
  private entries = new Map<string, PromotedCardEntry>();
  private listeners = new Set<() => void>();
  private version = 0;
  private pendingLookup = new Map<string, Set<string>>();
  private lookupTimer: number | null = null;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  private notify(): void {
    this.version += 1;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  getEntry(cardId: string, hostId?: string): PromotedCardEntry | undefined {
    return this.entries.get(scopeKey(cardId, hostId));
  }

  requestLookup(cardId: string, hostId?: string): void {
    const key = scopeKey(cardId, hostId);
    if (this.entries.get(key)?.checked) return;
    const bucketKey = hostId?.trim() || "local";
    let set = this.pendingLookup.get(bucketKey);
    if (set === undefined) {
      set = new Set();
      this.pendingLookup.set(bucketKey, set);
    }
    set.add(cardId);
    if (this.lookupTimer === null && typeof window !== "undefined") {
      this.lookupTimer = window.setTimeout(() => {
        this.lookupTimer = null;
        void this.flushLookups();
      }, 24);
    }
  }

  private async flushLookups(): Promise<void> {
    const batches = [...this.pendingLookup.entries()];
    this.pendingLookup.clear();
    await Promise.all(
      batches.map(async ([bucketHost, ids]) => {
        const hostId = bucketHost === "local" ? undefined : bucketHost;
        const cardIds = [...ids];
        try {
          const result = await listArtifactsBySourceUiCards(cardIds, { hostId });
          for (const cardId of cardIds) {
            const summary = result.items[cardId] ?? null;
            const key = scopeKey(cardId, hostId);
            const prev = this.entries.get(key);
            this.entries.set(key, {
              artifact: summary,
              promoting: prev?.promoting ?? false,
              checked: true,
            });
            if (summary !== null) artifactsStore.recordSummary(summary, hostId);
          }
          this.notify();
        } catch {
          for (const cardId of cardIds) {
            const key = scopeKey(cardId, hostId);
            if (!this.entries.has(key)) {
              this.entries.set(key, { artifact: null, promoting: false, checked: true });
            }
          }
          this.notify();
        }
      }),
    );
  }

  async promote(cardId: string, title?: string, hostId?: string): Promise<ArtifactSummary | null> {
    const key = scopeKey(cardId, hostId);
    const prev = this.entries.get(key);
    if (prev?.promoting) return prev.artifact;
    this.entries.set(key, {
      artifact: prev?.artifact ?? null,
      promoting: true,
      checked: true,
    });
    this.notify();
    try {
      const result = await promoteFromUiCard({ cardId, title, hostId });
      this.entries.set(key, {
        artifact: result.artifact,
        promoting: false,
        checked: true,
      });
      artifactsStore.recordSummary(result.artifact, hostId);
      artifactsStore.notifyMutation(result.artifact.id, hostId);
      this.notify();
      return result.artifact;
    } catch {
      this.entries.set(key, {
        artifact: prev?.artifact ?? null,
        promoting: false,
        checked: true,
      });
      this.notify();
      return null;
    }
  }

  reset(): void {
    this.entries.clear();
    this.pendingLookup.clear();
    if (this.lookupTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.lookupTimer);
      this.lookupTimer = null;
    }
    this.notify();
  }
}

export const promotedUiCardsStore = new PromotedUiCardsStore();

export function usePromotedUiCard(
  cardId: string,
  enabled: boolean,
  hostId?: string,
): PromotedCardEntry {
  useSyncExternalStore(
    promotedUiCardsStore.subscribe,
    promotedUiCardsStore.getVersion,
    promotedUiCardsStore.getVersion,
  );
  useEffect(() => {
    if (enabled) promotedUiCardsStore.requestLookup(cardId, hostId);
  }, [cardId, enabled, hostId]);
  return (
    promotedUiCardsStore.getEntry(cardId, hostId) ?? {
      artifact: null,
      promoting: false,
      checked: false,
    }
  );
}
