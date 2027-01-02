/** Markdown rendering, path validation, and image URL resolution for Group Chat messages. */
import { memo, useCallback, useMemo, type ReactNode } from "react";
import { REMOTE_PEER_FILE_PROXY_PATH } from "@codexhost/shared-contracts/remote-peers";
import type { GroupRoom } from "@codexhost/shared-contracts";
import {
  fileMediaUrl,
  resolveWorkspacePath,
  workspaceFileMediaUrl,
} from "@deepseek-ai/dsh-util-workspace-path";
import {
  THREAD_LINK_PATTERN,
  orderThreadLinkTargets,
  resolveThreadLinkTargets,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import { sessionUrlFor, type SessionCatalogLookup } from "../chat-links.ts";
import { composeArtifactLinkResolver } from "../artifacts/artifact-link-resolver.ts";
import {
  classifyLinkPath,
  MarkdownDelegateProvider,
  MarkdownText,
  normalizeGalleryFilePath,
  type ImageLightboxLabels,
  type MarkdownFileMentions,
  type MarkdownLabels,
  type MarkdownLinkMenuTarget,
  type MarkdownLinkResolver,
  type MarkdownPathImages,
  type MarkdownResponseAnnotations,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { remoteSessionHostIdOf } from "./derive.ts";

export interface GroupMarkdownImageLabels extends ImageLightboxLabels {
  readonly open: string;
  readonly loading: string;
  readonly failed: string;
  readonly retry?: string;
}
import { isGroupAttachmentsEnabled, hasCustomGroupRpcTransport } from "./api.ts";
import {
  loadGroupAttachmentOriginalImage,
  useGroupMarkdownRpcImages,
  type GroupAttachmentImageSource,
} from "./attachment-images.ts";

export interface GroupOpenFileOptions {
  readonly line?: number | undefined;
  readonly external?: boolean | undefined;
  readonly reveal?: boolean | undefined;
  readonly threadId?: string | undefined;
  readonly cwd?: string | undefined;
}

export type GroupOpenFileHandler = (
  path: string,
  options?: GroupOpenFileOptions,
) => Promise<void> | void;

export interface GroupLinkMenuState {
  readonly target: MarkdownLinkMenuTarget;
  readonly threadId: string | undefined;
  readonly cwd: string | undefined;
  readonly previewImageUrl?: string | undefined;
  readonly previewImageSource?: GroupAttachmentImageSource | undefined;
  readonly downloadUrl?: string | undefined;
  readonly downloadName?: string | undefined;
}

const INLINE_PREVIEW_IMAGE_EXT = /\.(?:png|jpe?g|webp|gif)$/iu;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const UNC_OR_DEVICE_PATH_PATTERN = /^[\\/]{2}/u;

/** Reject empty paths, control characters, and Windows UNC/device paths (`\\server\share`, `//server/share`). */
export function isSafeGroupFilePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed === "") return false;
  if (CONTROL_CHAR_PATTERN.test(rawPath)) return false;
  if (UNC_OR_DEVICE_PATH_PATTERN.test(trimmed)) return false;
  return true;
}

export function fileNameOfPath(rawPath: string): string {
  const trimmed = rawPath.replace(/[/\\]+$/u, "");
  return trimmed.split(/[/\\]/u).pop() || rawPath;
}

export function isInlinePreviewableImagePath(rawPath: string): boolean {
  return (
    isSafeGroupFilePath(rawPath) &&
    classifyLinkPath(rawPath) === "image" &&
    INLINE_PREVIEW_IMAGE_EXT.test(rawPath)
  );
}

export function remotePeerFileMediaUrl(
  base: string,
  sessionId: string,
  rawPath: string,
): string | undefined {
  if (!/^https?:/u.test(base) || !isSafeGroupFilePath(rawPath)) {
    return undefined;
  }
  return new URL(
    `${REMOTE_PEER_FILE_PROXY_PATH}?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(rawPath)}`,
    base,
  ).href;
}

/** Resolve a local or remote-peer image path to a previewable URL for Group Chat messages. */
export function resolveGroupFileImageUrl(options: {
  readonly baseUri: string | undefined;
  readonly room: Pick<GroupRoom, "defaultCwd" | "remote">;
  readonly remoteProxySessionId?: string | undefined;
  readonly senderThreadId?: string | undefined;
  readonly cwd: string | undefined;
  readonly rawPath: string;
  readonly allowLocalFileMedia?: boolean | undefined;
}): string | undefined {
  const { baseUri, room, remoteProxySessionId, senderThreadId, cwd, rawPath, allowLocalFileMedia } =
    options;
  if (!baseUri || !isSafeGroupFilePath(rawPath)) return undefined;
  if (room.remote !== undefined) {
    const proxySessionId = senderThreadId ?? remoteProxySessionId;
    if (room.remote.filePreview !== true || proxySessionId === undefined) {
      return undefined;
    }
    return remotePeerFileMediaUrl(baseUri, proxySessionId, rawPath);
  }
  if (allowLocalFileMedia === false) {
    return undefined;
  }
  if (allowLocalFileMedia === undefined) {
    if (!isGroupAttachmentsEnabled() || hasCustomGroupRpcTransport()) {
      return undefined;
    }
  }
  const effectiveCwd = cwd || room.defaultCwd;
  const resolved = resolveWorkspacePath(effectiveCwd, rawPath);
  if (!isSafeGroupFilePath(resolved)) return undefined;
  return fileMediaUrl(baseUri, resolved);
}

