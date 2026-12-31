import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import type { Context } from "@deepseek-ai/cordis";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
// The domain's client-namespace pure-type outlet: one import edge delivers
// the `todos` projection-key merge (single source, no consumer-side restated
// declare) and the payload type. Type-only by construction — the outlet is
// free of host value imports, so no host Context merge enters this program.
import type { TodoItem } from "@deepseek-ai/dsh-tool-todo/client";
import {
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  StateDot,
  TextShimmer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { NS } from "../locales.ts";
import { todoDismissStore, todoSnapshotSignature } from "./todo-dismiss.ts";
import { resolveTodoHeaderVisualState, resolveTodoItemVisualState } from "./todo-panel-state.ts";
import css from "./TodoPanel.module.css";

export interface TodoPanelProps {
  /** Owning session ID used to isolate dismissed todo snapshots across sessions. */
  sessionId?: string | undefined;
  /** The session's current plan (empty renders nothing) — selected by the dock adapter. */
  todos: readonly TodoItem[];
  /** Whether the owning session currently has an active running turn. */
  running?: boolean | undefined;
  /** The dock entry's locale seat, passed down as a plain prop. */
  t: TodoDockProps["t"];
}

/** Local exhaustiveness helper — client packages do not depend on `dsh-llm`. */
/* v8 ignore next 3 -- closed-union backstop; only reached if status is forged */
function assertNever(value: never): never {
  throw new Error(`unreachable todo status: ${String(value)}`);
}

/** Return the localized status announced beside one decorative marker. */
function statusLabel(status: TodoItem["status"], t: TodoPanelProps["t"]): string {
  switch (status) {
    case "completed":
      return t("todo.status.completed");
    case "in_progress":
      return t("todo.status.inProgress");
    case "pending":
      return t("todo.status.pending");
    /* v8 ignore next -- closed TodoItem status union */
    default:
      return assertNever(status);
  }
}

export function TodoPanel({ sessionId, todos, running = false, t }: TodoPanelProps) {
  const [collapsed, setCollapsed] = useState(true);
  const [localDismissedSignature, setLocalDismissedSignature] = useState<string | undefined>(
    undefined,
  );
  const snapshotSignature = useMemo(
    () => (todos.length > 0 ? todoSnapshotSignature(todos) : undefined),
    [todos],
  );
  const sessionDismissedSignature = useSyncExternalStore(
    todoDismissStore.subscribe,
    useCallback(
      () =>
        sessionId === undefined ? undefined : todoDismissStore.getDismissedSignature(sessionId),
      [sessionId],
    ),
    useCallback(() => undefined, []),
  );

  useEffect(() => {
    if (snapshotSignature === undefined) return;
    if (sessionId !== undefined) {
      todoDismissStore.reconcile(sessionId, snapshotSignature);
    } else if (
      localDismissedSignature !== undefined &&
      localDismissedSignature !== snapshotSignature
    ) {
      setLocalDismissedSignature(undefined);
    }
  }, [sessionId, snapshotSignature, localDismissedSignature]);

  const dismissedSignature =
    sessionId !== undefined ? sessionDismissedSignature : localDismissedSignature;

  if (snapshotSignature === undefined || dismissedSignature === snapshotSignature) {
    return null;
  }

  const handleDismiss = () => {
    setCollapsed(true);
    if (sessionId !== undefined) {
      todoDismissStore.dismiss(sessionId, snapshotSignature);
    } else {
      setLocalDismissedSignature(snapshotSignature);
    }
  };

  const header = resolveTodoHeaderVisualState(todos, running, collapsed);
  const headerText = header.isAllDone
    ? t("todo.allCompleted")
    : (header.activeContent ?? t("todo.title"));

  const seenCounts = new Map<string, number>();

  return (
    <section
      className={css.root}
      data-todo-dock=""
      data-running={running ? "true" : "false"}
      data-testid="todo-panel"
      aria-label={t("todo.title")}
    >
      <div className={css.surface}>
        <div className={css.headerWrap}>
          <div
            className={clsx(css.progressTrack, collapsed && css.progressTrackCollapsed)}
            role="progressbar"
            aria-label={t("todo.progressAria")}
            aria-valuemin={0}
            aria-valuemax={header.total}
            aria-valuenow={header.done}
          >
            <span className={css.progressFill} style={{ transform: `scaleX(${header.ratio})` }} />
          </div>
          <div className={css.headerRow}>
            <button
              type="button"
              className={css.header}
              aria-expanded={!collapsed}
              onClick={() => {
                setCollapsed((v) => !v);
              }}
            >
              <span className={css.lead} data-status={header.status} aria-hidden="true">
                <StateDot
                  state={header.dotState}
                  appearance="step"
                  size={14}
                  inheritColor={header.inheritColor}
                  className={header.pendingRing ? css.pendingRing : undefined}
                />
              </span>
              <span className={clsx(css.title, header.isAllDone && css.titleDone)}>
                {header.shimmer ? <TextShimmer active>{headerText}</TextShimmer> : headerText}
              </span>
              <span className={css.counter}>
                <span className={css.counterDone}>{header.done}</span>/{header.total}
              </span>
              <span className={clsx(css.chevron, !collapsed && css.chevronOpen)} aria-hidden="true">
                <IconChevronUpOutlineRegular size={14} />
              </span>
            </button>
            <button
              type="button"
              className={css.dismissButton}
              data-testid="todo-panel-dismiss"
              aria-label={t("todo.dismiss")}
              title={t("todo.dismiss")}
              onClick={handleDismiss}
            >
              <IconCloseOutlineRegular size={12} />
            </button>
          </div>
        </div>

        {!collapsed && (
          <ul className={css.list}>
            {todos.map((item) => {
              const occurrence = seenCounts.get(item.content) ?? 0;
              seenCounts.set(item.content, occurrence + 1);
              const itemKey = `${item.content}::${occurrence}`;
              const itemState = resolveTodoItemVisualState(item.status, running);
              return (
                <li key={itemKey} className={css.item} data-status={item.status}>
                  <span
                    className={css.glyph}
                    data-status={item.status}
                    role="img"
                    aria-label={statusLabel(item.status, t)}
                  >
                    <StateDot
                      state={itemState.dotState}
                      appearance="step"
                      size={14}
                      inheritColor={itemState.inheritColor}
                      className={itemState.pendingRing ? css.pendingRing : undefined}
                    />
                  </span>
                  <span className={css.content}>
                    {itemState.shimmer ? (
                      <TextShimmer active>{item.content}</TextShimmer>
                    ) : (
                      item.content
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}

/** Props for the projected todo dock. */
export type TodoDockProps = PropsRuntime<"conversation.input.dock"> & PropsLocale<"conversation">;

/** Renders the current todo projection, or nothing when it is absent. */
export function TodoDock({ sessionId, useProjection, useSession, t }: TodoDockProps) {
  const todos = useProjection("todos");
  const running = useSession((session) => session.running) ?? false;
  return (
    <TodoPanel key={sessionId} sessionId={sessionId} todos={todos ?? []} running={running} t={t} />
  );
}

/** Registers the projected todo dock above the composer and ahead of queued messages. */
export const todoDockEntry = {
  name: "conversation-todo-dock",
  inject: ["slots"],
  apply(ctx: Context): void {
    ctx.slots.inject("conversation.input.dock", () =>
      ctx.slots.register(
        { name: "conversation.input.dock", id: "todo", order: 15, locale: NS },
        TodoDock,
      ),
    );
  },
};
