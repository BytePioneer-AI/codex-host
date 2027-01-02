/** Retry/reload cache-busting keys for owner-resolved images. */
let imageLoads = 0;

// Tree-position IDs can repeat between sessions; a module counter cannot.
export const nextImageLoad = (): number => ++imageLoads;

/**
 * Append a cache-busting `load` tag to an owner-resolved local image URL when
 * retrying after a load failure or performing an explicit reload. Normal mounts
 * omit `load` (or pass `0`) so WebKit/browsers keep a single cached entry per
 * URL and revalidate via `ETag` / `304 Not Modified`.
 * @param url - Owner-resolved URL; authored remote URLs do not use this helper.
 * @param load - Optional positive retry/reload counter; absent or non-positive keeps `url` stable.
 * @returns The stable URL by default, or the URL with a `load` tag preserving data/blob URLs and existing query encoding.
 */
export function freshImageUrl(url: string, load?: number): string {
  if (load === undefined || !Number.isFinite(load) || load <= 0) return url;
  if (!url || /^(?:data|blob):/iu.test(url)) return url;
  // Card and group routes may be relative to the Web UI's mount point.
  const hash = url.indexOf("#");
  const path = hash < 0 ? url : url.slice(0, hash);
  const suffix = hash < 0 ? "" : url.slice(hash);
  return `${path}${path.includes("?") ? "&" : "?"}load=${Math.floor(load)}${suffix}`;
}

export type ImageLoadState = "loading" | "ready" | "revealed" | "failed";

/** Watch one mounted image. Only a cold decode animates, and detaching cancels its result. */
export function watchImageLoad(
  image: EventTarget & Pick<HTMLImageElement, "complete" | "naturalWidth" | "decode">,
  notify: (state: ImageLoadState) => void,
): () => void {
  if (image.complete && image.naturalWidth > 0) {
    notify("ready");
    return () => {};
  }
  notify("loading");
  let active = true;
  const finish = (state: ImageLoadState): void => {
    if (active) notify(state);
    active = false;
  };
  const failed = () => finish("failed");
  const loaded = (): void => {
    if (typeof image.decode !== "function") finish("revealed");
    else void image.decode().then(() => finish("revealed"), failed);
  };
  image.addEventListener("load", loaded);
  image.addEventListener("error", failed);
  return () => {
    active = false;
    image.removeEventListener("load", loaded);
    image.removeEventListener("error", failed);
  };
}
