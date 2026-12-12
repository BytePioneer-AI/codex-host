/** Load the Roles gallery and editor drawer only when the Roles main panel is opened. */
import { lazy, Suspense, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { RolesPageFace } from "./RolesPage.tsx";

const LoadedRolesPage = lazy(async () => ({
  default: (await import("./RolesPage.tsx")).RolesPage,
}));

export type LazyRolesPageProps = RolesPageFace & PropsLocale<"codexhostRoles">;

/**
 * Suspend while the lazy Roles gallery chunk arrives.
 * Keeps Role badge/catalog cards, editor drawer, preview/submit modals, and diff helpers off first paint.
 */
export function LazyRolesPage(props: LazyRolesPageProps): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedRolesPage {...props} />
    </Suspense>
  );
}
