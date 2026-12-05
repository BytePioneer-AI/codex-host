/** Artifact classification, URL resolution, and display aggregation for Group Chat tasks. */
import {
  GROUP_TASK_ARTIFACT_LABEL_MAX_LENGTH,
  GROUP_TASK_ARTIFACT_PATH_MAX_LENGTH,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type GroupTask,
  type GroupTaskArtifact,
  type GroupTaskArtifactKind,
} from "@codexhost/shared-contracts";
import { resolveWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";
import { groupAttachmentImageUrl, isGroupAttachmentsEnabled } from "./api.ts";
import {
  fileNameOfPath,
  hasLoneSurrogate,
  isSafeGroupFilePath,
  remotePeerFileMediaUrl,
  resolveGroupFileImageUrl,
} from "./GroupMessageMarkdown.tsx";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const VIDEO_EXTS = new Set([".mp4", ".m4v", ".mov", ".webm", ".ogv"]);
const AUDIO_EXTS = new Set([".mp3"]);

function isAbsoluteFilePath(rawPath: string): boolean {
  return /^(?:\/|[a-zA-Z]:[/\\])/u.test(rawPath.trim());
}

function normalizeDedupeResolvedPath(rawPath: string): string {
  const windowsStyle = /^[A-Za-z]:[/\\]/u.test(rawPath) || rawPath.startsWith("\\\\");
  const separated = windowsStyle ? rawPath.replace(/\\/gu, "/") : rawPath;
  return separated.replace(/\/(?:\.\/)+/gu, "/");
}

function artifactDedupeKey(
  filePath: string,
  cwd: string | undefined,
  threadId: string | undefined,
): string {
  if (isAbsoluteFilePath(filePath)) return `path:${normalizeDedupeResolvedPath(filePath)}`;
  if (cwd !== undefined) {
    return `path:${normalizeDedupeResolvedPath(resolveWorkspacePath(cwd, filePath))}`;
  }
  return `rel:${threadId ?? ""}:${filePath}`;
}

export interface TaskDisplayArtifact {
  readonly id: string;
  readonly source: "task" | "message";
  readonly path: string;
  readonly label: string;
  readonly kind: GroupTaskArtifactKind;
  readonly removable: boolean;
  readonly artifactIndex?: number | undefined;
  readonly imageUrl?: string | undefined;
  readonly mediaUrl?: string | undefined;
  readonly sourceMessageSeq?: number | undefined;
  readonly threadId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly unresolvedRelativeOrigin?: boolean | undefined;
}

export function inferClientTaskArtifactKind(filePath: string): GroupTaskArtifactKind {
  const slashIndex = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  const base = slashIndex >= 0 ? filePath.slice(slashIndex + 1) : filePath;
  const dotIndex = base.lastIndexOf(".");
  if (dotIndex <= 0) return "file";
  const ext = base.slice(dotIndex).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return "file";
}

export function resolveTaskArtifactKind(
  artifact: Pick<GroupTaskArtifact, "path" | "kind">,
): GroupTaskArtifactKind {
  return artifact.kind ?? inferClientTaskArtifactKind(artifact.path);
}

export function resolveTaskEffectiveCwd(
  room: Pick<GroupRoom, "defaultCwd">,
  threadCwd?: string | undefined,
): string | undefined {
  if (threadCwd && threadCwd !== "projectless") return threadCwd;
  if (room.defaultCwd && room.defaultCwd !== "projectless") return room.defaultCwd;
  return undefined;
}

export function resolveTaskMediaStreamUrl(options: {
  readonly baseUri: string | undefined;
  readonly room: Pick<GroupRoom, "defaultCwd" | "remote">;
  readonly threadId: string | undefined;
  readonly cwd: string | undefined;
  readonly rawPath: string;
  readonly fallbackToRoomCwd?: boolean | undefined;
}): string | undefined {
  const { baseUri, room, threadId, cwd, rawPath, fallbackToRoomCwd = true } = options;
  if (room.remote !== undefined) return undefined;
  if (
    !baseUri ||
    !/^https?:/u.test(baseUri) ||
    !threadId ||
    hasLoneSurrogate(threadId) ||
    !isSafeGroupFilePath(rawPath)
  ) {
    return undefined;
  }
  const effectiveCwd = fallbackToRoomCwd
    ? resolveTaskEffectiveCwd(room, cwd)
    : cwd && cwd !== "projectless"
      ? cwd
      : undefined;
  if (!isAbsoluteFilePath(rawPath) && effectiveCwd === undefined) {
    return undefined;
  }
  const resolved = effectiveCwd ? resolveWorkspacePath(effectiveCwd, rawPath) : rawPath;
  if (!isSafeGroupFilePath(resolved)) return undefined;
  try {
    return new URL(
      `/api/workspace-file/media?sessionId=${encodeURIComponent(threadId)}&path=${encodeURIComponent(resolved)}`,
      baseUri,
    ).href;
  } catch {
    return undefined;
  }
}

export function collectTaskDisplayArtifacts(options: {
  readonly task: GroupTask;
  readonly sourceMessage?: GroupMessage | undefined;
  readonly room: Pick<GroupRoom, "defaultCwd" | "remote">;
  readonly baseUri: string | undefined;
  readonly threadId: string | undefined;
  readonly remoteProxySessionId: string | undefined;
  readonly cwd: string | undefined;
  readonly memberById?: ReadonlyMap<string, Pick<GroupMember, "memberId" | "threadId">> | undefined;
  readonly cwdOfThread?: ((threadId: string) => string | undefined) | undefined;
  readonly allowLocalFileMedia?: boolean | undefined;
}): TaskDisplayArtifact[] {
  const {
    task,
    sourceMessage,
    room,
    baseUri,
    threadId,
    remoteProxySessionId,
    cwd,
    memberById,
    cwdOfThread,
    allowLocalFileMedia,
  } = options;
  const effectiveCwd = resolveTaskEffectiveCwd(room, cwd);
  const result: TaskDisplayArtifact[] = [];
  const seenKeys = new Set<string>();

  const taskArtifacts = task.artifacts ?? [];
  taskArtifacts.forEach((artifact, index) => {
    const filePath = artifact.path.trim();
    if (!filePath) return;
    const kind = resolveTaskArtifactKind(artifact);
    const isAbs = isAbsoluteFilePath(filePath);
    const sourceMember =
      artifact.sourceMemberId !== undefined ? memberById?.get(artifact.sourceMemberId) : undefined;
    const artifactThreadId = sourceMember?.threadId ?? threadId;
    const hasDistinctOrigin =
      artifact.cwd !== undefined ||
      (sourceMember !== undefined && sourceMember.threadId !== threadId);
    const explicitCwd = artifact.cwd && artifact.cwd !== "projectless" ? artifact.cwd : undefined;
    const originThreadCwd =
      artifactThreadId !== undefined ? cwdOfThread?.(artifactThreadId) : undefined;
    const resolvedOriginCwd =
      explicitCwd ??
      (originThreadCwd && originThreadCwd !== "projectless"
        ? originThreadCwd
        : hasDistinctOrigin
          ? undefined
          : effectiveCwd);
    const dedupeKey = artifactDedupeKey(filePath, resolvedOriginCwd, artifactThreadId);
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    const unresolvedRelativeOrigin = hasDistinctOrigin && !isAbs && resolvedOriginCwd === undefined;
    const canResolveRelative = isAbs || resolvedOriginCwd !== undefined;
    const fallbackToRoomCwd = !hasDistinctOrigin;
    const imageUrl =
      kind === "image" && canResolveRelative
        ? resolveGroupFileImageUrl({
            baseUri,
            room,
            senderThreadId: artifactThreadId,
            remoteProxySessionId,
            cwd: resolvedOriginCwd,
            rawPath: filePath,
            allowLocalFileMedia,
            fallbackToRoomCwd,
          })
        : undefined;
    const mediaUrl =
      (kind === "video" || kind === "audio") && canResolveRelative
        ? resolveTaskMediaStreamUrl({
            baseUri,
            room,
            threadId: artifactThreadId,
            cwd: resolvedOriginCwd,
            rawPath: filePath,
            fallbackToRoomCwd,
          })
        : undefined;
    result.push({
      id: `task:${String(index)}:${filePath}`,
      source: "task",
      path: filePath,
      label: artifact.label?.trim() || fileNameOfPath(filePath),
      kind,
      removable: true,
      artifactIndex: index,
      ...(artifactThreadId !== undefined ? { threadId: artifactThreadId } : {}),
      ...(resolvedOriginCwd !== undefined ? { cwd: resolvedOriginCwd } : {}),
      ...(unresolvedRelativeOrigin ? { unresolvedRelativeOrigin: true } : {}),
      ...(imageUrl !== undefined ? { imageUrl } : {}),
      ...(mediaUrl !== undefined ? { mediaUrl } : {}),
    });
  });

  if (sourceMessage?.attachments?.length) {
    const senderThreadId = sourceMessage.senderThreadId;
    const msgThreadId = senderThreadId ?? threadId;
    const hasDistinctSenderThread = senderThreadId !== undefined && senderThreadId !== threadId;
    const senderThreadCwd =
      senderThreadId !== undefined ? cwdOfThread?.(senderThreadId) : undefined;
    const msgCwd =
      senderThreadCwd && senderThreadCwd !== "projectless"
        ? senderThreadCwd
        : hasDistinctSenderThread
          ? undefined
          : effectiveCwd;
    const fallbackToRoomCwd = !hasDistinctSenderThread;

    for (const attachment of sourceMessage.attachments) {
      const filePath = attachment.path.trim();
      if (!filePath) continue;
      const dedupeKey = artifactDedupeKey(filePath, msgCwd, msgThreadId);
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      const inferred = inferClientTaskArtifactKind(filePath);
      const kind: GroupTaskArtifactKind =
        attachment.kind === "image"
          ? "image"
          : inferred === "video" || inferred === "audio"
            ? inferred
            : "file";
      const isAbs = isAbsoluteFilePath(filePath);
      const unresolvedRelativeOrigin = hasDistinctSenderThread && !isAbs && msgCwd === undefined;
      const canResolveRelative = isAbs || msgCwd !== undefined;

      let imageUrl: string | undefined;
      if (kind === "image") {
        if (attachment.kind === "image") {
          if (room.remote !== undefined) {
            const proxySessionId = senderThreadId ?? remoteProxySessionId;
            if (room.remote.filePreview === true && proxySessionId !== undefined && baseUri) {
              imageUrl = remotePeerFileMediaUrl(baseUri, proxySessionId, filePath);
            }
          } else if (allowLocalFileMedia ?? isGroupAttachmentsEnabled()) {
            imageUrl = groupAttachmentImageUrl(attachment.attachmentId);
          }
        } else if (canResolveRelative) {
          imageUrl = resolveGroupFileImageUrl({
            baseUri,
            room,
            senderThreadId: msgThreadId,
            remoteProxySessionId,
            cwd: msgCwd,
            rawPath: filePath,
            allowLocalFileMedia,
            fallbackToRoomCwd,
          });
        }
      }

      const mediaUrl =
        (kind === "video" || kind === "audio") && canResolveRelative
          ? resolveTaskMediaStreamUrl({
              baseUri,
              room,
              threadId: msgThreadId,
              cwd: msgCwd,
              rawPath: filePath,
              fallbackToRoomCwd,
            })
          : undefined;
      result.push({
        id: `msg:${String(sourceMessage.seq)}:${attachment.attachmentId}`,
        source: "message",
        path: filePath,
        label: attachment.name?.trim() || fileNameOfPath(filePath),
        kind,
        removable: false,
        sourceMessageSeq: sourceMessage.seq,
        ...(msgThreadId !== undefined ? { threadId: msgThreadId } : {}),
        ...(msgCwd !== undefined ? { cwd: msgCwd } : {}),
        ...(unresolvedRelativeOrigin ? { unresolvedRelativeOrigin: true } : {}),
        ...(imageUrl !== undefined ? { imageUrl } : {}),
        ...(mediaUrl !== undefined ? { mediaUrl } : {}),
      });
    }
  }

  return result;
}

export function parseTaskArtifactInput(
  rawPathInput: string,
  rawLabelInput?: string,
): GroupTaskArtifact | null {
  const trimmedRaw = rawPathInput.trim();
  if (!trimmedRaw) return null;
  let path = trimmedRaw;
  let label = rawLabelInput?.trim() || undefined;
  if (!label) {
    const pipeIndex = trimmedRaw.indexOf("|");
    if (pipeIndex > 0) {
      const left = trimmedRaw.slice(0, pipeIndex).trim();
      const right = trimmedRaw.slice(pipeIndex + 1).trim();
      if (left && right) {
        label = left;
        path = right;
      }
    }
  }
  if (!isSafeGroupFilePath(path)) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(path) && !/^[a-zA-Z]:[/\\]/u.test(path)) {
    return null;
  }
  if (path.length > GROUP_TASK_ARTIFACT_PATH_MAX_LENGTH) return null;
  const normalizedLabel =
    label !== undefined ? label.slice(0, GROUP_TASK_ARTIFACT_LABEL_MAX_LENGTH) : undefined;
  return {
    path,
    ...(normalizedLabel ? { label: normalizedLabel } : {}),
    kind: inferClientTaskArtifactKind(path),
  };
}
