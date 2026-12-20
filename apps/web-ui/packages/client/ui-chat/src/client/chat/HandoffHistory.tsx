import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, MarkdownText } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ThreadHandoffHistoryPage, ThreadHandoffMetadata } from "@codexhost/shared-contracts";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import { markdownLabels } from "../markdown-labels.ts";
import { HandoffDivider, type HandoffDividerProps } from "./HandoffDivider.tsx";
import { useChatVirtualState } from "./virtual-state-context.tsx";
import messageCss from "./MessageItem.module.css";
import css from "./HandoffDivider.module.css";

interface HandoffHistoryProps extends HandoffDividerProps {
  readonly targetId: string;
  readonly readHistory: NonNullable<ChatViewSlotProps["handoffHistory"]>;
  readonly previousIds?: readonly string[];
}

export function HandoffHistory({
  targetId,
  readHistory,
  previousIds = [],
  ...dividerProps
}: HandoffHistoryProps): ReactNode {
  const { handoff, t } = dividerProps;
  const virtualState = useChatVirtualState();
  const cached = virtualState?.getHandoffHistory(targetId);
  const [request, setRequest] = useState<{ beforeTurn?: number } | null>(() =>
    cached?.state === "ready" || cached?.state === "error"
      ? null
      : cached?.beforeTurn !== undefined
        ? { beforeTurn: cached.beforeTurn }
        : {},
  );
  const [pages, setPages] = useState<readonly ThreadHandoffHistoryPage[]>(
    () => cached?.pages ?? [],
  );
  const [state, setState] = useState<"loading" | "ready" | "error">(
    () => cached?.state ?? "loading",
  );
  const labels = useMemo(() => markdownLabels(t), [t]);

  useEffect(() => {
    if (request === null) return;
    let current = true;
    void readHistory(targetId, request.beforeTurn)
      .then((page) => {
        if (!current) return;
        setPages((loaded) => {
          let next: readonly ThreadHandoffHistoryPage[];
          if (request.beforeTurn === undefined) {
            next = [page];
          } else {
            const firstTurn = page.turns[0]?.turnNumber;
            next = loaded.some(
              (existing) =>
                existing.nextBeforeTurn === page.nextBeforeTurn &&
                existing.turns[0]?.turnNumber === firstTurn,
            )
              ? loaded
              : [page, ...loaded];
          }
          virtualState?.setHandoffHistory(targetId, { pages: next, state: "ready" });
          return next;
        });
        setState("ready");
        setRequest(null);
      })
      .catch(() => {
        if (current) {
          setState("error");
          virtualState?.setHandoffHistory(targetId, {
            pages,
            state: "error",
            beforeTurn: request.beforeTurn,
          });
        }
      });
    return () => {
      current = false;
    };
  }, [targetId, readHistory, request, virtualState]);

  const oldestPage = pages[0];
  const nextBeforeTurn = oldestPage?.nextBeforeTurn ?? null;
  const ancestor = oldestPage?.sourceHandoff;
  const showAncestor =
    nextBeforeTurn === null &&
    ancestor != null &&
    previousIds.length < 24 &&
    ![targetId, handoff.sourceThreadId, ...previousIds].includes(ancestor.sourceThreadId);
  const fetchPage = (beforeTurn?: number): void => {
    setState("loading");
    setRequest(beforeTurn === undefined ? {} : { beforeTurn });
  };

  return (
    <section className={css.history} data-handoff-history={targetId}>
      {showAncestor && (
        <HandoffHistory
          key={handoff.sourceThreadId}
          {...dividerProps}
          targetId={handoff.sourceThreadId}
          handoff={ancestor}
          readHistory={readHistory}
          previousIds={[...previousIds, targetId]}
        />
      )}
      {state === "error" ? (
        <div className={css.historyStatus} role="status">
          <span>{t("handoff.historyUnavailable")}</span>
          <Button size="sm" onClick={() => fetchPage(request?.beforeTurn ?? cached?.beforeTurn)}>
            {t("retry")}
          </Button>
        </div>
      ) : state === "loading" ? (
        <div className={css.historyStatus} role="status">
          {t("chat.loadingOlder")}
        </div>
      ) : nextBeforeTurn !== null ? (
        <div className={css.historyStatus}>
          <Button size="sm" onClick={() => fetchPage(nextBeforeTurn)}>
            {t("handoff.historyOlder")}
          </Button>
        </div>
      ) : null}
      {pages
        .flatMap((page) => page.turns)
        .flatMap((turn) =>
          turn.messages.map((message) => (
            <div
              data-handoff-message={message.role}
              className={message.role === "user" ? messageCss.userRow : css.historyReply}
              key={JSON.stringify([turn.turnNumber, message.id])}
            >
              {message.role === "user" ? (
                <div className={messageCss.userStack}>
                  <div className={messageCss.bubble}>{message.text}</div>
                </div>
              ) : (
                <MarkdownText text={message.text} labels={labels} breaks />
              )}
            </div>
          )),
        )}
      <HandoffDivider {...dividerProps} />
    </section>
  );
}
