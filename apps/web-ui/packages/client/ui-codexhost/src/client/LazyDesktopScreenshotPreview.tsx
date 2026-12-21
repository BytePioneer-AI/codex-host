/** Load Desktop Screenshot preview, display picker, and annotation viewer only when active. */
import { lazy, Suspense, useSyncExternalStore, type ReactNode } from "react";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { DesktopScreenshotFace } from "./DesktopScreenshotButton.tsx";

const LoadedDesktopScreenshotPreview = lazy(async () => ({
  default: (await import("./DesktopScreenshot.tsx")).DesktopScreenshotPreview,
}));

export type LazyDesktopScreenshotPreviewProps = PropsRuntime<"conversation.input.notice"> &
  DesktopScreenshotFace &
  PropsLocale<"codexhostImport">;

/**
 * Subscribe to the screenshot controller eagerly and defer the floating bubble,
 * display picker, and full annotation viewer until a capture starts or finishes.
 */
export function LazyDesktopScreenshotPreview(props: LazyDesktopScreenshotPreviewProps): ReactNode {
  const state = useSyncExternalStore(
    props.screenshot.subscribe,
    props.screenshot.getSnapshot,
    props.screenshot.getSnapshot,
  );
  const hasPicker = state.displays !== undefined && state.displays.length > 1;
  const active =
    props.sessionId !== undefined &&
    state.sessionId === props.sessionId &&
    (state.image !== undefined || state.pending || state.error !== undefined || hasPicker);
  if (!active) return null;
  return (
    <Suspense fallback={null}>
      <LoadedDesktopScreenshotPreview {...props} />
    </Suspense>
  );
}