export const AgentMessageMarkdown = memo(function AgentMessageMarkdown({
  content,
  streaming = false,
  localImagePreviews = false,
  roomId,
  defaultCwd,
  isRemoteRoom,
  remoteFilePreview,
  remoteProxySessionId,
  threadId,
  cwd,
  canOpenFiles,
  hideLocalFileActions,
  mdLabels,
  imageLabels,
  onInsertAnnotatedImage,
  responseAnnotations,
  expandCodeLabel,
  collapseCodeLabel,
  onOpenExternalLink,
  onOpenFileLink,
  onOpenContextMenu,
  onJumpThread,
  sessionCatalog,
}: {
  readonly content: string;
  readonly streaming?: boolean | undefined;
  readonly localImagePreviews?: boolean | undefined;
  readonly roomId?: string | undefined;
  readonly defaultCwd: string;
  readonly isRemoteRoom: boolean;
  readonly remoteFilePreview: boolean;
  readonly remoteProxySessionId: string | undefined;
  readonly threadId: string | undefined;
  readonly cwd: string | undefined;
  readonly canOpenFiles: boolean;
  readonly hideLocalFileActions: boolean;
  readonly mdLabels: MarkdownLabels;
  readonly imageLabels: GroupMarkdownImageLabels;
  readonly onInsertAnnotatedImage?: ((file: File) => boolean | void) | undefined;
  readonly responseAnnotations?: MarkdownResponseAnnotations | undefined;
  readonly expandCodeLabel: (count: number) => string;
  readonly collapseCodeLabel: string;
  readonly onOpenExternalLink: (href: string) => void;
  readonly onOpenFileLink: (
    path: string,
    options: {
      readonly line?: number | undefined;
      readonly external?: boolean | undefined;
      readonly threadId: string | undefined;
      readonly cwd: string | undefined;
    },
  ) => void;
  readonly onOpenContextMenu: (state: GroupLinkMenuState) => void;
  readonly onJumpThread?: ((threadId: string, fallbackThreadId?: string) => void) | undefined;
  readonly sessionCatalog?: SessionCatalogLookup | undefined;
}): ReactNode {
  const useRpcLocalImages = hasCustomGroupRpcTransport() && !isRemoteRoom && roomId !== undefined;
  const resolveRpcLocalImage = useGroupMarkdownRpcImages(roomId, useRpcLocalImages);
  const fileImages = useMemo(
    () => ({
      scopeKey: roomId,
      resolve: (rawPath: string) => {
        if (useRpcLocalImages) {
          if (!isInlinePreviewableImagePath(rawPath)) return undefined;
          const resolved = resolveWorkspacePath(cwd || defaultCwd, rawPath);
          if (!isSafeGroupFilePath(resolved)) return undefined;
          return resolveRpcLocalImage(resolved);
        }
        return resolveGroupFileImageUrl({
          baseUri: typeof document === "undefined" ? undefined : document.baseURI,
          room: {
            defaultCwd,
            ...(isRemoteRoom
              ? {
                  remote: {
                    hostId: "",
                    displayName: "",
                    state: "connected",
                    ...(remoteFilePreview ? { filePreview: true } : {}),
                  },
                }
              : {}),
          },
          senderThreadId: threadId,
          remoteProxySessionId,
          cwd,
          rawPath,
        });
      },
      resolveGalleryTarget: (rawPath: string) => {
        if (!useRpcLocalImages || roomId === undefined) return undefined;
        if (!isInlinePreviewableImagePath(rawPath)) return undefined;
        const resolved = resolveWorkspacePath(cwd || defaultCwd, rawPath);
        if (!isSafeGroupFilePath(resolved)) return undefined;
        const rpcSource: GroupAttachmentImageSource = { roomId, path: resolved };
        return {
          key: `group-path:${normalizeGalleryFilePath(resolved)}`,
          filePath: resolved,
          loadOriginal: () => loadGroupAttachmentOriginalImage(rpcSource),
        };
      },
      labels: imageLabels,
      onInsertAnnotatedImage: onInsertAnnotatedImage ?? null,
    }),
    [
      roomId,
      useRpcLocalImages,
      resolveRpcLocalImage,
      defaultCwd,
      isRemoteRoom,
      remoteFilePreview,
      threadId,
      remoteProxySessionId,
      cwd,
      imageLabels,
      onInsertAnnotatedImage,
    ],
  );
  const pathImages = useMemo<MarkdownPathImages>(
    () => ({
      resolve: (value: string) => {
        let decoded: string;
        try {
          decoded = decodeURIComponent(value.split(/[?#]/u)[0] ?? "");
        } catch {
          return undefined;
        }
        return fileImages.resolve(decoded);
      },
    }),
    [fileImages],
  );
  const fileVideos = useMemo(
    () => ({
      resolve: (rawPath: string) => {
        if (
          typeof document === "undefined" ||
          isRemoteRoom ||
          !threadId ||
          !isGroupAttachmentsEnabled() ||
          hasCustomGroupRpcTransport() ||
          !isSafeGroupFilePath(rawPath)
        ) {
          return undefined;
        }
        const path = resolveWorkspacePath(cwd || defaultCwd, rawPath);
        return workspaceFileMediaUrl(document.baseURI, threadId, path);
      },
    }),
    [cwd, defaultCwd, isRemoteRoom, threadId],
  );
  const openFile = useCallback(
    (path: string, options?: { line?: number; external?: boolean }) => {
      if (!canOpenFiles || !isSafeGroupFilePath(path)) return;
      const external = hideLocalFileActions ? undefined : options?.external;
      onOpenFileLink(path, {
        ...(options?.line === undefined ? {} : { line: options.line }),
        ...(external === undefined ? {} : { external }),
        threadId,
        cwd,
      });
    },
    [canOpenFiles, hideLocalFileActions, onOpenFileLink, threadId, cwd],
  );
  const fileCitations = useMemo<MarkdownFileMentions | undefined>(
    () =>
      canOpenFiles
        ? {
            resolve: (path: string) => {
              if (!isSafeGroupFilePath(path)) return undefined;
              return {
                open: () => {
                  openFile(path);
                },
                label: path,
                title: path,
              };
            },
          }
        : undefined,
    [canOpenFiles, openFile],
  );
  const handleContextMenu = useCallback(
    (target: MarkdownLinkMenuTarget) => {
      onOpenContextMenu({ target, threadId, cwd });
    },
    [onOpenContextMenu, threadId, cwd],
  );
  const senderHostId = useMemo(
    () =>
      (threadId !== undefined ? remoteSessionHostIdOf(threadId) : undefined) ??
      (remoteProxySessionId !== undefined
        ? remoteSessionHostIdOf(remoteProxySessionId)
        : undefined) ??
      "local",
    [threadId, remoteProxySessionId],
  );
  const resolveThreadLink = useMemo<MarkdownLinkResolver>(() => {
    const baseResolver: MarkdownLinkResolver | undefined =
      onJumpThread === undefined
        ? undefined
        : Object.assign(
            (href: string) => {
              const rawTargets = resolveThreadLinkTargets(href, senderHostId);
              if (rawTargets === undefined) return undefined;
              const targets =
                sessionCatalog === undefined
                  ? rawTargets
                  : orderThreadLinkTargets(rawTargets, sessionCatalog.isKnown);
              const targetSessionId = targets.sessionId;
              return {
                href: sessionUrlFor(targetSessionId),
                open: () => {
                  onJumpThread(targetSessionId, targets.fallbackSessionId);
                },
              };
            },
            {
              autoLinkPattern: THREAD_LINK_PATTERN,
              ...(sessionCatalog === undefined ? {} : { subscribe: sessionCatalog.subscribe }),
            },
          );
    return composeArtifactLinkResolver(baseResolver, { hostId: senderHostId });
  }, [onJumpThread, senderHostId, sessionCatalog]);

  return (
    <MarkdownDelegateProvider
      collapsibleCodeBlocks
      expandCodeLabel={expandCodeLabel}
      collapseCodeLabel={collapseCodeLabel}
      fileImages={fileImages}
      fileVideos={fileVideos}
      openFile={canOpenFiles ? openFile : undefined}
      openExternalLink={onOpenExternalLink}
      resolveLink={resolveThreadLink}
      onLinkContextMenu={handleContextMenu}
    >
      <MarkdownText
        text={content}
        streaming={streaming}
        breaks
        localImagePreviews={localImagePreviews && !streaming}
        labels={mdLabels}
        pathImages={pathImages}
        fileCitations={fileCitations}
        responseAnnotations={responseAnnotations}
      />
    </MarkdownDelegateProvider>
  );
});
