/** Lazy-loaded wrapper for the global Artifacts library main panel. */
import { lazy, Suspense, type ReactNode } from "react";
import { PanelPageFallback } from "../../PanelPageFallback.tsx";
import type { ArtifactsLibraryPageProps } from "./ArtifactsLibraryPage.tsx";

const LoadedArtifactsLibraryPage = lazy(async () => ({
  default: (await import("./ArtifactsLibraryPage.tsx")).ArtifactsLibraryPage,
}));

export function LazyArtifactsLibraryPage(props: ArtifactsLibraryPageProps): ReactNode {
  return (
    <Suspense fallback={<PanelPageFallback label={props.t("library.title")} />}>
      <LoadedArtifactsLibraryPage {...props} />
    </Suspense>
  );
}
