/** Nested display groups keep ancestry guides independent of row and subtree heights. */
import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import type { WorkspaceBrowserProps } from "../contract/slots.ts";
import { useThreadTreeView } from "./ThreadTreeView.tsx";
import { threadChildrenMoreInfo, threadChildrenOverflowKey } from "../thread-tree.ts";
import type { SessionNode } from "../tree.ts";
import css from "./ThreadTreeControls.module.css";
import { threadTreeSummary } from "./thread-tree-presentation.ts";
import { ThreadTreeSummaryContent } from "./ThreadTreeSummaryContent.tsx";
import { ThreadTreeStylePrompt } from "./ThreadTreeStylePrompt.tsx";

const ChildGroupContext = createContext<string | undefined>(undefined);
export const useThreadChildGroup = () => useContext(ChildGroupContext);

const DEFAULT_ROW_KEY_OF = (id: string): string => `session:${id}`;

export function ThreadTreeRows({
  roots,
  rowKeyOf = DEFAULT_ROW_KEY_OF,
  branchProps,
  children,
}: {
  roots: readonly SessionNode[];
  rowKeyOf?: ((id: string) => string) | undefined;
  branchProps?: ((node: SessionNode) => HTMLAttributes<HTMLDivElement> | undefined) | undefined;
  children: (node: SessionNode) => ReactNode;
}) {
  return roots.map((node) => (
    <ThreadTreeBranch
      key={node.id}
      node={node}
      rowKeyOf={rowKeyOf}
      branchProps={branchProps?.(node)}
      renderRow={children}
    />
  ));
}

/**
 * Group Chat row wrapped in the same delegation tree container and curved SVG
 * connectors as ordinary delegated Threads, supporting arbitrary member -> child ->
 * grandchild delegation nesting via `ThreadTreeRows`.
 */
export function GroupThreadTreeBranch({
  groupKey,
  memberNodes,
  expanded,
  rowKeyOf,
  header,
  renderMemberRow,
}: {
  groupKey: string;
  memberNodes: readonly SessionNode[];
  expanded: boolean;
  rowKeyOf: (id: string) => string;
  header: ReactNode;
  renderMemberRow: (node: SessionNode) => ReactNode;
}) {
  const groupId = useId();
  const hasGroupContent = memberNodes.length > 0;
  return (
    <div className={css.branch} data-group-thread-branch={groupKey}>
      {header}
      {hasGroupContent && (
        <div
          id={groupId}
          role="group"
          hidden={!expanded}
          data-thread-guide={expanded ? "" : undefined}
          className={css.children}
          style={{ "--dsh-thread-guide-indent": "0px" } as CSSProperties}
        >
          {expanded && (
            <ThreadTreeRows roots={memberNodes} rowKeyOf={rowKeyOf}>
              {renderMemberRow}
            </ThreadTreeRows>
          )}
        </div>
      )}
    </div>
  );
}

function ThreadChildrenMoreButton({
  parentId,
  parentRowKey,
  depth,
  remainingCount,
  loading,
  retry,
  onShowMore,
  t,
}: {
  parentId: string;
  parentRowKey: string;
  depth: number;
  remainingCount: number;
  loading: boolean;
  retry: boolean;
  onShowMore: () => void;
  t: WorkspaceBrowserProps["t"];
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = buttonRef.current;
    return () => {
      if (button !== null && document.activeElement === button) {
        button
          .closest('[role="tree"]')
          ?.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(parentRowKey)}"]`)
          ?.focus({ preventScroll: true });
      }
    };
  }, [parentRowKey]);
  const label = loading
    ? t("threadTree.loadingMore")
    : retry
      ? t("threadTree.retryMore")
      : remainingCount > 0
        ? t("threadTree.showMore", { n: remainingCount })
        : t("threadTree.loadMore");
  return (
    <button
      ref={buttonRef}
      type="button"
      className={css.moreChildren}
      data-row-key={threadChildrenOverflowKey(parentId, parentRowKey)}
      data-thread-parent={parentRowKey}
      data-thread-children-more={parentId}
      disabled={loading}
      aria-busy={loading || undefined}
      tabIndex={-1}
      style={{ "--dsh-thread-indent": `${Math.min(depth + 1, 3) * 24}px` } as CSSProperties}
      onClick={(event) => {
        event.stopPropagation();
        onShowMore();
      }}
    >
      {label}
    </button>
  );
}

