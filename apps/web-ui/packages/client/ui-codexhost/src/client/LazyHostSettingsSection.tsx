/** Load the Host Settings section wrapper only when a CodexHost settings page is opened. */
import { lazy, Suspense, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { HostSettingsSectionFace } from "./host-settings-loader.ts";

const LoadedHostSettingsSection = lazy(async () => ({
  default: (await import("./HostSettingsSection.tsx")).HostSettingsSection,
}));

export type LazyHostSettingsSectionProps = HostSettingsSectionFace & PropsLocale<"codexhostImport">;

/**
 * Suspend while the lazy HostSettingsSection chunk arrives.
 * Keeps theme bridge CSS and host extension event subscriptions off first paint.
 */
export function LazyHostSettingsSection(props: LazyHostSettingsSectionProps): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedHostSettingsSection {...props} />
    </Suspense>
  );
}
