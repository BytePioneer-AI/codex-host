/** Lazy wrapper for the Artifact Online Sharing settings section. */
import { lazy, Suspense, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { Skeleton } from "@deepseek-ai/dsh-client-ui-primitives";

const ShareSettingsSection = lazy(() =>
  import("./ShareSettingsSection.tsx").then((m) => ({ default: m.ShareSettingsSection })),
);

export function LazyShareSettingsSection(props: PropsLocale<"codexhostArtifacts">): ReactNode {
  return (
    <Suspense fallback={<Skeleton height={160} />}>
      <ShareSettingsSection {...props} />
    </Suspense>
  );
}
