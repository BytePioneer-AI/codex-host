/** Context menu for Markdown/file links and full-screen image lightbox in Group Chat timeline. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { GroupRoom } from "@codexhost/shared-contracts";
import { isRelayV2NoSw } from "@deepseek-ai/dsh-client-store";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  classifyLinkPath,
  focusWithoutRing,
  IconCloseOutlineRegular,
  IconDownloadOutlineMedium,
  IconFolderOpenOutlineMedium,
  IconLinkOutlineMedium,
  IconRightUpOutlineMedium,
  LinkIconMedium,
  Menu,
  MenuItemButton,
  useModalLayer,
  usePortalContainer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { downloadViaBlobFetch } from "../relay-v2-download.ts";
import { isGroupHostAttachmentTransfersEnabled } from "./api.ts";
import { readGroupAttachmentImageBlob } from "./group-attachment-transfer.ts";
import {
  fileNameOfPath,
  isInlinePreviewableImagePath,
  isSafeGroupFilePath,
  resolveGroupFileImageUrl,
  type GroupAttachmentLink,
  type GroupLinkMenuState,
  type GroupOpenFileHandler,
  type GroupOpenFileOptions,
} from "./GroupMessageMarkdown.tsx";
import css from "./GroupChatPage.module.css";

export interface GroupPreviewImageState {
  readonly url?: string | undefined;
  /** A thumbnail may hand its already-loaded bytes to the lightbox without a second read. */
  readonly blob?: Blob | undefined;
  readonly load?: ((signal?: AbortSignal) => Promise<Blob>) | undefined;
  readonly name: string;
  readonly returnFocusTarget?: HTMLElement | null;
}

