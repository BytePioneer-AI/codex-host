/** Client-side handoff when a temporary draft session binds to its canonical Host thread. */
import type { ISessions } from "@deepseek-ai/dsh-api-session-controller/client";
import type { IConversation } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";

export interface DraftSessionBindingDeps {
  readonly sessions: ISessions;
  readonly bindVoice: (draftId: SessionId, threadId: SessionId) => void;
  readonly bindArtifactComments?: (draftId: SessionId, threadId: SessionId) => void;
  readonly getConversation: () => IConversation | undefined;
  readonly openSession: (sessionId: SessionId) => void;
}

/**
 * Rebind live voice, in-flight submissions, unsent composer drafts, split panes,
 * and main-view navigation when `codexhost/session-bound` replaces `draftId`
 * with `threadId`.
 */
export function handleBoundDraftSession(
  deps: DraftSessionBindingDeps,
  draftId: SessionId,
  threadId: SessionId,
): void {
  deps.bindVoice(draftId, threadId);
  deps.bindArtifactComments?.(draftId, threadId);
  deps.sessions.handoffSubmissions(draftId, threadId);
  const list = deps.sessions.list.getSnapshot().byId;
  const inMainView = (list[draftId]?.retainedBy.mainView ?? 0) > 0;
  // Ensure the canonical session has a live binding before handing off the
  // composer draft whenever mainView is about to switch (even if no local
  // submission echo was in flight, e.g., realtime voice or external trigger).
  const targetRetain =
    inMainView &&
    deps.sessions.binding(threadId) === undefined &&
    (list[threadId] !== undefined || deps.sessions.syncSummary?.(threadId) === true)
      ? deps.sessions.retain(threadId, { source: "controllerOperation" })
      : undefined;
  try {
    const conversation = deps.getConversation();
    const onDeferredComplete = inMainView
      ? () => {
          const currentById = deps.sessions.list.getSnapshot().byId;
          const otherInMain = Object.entries(currentById).some(
            ([id, row]) => id !== draftId && (row.retainedBy.mainView ?? 0) > 0,
          );
          if (!otherInMain) deps.openSession(threadId);
        }
      : undefined;
    const handedOff =
      conversation?.handoffDraft === undefined
        ? true
        : conversation.handoffDraft(
            draftId,
            threadId,
            onDeferredComplete === undefined ? undefined : { onDeferredComplete },
          );
    if (inMainView && handedOff !== false) deps.openSession(threadId);
  } finally {
    targetRetain?.release();
  }
}
