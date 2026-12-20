import { committedReactAncestors } from "@codexhost/desktop-control/renderer-bindings";

const SIDEBAR = "[data-app-action-sidebar-scroll]";
const PROJECT_ID = "data-app-action-sidebar-project-id";
const COLLAPSED = "data-app-action-sidebar-project-collapsed";
const HEADER = `[${PROJECT_ID}][${COLLAPSED}][role="button"]`;
const LIST_ID = "data-app-action-sidebar-project-list-id";
const SHOW_ALL = "data-app-action-sidebar-project-show-all";
const ROW = "[data-app-action-sidebar-thread-row]";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function nativePaginationReset(
  list: Element,
  projectId: string,
): ((expanded: boolean) => void) | undefined {
  const row = list.querySelector(ROW);
  if (!row || row.closest(`[${LIST_ID}]`) !== list) return;
  const fiberKeys = Object.getOwnPropertyNames(row).filter((key) =>
    key.startsWith("__reactFiber$"),
  );
  const fiberKey = fiberKeys[0];
  if (fiberKeys.length !== 1 || !fiberKey) return;
  const listKeys = new Set([`codex:unified-project:${projectId}`, `codex:pinned:${projectId}`]);
  const callbacks = new Set<(expanded: boolean) => void>();
  for (const fiber of committedReactAncestors(
    Object.getOwnPropertyDescriptor(row, fiberKey)?.value,
  )) {
    const props = fiber.memoizedProps;
    // Desktop's controlled project pagination (26.1215) exposes the same
    // onExpandedChange(false) used by its native Show less action.
    if (
      !record(props) ||
      typeof props.navigationListId !== "string" ||
      !listKeys.has(props.navigationListId) ||
      props.archiveListId !== props.navigationListId ||
      props.expanded !== true ||
      props.showLessButton !== true ||
      typeof props.maxItems !== "number" ||
      !Number.isSafeInteger(props.maxItems) ||
      props.maxItems <= 0 ||
      !record(props.revealedPage) ||
      typeof props.revealedPage.extraRows !== "number" ||
      !Number.isSafeInteger(props.revealedPage.extraRows) ||
      props.revealedPage.extraRows <= 0 ||
      typeof props.onExpandedChange !== "function"
    )
      continue;
    callbacks.add(props.onExpandedChange as (expanded: boolean) => void);
  }
  if (callbacks.size !== 1) return;
  return callbacks.values().next().value;
}

function resetCollapsedProject(header: Element): void {
  if (!header.isConnected || header.getAttribute(COLLAPSED) !== "true") return;
  const sidebar = header.closest(SIDEBAR);
  const projectId = header.getAttribute(PROJECT_ID);
  if (!sidebar || !projectId) return;
  const lists = [...sidebar.querySelectorAll(`[${LIST_ID}]`)].filter(
    (list) => list.getAttribute(LIST_ID) === projectId && list.closest(SIDEBAR) === sidebar,
  );
  if (lists.length !== 1 || lists[0]?.getAttribute(SHOW_ALL) !== "true") return;
  nativePaginationReset(lists[0], projectId)?.(false);
}

/** Reset only committed collapse transitions. Older Desktop builds unmount the
 * project list on collapse and already reset its pagination. */
export function installRendererSidebarProjectPagination(root: Document = document): () => void {
  const view = root.defaultView;
  if (!view) return () => {};
  const observer = new view.MutationObserver((mutations) => {
    const collapsed = new Set<Element>();
    for (const mutation of mutations) {
      const header = mutation.target;
      if (mutation.oldValue === "false" && header instanceof view.Element && header.matches(HEADER))
        collapsed.add(header);
    }
    for (const header of collapsed) {
      try {
        resetCollapsedProject(header);
      } catch {
        // The native pagination owner may have changed during a Desktop update.
      }
    }
  });
  observer.observe(root, {
    subtree: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: [COLLAPSED],
  });
  return () => observer.disconnect();
}
