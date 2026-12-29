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
