/** Context menu for Markdown/file links and full-screen media lightbox in Group Chat timeline. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  classifyLinkPath,
  focusWithoutRing,
  IconCloseOutlineRegular,
  IconFolderOpenOutlineMedium,
  IconLinkOutlineMedium,
  IconPlayOutlineMedium,
  IconRightUpOutlineMedium,
  LinkIconMedium,
  Menu,
  MenuItemButton,
  useModalLayer,
  usePortalContainer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  fileNameOfPath,
  isInlinePreviewableImagePath,
  isInlinePreviewableVideoPath,
  isSafeGroupFilePath,
  resolveGroupFileImageUrl,
  resolveGroupFileVideoUrl,
  type GroupLinkMenuState,
  type GroupOpenFileHandler,
  type GroupOpenFileOptions,
} from "./GroupMessageMarkdown.tsx";
import css from "./GroupChatPage.module.css";

export interface GroupPreviewImageState {
  readonly kind?: "image" | undefined;
  readonly url: string;
  readonly name: string;
  readonly returnFocusTarget?: HTMLElement | null;
}

export interface GroupPreviewVideoState {
  readonly kind: "video";
  readonly url: string;
  readonly name: string;
  readonly returnFocusTarget?: HTMLElement | null;
}

export type GroupPreviewMediaState = GroupPreviewImageState | GroupPreviewVideoState;

export interface GroupMediaLightboxLabels {
  readonly close: string;
  readonly videoLoading: string;
  readonly videoFailed: string;
  readonly videoRetry: string;
  readonly videoPreview: (name: string) => string;
}

function deepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function containsFocusedElement(container: HTMLElement | null): boolean {
  if (container === null) return false;
  const active = deepActiveElement(container.ownerDocument);
  return active !== null && container.contains(active);
}

function LightboxVideoPlayer({
  url,
  name,
  labels,
}: {
  readonly url: string;
  readonly name: string;
  readonly labels: GroupMediaLightboxLabels;
}): ReactNode {
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [retryNonce, setRetryNonce] = useState(0);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const errorRef = useRef<HTMLDivElement | null>(null);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingFocusRef = useRef<"retry" | "video" | null>(null);

  useEffect(() => {
    const element = videoRef.current;
    return () => {
      if (!element) return;
      if (typeof element.pause === "function") element.pause();
      element.removeAttribute("src");
      if (typeof element.load === "function") element.load();
    };
  }, [url, retryNonce]);

  useLayoutEffect(() => {
    const target = pendingFocusRef.current;
    if (target === null) return;
    pendingFocusRef.current = null;
    if (target === "retry" && status === "failed") {
      retryButtonRef.current?.focus({ preventScroll: true });
    } else if (target === "video" && status !== "failed") {
      videoRef.current?.focus({ preventScroll: true });
    }
  }, [status, retryNonce]);

  const handleVideoError = (): void => {
    pendingFocusRef.current = containsFocusedElement(stageRef.current) ? "retry" : null;
    setStatus("failed");
  };

  const handleRetry = (): void => {
    pendingFocusRef.current = containsFocusedElement(errorRef.current) ? "video" : null;
    setStatus("loading");
    setRetryNonce((prev) => prev + 1);
  };

  if (status === "failed") {
    return (
      <div
        ref={errorRef}
        className={css.mediaLightboxError}
        role="alert"
        data-group-video-lightbox-error=""
        onClick={(event) => event.stopPropagation()}
      >
        <p className={css.mediaLightboxErrorText}>{labels.videoFailed}</p>
        <button
          ref={retryButtonRef}
          type="button"
          className={css.mediaLightboxRetryBtn}
          onClick={handleRetry}
        >
          {labels.videoRetry}
        </button>
      </div>
    );
  }

  return (
    <div
      ref={stageRef}
      className={css.mediaLightboxStage}
      data-group-video-lightbox=""
      onClick={(event) => event.stopPropagation()}
    >
      {status === "loading" && (
        <p className={css.mediaLightboxStatus} role="status">
          {labels.videoLoading}
        </p>
      )}
      <video
        key={retryNonce}
        ref={videoRef}
        src={url}
        controls
        autoPlay
        playsInline
        preload="metadata"
        tabIndex={0}
        aria-label={labels.videoPreview(name)}
        className={css.mediaLightboxVideo}
        data-group-video-lightbox-player=""
        onClick={(event) => event.stopPropagation()}
        onLoadedMetadata={() => setStatus("ready")}
        onCanPlay={() => setStatus("ready")}
        onError={handleVideoError}
      />
      <div className={css.mediaLightboxCaption} title={name}>
        {name}
      </div>
    </div>
  );
}

export function GroupMediaLightbox({
  media,
  labels,
  onClose,
}: {
  readonly media: GroupPreviewMediaState | null;
  readonly labels: GroupMediaLightboxLabels;
  readonly onClose: () => void;
}): ReactNode {
  const portalContainer = usePortalContainer();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const returnFocusTargetRef = useRef<HTMLElement | null>(null);
  const pointerDownOnBackdropRef = useRef<boolean | null>(null);
  const open = media !== null;
  const returnFocusTarget = media?.returnFocusTarget ?? null;

  useLayoutEffect(() => {
    returnFocusTargetRef.current = returnFocusTarget;
  }, [returnFocusTarget]);

  const handleModalClose = useCallback(() => {
    const doc = dialogRef.current?.ownerDocument;
    if (doc?.fullscreenElement) {
      void doc.exitFullscreen?.().catch(() => undefined);
      return;
    }
    onClose();
  }, [onClose]);

  useModalLayer(dialogRef, open, handleModalClose);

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

  if (media === null || typeof document === "undefined") return null;

  const isVideo = media.kind === "video";

  return createPortal(
    <div
      ref={dialogRef}
      className={css.imageLightbox}
      role="dialog"
      aria-modal="true"
      aria-label={media.name}
      data-group-media-lightbox={isVideo ? "video" : "image"}
      tabIndex={-1}
      onPointerDown={(event) => {
        pointerDownOnBackdropRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        const allowBackdropClose =
          event.target === event.currentTarget && pointerDownOnBackdropRef.current !== false;
        pointerDownOnBackdropRef.current = null;
        if (allowBackdropClose) onClose();
      }}
    >
      <button
        type="button"
        className={css.imageLightboxClose}
        aria-label={labels.close}
        data-modal-autofocus=""
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
      >
        <IconCloseOutlineRegular size={16} />
      </button>
      {isVideo ? (
        <LightboxVideoPlayer key={media.url} url={media.url} name={media.name} labels={labels} />
      ) : (
        <img
          src={media.url}
          alt={media.name}
          className={css.imageLightboxImg}
          onClick={(event) => event.stopPropagation()}
        />
      )}
    </div>,
    portalContainer,
  );
}

/** Backwards-compatible wrapper for image-only lightbox callers. */
export function GroupImageLightbox({
  image,
  closeLabel,
  onClose,
}: {
  readonly image: GroupPreviewImageState | null;
  readonly closeLabel: string;
  readonly onClose: () => void;
}): ReactNode {
  return (
    <GroupMediaLightbox
      media={image}
      labels={{
        close: closeLabel,
        videoLoading: "",
        videoFailed: "",
        videoRetry: "",
        videoPreview: (name) => name,
      }}
      onClose={onClose}
    />
  );
}

