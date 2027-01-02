/** Consumer-owned navigation for Markdown links. */
import { createContext, useContext, useMemo } from "react";
import type { ReactNode } from "react";
import type { ImageLightboxLabels } from "../ImageLightbox.tsx";
import type { LightboxOriginalLease } from "../ImageLightboxGallery.tsx";
import type { MarkdownLinkMenuTarget } from "./link-context-menu.ts";

/**
 * Handle one sanitized absolute HTTP(S) URL selected from Markdown.
 * @param href - destination URL.
 */
export type MarkdownExternalLinkHandler = (href: string) => void;

/** Resolve an application link to a browser-safe destination and in-app navigation. */
export interface MarkdownLinkResolver {
  (href: string): { readonly href: string; readonly open: () => void } | undefined;
  /** Global pattern selecting bare application URLs in prose; matches still require resolution. */
  readonly autoLinkPattern?: RegExp;
  /** Recheck destinations when the application's target directory changes. */
  readonly subscribe?: (listener: () => void) => () => void;
}

/** Navigation capabilities supplied by the nearest Markdown owner. */
export interface MarkdownDelegate {
  /** Application-owned links; unresolved destinations still pass the protocol allowlist. */
  readonly resolveLink?: MarkdownLinkResolver | undefined;
  /** Image previews for decoded local paths in this owner's workspace. */
  readonly fileImages?:
    | {
        /** Absolute preview URL; non-data/blob URLs receive a per-mount `load` query parameter. */
        resolve: (path: string) => string | undefined;
        /**
         * Optional gallery target metadata for decoded local paths (e.g. Desktop Group RPC
         * `group-path:` keys, resolved canonical paths, and full-resolution original leases).
         */
        resolveGalleryTarget?:
          | ((path: string) =>
              | {
                  readonly key?: string | undefined;
                  readonly filePath?: string | undefined;
                  readonly loadOriginal?: (() => Promise<LightboxOriginalLease>) | undefined;
                }
              | undefined)
          | undefined;
        /** Optional session or room scope key to isolate downsampled preview cache entries. */
        readonly scopeKey?: string | undefined;
        labels: ImageLightboxLabels & {
          open: string;
          loading: string;
          failed: string;
          retry?: string;
        };
        /**
         * Optional callback inserting an exported annotated image into the owner's composer.
         * Pass `null` to explicitly disable composer insertion on surfaces that do not accept uploads;
         * omit (`undefined`) to fall back to scoped document composer routing.
         */
        onInsertAnnotatedImage?:
          ((file: File) => boolean | void | Promise<boolean | void>) | null | undefined;
      }
    | undefined;
  /** Streaming playback URLs for decoded local video paths in this owner's workspace. */
  readonly fileVideos?:
    | {
        /** Absolute streaming URL, or undefined when this owner cannot serve the path. */
        resolve: (path: string) => string | undefined;
      }
    | undefined;
  /** Ordinary HTTP(S) activation; absent handlers retain native anchor behavior. */
  readonly openExternalLink?: MarkdownExternalLinkHandler | undefined;
  readonly onLinkContextMenu?: ((target: MarkdownLinkMenuTarget) => void) | undefined;
  /**
   * Open a decoded local destination from settled Markdown; absent handlers leave plain text.
   * @param path - Absolute or workspace-relative file path.
   * @param options - First line to reveal when the destination specifies a line or range.
   */
  readonly openFile?:
    ((path: string, options?: { line?: number; external?: boolean }) => void) | undefined;
  /** Fold settled long Markdown code fences by default inside this scope. */
  readonly collapsibleCodeBlocks?: boolean | undefined;
  /** Localized expand label for folded code fences (receives total line count). */
  readonly expandCodeLabel?: ((totalLines: number) => string) | undefined;
  /** Localized collapse label for expanded foldable code fences. */
  readonly collapseCodeLabel?: string | undefined;
  /** Subscribe a wide Markdown table wrapper (`.md-table-wide`) to viewport-width updates. */
  readonly registerWideTable?: ((element: HTMLElement) => () => void) | undefined;
}

const MarkdownDelegateContext = createContext<MarkdownDelegate>({});

/** Props for one Markdown navigation scope. */
export interface MarkdownDelegateProviderProps extends MarkdownDelegate {
  readonly children: ReactNode;
}

/**
 * Scope Markdown navigation without threading callbacks through renderers.
 * Nested providers replace the enclosing capabilities. Handler changes reach cached links.
 * @param props - Child tree and its file and HTTP(S) link handlers.
 * @returns the scoped child tree.
 */
export function MarkdownDelegateProvider({
  children,
  openExternalLink,
  onLinkContextMenu,
  openFile,
  fileImages,
  fileVideos,
  resolveLink,
  collapsibleCodeBlocks,
  expandCodeLabel,
  collapseCodeLabel,
  registerWideTable,
}: MarkdownDelegateProviderProps): ReactNode {
  const delegate = useMemo(
    () => ({
      openExternalLink,
      onLinkContextMenu,
      openFile,
      fileImages,
      fileVideos,
      resolveLink,
      collapsibleCodeBlocks,
      expandCodeLabel,
      collapseCodeLabel,
      registerWideTable,
    }),
    [
      openExternalLink,
      onLinkContextMenu,
      openFile,
      fileImages,
      fileVideos,
      resolveLink,
      collapsibleCodeBlocks,
      expandCodeLabel,
      collapseCodeLabel,
      registerWideTable,
    ],
  );
  return (
    <MarkdownDelegateContext.Provider value={delegate}>{children}</MarkdownDelegateContext.Provider>
  );
}

/**
 * Read the nearest Markdown navigation capabilities.
 * @returns Owner callbacks, or an empty delegate outside a provider.
 */
export function useMarkdownDelegate(): MarkdownDelegate {
  return useContext(MarkdownDelegateContext);
}
