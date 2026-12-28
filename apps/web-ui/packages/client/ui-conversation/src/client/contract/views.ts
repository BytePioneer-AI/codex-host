/** Conversation view and session-local presentation state. */
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { DraftInput } from "./draft-editor.ts";

/**
 * One conversation view tab, projected from a 'conversation.view' slot
 * entry's registration options (label falls back to the entry id).
 */
export interface ViewTab {
  id: string;
  label: string;
}

/** One-shot focus request addressed to a Conversation View. */
export interface ConversationViewRequest {
  /** Target `conversation.view` entry id. */
  readonly view: string;
  /** Target-owned opaque focus identity. */
  readonly focus: string;
}

/** Semantic request to reveal and mount a specific message inside a virtualized Chat view. */
export interface ConversationMessageRevealRequest {
  readonly seq: number;
  readonly sessionId: SessionId;
  readonly messageId?: string | undefined;
  readonly query: string;
  readonly snippet: string;
}

/** Per-session state owned by the target-neutral Conversation shell. */
export interface ConversationStoreState {
  /** Composer draft (persisted; survives session switches and reloads). */
  draft: DraftInput;
  /** Preferred `conversation.view` entry id; null resolves to Chat when registered. */
  view: string | null;
  /** Focus request consumed and acknowledged by the addressed View. */
  viewRequest: ConversationViewRequest | null;
}
