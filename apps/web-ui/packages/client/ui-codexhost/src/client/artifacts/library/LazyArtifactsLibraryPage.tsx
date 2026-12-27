/** Lazy-loaded wrapper for the global Artifacts library main panel. */
import { lazy, Suspense, type ReactNode } from "react";
import type { ArtifactsLibraryPageProps } from "./ArtifactsLibraryPage.tsx";

const LoadedArtifactsLibraryPage = lazy(async () => ({
  default: (await import("./ArtifactsLibraryPage.tsx")).ArtifactsLibraryPage,
}));

export function LazyArtifactsLibraryPage(props: ArtifactsLibraryPageProps): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedArtifactsLibraryPage {...props} />
    </Suspense>
  );
}
