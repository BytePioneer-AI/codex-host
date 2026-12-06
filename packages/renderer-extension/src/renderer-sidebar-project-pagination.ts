const SIDEBAR = "[data-app-action-sidebar-scroll]";
const PROJECT_ID = "data-app-action-sidebar-project-id";
const FOLDED = "data-app-action-sidebar-project-collapsed";
const HEADER = `[${PROJECT_ID}][${FOLDED}][role="button"]`;
const LIST_ID = "data-app-action-sidebar-project-list-id";
const SHOW_ALL = "data-app-action-sidebar-project-show-all";
const ROW_HOST = "data-app-action-sidebar-thread-host-id";
const ROW = `[data-app-action-sidebar-thread-row][${ROW_HOST}]`;
const SHOW_MORE_LABEL = /^(展开显示|show more|show all)$/iu;
const NEXT_PAGE_DELAY_MS = 350;
const restoringButtons = new WeakSet<Element>();

const REMEMBER_PROJECT_PAGES_KEY = "codexhost.remember-project-sidebar-pages.v1";
export const REMEMBER_PROJECT_PAGES_CHANGE = "codexhost:remember-project-sidebar-pages-changed";

export function readRememberProjectSidebarPages(view: Window): boolean {
  return view.localStorage.getItem(REMEMBER_PROJECT_PAGES_KEY) !== "false";
}

export function setRememberProjectSidebarPages(view: Window, enabled: boolean): void {
  view.localStorage.setItem(REMEMBER_PROJECT_PAGES_KEY, String(enabled));
  view.dispatchEvent(new Event(REMEMBER_PROJECT_PAGES_CHANGE));
}

export function isSidebarProjectPaginationRestore(target: Element): boolean {
  return restoringButtons.has(target);
}

interface ExpandedProject {
  host: string;
  count: number;
}

function projectRows(list: HTMLElement): ExpandedProject | undefined {
  const rows = [...list.querySelectorAll(ROW)];
  const host = rows[0]?.getAttribute(ROW_HOST);
  if (host && rows.every((row) => row.getAttribute(ROW_HOST) === host)) {
    return { host, count: rows.length };
  }
}

/** Desktop remounts the paginated list when a project is reopened. */
export function installRendererSidebarProjectPagination(doc = document): () => void {
  const view = doc.defaultView;
  if (!view) return () => {};
  let rememberPages = readRememberProjectSidebarPages(view);
  let expanded = new WeakMap<Element, Map<string, ExpandedProject>>();
  const pending = new Map<Element, () => void>();

  const onToggle = (event: Event): void => {
    if (!rememberPages) return;
    if (event.defaultPrevented || !(event.target instanceof view.Element)) return;
    if (
      event instanceof view.KeyboardEvent &&
      (event.repeat || (event.key !== "Enter" && event.key !== " "))
    )
      return;
    const header = event.target.closest(HEADER);
    const sidebar = header?.closest(SIDEBAR);
    const id = header?.getAttribute(PROJECT_ID);
    if (!header || !sidebar || !id) return;
    // Project menus and other controls inside the native header own their own activation.
    if (event.target.closest('button, a, [role="button"]') !== header) return;
    let projects = expanded.get(sidebar);
    if (!projects) expanded.set(sidebar, (projects = new Map()));
    const listSelector = `[${LIST_ID}="${view.CSS.escape(id)}"][${SHOW_ALL}]`;
    const readList = (): HTMLElement | null => sidebar.querySelector(listSelector);
    if (header.getAttribute(FOLDED) === "false") {
      const stopRestore = pending.get(header);
      if (stopRestore) {
        stopRestore();
        return;
      }
      const list = readList();
      const previous = list?.getAttribute(SHOW_ALL) === "true" ? projectRows(list) : undefined;
      if (previous) projects.set(id, previous);
      else projects.delete(id);
      return;
    }
    const previous = projects.get(id);
    if (!previous || pending.has(header)) return;

    let requestedCount = -1;
    let retried = false;
    let nextPage: number | undefined;
    const restore = (): void => {
      if (!header.isConnected) return stop();
      if (header.getAttribute(FOLDED) !== "false") return;
      const list = readList();
      if (!list) return;
      const current = projectRows(list);
      if (!current) return;
      if (current.host !== previous.host) return stop();
      if (list.getAttribute(SHOW_ALL) === "true" && current.count >= previous.count) return stop();
      if (current.count < requestedCount || nextPage !== undefined) return;
      if (current.count === requestedCount && retried) return;
      const buttons = [...list.querySelectorAll("button")].filter(
        (button) =>
          !button.disabled &&
          button.getAttribute("aria-disabled") !== "true" &&
          !button.closest(
            '[data-app-action-sidebar-thread-row],[hidden],[inert],[aria-hidden="true"]',
          ) &&
          SHOW_MORE_LABEL.test(button.textContent?.trim() ?? ""),
      );
      const [button] = buttons;
      if (buttons.length !== 1 || !button) return;
      retried = current.count === requestedCount;
      requestedCount = current.count;
      // Let Desktop finish the pagination transition before activating the next page.
      nextPage = view.setTimeout(() => {
        nextPage = undefined;
        restore();
      }, NEXT_PAGE_DELAY_MS);
      restoringButtons.add(button);
      try {
        button.click();
      } finally {
        restoringButtons.delete(button);
      }
    };
    const observer = new view.MutationObserver(restore);
    const stop = (): void => {
      observer.disconnect();
      view.clearTimeout(timeout);
      view.clearTimeout(nextPage);
      pending.delete(header);
    };
    const timeout = view.setTimeout(stop, 8_000);
    pending.set(header, stop);
    observer.observe(sidebar, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [FOLDED, SHOW_ALL, ROW_HOST, "disabled", "aria-disabled", "hidden"],
    });
  };

  const syncPreference = () => {
    rememberPages = readRememberProjectSidebarPages(view);
    if (rememberPages) return;
    expanded = new WeakMap();
    for (const stop of pending.values()) stop();
  };
  const onStorage = (event: StorageEvent): void => {
    if (event.key === REMEMBER_PROJECT_PAGES_KEY || event.key === null) syncPreference();
  };
  view.addEventListener(REMEMBER_PROJECT_PAGES_CHANGE, syncPreference);
  view.addEventListener("storage", onStorage);
  doc.addEventListener("click", onToggle, true);
  doc.addEventListener("keydown", onToggle, true);
  return () => {
    view.removeEventListener(REMEMBER_PROJECT_PAGES_CHANGE, syncPreference);
    view.removeEventListener("storage", onStorage);
    doc.removeEventListener("click", onToggle, true);
    doc.removeEventListener("keydown", onToggle, true);
    for (const stop of pending.values()) stop();
  };
}
