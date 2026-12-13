import { useEffect } from "react";
import type { ConversationSessionSlotProps } from "../contract/slots.ts";
import { resolveActiveView } from "../view-selection.ts";
import css from "./ConversationRoot.module.css";

/**
 * Renders the active Session view inside the resident scrollport and keeps
 * the input draft persisted while blank Hero chrome is visible.
 * @param props - Strict Session input/store, view ledger, and render shares.
 * @returns the active view area, or null while the Session remains blank.
 */
export function DefaultConversationViews({
  sessionId,
  view,
  useSession,
  useSessions,
  useConversation,
  useConversationViews,
  inputActions,
  useStore,
  actions,
  renderSlot,
  bindDraftPersistence,
  onRevealResponseAnnotation,
  openView,
  useInspectCall,
}: ConversationSessionSlotProps) {
  const tabs = useConversationViews((value) => value);
  const inspectCall = useInspectCall((value) => value);
  const selectedId = useStore((s) => s.view);
  const active = resolveActiveView(tabs, selectedId);
  // Select only the booleans that determine blank-hero suppression so streaming
  // conversation updates never re-render this view wrapper.
  const sessionBlank = useSession((s) => s.blank);
  const openState = useSession((s) => s.openState);
  const running = useSession((s) => s.running);
  const promptAttempted = useSession((s) => s.promptAttempted);
  const summaryBlank = useSessions((s) => s.byId[sessionId]?.blank);
  const hasActiveTargets = useConversation((s) => s.activeTargets.size > 0);
  const viewRequest = useStore((s) => s.viewRequest ?? null);

  useEffect(() => {
    const unbindDraftPersistence = bindDraftPersistence(actions.setDraft);
    inputActions.persistDraft();
    return () => {
      unbindDraftPersistence();
    };
    // The Session input owns content before this persistence writer is attached.
  }, [inputActions]);

  useEffect(
    () => onRevealResponseAnnotation((id) => openView("chat", id)),
    [onRevealResponseAnnotation, openView],
  );

  // Keep conversation.view mounted when a non-blank session fails to open so ChatView
  // can surface its openError alert instead of leaving an empty active frame.
  const showOpenError = openState === "error" && summaryBlank !== true;
  if (sessionBlank && !hasActiveTargets && !running && !promptAttempted && !showOpenError) {
    return null;
  }
  const viewId = view ?? active?.id;
  return (
    <div className={css.viewArea}>
      {viewId !== undefined &&
        renderSlot(
          "conversation.view",
          {
            inspectCall,
            viewRequest,
            openView,
            completeViewRequest: actions.completeViewRequest,
          },
          { only: viewId },
        )}
    </div>
  );
}
