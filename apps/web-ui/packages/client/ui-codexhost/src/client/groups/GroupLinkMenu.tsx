/** Context menu for Markdown/file links and full-screen image lightbox in Group Chat timeline. */
import { useCallback, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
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
  ImageAnnotatorOverlay,
  LinkIconMedium,
  Menu,
  MenuItemButton,
  useModalLayer,
  usePortalContainer,
  type ImageAnnotatorLabels,
  type ImageLightboxAnnotateProps,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { resolveWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";
import { downloadViaBlobFetch } from "../relay-v2-download.ts";
import { hasCustomGroupRpcTransport } from "./api.ts";
import { useGroupAttachmentImage, type GroupAttachmentImageSource } from "./attachment-images.ts";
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
  readonly rpcSource?: GroupAttachmentImageSource | undefined;
  readonly name: string;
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
  const portalContainer = usePortalContainer();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const suppressBackdropCloseRef = useRef(false);
  const returnFocusTargetRef = useRef<HTMLElement | null>(null);
  returnFocusTargetRef.current = image?.returnFocusTarget ?? null;
  const open = image !== null;
  const rpcImage = useGroupAttachmentImage(image?.rpcSource ?? null);
  const resolvedUrl = rpcImage.url ?? image?.url;
  const annotatable = annotate !== undefined && resolvedUrl !== undefined;

  useModalLayer(dialogRef, open, onClose);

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

  return createPortal(
    <div
      ref={dialogRef}
      className={clsx(css.imageLightbox, annotatable && css.imageLightboxAnnotatable)}
      role="dialog"
      aria-modal="true"
      aria-label={image.name}
      data-image-annotator-native={annotatable ? "" : undefined}
      tabIndex={-1}
      onMouseDown={() => {
        const editingText =
          document.activeElement?.matches("[data-image-annotator-text-editor]") === true;
        suppressBackdropCloseRef.current = editingText;
        if (editingText) {
          (document.activeElement as HTMLElement).blur();
        }
      }}
      onClick={() => {
        if (suppressBackdropCloseRef.current) {
          suppressBackdropCloseRef.current = false;
          return;
        }
        onClose();
      }}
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
      {resolvedUrl !== undefined ? (
        <>
          <img
            ref={imageRef}
            src={resolvedUrl}
            alt={image.name}
            draggable={false}
            className={css.imageLightboxImg}
            onClick={(event) => event.stopPropagation()}
          />
          {annotate !== undefined && (
            <ImageAnnotatorOverlay
              imageRef={imageRef}
              dialogRef={dialogRef}
              src={resolvedUrl}
              fileName={annotate.fileName ?? image.name}
              labels={annotatorLabels}
              onInsert={annotate.onInsert}
              onReplace={annotate.onReplace}
              onClose={onClose}
            />
          )}
        </>
      ) : (
        <div className={css.msgFileCard} role="status" onClick={(event) => event.stopPropagation()}>
          <span>
            {rpcImage.status === "error"
              ? (failedLabel ?? image.name)
              : (loadingLabel ?? image.name)}
          </span>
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
