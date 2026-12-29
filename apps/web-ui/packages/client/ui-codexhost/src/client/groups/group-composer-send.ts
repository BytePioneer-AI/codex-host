/** Extracted Group Chat composer send execution with Artifact annotation batching and `markSent` commit. */
import { composeAnnotatedMessage } from "@codexhost/shared-contracts/annotations";
import type {
  GroupAttachment,
  GroupMember,
  GroupMessage,
  GroupRoom,
  ResponseAnnotation,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  artifactCommentsStore,
  normalizeTargetScopeHostId,
} from "../artifacts/annotations/artifact-comments-store.ts";
import type { GroupComposerDraftStore, GroupPendingAttachment } from "./composer-drafts.ts";
import type { GroupComposerSendFocusSource } from "./composer-focus.ts";
import type { GroupComposerSendPayload } from "./GroupComposer.tsx";
import {
  deriveGroupComposerReplyTarget,
  isValidPrivateReplyTarget,
  serializeMentionDraft,
} from "./reply-target.ts";

export interface GroupComposerSendFocusController {
  captureSendGuard(source: GroupComposerSendFocusSource): { dispose(): void } | null;
  activateSendGuard(guard: { dispose(): void }): void;
  finishSendGuard(guard: { dispose(): void }, restoreFocus: boolean): void;
}

export interface ExecuteGroupComposerSendParams {
  readonly targetRoomId: string;
  readonly targetMembers: readonly GroupMember[];
  readonly targetRoom: GroupRoom;
  readonly store: GroupComposerDraftStore;
  readonly hasExternalDraftStore: boolean;
  readonly fallbackReplyTarget: GroupMessage | null;
  readonly replyWake: boolean;
  readonly privateMode: boolean;
  readonly isActiveMountedRoom: () => boolean;
  readonly focusSource: GroupComposerSendFocusSource;
  readonly composerFocus: GroupComposerSendFocusController;
  readonly onSend: (payload: GroupComposerSendPayload) => Promise<void>;
  readonly onClearReply: () => void;
  readonly onLocalError: (message: string | null) => void;
  readonly onClearMention: () => void;
  readonly onResetComposerState: () => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

/**
 * Assemble and send a Group Chat message, appending pending Artifact annotation drafts when present
 * and marking them sent only after `onSend` resolves.
 */
export async function executeGroupComposerSend(
  params: ExecuteGroupComposerSendParams,
): Promise<void> {
  const { targetRoomId, targetMembers, targetRoom, store } = params;
  const snapshot = store.getSnapshot(targetRoomId);
  if (snapshot.sending) return;

  const currentAttachments = snapshot.attachments;
  const currentReadyAttachments = currentAttachments
    .filter(
      (item): item is GroupPendingAttachment & { readonly uploaded: GroupAttachment } =>
        item.status === "ready" &&
        item.uploaded !== undefined &&
        item.replacing !== true &&
        item.replaceError === undefined,
    )
    .map((item) => item.uploaded);
  if (currentReadyAttachments.length !== currentAttachments.length) return;

  const currentDraft = snapshot.draft;
  const currentAnnotations = snapshot.annotations;
  const artifactScope = {
    hostId: normalizeTargetScopeHostId(targetRoom.remote?.hostId),
    scopeKind: "group" as const,
    roomId: targetRoomId,
  };
  const preparedArtifacts = artifactCommentsStore.prepareScopeSubmission(artifactScope);

  if (
    currentDraft.text.trim().length === 0 &&
    currentReadyAttachments.length === 0 &&
    currentAnnotations.length === 0 &&
    preparedArtifacts === null
  ) {
    return;
  }

  const bodyContent = serializeMentionDraft(currentDraft, targetMembers);
  const currentReplyTarget = params.hasExternalDraftStore
    ? snapshot.replyTarget
    : params.fallbackReplyTarget;
  const currentReplyToMemberId =
    params.replyWake && currentReplyTarget?.senderType === "agent"
      ? currentReplyTarget.senderMemberId
      : undefined;

  const sendPrivate =
    params.privateMode && targetRoom.roomId === targetRoomId && targetRoom.remote === undefined;
  if (sendPrivate) {
    const replyCheck = deriveGroupComposerReplyTarget({
      room: targetRoom,
      content: bodyContent,
      replyToMemberId: currentReplyToMemberId,
      replyWake: currentReplyTarget !== null ? params.replyWake : undefined,
    });
    if (!isValidPrivateReplyTarget(replyCheck)) {
      if (params.isActiveMountedRoom()) {
        params.onLocalError(params.t("composer.privateRequiresMention"));
      }
      return;
    }
  }

  const annotatedContent =
    currentAnnotations.length > 0
      ? composeAnnotatedMessage(
          currentAnnotations.map(
            ({ text: selected, annotation, from, seq }): ResponseAnnotation => ({
              text: selected,
              ...(annotation === undefined ? {} : { annotation }),
              ...(from === undefined ? {} : { from }),
              ...(seq === undefined ? {} : { seq }),
            }),
          ),
          bodyContent,
        )
      : bodyContent;

  const currentContent =
    preparedArtifacts !== null
      ? annotatedContent.trim().length > 0
        ? `${annotatedContent}\n\n${preparedArtifacts.blockText}`
        : preparedArtifacts.blockText
      : annotatedContent;

  const sendFocus = params.isActiveMountedRoom()
    ? params.composerFocus.captureSendGuard(params.focusSource)
    : null;
  if (!store.beginSend(targetRoomId)) {
    sendFocus?.dispose();
    return;
  }
  if (sendFocus !== null) params.composerFocus.activateSendGuard(sendFocus);
  if (params.isActiveMountedRoom()) {
    params.onLocalError(null);
    params.onClearMention();
  }

  try {
    await params.onSend({
      roomId: targetRoomId,
      content: currentContent,
      bodyContent,
      draft: currentDraft,
      ...(currentReadyAttachments.length > 0 ? { attachments: currentReadyAttachments } : {}),
      ...(currentAnnotations.length > 0 ? { annotations: currentAnnotations } : {}),
      ...(preparedArtifacts !== null
        ? { artifactAnnotationBlock: preparedArtifacts.blockText }
        : {}),
      ...(currentReplyTarget ? { replyToSeq: currentReplyTarget.seq } : {}),
      ...(currentReplyToMemberId !== undefined ? { replyToMemberId: currentReplyToMemberId } : {}),
      ...(currentReplyTarget !== null && !params.replyWake ? { replyWake: false } : {}),
      ...(sendPrivate ? { private: true } : {}),
    });
    preparedArtifacts?.onSent();
    store.finishSendSuccess(targetRoomId);
    if (params.isActiveMountedRoom()) {
      params.onResetComposerState();
      params.onClearReply();
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    store.finishSendFailure(targetRoomId, params.t("composer.postFailed", { message: msg }));
  } finally {
    if (sendFocus !== null) {
      params.composerFocus.finishSendGuard(sendFocus, params.isActiveMountedRoom());
    }
  }
}
