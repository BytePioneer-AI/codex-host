/** Lazy shell.overlay wrapper that loads CommandPaletteModal only when opened. */
import { Suspense, lazy, useCallback, useSyncExternalStore } from "react";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { CommandPaletteFace } from "./CommandPaletteModal.tsx";

const CommandPaletteModal = lazy(() => import("./CommandPaletteModal.tsx"));

export type LazyCommandPaletteProps = PropsRuntime<"shell.overlay"> &
  PropsLocale<"codexhostCommandPalette"> &
  CommandPaletteFace;

export function LazyCommandPalette({
  controller,
  sessionsList,
  workspacesList,
  settingsEntries,
  searchMessages,
  searchWorkspaceFiles,
  openSession,
  openWorkspaceFile,
  startSessionInWorkspace,
  openSettingsSection,
  openMainPanel,
  openRightSidebarTab,
  t,
}: LazyCommandPaletteProps) {
  const { open, initialScope, openSeq } = useSyncExternalStore(
    useCallback((listener) => controller.state.subscribe(listener), [controller]),
    useCallback(() => controller.state.getSnapshot(), [controller]),
  );
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <CommandPaletteModal
        open={open}
        initialScope={initialScope}
        openSeq={openSeq}
        controller={controller}
        sessionsList={sessionsList}
        workspacesList={workspacesList}
        settingsEntries={settingsEntries}
        searchMessages={searchMessages}
        searchWorkspaceFiles={searchWorkspaceFiles}
        openSession={openSession}
        openWorkspaceFile={openWorkspaceFile}
        startSessionInWorkspace={startSessionInWorkspace}
        openSettingsSection={openSettingsSection}
        openMainPanel={openMainPanel}
        openRightSidebarTab={openRightSidebarTab}
        t={t}
      />
    </Suspense>
  );
}