function ThreadTreeBranch({
  node,
  rowKeyOf,
  branchProps,
  renderRow,
}: {
  node: SessionNode;
  rowKeyOf: (id: string) => string;
  branchProps?: HTMLAttributes<HTMLDivElement> | undefined;
  renderRow: (node: SessionNode) => ReactNode;
}) {
  const groupId = useId();
  const {
    expansion,
    childWindow,
    childrenLoadState,
    showMoreChildren,
    stylePrompt,
    dismissStylePrompt,
    collapseStyle,
    setCollapseStyle,
    t,
  } = useThreadTreeView();
  const expanded = expansion[node.id] === true;
  const depth = node.tree?.depth ?? 0;
  const children = node.tree?.children ?? [];
  const visible = expanded && children.length > 0 ? childWindow(node.id, children) : null;
  const moreInfo = threadChildrenMoreInfo(
    node,
    visible?.hiddenCount ?? 0,
    childrenLoadState(node.id),
  );
  const hasGroupContent = children.length > 0 || moreInfo.visible;
  const { className: extraBranchClassName, ...restBranchProps } = branchProps ?? {};
  return (
    <div
      {...restBranchProps}
      className={extraBranchClassName ? `${css.branch} ${extraBranchClassName}` : css.branch}
      data-thread-branch={node.id}
    >
      <ChildGroupContext.Provider value={groupId}>{renderRow(node)}</ChildGroupContext.Provider>
      {expanded && stylePrompt === groupId && (
        <ThreadTreeStylePrompt
          style={collapseStyle}
          setStyle={setCollapseStyle}
          onLater={dismissStylePrompt}
          onExit={() =>
            document
              .querySelector<HTMLElement>(
                `[data-thread-icon-toggle][aria-controls="${CSS.escape(groupId)}"]`,
              )
              ?.focus({ preventScroll: true })
          }
          t={t}
        />
      )}
      {hasGroupContent && (
        <div
          id={groupId}
          role="group"
          hidden={!expanded}
          data-thread-guide={expanded && depth < 3 ? "" : undefined}
          className={css.children}
          style={{ "--dsh-thread-guide-indent": `${Math.min(depth, 3) * 24}px` } as CSSProperties}
        >
          {expanded && (
            <>
              {visible !== null && (
                <ThreadTreeRows roots={visible.rows} rowKeyOf={rowKeyOf}>
                  {renderRow}
                </ThreadTreeRows>
              )}
              {moreInfo.visible && (
                <ThreadChildrenMoreButton
                  parentId={node.id}
                  parentRowKey={rowKeyOf(node.id)}
                  depth={depth}
                  remainingCount={moreInfo.remainingCount}
                  loading={moreInfo.loading}
                  retry={moreInfo.retry}
                  onShowMore={() =>
                    showMoreChildren(node.id, {
                      localHiddenCount: visible?.hiddenCount ?? 0,
                      loadedDirectChildrenCount: children.length,
                      needsServerFetch: moreInfo.needsServerFetch,
                    })
                  }
                  t={t}
                />
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ThreadTreeSummary({
  node,
  count,
  title,
  toggle,
  t,
}: {
  node: SessionNode;
  count: number;
  title: string;
  toggle: () => void;
  t: WorkspaceBrowserProps["t"];
}) {
  const groupId = useThreadChildGroup();
  const buttonRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = buttonRef.current;
    return () => {
      if (button !== null && document.activeElement === button)
        button
          .closest("[data-row-key]")
          ?.querySelector<HTMLElement>("[data-thread-icon-toggle]")
          ?.focus({ preventScroll: true });
    };
  }, []);
  const tree = node.tree;
  if (count === 0) return null;
  const activity = tree?.activity ?? { running: 0, pendingInteraction: 0, completed: 0 };
  const summary = threadTreeSummary(count, activity, t);
  return (
    <button
      ref={buttonRef}
      type="button"
      data-thread-summary
      className={css.summary}
      aria-label={t("threadTree.expandSummary", { title, summary })}
      aria-expanded={false}
      aria-controls={groupId}
      onClick={(event) => {
        event.stopPropagation();
        // The summary leaves the DOM on expansion; keep keyboard focus on its Thread.
        event.currentTarget
          .closest("[data-row-key]")
          ?.querySelector<HTMLElement>("[data-thread-icon-toggle]")
          ?.focus({ preventScroll: true });
        toggle();
      }}
    >
      <ThreadTreeSummaryContent count={count} activity={activity} t={t} />
    </button>
  );
}
