import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { RelatedThreadCollabItem, RelatedThreadTarget } from "@codexhost/shared-contracts";
import { Button, IconAgentPresetOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  RELATED_THREADS_LOCALE_NS,
  relatedStatusLabel,
  type RelatedThreadsLocaleKey,
} from "./related-threads-locales.ts";
import type { RelatedThreadsStore } from "./related-threads-store.ts";
import css from "./CollabToolRow.module.css";

export interface CollabToolRowInjected {
  readonly store: RelatedThreadsStore;
  readonly openRelatedAside: (target: RelatedThreadTarget) => void;
}

type ToolBlockLike = {
  readonly callId?: string;
  readonly args?: Record<string, unknown>;
  readonly argsRaw?: string;
  readonly call?: { readonly argsRaw?: string } | null;
  readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  readonly result?: { readonly content?: ReadonlyArray<{ readonly text?: string }> };
};

export type CollabToolRowProps = {
  readonly block: ToolBlockLike;
} & PropsRuntime<"tool.call.toolview"> &
  CollabToolRowInjected &
  PropsLocale<typeof RELATED_THREADS_LOCALE_NS>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseCollabJson(text: string | undefined): RelatedThreadCollabItem | null {
  if (typeof text !== "string" || !text.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed) && parsed.type === "collabAgentToolCall") {
      return parsed as RelatedThreadCollabItem;
    }
  } catch {
    return null;
  }
  return null;
}

