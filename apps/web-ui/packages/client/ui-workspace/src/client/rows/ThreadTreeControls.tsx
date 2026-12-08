/** Nested display groups keep ancestry guides independent of row and subtree heights. */
import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import type { WorkspaceBrowserProps } from "../contract/slots.ts";
import { useThreadTreeView } from "./ThreadTreeView.tsx";
import { threadChildrenOverflowKey } from "../thread-tree.ts";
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
  children,
}: {
  roots: readonly SessionNode[];
  rowKeyOf?: ((id: string) => string) | undefined;
  children: (node: SessionNode) => ReactNode;
}) {
  return roots.map((node) => (
    <ThreadTreeBranch key={node.id} node={node} rowKeyOf={rowKeyOf} renderRow={children} />
  ));
}

function ThreadChildrenMoreButton({
  parentId,
  parentRowKey,
  depth,
  hiddenCount,
  onShowMore,
  t,
}: {
  parentId: string;
  parentRowKey: string;
  depth: number;
  hiddenCount: number;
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
  return (
    <button
      ref={buttonRef}
      type="button"
      className={css.moreChildren}
      data-row-key={threadChildrenOverflowKey(parentId, parentRowKey)}
      data-thread-parent={parentId}
      data-thread-children-more={parentId}
      tabIndex={-1}
      style={{ "--dsh-thread-indent": `${Math.min(depth + 1, 3) * 24}px` } as CSSProperties}
      onClick={(event) => {
        event.stopPropagation();
        onShowMore();
      }}
    >
      {t("threadTree.showMore", { n: hiddenCount })}
    </button>
  );
}

function ThreadTreeBranch({
  node,
  rowKeyOf,
  renderRow,
}: {
  node: SessionNode;
  rowKeyOf: (id: string) => string;
  renderRow: (node: SessionNode) => ReactNode;
}) {
  const groupId = useId();
  const {
    expansion,
    childWindow,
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
  return (
    <div className={css.branch} data-thread-branch={node.id}>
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
      {children.length > 0 && (
        <div
          id={groupId}
          role="group"
          hidden={!expanded}
          data-thread-guide={expanded && depth < 3 ? "" : undefined}
          className={css.children}
          style={{ "--dsh-thread-guide-indent": `${Math.min(depth, 3) * 24}px` } as CSSProperties}
        >
          {visible !== null && (
            <>
              <ThreadTreeRows roots={visible.rows} rowKeyOf={rowKeyOf}>
                {renderRow}
              </ThreadTreeRows>
              {visible.hiddenCount > 0 && (
                <ThreadChildrenMoreButton
                  parentId={node.id}
                  parentRowKey={rowKeyOf(node.id)}
                  depth={depth}
                  hiddenCount={visible.hiddenCount}
                  onShowMore={() => showMoreChildren(node.id)}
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
  title,
  toggle,
  t,
}: {
  node: SessionNode;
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
  if (!tree || tree.descendantCount === 0) return null;
  const summary = threadTreeSummary(tree.descendantCount, tree.activity, t);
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
      <ThreadTreeSummaryContent count={tree.descendantCount} activity={tree.activity} t={t} />
    </button>
  );
}
