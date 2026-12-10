/** Load General Settings rows only when Settings → General is rendered. */
import { lazy, Suspense, type ComponentProps, type ReactNode } from "react";
import type {
  CodexDesktopRow,
  GroupChatsVisibilityRow,
  NotificationsRow,
  OpsPreferencesRow,
  PwaInstallRow,
  ShellZoomRow,
  VoiceSettingsRow,
  WallpaperRow,
} from "./GeneralSettingsRows.tsx";

const loadGeneralSettingsRows = () => import("./GeneralSettingsRows.tsx");

const LoadedNotificationsRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).NotificationsRow,
}));
const LoadedVoiceSettingsRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).VoiceSettingsRow,
}));
const LoadedPwaInstallRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).PwaInstallRow,
}));
const LoadedWallpaperRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).WallpaperRow,
}));
const LoadedShellZoomRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).ShellZoomRow,
}));
const LoadedOpsPreferencesRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).OpsPreferencesRow,
}));
const LoadedCodexDesktopRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).CodexDesktopRow,
}));
const LoadedGroupChatsVisibilityRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).GroupChatsVisibilityRow,
}));

export function LazyNotificationsRow(props: ComponentProps<typeof NotificationsRow>): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedNotificationsRow {...props} />
    </Suspense>
  );
}

export function LazyVoiceSettingsRow(props: ComponentProps<typeof VoiceSettingsRow>): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedVoiceSettingsRow {...props} />
    </Suspense>
  );
}

export function LazyPwaInstallRow(props: ComponentProps<typeof PwaInstallRow>): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedPwaInstallRow {...props} />
    </Suspense>
  );
}

export function LazyWallpaperRow(props: ComponentProps<typeof WallpaperRow>): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedWallpaperRow {...props} />
    </Suspense>
  );
}

export function LazyShellZoomRow(props: ComponentProps<typeof ShellZoomRow>): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedShellZoomRow {...props} />
    </Suspense>
  );
}

export function LazyOpsPreferencesRow(props: ComponentProps<typeof OpsPreferencesRow>): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedOpsPreferencesRow {...props} />
    </Suspense>
  );
}

export function LazyCodexDesktopRow(props: ComponentProps<typeof CodexDesktopRow>): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedCodexDesktopRow {...props} />
    </Suspense>
  );
}

export function LazyGroupChatsVisibilityRow(
  props: ComponentProps<typeof GroupChatsVisibilityRow>,
): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedGroupChatsVisibilityRow {...props} />
    </Suspense>
  );
}
