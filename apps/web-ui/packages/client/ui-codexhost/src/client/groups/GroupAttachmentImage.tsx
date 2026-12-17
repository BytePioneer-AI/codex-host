/** On-demand Desktop Group Chat image thumbnail backed by Host read handles. */
import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type { GroupAttachment } from "@codexhost/shared-contracts";
import { readGroupAttachmentImageBlob } from "./group-attachment-transfer.ts";
import type { GroupPreviewImageState } from "./GroupLinkMenu.tsx";
import css from "./GroupChatPage.module.css";

export interface GroupAttachmentImageProps {
  readonly roomId: string;
  readonly messageId: string;
  readonly seq: number;
  readonly attachment: GroupAttachment;
  readonly onPreview: (image: GroupPreviewImageState) => void;
  readonly onLoad: () => void;
  readonly onContextMenu: (event: ReactMouseEvent<HTMLElement>, blob?: Blob) => void;
  /** Rendered instead of a broken thumbnail so the attachment stays reachable. */
  readonly renderFallback: () => ReactNode;
}

export function GroupAttachmentImage({
  roomId,
  messageId,
  seq,
  attachment,
  onPreview,
  onLoad,
  onContextMenu,
  renderFallback,
}: GroupAttachmentImageProps): ReactNode {
  const [visible, setVisible] = useState(false);
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const startedKeyRef = useRef<string>();
  const blobRef = useRef<Blob>();
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;
  const key = `${roomId}\0${messageId}\0${attachment.attachmentId}`;

  useEffect(() => {
    if (visible) return;
    const button = buttonRef.current;
    if (!button || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setVisible(true);
        observer.disconnect();
      },
      { rootMargin: "320px" },
    );
    observer.observe(button);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible || startedKeyRef.current === key) return;
    startedKeyRef.current = key;
    setSrc(undefined);
    setFailed(false);
    const controller = new AbortController();
    let cancelled = false;
    let objectUrl: string | undefined;
    void readGroupAttachmentImageBlob(
      { roomId, messageId, seq, attachmentId: attachment.attachmentId },
      { signal: controller.signal },
    )
      .then((blob) => {
        if (cancelled) return;
        blobRef.current = blob;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch((error: unknown) => {
        if (cancelled || (error instanceof DOMException && error.name === "AbortError")) return;
        setFailed(true);
      });
    return () => {
      cancelled = true;
      controller.abort();
      blobRef.current = undefined;
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl);
      if (startedKeyRef.current === key) startedKeyRef.current = undefined;
    };
  }, [visible, key, roomId, messageId, seq, attachment.attachmentId]);

  const preview = (): void => {
    const blob = blobRef.current;
    onPreview({
      name: attachment.name,
      ...(blob !== undefined
        ? { blob }
        : {
            load: (signal?: AbortSignal) =>
              readGroupAttachmentImageBlob(
                { roomId, messageId, seq, attachmentId: attachment.attachmentId },
                { signal },
              ),
          }),
    });
  };

  if (failed) return <>{renderFallback()}</>;

  return (
    <button
      ref={buttonRef}
      type="button"
      className={css.msgImageBtn}
      title={attachment.name}
      aria-label={attachment.name}
      aria-busy={src === undefined}
      onClick={preview}
      onContextMenu={(event) => onContextMenu(event, blobRef.current)}
    >
      {src !== undefined ? (
        <img
          src={src}
          alt={attachment.name}
          className={css.msgImage}
          onLoad={() => onLoadRef.current()}
          onError={() => setFailed(true)}
        />
      ) : (
        <span className={css.msgImagePlaceholder} aria-hidden="true" />
      )}
    </button>
  );
}