export function GroupImageLightbox({
  image,
  closeLabel,
  loadingLabel,
  failedLabel,
  onClose,
}: {
  readonly image: GroupPreviewImageState | null;
  readonly closeLabel: string;
  readonly loadingLabel?: string | undefined;
  readonly failedLabel?: string | undefined;
  readonly onClose: () => void;
}): ReactNode {
  const portalContainer = usePortalContainer();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const returnFocusTargetRef = useRef<HTMLElement | null>(null);
  returnFocusTargetRef.current = image?.returnFocusTarget ?? null;
  const open = image !== null;
  const [loaded, setLoaded] = useState<{
    readonly source: GroupPreviewImageState;
    readonly src?: string;
    readonly failed: boolean;
  } | null>(null);

  useModalLayer(dialogRef, open, onClose);

  useEffect(() => {
    if (image === null || image.url !== undefined) {
      setLoaded(null);
      return;
    }
    if (image.blob !== undefined) {
      const objectUrl = URL.createObjectURL(image.blob);
      setLoaded({ source: image, src: objectUrl, failed: false });
      return () => URL.revokeObjectURL(objectUrl);
    }
    if (image.load === undefined) {
      setLoaded(null);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    let objectUrl: string | undefined;
    setLoaded(null);
    void image
      .load(controller.signal)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setLoaded({ source: image, src: objectUrl, failed: false });
      })
      .catch((error: unknown) => {
        if (cancelled || (error instanceof DOMException && error.name === "AbortError")) return;
        setLoaded({ source: image, failed: true });
      });
    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl);
    };
  }, [image]);

  useLayoutEffect(() => {
    if (!open) return;
    const explicitTarget = returnFocusTargetRef.current;
    const dialogElement = dialogRef.current;
    return () => {
      if (
        !(explicitTarget instanceof HTMLElement) ||
        !explicitTarget.isConnected ||
        explicitTarget.matches(":disabled")
      ) {
        return;
      }
      const doc = explicitTarget.ownerDocument;
      const active = doc.activeElement;
      if (
        active === null ||
        active === doc.body ||
        active === doc.documentElement ||
        (dialogElement !== null && dialogElement.contains(active))
      ) {
        focusWithoutRing(explicitTarget);
      }
    };
  }, [open]);

  if (image === null || typeof document === "undefined") return null;
  const loadedImage = loaded?.source === image ? loaded : null;
  const imageSrc = image.url ?? loadedImage?.src;
  const failed = loadedImage?.failed === true;

  return createPortal(
    <div
      ref={dialogRef}
      className={css.imageLightbox}
      role="dialog"
      aria-modal="true"
      aria-label={image.name}
      tabIndex={-1}
      onClick={onClose}
    >
      <button
        type="button"
        className={css.imageLightboxClose}
        aria-label={closeLabel}
        data-modal-autofocus=""
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
      >
        <IconCloseOutlineRegular size={16} />
      </button>
      {imageSrc !== undefined ? (
        <img
          src={imageSrc}
          alt={image.name}
          className={css.imageLightboxImg}
          onClick={(event) => event.stopPropagation()}
        />
      ) : (
        <div
          className={css.imageLightboxStatus}
          role="status"
          onClick={(event) => event.stopPropagation()}
        >
          {failed ? (failedLabel ?? image.name) : (loadingLabel ?? image.name)}
        </div>
      )}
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
  onDownloadAttachment,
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
  readonly onDownloadAttachment?: ((target: GroupAttachmentLink) => void) | undefined;
  readonly onOpenFileBypassLightbox: (path: string, options?: GroupOpenFileOptions) => void;
  readonly onOpenExternalLink: (href: string) => void;
  readonly onCopyText: (value: string, successText?: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const getLinkMenuAnchorRect = useCallback(() => linkMenu?.target.position ?? null, [linkMenu]);

  const fileTargetSafe =
    linkMenu?.target.kind === "file" && isSafeGroupFilePath(linkMenu.target.path);
  const attachmentLink = linkMenu?.attachment;
  const attachmentPreview =
    attachmentLink !== undefined &&
    attachmentLink.attachment.kind === "image" &&
    isGroupHostAttachmentTransfersEnabled()
      ? attachmentLink
      : undefined;
  const menuImagePreviewUrl =
    linkMenu?.previewImageUrl ??
    (linkMenu?.target.kind === "file" && isInlinePreviewableImagePath(linkMenu.target.path)
      ? resolveGroupFileImageUrl({
          baseUri: typeof document === "undefined" ? undefined : document.baseURI,
          room,
          senderThreadId: linkMenu.threadId,
          remoteProxySessionId,
          cwd: linkMenu.cwd,
          rawPath: linkMenu.target.path,
        })
      : undefined);
  const allowOpenFileInApp =
    canOpenFiles &&
    onOpenFile !== undefined &&
    fileTargetSafe &&
    (room.remote === undefined || (linkMenu.threadId ?? remoteProxySessionId) !== undefined);
  const allowLocalFileActions = !hideLocalFileActions && allowOpenFileInApp;

  const triggerDownload = (url: string, fileName?: string): void => {
    if (typeof document === "undefined") return;
    if (isRelayV2NoSw()) {
      void downloadViaBlobFetch(url, fileName).catch(() => undefined);
      return;
    }
    const anchor = document.createElement("a");
    anchor.href = url;
    if (fileName) anchor.download = fileName;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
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
            (menuImagePreviewUrl !== undefined || attachmentPreview !== undefined) && (
              <MenuItemButton
                icon={<LinkIconMedium kind="image" />}
                onSelect={() => {
                  const targetPath = linkMenu.target.kind === "file" ? linkMenu.target.path : "";
                  const returnFocusTarget = linkMenu.target.trigger;
                  onClose();
                  if (attachmentPreview !== undefined) {
                    const { roomId, messageId, seq, attachment } = attachmentPreview;
                    onPreviewImage({
                      name: attachment.name,
                      ...(linkMenu.previewImageBlob !== undefined
                        ? { blob: linkMenu.previewImageBlob }
                        : {
                            load: (signal?: AbortSignal) =>
                              readGroupAttachmentImageBlob(
                                {
                                  roomId,
                                  messageId,
                                  ...(seq === undefined ? {} : { seq }),
                                  attachmentId: attachment.attachmentId,
                                },
                                { signal },
                              ),
                          }),
                      ...(returnFocusTarget === undefined ? {} : { returnFocusTarget }),
                    });
                    return;
                  }
                  onPreviewImage({
                    url: menuImagePreviewUrl!,
                    name: fileNameOfPath(targetPath),
                    ...(returnFocusTarget === undefined ? {} : { returnFocusTarget }),
                  });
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
          {linkMenu.downloadUrl !== undefined ||
          (linkMenu.attachment !== undefined && onDownloadAttachment !== undefined) ? (
            <MenuItemButton
              icon={<IconDownloadOutlineMedium />}
              onSelect={() => {
                const { downloadUrl, downloadName, attachment } = linkMenu;
                onClose();
                if (attachment !== undefined && onDownloadAttachment !== undefined) {
                  onDownloadAttachment(attachment);
                } else if (downloadUrl !== undefined) {
                  triggerDownload(downloadUrl, downloadName);
                }
              }}
            >
              {t("markdown.linkMenu.download")}
            </MenuItemButton>
          ) : null}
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
