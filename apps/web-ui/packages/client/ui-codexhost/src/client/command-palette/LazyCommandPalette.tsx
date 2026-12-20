/** Lazy shell.overlay wrapper that loads CommandPaletteModal only when opened. */
import { Suspense, lazy, useCallback, useSyncExternalStore } from "react";
import { IconWarningOutlineRegular, Toast } from "@deepseek-ai/dsh-client-ui-primitives";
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
  revealMessage,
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
  const notice = useSyncExternalStore(
    useCallback((listener) => controller.notice.subscribe(listener), [controller]),
    useCallback(() => controller.notice.getSnapshot(), [controller]),
  );
  return (
    <>
      {open && (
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
            revealMessage={revealMessage}
            openWorkspaceFile={openWorkspaceFile}
            startSessionInWorkspace={startSessionInWorkspace}
            openSettingsSection={openSettingsSection}
            openMainPanel={openMainPanel}
            openRightSidebarTab={openRightSidebarTab}
            t={t}
          />
        </Suspense>
      )}
      {notice !== null && (
        <Toast
          key={notice.seq}
          text={notice.text}
          icon={<IconWarningOutlineRegular />}
          onDone={() => controller.clearNotice()}
        />
      )}
    </>
  );
}
