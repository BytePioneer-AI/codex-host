/** Context menu for Markdown/file links and full-screen image lightbox in Group Chat timeline. */
import { useCallback, useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  classifyLinkPath,
  IconCloseOutlineRegular,
  IconFolderOpenOutlineMedium,
  IconLinkOutlineMedium,
  IconRightUpOutlineMedium,
  LinkIconMedium,
  Menu,
  MenuItemButton,
  usePortalContainer,
} from "@deepseek-ai/dsh-client-ui-primitives";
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
  readonly url: string;
  readonly name: string;
}

export function GroupImageLightbox({
  image,
  closeLabel,
  onClose,
}: {
  readonly image: GroupPreviewImageState | null;
  readonly closeLabel: string;
  readonly onClose: () => void;
}): ReactNode {
  const portalContainer = usePortalContainer();

  useEffect(() => {
    if (!image) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [image, onClose]);

  if (image === null || typeof document === "undefined") return null;

  return createPortal(
    <div
      className={css.imageLightbox}
      role="dialog"
      aria-modal="true"
      aria-label={image.name}
      onClick={onClose}
    >
      <button
        type="button"
        className={css.imageLightboxClose}
        aria-label={closeLabel}
        onClick={onClose}
      >
        <IconCloseOutlineRegular size={16} />
      </button>
      <img
        src={image.url}
        alt={image.name}
        className={css.imageLightboxImg}
        onClick={(event) => event.stopPropagation()}
      />
    </div>,
    portalContainer,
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
  readonly onCopyText: (value: string, successText?: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const getLinkMenuAnchorRect = useCallback(() => linkMenu?.target.position ?? null, [linkMenu]);

  const fileTargetSafe =
    linkMenu?.target.kind === "file" && isSafeGroupFilePath(linkMenu.target.path);
  const menuImagePreviewUrl =
    linkMenu?.target.kind === "file" && isInlinePreviewableImagePath(linkMenu.target.path)
      ? resolveGroupFileImageUrl({
          baseUri: typeof document === "undefined" ? undefined : document.baseURI,
          room,
          senderThreadId: linkMenu.threadId,
          remoteProxySessionId,
          cwd: linkMenu.cwd,
          rawPath: linkMenu.target.path,
        })
      : undefined;
  const allowOpenFileInApp = canOpenFiles && onOpenFile !== undefined && fileTargetSafe;
  const allowLocalFileActions = !hideLocalFileActions && allowOpenFileInApp;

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
          {linkMenu.target.kind === "file" && menuImagePreviewUrl !== undefined && (
            <MenuItemButton
              icon={<LinkIconMedium kind="image" />}
              onSelect={() => {
                const targetPath = linkMenu.target.kind === "file" ? linkMenu.target.path : "";
                onClose();
                onPreviewImage({ url: menuImagePreviewUrl, name: fileNameOfPath(targetPath) });
              }}
            >
              {t("markdown.linkMenu.previewImage")}
            </MenuItemButton>
          )}
          {allowOpenFileInApp && linkMenu.target.kind === "file" && (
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
