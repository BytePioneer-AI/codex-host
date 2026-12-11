import { useEffect, useId, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type { IconProps } from "./icons/props.ts";
import type { CodeFileType } from "./code-file-types.ts";

type CodeFileArtworkModule = typeof import("./code-file-icon-artwork.ts");

let loadedArtwork: CodeFileArtworkModule | undefined;
let artworkPromise: Promise<CodeFileArtworkModule> | undefined;
let artworkLoadCount = 0;
const artworkListeners = new Set<() => void>();

function notifyArtworkLoaded(): void {
  for (const listener of artworkListeners) listener();
}

/**
 * Subscribe to lazy code-file icon artwork load completion (`useSyncExternalStore` contract).
 * @param listener - Invoked once `code-file-icon-artwork.ts` resolves.
 * @returns An unsubscribe function.
 */
export function subscribeCodeFileArtworkLoaded(listener: () => void): () => void {
  artworkListeners.add(listener);
  return () => {
    artworkListeners.delete(listener);
  };
}

/** Opaque monotonic counter incremented when `code-file-icon-artwork.ts` resolves. */
export function codeFileArtworkLoadCount(): number {
  return artworkLoadCount;
}

/** Whether `code-file-icon-artwork.ts` has already resolved. */
export function isCodeFileArtworkLoaded(): boolean {
  return loadedArtwork !== undefined;
}

/**
 * Load the heavy embedded code-file SVG artwork table once on demand.
 * Transient dynamic-import failures clear the in-flight promise so a future
 * render can retry cleanly.
 * @returns The resolved artwork module.
 */
export function loadCodeFileArtwork(): Promise<CodeFileArtworkModule> {
  if (loadedArtwork !== undefined) return Promise.resolve(loadedArtwork);
  if (artworkPromise !== undefined) return artworkPromise;
  artworkPromise = import("./code-file-icon-artwork.ts").then(
    (mod) => {
      loadedArtwork = mod;
      artworkLoadCount += 1;
      notifyArtworkLoaded();
      return mod;
    },
    (error) => {
      artworkPromise = undefined;
      throw error;
    },
  );
  return artworkPromise;
}

/**
 * Render one full-color square code-file glyph from the lazily loaded embedded icon set.
 * Renders a matching 20x20 neutral placeholder until the artwork chunk resolves,
 * then swaps in the full-color SVG in place without layout shift.
 * @param props - Detailed code type, optional size, and optional CSS class.
 * @returns The selected decorative SVG with its identifying palette intact.
 */
export function CodeFileIcon({
  type,
  size = 20,
  className,
}: IconProps & { readonly type: CodeFileType }): ReactNode {
  const instanceId = `dsh-code-icon-${useId().replaceAll(":", "")}`;
  useSyncExternalStore(
    subscribeCodeFileArtworkLoaded,
    codeFileArtworkLoadCount,
    codeFileArtworkLoadCount,
  );

  useEffect(() => {
    if (loadedArtwork !== undefined) return;
    void loadCodeFileArtwork().catch(() => {});
  }, []);

  if (loadedArtwork === undefined) {
    return (
      <svg
        width={size}
        height={size}
        className={className}
        viewBox="0 0 20 20"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden
        data-code-icon-pending=""
      >
        <rect
          x="1"
          y="1"
          width="18"
          height="18"
          rx="4"
          fill="var(--dsw-alias-bg-layer-2, currentColor)"
          fillOpacity="0.12"
          stroke="currentColor"
          strokeOpacity="0.18"
          strokeWidth="0.5"
        />
      </svg>
    );
  }

  const artwork = loadedArtwork.CODE_FILE_ARTWORK[type].replaceAll(
    loadedArtwork.CODE_FILE_ICON_ID_TOKEN,
    instanceId,
  );
  // Package tests reject unsafe markup and invalid local references in this
  // static table. Per-instance ids keep gradients and clip paths independent.
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 20 20"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      dangerouslySetInnerHTML={{ __html: artwork }}
    />
  );
}
