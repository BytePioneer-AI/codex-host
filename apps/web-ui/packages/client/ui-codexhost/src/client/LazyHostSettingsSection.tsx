/** Load the Host Settings section wrapper only when a CodexHost settings page is opened. */
import { lazy, Suspense, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { HostSettingsSectionFace } from "./host-settings-loader.ts";
import css from "./HostSettingsSection.module.css";

const LoadedHostSettingsSection = lazy(async () => ({
  default: (await import("./HostSettingsSection.tsx")).HostSettingsSection,
}));

export type LazyHostSettingsSectionProps = HostSettingsSectionFace & PropsLocale<"codexhostImport">;

function HostSettingsLoadingFallback({ label }: { readonly label: string }): ReactNode {
  return (
    <div role="status" aria-busy="true" className={css.skeletonWrap}>
      <span className={css.srOnly}>{label}</span>
      <div className={css.skeletonHeader} aria-hidden="true">
        <span className={`${css.skeletonBlock} ${css.skeletonTitle}`} />
        <span className={`${css.skeletonBlock} ${css.skeletonDesc}`} />
      </div>
      <div className={css.skeletonCard} aria-hidden="true">
        <div className={css.skeletonRow}>
          <div className={css.skeletonRowText}>
            <span className={`${css.skeletonBlock} ${css.skeletonLine}`} />
            <span className={`${css.skeletonBlock} ${css.skeletonSubline}`} />
          </div>
          <span className={`${css.skeletonBlock} ${css.skeletonPill}`} />
        </div>
        <div className={css.skeletonRow}>
          <div className={css.skeletonRowText}>
            <span className={`${css.skeletonBlock} ${css.skeletonLine}`} />
            <span className={`${css.skeletonBlock} ${css.skeletonSubline}`} />
          </div>
          <span className={`${css.skeletonBlock} ${css.skeletonPill}`} />
        </div>
      </div>
    </div>
  );
}

/**
 * Suspend while the lazy HostSettingsSection chunk arrives.
 * Keeps theme bridge CSS and host extension event subscriptions off first paint.
 */
export function LazyHostSettingsSection(props: LazyHostSettingsSectionProps): ReactNode {
  return (
    <Suspense fallback={<HostSettingsLoadingFallback label={props.t("settings.loading")} />}>
      <LoadedHostSettingsSection {...props} />
    </Suspense>
  );
}