export function GroupLinkMenu({
  linkMenu,
  room,
  defaultMemberThreadId,
  remoteProxySessionId,
  canOpenFiles,
  hideLocalFileActions,
  onOpenFile,
  onClose,
  onPreviewMedia,
  onOpenFileBypassLightbox,
  onOpenExternalLink,
  onCopyText,
  t,
}: {
  readonly linkMenu: GroupLinkMenuState | null;
  readonly room: GroupRoom;
  readonly defaultMemberThreadId: string | undefined;
  readonly remoteProxySessionId: string | undefined;
  readonly canOpenFiles: boolean;
  readonly hideLocalFileActions: boolean;
  readonly onOpenFile: GroupOpenFileHandler | undefined;
  readonly onClose: () => void;
  readonly onPreviewMedia: (media: GroupPreviewMediaState) => void;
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
  const menuVideoPreviewUrl =
    linkMenu?.target.kind === "file" && isInlinePreviewableVideoPath(linkMenu.target.path)
      ? resolveGroupFileVideoUrl({
          baseUri: typeof document === "undefined" ? undefined : document.baseURI,
          room,
          senderThreadId: linkMenu.threadId,
          defaultMemberThreadId,
          cwd: linkMenu.threadCwd,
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
                const returnFocusTarget = linkMenu.target.trigger;
                onClose();
                onPreviewMedia({
                  kind: "image",
                  url: menuImagePreviewUrl,
                  name: fileNameOfPath(targetPath),
                  ...(returnFocusTarget === undefined ? {} : { returnFocusTarget }),
                });
              }}
            >
              {t("markdown.linkMenu.previewImage")}
            </MenuItemButton>
          )}
          {linkMenu.target.kind === "file" && menuVideoPreviewUrl !== undefined && (
            <MenuItemButton
              icon={<IconPlayOutlineMedium size={14} />}
              onSelect={() => {
                const targetPath = linkMenu.target.kind === "file" ? linkMenu.target.path : "";
                const returnFocusTarget = linkMenu.target.trigger;
                onClose();
                onPreviewMedia({
                  kind: "video",
                  url: menuVideoPreviewUrl,
                  name: fileNameOfPath(targetPath),
                  ...(returnFocusTarget === undefined ? {} : { returnFocusTarget }),
                });
              }}
            >
              {t("markdown.linkMenu.previewVideo")}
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
