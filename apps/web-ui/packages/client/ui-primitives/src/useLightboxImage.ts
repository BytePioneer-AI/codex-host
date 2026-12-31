import { useLayoutEffect, useRef, useState, type SyntheticEvent } from "react";

function aspectRatio(image: HTMLImageElement): number {
  return image.naturalHeight > 0 ? image.naturalWidth / image.naturalHeight : 1;
}

/** Wait for the element we will actually paint. A second Image can refetch no-store URLs. */
export function useLightboxImage(src: string, thumbnail: boolean, onError?: () => void) {
  const ref = useRef<HTMLImageElement | null>(null);
  const [loaded, setLoaded] = useState<{ src: string; ratio: number } | null>(null);

  useLayoutEffect(() => {
    const image = ref.current;
    // Reuse an already loaded thumbnail before the opening frame.
    setLoaded(
      thumbnail && image?.complete && image.naturalWidth > 0
        ? { src, ratio: aspectRatio(image) }
        : null,
    );
  }, [src, thumbnail]);

  const onLoad = ({ currentTarget: image }: SyntheticEvent<HTMLImageElement>) => {
    const ready = () => {
      if (ref.current === image) setLoaded({ src, ratio: aspectRatio(image) });
    };
    if (thumbnail || typeof image.decode !== "function") return ready();
    // Each URL has a keyed img. Navigation or retry can detach it during decode.
    void image.decode().then(ready, () => {
      if (ref.current === image) onError?.();
    });
  };

  // Keep one box across the swap, even if downsampling rounded the aspect ratio.
  const ready = loaded?.src === src;
  const fitStyle =
    thumbnail && ready
      ? { width: `calc(var(--lightbox-max-height) * ${loaded.ratio})`, aspectRatio: loaded.ratio }
      : undefined;
  return { ready, fitStyle, props: { ref, src, onLoad, onError } };
}
