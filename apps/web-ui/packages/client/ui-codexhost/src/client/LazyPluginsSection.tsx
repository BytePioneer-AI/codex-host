/** Load the Extensions / Plugins center only when the Plugins main panel is opened. */
import { lazy, Suspense, type ReactNode } from "react";
import { PanelPageFallback } from "./PanelPageFallback.tsx";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { PluginsSectionFace } from "./PluginsSection.tsx";

const LoadedPluginsSection = lazy(async () => ({
  default: (await import("./PluginsSection.tsx")).PluginsSection,
}));

export type LazyPluginsSectionProps = PropsLocale<"codexhostImport"> & PluginsSectionFace;

/**
 * Suspend while the lazy Extensions center chunk arrives.
 * Keeps catalog cards, detail/install/create modals, settings forms, and markdown off first paint.
 */
export function LazyPluginsSection(props: LazyPluginsSectionProps): ReactNode {
  return (
    <Suspense fallback={<PanelPageFallback label={props.t("settings.extensions")} />}>
      <LoadedPluginsSection {...props} />
    </Suspense>
  );
}
