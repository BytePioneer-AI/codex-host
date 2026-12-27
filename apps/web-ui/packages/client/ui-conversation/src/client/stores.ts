/** Per-session Conversation store shared by the shell body and header. */
import {
  defineStore,
  scopeRelayV2StorageKey,
  type EngineStoreHandle,
} from "@deepseek-ai/dsh-client-store";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { ConversationStoreState } from "./contract/views.ts";
import type { DraftInput, DraftSnapshot } from "./contract/draft-editor.ts";
import { parseStoredDraft } from "./draft.ts";

const CONVERSATION_STORE_KEY = "dsh.conversation";

function conversationStorageKey(sessionId: SessionId): string {
  return `${scopeRelayV2StorageKey(CONVERSATION_STORE_KEY)}.${sessionId}`;
}

/** Declared write set for the Conversation shell. */
type ConversationActions = {
  setDraft: (draft: ConversationStoreState, text: DraftInput) => void;
  setView: (draft: ConversationStoreState, view: string) => void;
  openView: (draft: ConversationStoreState, view: string, focus: string) => void;
  completeViewRequest: (draft: ConversationStoreState) => void;
};

/**
 * Declare per-session draft persistence and View selection.
 * @returns the store handle.
 */
export function createConversationStore(): EngineStoreHandle<
  ConversationStoreState,
  ConversationActions
> {
  return defineStore({
    init: (): ConversationStoreState => ({ draft: "", view: null, viewRequest: null }),
    persist: CONVERSATION_STORE_KEY,
    actions: {
      setDraft: (d, text: DraftInput) => {
        d.draft = text;
      },
      setView: (d, view: string) => {
        d.view = view;
      },
      openView: (d, view: string, focus: string) => {
        d.view = view;
        d.viewRequest = { view, focus };
      },
      completeViewRequest: (d) => {
        d.viewRequest = null;
      },
    },
  });
}

/**
 * Read a Session's draft before its input source is published to React.
 * @param sessionId - Session-scoped persistence suffix.
 * @returns saved semantic content, or an empty document when storage is absent or invalid.
 */
export function readConversationDraft(sessionId: SessionId): DraftSnapshot {
  const empty: DraftSnapshot = { text: "", references: [] };
  if (typeof localStorage === "undefined") return empty;
  try {
    const raw = localStorage.getItem(conversationStorageKey(sessionId));
    if (raw === null) return empty;
    const stored: unknown = JSON.parse(raw);
    if (typeof stored !== "object" || stored === null || !("draft" in stored)) return empty;
    return parseStoredDraft(stored.draft) ?? empty;
  } catch (_error: unknown) {
    // Unavailable browser storage or malformed JSON has no usable saved draft.
    return empty;
  }
}

/**
 * Persist a Session's semantic draft directly to browser storage while its
 * view-scoped store is unmounted, preserving saved view preferences.
 * @param sessionId - Session-scoped persistence suffix.
 * @param draft - semantic draft snapshot to store.
 * @returns true when browser storage accepted the write.
 */
export function writeConversationDraft(sessionId: SessionId, draft: DraftSnapshot): boolean {
  const key = conversationStorageKey(sessionId);
  try {
    if (typeof localStorage === "undefined") return false;
    let base: Record<string, unknown> = { view: null, viewRequest: null };
    const raw = localStorage.getItem(key);
    if (raw !== null) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          base = parsed as Record<string, unknown>;
        }
      } catch {
        // Corrupted or truncated JSON falls back to defaults so the draft write still lands.
      }
    }
    localStorage.setItem(key, JSON.stringify({ ...base, draft }));
    return true;
  } catch {
    // Unavailable browser storage or quota failures match the store persistence contract.
    return false;
  }
}

/**
 * Remove a superseded Session's persisted conversation entry (e.g., after a
 * temporary draft binds to its canonical Host thread).
 * @param sessionId - Session-scoped persistence suffix.
 */
export function clearConversationDraft(sessionId: SessionId): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(conversationStorageKey(sessionId));
  } catch {
    // Unavailable browser storage matches the store persistence contract.
  }
}

/**
 * Read the persisted View preference before the Slot store is materialized.
 * @param sessionId - Session-scoped persistence suffix.
 * @returns the preferred View id, or null when storage has no usable value.
 */
export function readConversationViewPreference(sessionId: SessionId): string | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(conversationStorageKey(sessionId));
    if (raw === null) return null;
    const stored: unknown = JSON.parse(raw);
    if (typeof stored !== "object" || stored === null || !("view" in stored)) return null;
    return typeof stored.view === "string" ? stored.view : null;
  } catch {
    return null;
  }
}

/**
 * Persist the preferred View id directly when the Session store is not yet mounted,
 * preserving saved drafts and pending view requests.
 */
export function writeConversationViewPreference(sessionId: SessionId, view: string): void {
  const key = conversationStorageKey(sessionId);
  try {
    if (typeof localStorage === "undefined") return;
    let base: Record<string, unknown> = { draft: "", viewRequest: null };
    const raw = localStorage.getItem(key);
    if (raw !== null) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          base = parsed as Record<string, unknown>;
        }
      } catch {
        // Corrupted or truncated JSON falls back to defaults so the view update still lands.
      }
    }
    localStorage.setItem(key, JSON.stringify({ ...base, view }));
  } catch {
    // Unavailable browser storage or quota failures match the store persistence contract.
  }
}
