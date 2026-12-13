/** Load the Floating Summary Island panel only when sections are eligible to display. */
import { lazy, Suspense, type ReactNode } from "react";
import type { FloatingSummaryIslandProps } from "./FloatingSummaryIsland.tsx";

const LoadedFloatingSummaryIsland = lazy(async () => ({
  default: (await import("./FloatingSummaryIsland.tsx")).FloatingSummaryIsland,
}));

export type LazyFloatingSummaryIslandProps = FloatingSummaryIslandProps;

/**
 * Suspend while the lazy FloatingSummaryIsland chunk arrives.
 * Keeps the summary island card UI and stylesheet off first paint when no sections are open.
 */
export function LazyFloatingSummaryIsland(props: LazyFloatingSummaryIslandProps): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedFloatingSummaryIsland {...props} />
    </Suspense>
  );
}
