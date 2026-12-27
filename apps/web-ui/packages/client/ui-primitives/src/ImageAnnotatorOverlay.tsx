/**
 * Lazy Suspense + ErrorBoundary wrapper for the inline image annotator.
 * Keeps the annotator out of eager chunks and guarantees that chunk-load failures
 * never tear down the underlying lightbox image or trigger fullscreen page recovery.
 */
import { Component, lazy, Suspense, type ReactNode } from "react";
import type { ImageAnnotatorProps } from "./ImageAnnotator.tsx";
import { withOptionalChunkPreload } from "./optional-chunk-preload.ts";

function createLazyAnnotator() {
  return lazy(() => withOptionalChunkPreload(() => import("./ImageAnnotator.tsx")));
}

let lazyAnnotator = createLazyAnnotator();

export interface ImageAnnotatorOverlayProps extends ImageAnnotatorProps {
  /** Called if the optional annotator chunk fails to load so the lightbox can return to plain preview. */
  readonly onLoadError?: (() => void) | undefined;
}

interface AnnotatorBoundaryProps {
  readonly children: ReactNode;
  readonly onError?: (() => void) | undefined;
}

interface AnnotatorBoundaryState {
  readonly failed: boolean;
}

class AnnotatorErrorBoundary extends Component<AnnotatorBoundaryProps, AnnotatorBoundaryState> {
  override state: AnnotatorBoundaryState = { failed: false };

  static getDerivedStateFromError(): AnnotatorBoundaryState {
    // Reset the cached lazy promise so a later trigger can retry after transient errors.
    lazyAnnotator = createLazyAnnotator();
    return { failed: true };
  }

  override componentDidCatch(): void {
    // Degrade silently to plain image preview when the optional annotator chunk fails to load.
    this.props.onError?.();
  }

  override render(): ReactNode {
    if (this.state.failed) return null;
    return this.props.children;
  }
}

export function ImageAnnotatorOverlay({
  onLoadError,
  ...props
}: ImageAnnotatorOverlayProps): ReactNode {
  const LazyComponent = lazyAnnotator;
  return (
    <AnnotatorErrorBoundary onError={onLoadError}>
      <Suspense fallback={null}>
        <LazyComponent {...props} />
      </Suspense>
    </AnnotatorErrorBoundary>
  );
}
