/** Load General Settings rows only when Settings → General is rendered. */
import { lazy, Suspense, useEffect, useState, type ComponentProps, type ReactNode } from "react";
import type {
  CodexDesktopRow,
  GroupChatsVisibilityRow,
  NotificationsRow,
  OpsPreferencesRow,
  ProjectlessWorkspaceRow,
  ShellMenuBarRow,
  ShellZoomRow,
  VoiceInputButtonRow,
  VoiceSettingsRow,
  WallpaperRow,
} from "./GeneralSettingsRows.tsx";
import type { WallpaperController } from "./wallpaper.ts";
import { isLazyWallpaperController, type WallpaperHandle } from "./wallpaper-loader.ts";

const loadGeneralSettingsRows = () => import("./GeneralSettingsRows.tsx");

const LoadedNotificationsRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).NotificationsRow,
}));
const LoadedVoiceSettingsRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).VoiceSettingsRow,
}));
const LoadedVoiceInputButtonRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).VoiceInputButtonRow,
}));
const LoadedWallpaperRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).WallpaperRow,
}));
const LoadedShellZoomRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).ShellZoomRow,
}));
const LoadedShellMenuBarRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).ShellMenuBarRow,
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
const LoadedProjectlessWorkspaceRow = lazy(async () => ({
  default: (await loadGeneralSettingsRows()).ProjectlessWorkspaceRow,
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

export function LazyVoiceInputButtonRow(
  props: ComponentProps<typeof VoiceInputButtonRow>,
): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedVoiceInputButtonRow {...props} />
    </Suspense>
  );
}

export type LazyWallpaperRowProps = Omit<ComponentProps<typeof WallpaperRow>, "wallpaper"> & {
  readonly wallpaper: WallpaperHandle;
};

export function LazyWallpaperRow({ wallpaper, ...rest }: LazyWallpaperRowProps): ReactNode {
  const [resolved, setResolved] = useState<WallpaperController | undefined>(() =>
    isLazyWallpaperController(wallpaper) ? wallpaper.peek() : wallpaper,
  );

  useEffect(() => {
    if (!isLazyWallpaperController(wallpaper)) {
      setResolved(wallpaper);
      return;
    }
    const existing = wallpaper.peek();
    if (existing !== undefined) {
      setResolved(existing);
      return;
    }
    let alive = true;
    void loadGeneralSettingsRows();
    void wallpaper.load().then(
      (loaded) => {
        if (alive && loaded !== null) setResolved(loaded);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [wallpaper]);

  if (resolved === undefined) return null;

  return (
    <Suspense fallback={null}>
      <LoadedWallpaperRow {...rest} wallpaper={resolved} />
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

export function LazyShellMenuBarRow(props: ComponentProps<typeof ShellMenuBarRow>): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedShellMenuBarRow {...props} />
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

export function LazyProjectlessWorkspaceRow(
  props: ComponentProps<typeof ProjectlessWorkspaceRow>,
): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedProjectlessWorkspaceRow {...props} />
    </Suspense>
  );
}
