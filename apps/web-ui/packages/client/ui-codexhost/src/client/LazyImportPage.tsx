/** Load the Session Import page only when the Import main panel is opened. */
import { lazy, Suspense, type ReactNode } from "react";
import { PanelPageFallback } from "./PanelPageFallback.tsx";
import type { ImportPageProps } from "./ImportPage.tsx";

const LoadedImportPage = lazy(async () => ({
  default: (await import("./ImportPage.tsx")).ImportPage,
}));

export type LazyImportPageProps = ImportPageProps;

/**
 * Suspend while the lazy Session Import chunk arrives.
 * Keeps ImportPage UI, styles, and host adapter logic off first paint.
 */
export function LazyImportPage(props: LazyImportPageProps): ReactNode {
  return (
    <Suspense fallback={<PanelPageFallback label={props.t("title")} />}>
      <LoadedImportPage {...props} />
    </Suspense>
  );
}
