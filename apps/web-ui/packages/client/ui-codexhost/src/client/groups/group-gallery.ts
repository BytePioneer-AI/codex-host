/**
 * Conversation-wide lightbox gallery collector for Group Chat timelines.
 * Scans all loaded `GroupMessage` records (including virtualized off-screen rows)
 * and active streaming `liveEntries` in chronological order, supporting HTTP/remote
 * media URLs as well as Desktop Host RPC image loading (`loadGroupAttachmentImage`).
 */

import type {
  GroupAttachment,
  GroupMember,
  GroupMessage,
  GroupRoom,
} from "@codexhost/shared-contracts";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { resolveWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";
import {
  extractMarkdownImages,
  isLightboxRenderableImagePath,
  lightboxImageNameOf,
  normalizeGalleryFilePath,
  normalizeLightboxImageUrl,
  type LightboxGalleryEntry,
  type LightboxOriginalLease,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  groupAttachmentImageUrl,
  hasCustomGroupRpcTransport,
  isGroupAttachmentsEnabled,
} from "./api.ts";
import {
  loadGroupAttachmentOriginalImage,
  peekGroupAttachmentImage,
  type GroupAttachmentImageSource,
} from "./attachment-images.ts";
import { remoteSessionHostIdOf, resolveMemberHost, type RemotePeerSummaryLike } from "./derive.ts";
import type { GroupLiveMemberEntry } from "./live-observer.ts";
import {
  fileNameOfPath,
  isSafeGroupFilePath,
  remotePeerFileMediaUrl,
  resolveGroupFileImageUrl,
} from "./GroupMessageMarkdown.tsx";

export interface CollectGroupGalleryOptions {
  readonly room: GroupRoom;
  readonly messages: readonly GroupMessage[];
  readonly liveEntries?: readonly GroupLiveMemberEntry[] | undefined;
  readonly isRemoteRoom: boolean;
  readonly remoteAttachments: boolean;
  readonly remoteFilePreview: boolean;
  readonly remoteProxySessionId: string | undefined;
  readonly cwdOfThread?: ((threadId: string) => string | undefined) | undefined;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
  readonly baseUri: string | undefined;
}

/** Lease a full-resolution RPC-backed Group Chat original image for lightbox viewing. */
export function leaseGroupAttachmentImage(
  source: GroupAttachmentImageSource,
): Promise<LightboxOriginalLease> {
  return loadGroupAttachmentOriginalImage(source);
}

function resolveAttachmentRpcSource(
  roomId: string,
  item: GroupAttachment,
): GroupAttachmentImageSource | null {
  if (item.attachmentId.startsWith("web-image:")) {
    return { roomId, attachmentId: item.attachmentId };
  }
  if (isSafeGroupFilePath(item.path)) {
    return { roomId, path: item.path };
  }
  return null;
}

function entryForGroupAttachment(
  roomId: string,
  item: GroupAttachment,
  options: {
    readonly isRemoteRoom: boolean;
    readonly remoteAttachments: boolean;
    readonly remoteFilePreview: boolean;
    readonly remoteProxySessionId: string | undefined;
    readonly useCustomRpc: boolean;
    readonly baseUri: string | undefined;
  },
): LightboxGalleryEntry | undefined {
  const {
    isRemoteRoom,
    remoteAttachments,
    remoteFilePreview,
    remoteProxySessionId,
    useCustomRpc,
    baseUri,
  } = options;
  if (useCustomRpc && !isRemoteRoom) {
    const source = resolveAttachmentRpcSource(roomId, item);
    if (source === null) return undefined;
    const peeked = peekGroupAttachmentImage(source);
    return {
      key: `group-att:${item.attachmentId}`,
      src: peeked ?? "",
      alt: item.name,
      fileName: item.name,
      ...(isSafeGroupFilePath(item.path) ? { filePath: item.path } : {}),
      loadUrl: peeked !== undefined ? undefined : () => leaseGroupAttachmentImage(source),
      loadOriginal: () => leaseGroupAttachmentImage(source),
    };
  }
  const url = isRemoteRoom
    ? !useCustomRpc &&
      remoteAttachments &&
      isGroupAttachmentsEnabled() &&
      item.attachmentId.startsWith("web-image:")
      ? groupAttachmentImageUrl(item.attachmentId, roomId)
      : remoteFilePreview && remoteProxySessionId !== undefined && baseUri !== undefined
        ? remotePeerFileMediaUrl(baseUri, remoteProxySessionId, item.path)
        : undefined
    : isGroupAttachmentsEnabled()
      ? groupAttachmentImageUrl(item.attachmentId)
      : undefined;
  if (url === undefined) return undefined;
  return {
    key: `group-att:${item.attachmentId}`,
    src: url,
    alt: item.name,
    fileName: item.name,
    ...(isSafeGroupFilePath(item.path) ? { filePath: item.path } : {}),
  };
}

function resolveSenderRemoteContext(options: {
  readonly room: GroupRoom;
  readonly member?: GroupMember | undefined;
  readonly threadId?: string | undefined;
  readonly senderHostId?: string | undefined;
  readonly isRemoteRoom: boolean;
  readonly remoteFilePreview: boolean;
  readonly remoteProxySessionId: string | undefined;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
}): {
  readonly isRemoteContext: boolean;
  readonly effectiveRoom: Parameters<typeof resolveGroupFileImageUrl>[0]["room"];
  readonly effectiveRemoteProxySessionId: string | undefined;
} {
  const {
    room,
    member,
    threadId,
    senderHostId,
    isRemoteRoom,
    remoteFilePreview,
    remoteProxySessionId,
    workspacesSnapshot,
    peersByHostId,
  } = options;
  const matchedMember =
    member !== undefined && (threadId === undefined || member.threadId === threadId)
      ? member
      : threadId !== undefined
        ? room.members.find((m) => m.threadId === threadId)
        : undefined;
  const matchedMemberHost =
    matchedMember !== undefined
      ? resolveMemberHost(matchedMember, room, workspacesSnapshot, peersByHostId)
      : undefined;
  const threadRemoteHostId = threadId ? remoteSessionHostIdOf(threadId) : undefined;
  const isRemoteContext =
    isRemoteRoom ||
    senderHostId !== undefined ||
    threadRemoteHostId !== undefined ||
    matchedMemberHost?.isRemote === true;
  const effectiveRemoteFilePreview = isRemoteRoom
    ? remoteFilePreview
    : matchedMemberHost?.filePreview === true;
  const effectiveRoom: Parameters<typeof resolveGroupFileImageUrl>[0]["room"] = {
    defaultCwd: room.defaultCwd,
    ...(isRemoteContext
      ? {
          remote: {
            hostId: senderHostId ?? threadRemoteHostId ?? matchedMemberHost?.hostId ?? "",
            displayName: "",
            state: "connected",
            ...(effectiveRemoteFilePreview ? { filePreview: true } : {}),
          },
        }
      : {}),
  };
  return {
    isRemoteContext,
    effectiveRoom,
    effectiveRemoteProxySessionId: isRemoteContext
      ? (threadId ?? remoteProxySessionId)
      : remoteProxySessionId,
  };
}

/** Resolve a local/remote file path for a Group Chat message into a lightbox gallery entry. */
export function resolveGroupGalleryFileEntry(options: {
  readonly room: GroupRoom;
  readonly rawPath: string;
  readonly effectiveCwd?: string | undefined;
  readonly member?: GroupMember | undefined;
  readonly threadId?: string | undefined;
  readonly senderHostId?: string | undefined;
  readonly isRemoteRoom: boolean;
  readonly remoteFilePreview: boolean;
  readonly remoteProxySessionId: string | undefined;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
  readonly baseUri: string | undefined;
}): LightboxGalleryEntry | undefined {
  const {
    room,
    rawPath,
    effectiveCwd,
    member,
    threadId,
    senderHostId,
    isRemoteRoom,
    remoteFilePreview,
    remoteProxySessionId,
    workspacesSnapshot,
    peersByHostId,
    baseUri,
  } = options;
  if (!isSafeGroupFilePath(rawPath) || !isLightboxRenderableImagePath(rawPath)) {
    return undefined;
  }
  const cwd = effectiveCwd || room.defaultCwd;
  const { isRemoteContext, effectiveRoom, effectiveRemoteProxySessionId } =
    resolveSenderRemoteContext({
      room,
      member,
      threadId,
      senderHostId,
      isRemoteRoom,
      remoteFilePreview,
      remoteProxySessionId,
      workspacesSnapshot,
      peersByHostId,
    });
  const useCustomRpc = hasCustomGroupRpcTransport();

  if (useCustomRpc && !isRemoteContext) {
    const resolvedPath = resolveWorkspacePath(cwd, rawPath);
    if (!isSafeGroupFilePath(resolvedPath)) return undefined;
    const rpcSource: GroupAttachmentImageSource = { roomId: room.roomId, path: resolvedPath };
    const name = fileNameOfPath(rawPath);
    const peeked = peekGroupAttachmentImage(rpcSource);
    return {
      key: `group-path:${normalizeGalleryFilePath(resolvedPath)}`,
      src: peeked ?? "",
      alt: name,
      fileName: name,
      filePath: resolvedPath,
      loadUrl: peeked !== undefined ? undefined : () => leaseGroupAttachmentImage(rpcSource),
      loadOriginal: () => leaseGroupAttachmentImage(rpcSource),
    };
  }

  const url = resolveGroupFileImageUrl({
    baseUri,
    room: effectiveRoom,
    senderThreadId: threadId,
    remoteProxySessionId: effectiveRemoteProxySessionId,
    cwd,
    rawPath,
  });
  if (url === undefined) return undefined;
  const name = fileNameOfPath(rawPath);
  return {
    key: `url:${normalizeLightboxImageUrl(url)}`,
    src: url,
    alt: name,
    fileName: name,
    filePath: rawPath,
  };
}

function collectGroupMarkdownImages(
  markdown: string,
  context: {
    readonly room: GroupRoom;
    readonly effectiveCwd: string;
    readonly member?: GroupMember | undefined;
    readonly threadId: string | undefined;
    readonly senderHostId?: string | undefined;
    readonly isRemoteRoom: boolean;
    readonly remoteFilePreview: boolean;
    readonly remoteProxySessionId: string | undefined;
    readonly useCustomRpc: boolean;
    readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
    readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
    readonly baseUri: string | undefined;
  },
  out: LightboxGalleryEntry[],
): void {
  if (!markdown) return;
  const {
    room,
    effectiveCwd,
    member,
    threadId,
    senderHostId,
    isRemoteRoom,
    remoteFilePreview,
    remoteProxySessionId,
    useCustomRpc,
    workspacesSnapshot,
    peersByHostId,
    baseUri,
  } = context;
  const { isRemoteContext, effectiveRoom, effectiveRemoteProxySessionId } =
    resolveSenderRemoteContext({
      room,
      member,
      threadId,
      senderHostId,
      isRemoteRoom,
      remoteFilePreview,
      remoteProxySessionId,
      workspacesSnapshot,
      peersByHostId,
    });
  const deferLocalRpc = useCustomRpc && !isRemoteContext;

  const resolveFile = (rawPath: string): string | undefined => {
    if (deferLocalRpc) {
      if (!isSafeGroupFilePath(rawPath) || !isLightboxRenderableImagePath(rawPath)) {
        return undefined;
      }
      return undefined;
    }
    return resolveGroupFileImageUrl({
      baseUri,
      room: effectiveRoom,
      senderThreadId: threadId,
      remoteProxySessionId: effectiveRemoteProxySessionId,
      cwd: effectiveCwd,
      rawPath,
    });
  };

  const extracted = extractMarkdownImages(markdown, {
    resolveFileImage: resolveFile,
    resolvePathImage: (destination) => {
      let decoded: string;
      try {
        decoded = decodeURIComponent(destination.split(/[?#]/u)[0] ?? "");
      } catch {
        return undefined;
      }
      return resolveFile(decoded);
    },
    includeFileLinks: true,
    allowDeferredFilePath: deferLocalRpc,
  });

  for (const item of extracted) {
    if (item.filePath !== undefined && deferLocalRpc) {
      const resolvedEntry = resolveGroupGalleryFileEntry({
        room,
        rawPath: item.filePath,
        effectiveCwd,
        member,
        threadId,
        senderHostId,
        isRemoteRoom,
        remoteFilePreview,
        remoteProxySessionId,
        workspacesSnapshot,
        peersByHostId,
        baseUri,
      });
      if (resolvedEntry !== undefined) {
        out.push({
          ...resolvedEntry,
          alt: item.alt || resolvedEntry.alt,
          fileName: item.fileName || resolvedEntry.fileName,
        });
      }
      continue;
    }
    if (item.src === "") continue;
    out.push({
      key: `url:${normalizeLightboxImageUrl(item.src)}`,
      src: item.src,
      alt: item.alt || lightboxImageNameOf(item.fileName || item.src),
      fileName: item.fileName,
      ...(item.filePath !== undefined ? { filePath: item.filePath } : {}),
    });
  }
}

/** Collect every image across all loaded messages and streaming replies in a Group Chat room. */
export function collectGroupLightboxEntries({
  room,
  messages,
  liveEntries,
  isRemoteRoom,
  remoteAttachments,
  remoteFilePreview,
  remoteProxySessionId,
  cwdOfThread,
  workspacesSnapshot,
  peersByHostId,
  baseUri,
}: CollectGroupGalleryOptions): LightboxGalleryEntry[] {
  const out: LightboxGalleryEntry[] = [];
  const useCustomRpc = hasCustomGroupRpcTransport();
  const memberById = new Map(room.members.map((m) => [m.memberId, m]));

  for (const msg of messages) {
    if (Array.isArray(msg.attachments)) {
      for (const att of msg.attachments) {
        if (att.kind !== "image") continue;
        const entry = entryForGroupAttachment(msg.roomId, att, {
          isRemoteRoom,
          remoteAttachments,
          remoteFilePreview,
          remoteProxySessionId,
          useCustomRpc,
          baseUri,
        });
        if (entry !== undefined) out.push(entry);
      }
    }
    if (msg.content) {
      const member = msg.senderMemberId ? memberById.get(msg.senderMemberId) : undefined;
      const senderThreadId = msg.senderThreadId ?? member?.threadId;
      const memberMatchesSenderThread =
        !msg.senderThreadId || member?.threadId === msg.senderThreadId;
      const effectiveCwd =
        (senderThreadId ? cwdOfThread?.(senderThreadId) : undefined) ??
        (memberMatchesSenderThread ? member?.cwd : undefined) ??
        room.defaultCwd;
      collectGroupMarkdownImages(
        msg.content,
        {
          room,
          effectiveCwd,
          member,
          threadId: senderThreadId,
          senderHostId: msg.senderHostId,
          isRemoteRoom,
          remoteFilePreview,
          remoteProxySessionId,
          useCustomRpc,
          workspacesSnapshot,
          peersByHostId,
          baseUri,
        },
        out,
      );
    }
  }

  if (liveEntries !== undefined) {
    for (const live of liveEntries) {
      const streamingText = live.activity.streamingText;
      if (!streamingText) continue;
      const threadId = live.member.threadId;
      const effectiveCwd = cwdOfThread?.(threadId) ?? live.member.cwd ?? room.defaultCwd;
      collectGroupMarkdownImages(
        streamingText,
        {
          room,
          effectiveCwd,
          member: live.member,
          threadId,
          isRemoteRoom,
          remoteFilePreview,
          remoteProxySessionId,
          useCustomRpc,
          workspacesSnapshot,
          peersByHostId,
          baseUri,
        },
        out,
      );
    }
  }

  return out;
}
