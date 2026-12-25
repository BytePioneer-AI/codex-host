/**
 * Append picked-element annotations into the active session's conversation composer draft.
 *
 * Strictly appends to the unsent draft without clobbering existing text or inline chips,
 * and NEVER triggers message submission.
 */
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-session-controller/client";
import type { InputActions, SessionInput } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";

interface SessionInputShellLike extends SessionInput {
  readonly actions?: Pick<InputActions, "captureInsertion" | "insertText" | "persistDraft">;
}

function resolveSessionInput(ctx: Context, sessionId: string): SessionInputShellLike | undefined {
  const conversation = ctx.get("conversation");
  const sessions = ctx.get("sessions");
  if (!conversation || !sessions) return undefined;
  const id = sessionId as SessionId;
  const binding = sessions.binding(id);
  if (!binding) return undefined;
  if (binding.session.getSnapshot().removed) return undefined;
  if (conversation.blocks.storeFor(id).getSnapshot() !== undefined) return undefined;

  try {
    return conversation.input.for(binding.ctx) as SessionInputShellLike;
  } catch {
    return undefined;
  }
}

/**
 * Append text to the session's composer draft without clobbering existing text or auto-sending.
 * @returns whether the text was successfully appended into the draft.
 */
export function appendElementPickToComposer(
  ctx: Context,
  sessionId: string,
  text: string,
): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  const sessionInput = resolveSessionInput(ctx, sessionId);
  if (sessionInput === undefined) return false;

  const snap = sessionInput.state.getSnapshot();
  if (snap.phase === "adjudicating" || snap.phase === "submitting") return false;

  const existing = snap.draft;
  const separator = existing.trim().length === 0 ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  const payload = `${separator}${trimmed}`;

  if (
    typeof sessionInput.actions?.captureInsertion === "function" &&
    typeof sessionInput.actions.insertText === "function"
  ) {
    const span = sessionInput.actions.captureInsertion("end");
    if (sessionInput.actions.insertText(payload, span)) {
      sessionInput.actions.persistDraft?.();
      return true;
    }
  }

  const nextDraft = existing.trim().length === 0 ? trimmed : `${existing.trimEnd()}\n\n${trimmed}`;
  sessionInput.setDraft(nextDraft);
  return true;
}

/** Move keyboard focus to the session's composer after finishing element picking. */
export function focusSessionComposer(ctx: Context, sessionId: string): void {
  const sessionInput = resolveSessionInput(ctx, sessionId);
  sessionInput?.focus();
}
