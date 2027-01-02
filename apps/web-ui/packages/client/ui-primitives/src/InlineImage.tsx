import { useCallback, useRef, useState } from "react";
import { watchImageLoad, type ImageLoadState } from "./markdown/image-load.ts";
import { StateDot } from "./StateDot.tsx";
import css from "./InlineImage.module.css";

/** Bind to an img keyed by its request URL. Owners keep their existing thumbnail and retry policies. */
export function useInlineImage(
  src: string | undefined,
  onError: () => void,
  onReady?: (image: HTMLImageElement) => void,
) {
  const [status, setStatus] = useState<ImageLoadState>("loading");
  const imgRef = useRef<HTMLImageElement | null>(null);
  const handlers = useRef({ onError, onReady });
  handlers.current = { onError, onReady };
  const ref = useCallback(
    (node: HTMLImageElement | null) => {
      if (!node || src === undefined) return;
      imgRef.current = node;
      if (!node.hasAttribute("src")) node.src = src;
      const stop = watchImageLoad(node, (state) => {
        if (state === "failed") {
          handlers.current.onError();
          return;
        }
        setStatus(state);
        if (state !== "loading") handlers.current.onReady?.(node);
      });
      return () => {
        stop();
        imgRef.current = null;
        node.removeAttribute("src");
      };
    },
    [src],
  );

  const loading = src === undefined || status === "loading";
  const className = loading ? css.hidden : status === "revealed" ? css.reveal : undefined;
  return { imgRef, ref, loading, className };
}

/** A quiet, theme-aware placeholder inside the preview's reserved space. */
export function InlineImageLoading({
  label,
  compact = false,
}: {
  label: string;
  compact?: boolean;
}) {
  return (
    <span className={css.loading} role="status" aria-label={label}>
      <StateDot state="ongoing" size={16} inheritColor />
      {!compact && <span>{label}</span>}
    </span>
  );
}