function parseCollabPayload(block: ToolBlockLike): RelatedThreadCollabItem | null {
  // 1. Settled ToolResultNode (`block.content`)
  if (Array.isArray(block.content)) {
    for (const part of block.content) {
      const parsed = tryParseCollabJson(part?.text);
      if (parsed) return parsed;
    }
  }
  // 2. Fallback shape (`block.result.content`)
  const legacyResult = tryParseCollabJson(block.result?.content?.[0]?.text);
  if (legacyResult) return legacyResult;

  // 3. Object args (`block.args.codexhostCollab`)
  const fromArgs = isRecord(block.args) ? block.args.codexhostCollab : undefined;
  if (isRecord(fromArgs) && fromArgs.type === "collabAgentToolCall") {
    return fromArgs as RelatedThreadCollabItem;
  }
  // 4. Serialized JSON args on settled `ToolResultNode` (`block.call.argsRaw`) or `StartedToolCall` (`block.argsRaw`)
  const rawArgs =
    typeof block.call?.argsRaw === "string"
      ? block.call.argsRaw
      : typeof block.argsRaw === "string"
        ? block.argsRaw
        : undefined;
  if (rawArgs && rawArgs.includes("codexhostCollab")) {
    try {
      const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
      if (
        isRecord(parsed.codexhostCollab) &&
        parsed.codexhostCollab.type === "collabAgentToolCall"
      ) {
        return parsed.codexhostCollab as RelatedThreadCollabItem;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function toolLabelKey(tool: string): RelatedThreadsLocaleKey {
  switch (tool) {
    case "spawnAgent":
      return "collab.tool.spawnAgent";
    case "sendInput":
      return "collab.tool.sendInput";
    case "wait":
      return "collab.tool.wait";
    case "closeAgent":
      return "collab.tool.closeAgent";
    case "resumeAgent":
      return "collab.tool.resumeAgent";
    default:
      return "collab.tool.default";
  }
}

export function CollabToolRow({
  sessionId,
  block,
  store,
  openRelatedAside,
  t,
}: CollabToolRowProps): ReactNode {
  const collab = useMemo(() => parseCollabPayload(block), [block]);
  const catalog = useSyncExternalStore(
    useCallback(
      (listener) => store.subscribeCatalog(sessionId, "subagent", listener),
      [store, sessionId],
    ),
    useCallback(() => store.getCatalogSnapshot(sessionId, "subagent"), [store, sessionId]),
    useCallback(() => store.getCatalogSnapshot(sessionId, "subagent"), [store, sessionId]),
  );

  const getReceiverSnapshot = useCallback(
    () =>
      JSON.stringify(
        collab?.receiverThreadIds.map((id) => {
          const summary = store.findVerifiedChild(sessionId, "subagent", id);
          return summary
            ? [summary.childId, summary.title, collab.agentsStates[id]?.status ?? summary.status]
            : null;
        }) ?? [],
      ),
    [collab, sessionId, store],
  );
  useSyncExternalStore(
    useCallback((listener) => store.subscribeKnownSummaries(listener), [store]),
    getReceiverSnapshot,
    getReceiverSnapshot,
  );

  const isLocalParent =
    !sessionId.startsWith("web-remote:") &&
    !sessionId.startsWith("draft-") &&
    !sessionId.startsWith("readonly:");

  // When a new spawn/delegation card appears on a local parent, coalesce catalog loading without mount storms.
  const receiverSignature = collab ? collab.receiverThreadIds.join(",") : "";
  useEffect(() => {
    if (!collab || !isLocalParent) return;
    if (collab.tool === "spawnAgent" || collab.tool === "resumeAgent") {
      store.ensureCatalogForReceivers(sessionId, collab.receiverThreadIds);
    } else {
      store.ensureLoaded(sessionId, "subagent");
    }
  }, [collab?.itemId, collab?.tool, isLocalParent, receiverSignature, sessionId, store]);

  // A checked relation (including a definite non-child) lasts for this Host epoch. An
  // undecidable read waits for the next successful first-page refresh before retrying.
  const checks = useMemo(
    () => new Map<string, { revision: number; state: "pending" | "confirmed" | "retryable" }>(),
    [sessionId, store, catalog.epoch],
  );
  const [checkVersion, setCheckVersion] = useState(0);
  useEffect(() => () => checks.clear(), [checks]);
  useEffect(() => {
    if (!collab || !isLocalParent || catalog.status !== "ready" || !catalog.nextCursor) return;
    for (const id of collab.receiverThreadIds) {
      const previous = checks.get(id);
      if (
        (previous &&
          (previous.state !== "retryable" || previous.revision === catalog.headRevision)) ||
        store.findVerifiedChild(sessionId, "subagent", id)
      )
        continue;
      const check = { revision: catalog.headRevision, state: "pending" as const };
      checks.set(id, check);
      void store.verifyReceiverOnDemand(sessionId, id).then(
        () => {
          if (checks.get(id) === check) checks.set(id, { ...check, state: "confirmed" });
        },
        () => {
          if (checks.get(id) !== check) return;
          checks.set(id, { ...check, state: "retryable" });
          // The newer catalog may already have arrived while this check was in flight.
          if (store.getCatalogSnapshot(sessionId, "subagent").headRevision > check.revision) {
            setCheckVersion((version) => version + 1);
          }
        },
      );
    }
  }, [
    catalog.headRevision,
    catalog.nextCursor,
    catalog.status,
    checks,
    checkVersion,
    collab,
    isLocalParent,
    sessionId,
    store,
  ]);

  if (!collab) return null;

  return (
    <div className={css.card} data-collab-tool-card={collab.itemId} data-collab-tool={collab.tool}>
      <div className={css.header}>
        <IconAgentPresetOutlineRegular size={14} className={css.icon} />
        <span className={css.title}>{t(toolLabelKey(collab.tool))}</span>
        <span className={css.meta}>
          {relatedStatusLabel(collab.status, t)}
          {collab.model ? ` · ${collab.model}` : ""}
          {collab.reasoningEffort ? ` (${collab.reasoningEffort})` : ""}
        </span>
      </div>

      {collab.prompt ? <div className={css.prompt}>{collab.prompt}</div> : null}

      {collab.receiverThreadIds.length > 0 ? (
        <div className={css.receivers}>
          {collab.receiverThreadIds.map((receiverId) => {
            const state = collab.agentsStates[receiverId];
            const verified = isLocalParent
              ? store.findVerifiedChild(sessionId, "subagent", receiverId)
              : undefined;

            return (
              <div key={receiverId} className={css.receiverRow} data-collab-receiver={receiverId}>
                <div className={css.receiverInfo}>
                  <div className={css.receiverTop}>
                    <span className={css.receiverName}>
                      {verified?.title ?? receiverId.slice(0, 12)}
                    </span>
                    <span className={css.receiverStatus}>
                      {relatedStatusLabel(state?.status ?? verified?.status ?? collab.status, t)}
                    </span>
                  </div>
                  {state?.message ? (
                    <div className={css.receiverSummary}>{state.message}</div>
                  ) : null}
                </div>
                {verified !== undefined ? (
                  <Button
                    size="sm"
                    variant="outline"
                    className={css.viewButton}
                    data-collab-view-aside={receiverId}
                    onClick={() =>
                      openRelatedAside({
                        hostId: verified.hostId,
                        parentId: verified.parentId,
                        childId: verified.childId,
                        kind: "subagent",
                      })
                    }
                  >
                    {t("collab.viewAside")}
                  </Button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : (
        <div className={css.pendingNote}>{t("collab.pendingId")}</div>
      )}
    </div>
  );
}
