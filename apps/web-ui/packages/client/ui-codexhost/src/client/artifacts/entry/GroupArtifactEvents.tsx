/** Group chat timeline projection for ArtifactStreamEvents and locale bridge. */
import { memo, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import clsx from "clsx";
import type { ArtifactStreamEvent } from "@codexhost/shared-contracts/artifacts";
import enDict from "../locales/en.json";
import { listArtifactEventsForScope } from "../artifacts-api.ts";
import { artifactsStore } from "../artifacts-store.ts";
import type { ArtifactsLocaleKey, ArtifactsTranslate } from "../locales.ts";
import { ArtifactEventCard } from "./ArtifactChatNode.tsx";
import css from "./ArtifactChatNode.module.css";

interface ArtifactsLocaleBridge {
  readonly translate: ArtifactsTranslate;
  readonly getVersion: () => number;
  readonly subscribe: (listener: () => void) => () => void;
}

const fallbackTranslate: ArtifactsTranslate = (key, params) => {
  let text: string = enDict[key] ?? key;
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replaceAll(`{${name}}`, String(value));
    }
  }
  return text;
};

let activeBridge: ArtifactsLocaleBridge | undefined;
const bridgeListeners = new Set<() => void>();

export function bindArtifactsLocale(bridge: ArtifactsLocaleBridge): () => void {
  activeBridge = bridge;
  for (const listener of bridgeListeners) listener();
  return () => {
    if (activeBridge === bridge) {
      activeBridge = undefined;
      for (const listener of bridgeListeners) listener();
    }
  };
}

export function useArtifactsTranslate(): ArtifactsTranslate {
  useSyncExternalStore(
    (listener) => {
      bridgeListeners.add(listener);
      const offInner = activeBridge?.subscribe(listener);
      return () => {
        bridgeListeners.delete(listener);
        offInner?.();
      };
    },
    () => activeBridge?.getVersion() ?? 0,
    () => 0,
  );
  return activeBridge?.translate ?? fallbackTranslate;
}

export interface GroupArtifactEventsIndex {
  readonly bySeq: ReadonlyMap<number, readonly ArtifactStreamEvent[]>;
  readonly unanchored: readonly ArtifactStreamEvent[];
}

const EMPTY_INDEX: GroupArtifactEventsIndex = {
  bySeq: new Map(),
  unanchored: [],
};

/** Fetch and index group room artifact stream events by `groupSeq`. */
export function useGroupArtifactEvents(roomId: string, hostId?: string): GroupArtifactEventsIndex {
  const [index, setIndex] = useState<GroupArtifactEventsIndex>(EMPTY_INDEX);
  const storeSnap = useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );

  useEffect(() => {
    const controller = new AbortController();
    void listArtifactEventsForScope({ scopeKind: "group", roomId, hostId }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        const bySeq = new Map<number, ArtifactStreamEvent[]>();
        const unanchored: ArtifactStreamEvent[] = [];
        for (const event of result.events) {
          if (event.groupSeq !== null) {
            const list = bySeq.get(event.groupSeq) ?? [];
            list.push(event);
            bySeq.set(event.groupSeq, list);
          } else {
            unanchored.push(event);
          }
        }
        setIndex({ bySeq, unanchored });
      })
      .catch(() => {
        if (!controller.signal.aborted) setIndex(EMPTY_INDEX);
      });
    return () => controller.abort();
  }, [hostId, roomId, storeSnap.revision]);

  return index;
}

export interface GroupArtifactEventCardsProps {
  readonly events: readonly ArtifactStreamEvent[];
  readonly hostId?: string | undefined;
  readonly className?: string | undefined;
}

export const GroupArtifactEventCards = memo(function GroupArtifactEventCards({
  events,
  hostId,
  className,
}: GroupArtifactEventCardsProps): ReactNode {
  const t = useArtifactsTranslate();
  if (events.length === 0) return null;

  return (
    <div className={clsx(css.groupStack, className)}>
      {events.map((event) => (
        <ArtifactEventCard
          key={event.id}
          artifactId={event.artifactId}
          version={event.version}
          action={event.action}
          kind={event.kind}
          title={event.title}
          summary={event.summary ?? undefined}
          time={event.createdAt}
          deletedAt={event.deletedAt}
          hostId={hostId}
          t={t}
        />
      ))}
    </div>
  );
});

export type { ArtifactsLocaleKey };
