import { scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";

const COMPOSER_DRAFTS_STORAGE_KEY = "codexhost.groups.composerDrafts.v1";

export function clearPersistedRoomComposerDraft(roomId: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    const key = scopeRelayV2StorageKey(COMPOSER_DRAFTS_STORAGE_KEY);
    const raw = localStorage.getItem(key);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const record = parsed as Record<string, unknown>;
    if (!Object.hasOwn(record, roomId)) return;
    delete record[roomId];
    if (Object.keys(record).length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(record));
    }
  } catch {
    /* ignore storage quota or private mode errors */
  }
}

const SHOW_IN_SIDEBAR_STORAGE_KEY = "codexhost.groups.showInSidebar.v1";

export function readPersistedShowInSidebar(): boolean {
  try {
    if (typeof window === "undefined") return true;
    const raw = window.localStorage.getItem(SHOW_IN_SIDEBAR_STORAGE_KEY);
    if (raw === "false" || raw === "0") return false;
    return true;
  } catch {
    return true;
  }
}

export function writePersistedShowInSidebar(visible: boolean): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(SHOW_IN_SIDEBAR_STORAGE_KEY, visible ? "true" : "false");
  } catch {
    /* ignore storage quota or private mode errors */
  }
}
