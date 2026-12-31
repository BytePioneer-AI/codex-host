/** Context menu for Markdown/file links and full-screen image lightbox in Group Chat timeline. */
import { useCallback, type ReactNode } from "react";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  classifyLinkPath,
  IconBrowseOutlineMedium,
  IconDownloadOutlineMedium,
  IconFolderOpenOutlineMedium,
  IconLinkOutlineMedium,
  IconRightUpOutlineMedium,
  ImageLightbox,
  LinkIconMedium,
  Menu,
  MenuItemButton,
  type ImageAnnotatorLabels,
  type ImageLightboxAnnotateProps,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { resolveWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";
import { startUnifiedUrlDownload } from "../download-dispatch.ts";
import { hasCustomGroupRpcTransport } from "./api.ts";
import {
  useGroupAttachmentOriginalImage,
  type GroupAttachmentImageSource,
} from "./attachment-images.ts";
import {
  fileNameOfPath,
  isInlinePreviewableImagePath,
  isSafeGroupFilePath,
  resolveGroupFileImageUrl,
  type GroupLinkMenuState,
  type GroupOpenFileHandler,
  type GroupOpenFileOptions,
} from "./GroupMessageMarkdown.tsx";
import css from "./GroupChatPage.module.css";

export interface GroupPreviewImageState {
  readonly url?: string | undefined;
  readonly thumbnailSrc?: string | undefined;
  readonly rpcSource?: GroupAttachmentImageSource | undefined;
  readonly name: string;
  readonly galleryKey?: string | undefined;
  readonly filePath?: string | undefined;
  readonly returnFocusTarget?: HTMLElement | null;
}

export function GroupImageLightbox({
  image,
  closeLabel,
  loadingLabel,
  failedLabel,
  onClose,
  annotate,
  annotatorLabels,
}: {
  readonly image: GroupPreviewImageState | null;
  readonly closeLabel: string;
  readonly loadingLabel?: string | undefined;
  readonly failedLabel?: string | undefined;
  readonly onClose: () => void;
  readonly annotate?: ImageLightboxAnnotateProps | undefined;
  readonly annotatorLabels?: Partial<ImageAnnotatorLabels> | undefined;
}): ReactNode {
  const rpcImage = useGroupAttachmentOriginalImage(image?.rpcSource ?? null);
  const resolvedUrl = rpcImage.url ?? image?.url;

  if (typeof document === "undefined") return null;

  return (
    <ImageLightbox
      open={image !== null}
      src={resolvedUrl ?? ""}
      thumbnailSrc={image?.thumbnailSrc}
      alt={image?.name ?? ""}
      labels={{
        dialog: image?.name ?? closeLabel,
        close: closeLabel,
        annotator: annotatorLabels,
      }}
      annotate={resolvedUrl !== undefined ? annotate : undefined}
      fallback={
        image !== null && resolvedUrl === undefined ? (
          <div className={css.msgFileCard} role="status">
            <span>
              {rpcImage.status === "error"
                ? (failedLabel ?? image.name)
                : (loadingLabel ?? image.name)}
            </span>
          </div>
        ) : undefined
      }
      returnFocusTarget={image?.returnFocusTarget}
      onClose={onClose}
    />
  );
}

export function GroupLinkMenu({
  linkMenu,
  room,
  remoteProxySessionId,
  canOpenFiles,
  hideLocalFileActions,
  onOpenFile,
  onClose,
  onPreviewImage,
  onOpenFileBypassLightbox,
  onOpenExternalLink,
  onOpenLinkInSidebar,
  onCopyText,
  t,
}: {
  readonly linkMenu: GroupLinkMenuState | null;
  readonly room: GroupRoom;
  readonly remoteProxySessionId: string | undefined;
  readonly canOpenFiles: boolean;
  readonly hideLocalFileActions: boolean;
  readonly onOpenFile: GroupOpenFileHandler | undefined;
  readonly onClose: () => void;
  readonly onPreviewImage: (image: GroupPreviewImageState) => void;
  readonly onOpenFileBypassLightbox: (path: string, options?: GroupOpenFileOptions) => void;
  readonly onOpenExternalLink: (href: string) => void;
  readonly onOpenLinkInSidebar?: ((href: string) => void) | undefined;
  readonly onCopyText: (value: string, successText?: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const getLinkMenuAnchorRect = useCallback(() => linkMenu?.target.position ?? null, [linkMenu]);

  const fileTargetSafe =
    linkMenu?.target.kind === "file" && isSafeGroupFilePath(linkMenu.target.path);
  const useCustomRpc = hasCustomGroupRpcTransport();
  const menuImageRpcSource: GroupAttachmentImageSource | undefined =
    linkMenu?.previewImageSource ??
    (useCustomRpc &&
    room.remote === undefined &&
    linkMenu?.target.kind === "file" &&
    isInlinePreviewableImagePath(linkMenu.target.path)
      ? (() => {
          const resolved = resolveWorkspacePath(
            linkMenu.cwd || room.defaultCwd,
            linkMenu.target.path,
          );
          return isSafeGroupFilePath(resolved)
            ? { roomId: room.roomId, path: resolved }
            : undefined;
        })()
      : undefined);
  const menuImagePreviewUrl =
    menuImageRpcSource !== undefined
      ? undefined
      : (linkMenu?.previewImageUrl ??
        (linkMenu?.target.kind === "file" && isInlinePreviewableImagePath(linkMenu.target.path)
          ? resolveGroupFileImageUrl({
              baseUri: typeof document === "undefined" ? undefined : document.baseURI,
              room,
              senderThreadId: linkMenu.threadId,
              remoteProxySessionId,
              cwd: linkMenu.cwd,
              rawPath: linkMenu.target.path,
            })
          : undefined));
  const allowOpenFileInApp =
    canOpenFiles &&
    onOpenFile !== undefined &&
    fileTargetSafe &&
    (!useCustomRpc || room.remote === undefined) &&
    (room.remote === undefined || (linkMenu.threadId ?? remoteProxySessionId) !== undefined);
  const showOpenInCodexhost = allowOpenFileInApp && !useCustomRpc;
  const allowLocalFileActions = !hideLocalFileActions && allowOpenFileInApp;

  const triggerDownload = (url: string, fileName?: string): void => {
    void startUnifiedUrlDownload({
      url,
      ...(fileName !== undefined ? { fileName } : {}),
      isRemote: room.remote !== undefined,
    }).catch(() => undefined);
  };

  return (
    <Menu
      anchor={null}
      open={linkMenu !== null}
      portal
      compact
      autoFocus
      listClassName={css.linkMenu}
      getAnchorRect={getLinkMenuAnchorRect}
      focusReturnTarget={linkMenu?.target.trigger}
      onClose={onClose}
    >
      {linkMenu !== null && (
        <>
          {linkMenu.target.kind === "file" &&
            (menuImagePreviewUrl !== undefined || menuImageRpcSource !== undefined) && (
              <MenuItemButton
                icon={<LinkIconMedium kind="image" />}
                onSelect={() => {
                  const targetPath = linkMenu.target.kind === "file" ? linkMenu.target.path : "";
                  const returnFocusTarget = linkMenu.target.trigger;
                  onClose();
                  onPreviewImage({
                    ...(menuImageRpcSource === undefined && menuImagePreviewUrl !== undefined
                      ? { url: menuImagePreviewUrl }
                      : {}),
                    ...(menuImageRpcSource !== undefined ? { rpcSource: menuImageRpcSource } : {}),
                    name: fileNameOfPath(targetPath),
                    ...(targetPath ? { filePath: targetPath } : {}),
                    ...(returnFocusTarget === undefined ? {} : { returnFocusTarget }),
                  });
                }}
              >
                {t("markdown.linkMenu.previewImage")}
              </MenuItemButton>
            )}
          {showOpenInCodexhost && linkMenu.target.kind === "file" && (
            <MenuItemButton
              icon={<LinkIconMedium kind={classifyLinkPath(linkMenu.target.path)} />}
              onSelect={() => {
                const { target, threadId, cwd } = linkMenu;
                onClose();
                if (target.kind === "file") {
                  onOpenFileBypassLightbox(target.path, {
                    ...(target.line === undefined ? {} : { line: target.line }),
                    threadId,
                    cwd,
                  });
                }
              }}
            >
              {t("markdown.linkMenu.openInCodexhost")}
            </MenuItemButton>
          )}
          {linkMenu.downloadUrl !== undefined && (
            <MenuItemButton
              icon={<IconDownloadOutlineMedium />}
              onSelect={() => {
                const { downloadUrl, downloadName } = linkMenu;
                onClose();
                if (downloadUrl !== undefined) {
                  triggerDownload(downloadUrl, downloadName);
                }
              }}
            >
              {t("markdown.linkMenu.download")}
            </MenuItemButton>
          )}
          {linkMenu.target.kind === "web" && onOpenLinkInSidebar !== undefined && (
            <MenuItemButton
              icon={<IconBrowseOutlineMedium />}
              onSelect={() => {
                const target = linkMenu.target;
                onClose();
                if (target.kind === "web") onOpenLinkInSidebar(target.href);
              }}
            >
              {t("markdown.linkMenu.openInCodexhost")}
            </MenuItemButton>
          )}
          <MenuItemButton
            icon={<IconLinkOutlineMedium />}
            onSelect={() => {
              const { target } = linkMenu;
              onClose();
              onCopyText(
                target.kind === "file" ? target.path : target.href,
                t("markdown.linkMenu.copied"),
              );
            }}
          >
            {t(
              linkMenu.target.kind === "file"
                ? "markdown.linkMenu.copyPath"
                : "markdown.linkMenu.copyLink",
            )}
          </MenuItemButton>
          {(linkMenu.target.kind === "web" || allowLocalFileActions) && (
            <MenuItemButton
              icon={<IconRightUpOutlineMedium />}
              onSelect={() => {
                const { target, threadId, cwd } = linkMenu;
                onClose();
                if (target.kind === "web") {
                  onOpenExternalLink(target.href);
                } else {
                  onOpenFileBypassLightbox(target.path, {
                    external: true,
                    ...(target.line === undefined ? {} : { line: target.line }),
                    threadId,
                    cwd,
                  });
                }
              }}
            >
              {t(
                linkMenu.target.kind === "web"
                  ? "markdown.linkMenu.openBrowser"
                  : "markdown.linkMenu.openFile",
              )}
            </MenuItemButton>
          )}
          {linkMenu.target.kind === "file" && allowLocalFileActions && (
            <MenuItemButton
              icon={<IconFolderOpenOutlineMedium />}
              onSelect={() => {
                const { target, threadId, cwd } = linkMenu;
                onClose();
                if (target.kind === "file") {
                  onOpenFileBypassLightbox(target.path, {
                    reveal: true,
                    threadId,
                    cwd,
                  });
                }
              }}
            >
              {t("markdown.linkMenu.openFolder")}
            </MenuItemButton>
          )}
        </>
      )}
    </Menu>
  );
}
