import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ComposerAttachment,
  ComposerAttachmentsProps,
  ComposerImageAttachment,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import { IconCloseFillRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import { AttachmentRail } from "../AttachmentRail.tsx";
import type { AttachmentRailItem } from "../AttachmentRail.tsx";
import { DropOverlay } from "../DropOverlay.tsx";
import { FileCard } from "../FileCard.tsx";
import { ImageLightbox } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  attachmentRailLabels,
  dropOverlayLabels,
  fileCardLabels,
  lightboxLabels,
} from "./labels.ts";
import { installDocumentDropEvents } from "./drop-events.ts";
import css from "./ComposerAttachments.module.css";

/** Rail item retaining its browser-owned attachment for callbacks. */
interface ComposerRailItem extends AttachmentRailItem {
  attachment: ComposerAttachment;
}

/** Draft image previews, pending-file cards, drop target, and original-image preview. */
export function ComposerAttachments({
  attachments,
  canAcceptDrop,
  onAddFiles,
  onReplaceAttachment,
  onRemoveAttachment,
  uploads,
  onRetryFile,
  dropLimits,
  t,
}: ComposerAttachmentsProps) {
  const [preview, setPreview] = useState<ComposerImageAttachment | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const dragDepth = useRef(0);
  const dropRoot = useRef<HTMLSpanElement | null>(null);
  const canAcceptDropRef = useRef(canAcceptDrop);
  canAcceptDropRef.current = canAcceptDrop;
  const closePreview = useCallback(() => {
    setPreview(null);
  }, []);
  useEffect(() => {
    if (preview !== null && !attachments.some((attachment) => attachment.id === preview.id))
      setPreview(null);
  }, [attachments, preview]);

  useEffect(() => {
    const card = dropRoot.current?.parentElement;
    if (card == null) return;
    return installDocumentDropEvents(canAcceptDrop, onAddFiles, dragDepth, setDragActive, card);
  }, [canAcceptDrop, onAddFiles]);

  const railItems = useMemo<ComposerRailItem[]>(
    () =>
      attachments.map((attachment) => ({
        id: attachment.id,
        attachment,
      })),
    [attachments],
  );
  const imageAttachments = useMemo(
    () =>
      attachments.filter(
        (attachment): attachment is ComposerImageAttachment => attachment.kind === "image",
      ),
    [attachments],
  );
  const previewIndex =
    preview === null ? -1 : imageAttachments.findIndex((item) => item.id === preview.id);
  const handlePreviousPreview = useCallback(() => {
    if (imageAttachments.length <= 1) return;
    setPreview((current) => {
      if (current === null) return null;
      const idx = imageAttachments.findIndex((item) => item.id === current.id);
      if (idx === -1) return current;
      return (
        imageAttachments[(idx - 1 + imageAttachments.length) % imageAttachments.length] ?? null
      );
    });
  }, [imageAttachments]);
  const handleNextPreview = useCallback(() => {
    if (imageAttachments.length <= 1) return;
    setPreview((current) => {
      if (current === null) return null;
      const idx = imageAttachments.findIndex((item) => item.id === current.id);
      if (idx === -1) return current;
      return imageAttachments[(idx + 1) % imageAttachments.length] ?? null;
    });
  }, [imageAttachments]);

  return (
    <>
      <span ref={dropRoot} hidden />
      {dragActive && (
        <DropOverlay
          disabled={!canAcceptDrop}
          labels={dropOverlayLabels(t, canAcceptDrop, dropLimits)}
          container={dropRoot.current?.closest<HTMLElement>(
            '[data-conversation-variant="embedded"], [data-split-pane="true"]',
          )}
        />
      )}
      {railItems.length > 0 && (
        <div className={css.rail}>
          <AttachmentRail
            items={railItems}
            labels={attachmentRailLabels(t)}
            renderItem={(item) => {
              const attachment = item.attachment;
              const upload = uploads[attachment.id];
              if (attachment.kind === "image") {
                const name = attachment.file.name;
                return (
                  <div className={css.imageItem}>
                    <button
                      type="button"
                      className={css.thumbnail}
                      title={t("image.openOriginal")}
                      onClick={() => {
                        setPreview(attachment);
                      }}
                    >
                      <img src={attachment.previewUrl} alt={name || t("image.pending")} />
                    </button>
                    {(upload === undefined || upload.status === "uploading") && (
                      <span className={css.overlay} role="status">
                        {upload?.total
                          ? `${String(Math.round(Math.min(1, upload.loaded / upload.total) * 100))}%`
                          : "…"}
                      </span>
                    )}
                    {upload?.status === "error" && (
                      <button
                        type="button"
                        className={`${css.overlay} ${css.failed}`}
                        aria-label={t("file.retry", { name })}
                        onMouseDown={(event) => {
                          event.preventDefault();
                        }}
                        onClick={() => {
                          onRetryFile(attachment.id);
                        }}
                      >
                        {t("image.retry")}
                      </button>
                    )}
                    <button
                      type="button"
                      className={css.remove}
                      aria-label={t("image.remove", { name })}
                      onMouseDown={(event) => {
                        event.preventDefault();
                      }}
                      onClick={() => {
                        onRemoveAttachment(attachment.id);
                      }}
                    >
                      <IconCloseFillRegular size={12} />
                    </button>
                  </div>
                );
              }
              const fileName = "file" in attachment ? attachment.file.name : attachment.stored.name;
              const fileBytes =
                "file" in attachment ? attachment.file.size : attachment.stored.bytes;
              return (
                <FileCard
                  name={fileName || t("file.label")}
                  bytes={fileBytes}
                  state={
                    upload === undefined || upload.status === "uploading"
                      ? "uploading"
                      : upload.status === "ready"
                        ? "ready"
                        : "error"
                  }
                  {...(upload?.status === "uploading" &&
                  upload.total !== undefined &&
                  upload.total > 0
                    ? { progress: upload.loaded / upload.total }
                    : {})}
                  labels={fileCardLabels(t, fileName)}
                  onRemove={() => {
                    onRemoveAttachment(attachment.id);
                  }}
                  onRetry={() => {
                    onRetryFile(attachment.id);
                  }}
                />
              );
            }}
          />
        </div>
      )}
      <ImageLightbox
        open={preview !== null}
        src={preview?.previewUrl ?? ""}
        alt={preview?.file.name || t("image.original")}
        labels={lightboxLabels(t)}
        onClose={closePreview}
        navigation={
          previewIndex !== -1 && imageAttachments.length > 1
            ? {
                itemKey: preview?.id,
                previousLabel: t("image.previous"),
                nextLabel: t("image.next"),
                counter: `${previewIndex + 1} / ${imageAttachments.length}`,
                onPrevious: handlePreviousPreview,
                onNext: handleNextPreview,
              }
            : undefined
        }
        annotate={
          preview === null
            ? undefined
            : {
                fileName: preview.file.name || t("image.original"),
                onInsert: async (file) =>
                  canAcceptDropRef.current ? (await onAddFiles([file])) === true : false,
                onReplace:
                  onReplaceAttachment === undefined
                    ? undefined
                    : async (file) =>
                        canAcceptDropRef.current
                          ? (await onReplaceAttachment(preview.id, file)) === true
                          : false,
              }
        }
      />
    </>
  );
}
