/** Lazy wrapper for the main-column Schedules page so its bundle only loads when opened. */
import { lazy, Suspense, type ReactNode } from "react";
import type { SchedulesPageProps } from "./SchedulesPage.tsx";

const SchedulesPageInner = lazy(() =>
  import("./SchedulesPage.tsx").then((mod) => ({ default: mod.SchedulesPage })),
);

export function LazySchedulesPage(props: SchedulesPageProps): ReactNode {
  return (
    <Suspense fallback={null}>
      <SchedulesPageInner {...props} />
    </Suspense>
  );
}
