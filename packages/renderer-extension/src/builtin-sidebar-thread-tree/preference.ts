export const BUILTIN_SIDEBAR_THREAD_TREE_STORAGE_KEY = "codexhost:builtin-sidebar-thread-tree:v1";
export const BUILTIN_SIDEBAR_THREAD_TREE_CHANGE_EVENT =
  "codexhost:builtin-sidebar-thread-tree-change";

export function readBuiltinSidebarThreadTreeEnabled(ownerWindow: Window): boolean {
  try {
    return ownerWindow.localStorage?.getItem(BUILTIN_SIDEBAR_THREAD_TREE_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

export function setBuiltinSidebarThreadTreeEnabled(ownerWindow: Window, enabled: boolean): void {
  try {
    ownerWindow.localStorage?.setItem(BUILTIN_SIDEBAR_THREAD_TREE_STORAGE_KEY, String(enabled));
  } catch {
    // Preference still triggers a best-effort refresh for the current window.
  }
  ownerWindow.dispatchEvent(
    new CustomEvent(BUILTIN_SIDEBAR_THREAD_TREE_CHANGE_EVENT, { detail: { enabled } }),
  );
}
