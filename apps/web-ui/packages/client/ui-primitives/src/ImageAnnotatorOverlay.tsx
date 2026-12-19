/**
 * Lazy Suspense + ErrorBoundary wrapper for the inline image annotator.
 * Keeps the annotator out of eager chunks and guarantees that chunk-load failures
 * never tear down the underlying lightbox image or close button.
 */
import { Component, lazy, Suspense, type ReactNode } from "react";
import type { ImageAnnotatorProps } from "./ImageAnnotator.tsx";

let lazyAnnotator = lazy(() => import("./ImageAnnotator.tsx"));

interface AnnotatorBoundaryState {
  readonly failed: boolean;
}

class AnnotatorErrorBoundary extends Component<
  { readonly children: ReactNode },
  AnnotatorBoundaryState
> {
  override state: AnnotatorBoundaryState = { failed: false };

  static getDerivedStateFromError(): AnnotatorBoundaryState {
    // Reset the cached lazy promise so a later lightbox open can retry after transient offline errors.
    lazyAnnotator = lazy(() => import("./ImageAnnotator.tsx"));
    return { failed: true };
  }

  override componentDidCatch(): void {
    // Degrade silently to plain image preview when the optional annotator chunk fails to load.
  }

  override render(): ReactNode {
    if (this.state.failed) return null;
    return this.props.children;
  }
}

export function ImageAnnotatorOverlay(props: ImageAnnotatorProps): ReactNode {
  const LazyComponent = lazyAnnotator;
  return (
    <AnnotatorErrorBoundary>
      <Suspense fallback={null}>
        <LazyComponent {...props} />
      </Suspense>
    </AnnotatorErrorBoundary>
  );
}
