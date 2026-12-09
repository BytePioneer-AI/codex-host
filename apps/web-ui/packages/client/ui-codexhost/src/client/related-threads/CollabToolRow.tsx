import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { RelatedThreadCollabItem, RelatedThreadTarget } from "@codexhost/shared-contracts";
import { IconAgentPresetOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  RELATED_THREADS_LOCALE_NS,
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
  const [checkedOverflowIds, setCheckedOverflowIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const catalog = useSyncExternalStore(
    useCallback(
      (listener) => store.subscribeCatalog(sessionId, "subagent", listener),
      [store, sessionId],
    ),
    useCallback(() => store.getCatalogSnapshot(sessionId, "subagent"), [store, sessionId]),
    useCallback(() => store.getCatalogSnapshot(sessionId, "subagent"), [store, sessionId]),
  );

  useSyncExternalStore(
    useCallback((listener) => store.subscribeKnownSummaries(listener), [store]),
    useCallback(
      () =>
        collab
          ? collab.receiverThreadIds
              .map((id) => store.findVerifiedChild(sessionId, "subagent", id)?.childId ?? "")
              .join(",")
          : "",
      [collab, sessionId, store],
    ),
    useCallback(
      () =>
        collab
          ? collab.receiverThreadIds
              .map((id) => store.findVerifiedChild(sessionId, "subagent", id)?.childId ?? "")
              .join(",")
          : "",
      [collab, sessionId, store],
    ),
  );

  const isLocalParent = !sessionId.startsWith("web-remote:") && !sessionId.startsWith("draft-");

  // When a new spawn/delegation card appears on a local parent, ensure the private catalog refreshes.
  const receiverSignature = collab ? collab.receiverThreadIds.join(",") : "";
  useEffect(() => {
    if (!collab || !isLocalParent) return;
    if (collab.tool === "spawnAgent" || collab.tool === "resumeAgent") {
      store.refreshCatalog(sessionId, "subagent");
    } else {
      store.ensureLoaded(sessionId, "subagent");
    }
  }, [collab?.itemId, collab?.tool, isLocalParent, receiverSignature, sessionId, store]);

  // If the first page is full (nextCursor != null), verify any unlisted receiver IDs on demand so
  // genuine older children still get a jump button while non-children never show an invalid jump.
  useEffect(() => {
    if (!collab || !isLocalParent) return;
    if (catalog.status !== "ready" || catalog.nextCursor === null) return;
    let cancelled = false;
    for (const receiverId of collab.receiverThreadIds) {
      if (
        checkedOverflowIds.has(receiverId) ||
        store.findVerifiedChild(sessionId, "subagent", receiverId) !== undefined
      ) {
        continue;
      }
      setCheckedOverflowIds((prev) => {
        if (prev.has(receiverId)) return prev;
        const next = new Set(prev);
        next.add(receiverId);
        return next;
      });
      void store.verifyReceiverOnDemand(sessionId, receiverId).catch(() => {
        if (cancelled) return;
      });
    }
    return () => {
      cancelled = true;
    };
  }, [
    catalog.nextCursor,
    catalog.status,
    checkedOverflowIds,
    collab,
    isLocalParent,
    receiverSignature,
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
          {collab.status}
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
                      {state?.status ?? verified?.status ?? collab.status}
                    </span>
                  </div>
                  {state?.message ? (
                    <div className={css.receiverSummary}>{state.message}</div>
                  ) : null}
                </div>
                {verified !== undefined ? (
                  <button
                    type="button"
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
                  </button>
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
