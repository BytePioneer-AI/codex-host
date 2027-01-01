// Keep the tray in the same lazy entry as the manager. Once a transfer can
// start, showing progress and cancelling must not depend on another request.
export { DownloadTray } from "./DownloadTray.tsx";
export { WorkspaceDownloadManager } from "./workspace-downloads.ts";
