/** Markdown rendering, path validation, and image URL resolution for Group Chat messages. */
import { memo, useCallback, useMemo, type ReactNode } from "react";
import { REMOTE_PEER_FILE_PROXY_PATH, type GroupRoom } from "@codexhost/shared-contracts";
import {
  fileMediaUrl,
  isAbsoluteWorkspacePath,
  resolveWorkspacePath,
} from "@deepseek-ai/dsh-util-workspace-path";
import {
  classifyLinkPath,
  MarkdownDelegateProvider,
  MarkdownText,
  type MarkdownFileMentions,
  type MarkdownLabels,
  type MarkdownLinkMenuTarget,
  type MarkdownPathImages,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { isGroupAttachmentsEnabled } from "./api.ts";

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
  readonly threadCwd?: string | undefined;
  readonly cwd: string | undefined;
}

const INLINE_PREVIEW_IMAGE_EXT = /\.(?:png|jpe?g|webp|gif)$/iu;
const INLINE_PREVIEW_VIDEO_EXT = /\.(?:mp4|m4v|mov|webm|ogv)$/iu;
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

export function isInlinePreviewableVideoPath(rawPath: string): boolean {
  return isSafeGroupFilePath(rawPath) && INLINE_PREVIEW_VIDEO_EXT.test(rawPath);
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
  if (!(allowLocalFileMedia ?? isGroupAttachmentsEnabled())) {
    return undefined;
  }
  const effectiveCwd = cwd || room.defaultCwd;
  const resolved = resolveWorkspacePath(effectiveCwd, rawPath);
  if (!isSafeGroupFilePath(resolved)) return undefined;
  return fileMediaUrl(baseUri, resolved);
}

/** Resolve a local workspace video path to an authenticated seekable media URL for Group Chat lightbox playback. */
export function resolveGroupFileVideoUrl(options: {
  readonly baseUri: string | undefined;
  readonly room: Pick<GroupRoom, "defaultCwd" | "remote">;
  readonly senderThreadId?: string | undefined;
  readonly defaultMemberThreadId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly rawPath: string;
  readonly allowLocalFileMedia?: boolean | undefined;
}): string | undefined {
  const {
    baseUri,
    room,
    senderThreadId,
    defaultMemberThreadId,
    cwd,
    rawPath,
    allowLocalFileMedia,
  } = options;
  if (!baseUri || !/^https?:/u.test(baseUri) || !isInlinePreviewableVideoPath(rawPath)) {
    return undefined;
  }
  // Remote peer rooms do not yet proxy seekable workspace video streams.
  if (room.remote !== undefined) {
    return undefined;
  }
  if (!(allowLocalFileMedia ?? isGroupAttachmentsEnabled())) {
    return undefined;
  }
  const sessionId = senderThreadId ?? defaultMemberThreadId;
  if (!sessionId) {
    return undefined;
  }
  let targetPath = rawPath;
  if (!isAbsoluteWorkspacePath(rawPath)) {
    // Keep relative paths relative when backed by the sender's own thread without a cached cwd,
    // so the server resolves against that member's real workspace (including isolated worktrees).
    // When falling back to defaultMemberThreadId (e.g. user attachments), anchor to cwd / defaultCwd.
    const anchorCwd = cwd || (senderThreadId === undefined ? room.defaultCwd : undefined);
    if (anchorCwd) {
      targetPath = resolveWorkspacePath(anchorCwd, rawPath);
    }
  }
  if (!isSafeGroupFilePath(targetPath)) {
    return undefined;
  }
  const query = new URLSearchParams({
    sessionId,
    path: targetPath,
  });
  return new URL(`api/workspace-file/media?${query.toString()}`, baseUri).href;
}

export const AgentMessageMarkdown = memo(function AgentMessageMarkdown({
  content,
  room,
  remoteProxySessionId,
  threadId,
  threadCwd,
  cwd,
  canOpenFiles,
  hideLocalFileActions,
  mdLabels,
  imageLabels,
  expandCodeLabel,
  collapseCodeLabel,
  onOpenExternalLink,
  onOpenFileLink,
  onOpenContextMenu,
}: {
  readonly content: string;
  readonly room: GroupRoom;
  readonly remoteProxySessionId: string | undefined;
  readonly threadId: string | undefined;
  readonly threadCwd?: string | undefined;
  readonly cwd: string | undefined;
  readonly canOpenFiles: boolean;
  readonly hideLocalFileActions: boolean;
  readonly mdLabels: MarkdownLabels;
  readonly imageLabels: {
    readonly open: string;
    readonly loading: string;
    readonly failed: string;
    readonly dialog: string;
    readonly close: string;
  };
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
}): ReactNode {
  const fileImages = useMemo(
    () => ({
      resolve: (rawPath: string) =>
        resolveGroupFileImageUrl({
          baseUri: typeof document === "undefined" ? undefined : document.baseURI,
          room,
          senderThreadId: threadId,
          remoteProxySessionId,
          cwd,
          rawPath,
        }),
      labels: imageLabels,
    }),
    [room, threadId, remoteProxySessionId, cwd, imageLabels],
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
      onOpenContextMenu({ target, threadId, threadCwd, cwd });
    },
    [onOpenContextMenu, threadId, threadCwd, cwd],
  );

  return (
    <MarkdownDelegateProvider
      collapsibleCodeBlocks
      expandCodeLabel={expandCodeLabel}
      collapseCodeLabel={collapseCodeLabel}
      fileImages={fileImages}
      openFile={canOpenFiles ? openFile : undefined}
      openExternalLink={onOpenExternalLink}
      onLinkContextMenu={handleContextMenu}
    >
      <MarkdownText
        text={content}
        breaks
        labels={mdLabels}
        pathImages={pathImages}
        fileCitations={fileCitations}
      />
    </MarkdownDelegateProvider>
  );
});
