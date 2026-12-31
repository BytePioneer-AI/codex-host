/** Assemble a streamed tab behind the shared BrowserPage interface. */
import { isSidebarBrowserRemoteSessionId } from "@codexhost/shared-contracts/sidebar-browser";
import type { BrowserPage, BrowserPageOptions } from "../browser/BrowserPage.ts";
import type { DirectSession } from "./DirectSession.ts";
import { RemoteFrame, type RemoteFrameStreamOptions } from "./RemoteFrame.ts";
import { RemotePresentation } from "./RemotePresentation.ts";

/**
 * @param options - checkpoint, persistence and window-opening callbacks.
 * @param key - server-side tab identity, stable for this sidebar tab across reloads.
 * @param inputLabel - accessible name of the keyboard focus target.
 * @param directSession - page-level connection shared by all remote tabs.
 * @param sessionId - owning session id for local port-forwarding and collab sync.
 * @param streamOptions - optional force-stream and collaborative store options.
 * @returns the streamed page's navigation and canvas presentation.
 */
export function createRemotePage(
  options: BrowserPageOptions,
  key: string,
  inputLabel: string,
  directSession: DirectSession,
  sessionId?: string,
  streamOptions?: RemoteFrameStreamOptions,
): BrowserPage {
  let frame!: RemoteFrame;
  const remoteSession = isSidebarBrowserRemoteSessionId(sessionId);
  const presentation = new RemotePresentation(
    (message) => {
      frame.send(message);
      if (message.type === "visible") {
        if (!remoteSession) directSession.setViewerVisible(frame, message.visible);
        if (!message.visible) frame.dismissSelectPopup();
      }
    },
    inputLabel,
    {
      onStreamMetrics: (metrics) => {
        frame.updateStreamMetrics(metrics);
      },
      onMount: () => {
        frame.handlePresentationMounted();
      },
      onUnmount: () => {
        frame.handlePresentationUnmounted();
      },
    },
  );
  frame = new RemoteFrame(
    options,
    key,
    presentation,
    directSession,
    sessionId === undefined ? undefined : { sessionId },
    streamOptions === undefined && sessionId === undefined
      ? undefined
      : { ...streamOptions, ...(sessionId === undefined ? {} : { sessionId }) },
  );
  return { frame, presentation };
}
