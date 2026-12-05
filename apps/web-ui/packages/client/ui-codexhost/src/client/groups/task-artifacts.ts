/** Artifact classification, URL resolution, and display aggregation for Group Chat tasks. */
import {
  GROUP_TASK_ARTIFACT_LABEL_MAX_LENGTH,
  GROUP_TASK_ARTIFACT_PATH_MAX_LENGTH,
  type GroupMessage,
  type GroupRoom,
  type GroupTask,
  type GroupTaskArtifact,
  type GroupTaskArtifactKind,
} from "@codexhost/shared-contracts";
import { resolveWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";
import { groupAttachmentImageUrl } from "./api.ts";
import {
  fileNameOfPath,
  isSafeGroupFilePath,
  resolveGroupFileImageUrl,
} from "./GroupMessageMarkdown.tsx";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const VIDEO_EXTS = new Set([".mp4", ".m4v", ".mov", ".webm", ".ogv"]);
const AUDIO_EXTS = new Set([".mp3"]);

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
}

export function inferClientTaskArtifactKind(filePath: string): GroupTaskArtifactKind {
  const clean = filePath.split(/[?#]/u, 1)[0] ?? filePath;
  const slashIndex = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = slashIndex >= 0 ? clean.slice(slashIndex + 1) : clean;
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
}): string | undefined {
  const { baseUri, room, threadId, cwd, rawPath } = options;
  if (room.remote !== undefined) return undefined;
  if (!baseUri || !/^https?:/u.test(baseUri) || !threadId || !isSafeGroupFilePath(rawPath)) {
    return undefined;
  }
  const effectiveCwd = resolveTaskEffectiveCwd(room, cwd);
  const resolved = effectiveCwd ? resolveWorkspacePath(effectiveCwd, rawPath) : rawPath;
  if (!isSafeGroupFilePath(resolved)) return undefined;
  return new URL(
    `/api/workspace-file/media?sessionId=${encodeURIComponent(threadId)}&path=${encodeURIComponent(resolved)}`,
    baseUri,
  ).href;
}

export function collectTaskDisplayArtifacts(options: {
  readonly task: GroupTask;
  readonly sourceMessage?: GroupMessage | undefined;
  readonly room: Pick<GroupRoom, "defaultCwd" | "remote">;
  readonly baseUri: string | undefined;
  readonly threadId: string | undefined;
  readonly remoteProxySessionId: string | undefined;
  readonly cwd: string | undefined;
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
    allowLocalFileMedia,
  } = options;
  const effectiveCwd = resolveTaskEffectiveCwd(room, cwd);
  const result: TaskDisplayArtifact[] = [];
  const seenPaths = new Set<string>();

  const taskArtifacts = task.artifacts ?? [];
  taskArtifacts.forEach((artifact, index) => {
    const filePath = artifact.path.trim();
    if (!filePath || seenPaths.has(filePath)) return;
    seenPaths.add(filePath);
    const kind = resolveTaskArtifactKind(artifact);
    const imageUrl =
      kind === "image"
        ? resolveGroupFileImageUrl({
            baseUri,
            room,
            senderThreadId: threadId,
            remoteProxySessionId,
            cwd: effectiveCwd,
            rawPath: filePath,
            allowLocalFileMedia,
          })
        : undefined;
    const mediaUrl =
      kind === "video" || kind === "audio"
        ? resolveTaskMediaStreamUrl({
            baseUri,
            room,
            threadId,
            cwd: effectiveCwd,
            rawPath: filePath,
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
      ...(imageUrl !== undefined ? { imageUrl } : {}),
      ...(mediaUrl !== undefined ? { mediaUrl } : {}),
    });
  });

  if (sourceMessage?.attachments?.length) {
    for (const attachment of sourceMessage.attachments) {
      const filePath = attachment.path.trim();
      if (!filePath || seenPaths.has(filePath)) continue;
      seenPaths.add(filePath);
      const inferred = inferClientTaskArtifactKind(filePath);
      const kind: GroupTaskArtifactKind =
        attachment.kind === "image"
          ? "image"
          : inferred === "video" || inferred === "audio"
            ? inferred
            : "file";
      const imageUrl =
        kind === "image"
          ? attachment.kind === "image"
            ? groupAttachmentImageUrl(attachment.attachmentId)
            : resolveGroupFileImageUrl({
                baseUri,
                room,
                senderThreadId: sourceMessage.senderThreadId ?? threadId,
                remoteProxySessionId,
                cwd: effectiveCwd,
                rawPath: filePath,
                allowLocalFileMedia,
              })
          : undefined;
      const mediaUrl =
        kind === "video" || kind === "audio"
          ? resolveTaskMediaStreamUrl({
              baseUri,
              room,
              threadId: sourceMessage.senderThreadId ?? threadId,
              cwd: effectiveCwd,
              rawPath: filePath,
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
