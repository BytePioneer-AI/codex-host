/**
 * Disclosure is a local UI preference, independent of account snapshots and credentials.
 */
const STORAGE_KEY = "codexhost.settings.accounts.collapsed-harnesses.v1";

export interface AccountGroupDisclosure {
  collapsed: boolean;
  onToggleCollapsed?: () => void;
}

export function createAccountGroupDisclosure(document: Document, onChange: () => void) {
  let collapsed = new Set<string>();
  try {
    const raw: unknown = JSON.parse(
      document.defaultView?.localStorage.getItem(STORAGE_KEY) ?? "[]",
    );
    if (Array.isArray(raw)) {
      collapsed = new Set(raw.filter((id): id is string => typeof id === "string" && !!id.trim()));
    }
  } catch {
    // Storage may be unavailable; disclosure still works for the mounted page.
  }

  return (harnessId: string, searching: boolean): AccountGroupDisclosure => {
    if (searching) return { collapsed: false };
    return {
      collapsed: collapsed.has(harnessId),
      onToggleCollapsed: () => {
        if (collapsed.has(harnessId)) collapsed.delete(harnessId);
        else collapsed.add(harnessId);
        try {
          document.defaultView?.localStorage.setItem(STORAGE_KEY, JSON.stringify([...collapsed]));
        } catch {
          // Keep the in-memory preference when persistence is unavailable.
        }
        onChange();
      },
    };
  };
}
