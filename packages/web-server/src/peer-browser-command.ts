import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import {
  remotePeerHostIdSchema,
  type SidebarBrowserBridgeRequest,
  type SidebarBrowserBridgeResponse,
} from "@codexhost/shared-contracts";
import { remoteSessionId } from "./remote-session-helpers.ts";
import {
  SidebarBrowserCollabController,
  type SidebarBrowserCollabControllerOptions,
} from "./sidebar-browser-collab.ts";
import type { SidebarBrowser } from "./sidebar-browser.ts";

/** Bindings, enumeration (including error details), reopens and force-close share one scope. */
export function peerBrowserCommands(
  browser: SidebarBrowser,
  options: Omit<SidebarBrowserCollabControllerOptions, "browser">,
) {
  const controllers = new Map<string, SidebarBrowserCollabController>();
  return (hostId: string) => {
    const current = controllers.get(hostId);
    if (current) return current;
    const getTab = (key: string) => browser.peerTab(hostId, key);
    const controller = new SidebarBrowserCollabController({
      ...options,
      browser: {
        getTab,
        createOrGetTab: (key, init) => browser.createPeerTab(hostId, key, init),
        closeTab: (key) => (getTab(key) ? browser.closeTab(key) : Promise.resolve(false)),
        listAllTabSummaries: () =>
          browser.listCollabTabSummaries().filter((tab) => getTab(tab.tabKey)),
        onPopupAdopted: (listener) => browser.onPopupAdopted(listener),
        waitForPendingPopups: (timeout) => browser.waitForPendingPopups(timeout),
      },
    });
    controllers.set(hostId, controller);
    return controller;
  };
}

export async function executePeerBrowserCommand(
  stack: { browser: SidebarBrowser; peerController: ReturnType<typeof peerBrowserCommands> },
  hostId: string,
  request: SidebarBrowserBridgeRequest,
  signal: AbortSignal,
): Promise<SidebarBrowserBridgeResponse> {
  remotePeerHostIdSchema.parse(hostId);
  if (request.command === "run-code" || request.callerThreadId.startsWith("client:"))
    return {
      ok: false,
      error: {
        code: "INVALID_ARGUMENT",
        message: "Only managed, structured browser commands are available over Peer connections.",
      },
    };
  const key = request.params?.tabKey;
  if (
    typeof key === "string" &&
    !stack.browser.peerTab(hostId, key) &&
    (request.command !== "open" || stack.browser.getTab(key) !== undefined)
  )
    return { ok: false, error: { code: "TAB_CLOSED", message: "Unknown Peer tab." } };
  signal.throwIfAborted();
  const response = await stack.peerController(hostId).execute(
    {
      ...request,
      originHostId: hostId,
      callerThreadId: remoteSessionId(hostId, request.callerThreadId),
    },
    signal,
  );
  if (!response.ok) return response;
  const value = response.value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return response;
  if (response.inlineFile) value.file = response.inlineFile.name;
  delete value.logFile;
  const observation = value.observation;
  const snapshot =
    value.snapshot ??
    (observation && typeof observation === "object" && !Array.isArray(observation)
      ? observation.snapshot
      : undefined);
  if (
    snapshot &&
    typeof snapshot === "object" &&
    !Array.isArray(snapshot) &&
    typeof snapshot.file === "string"
  ) {
    const path = snapshot.file;
    delete snapshot.file;
    const tab =
      typeof value.tabKey === "string" ? stack.browser.peerTab(hostId, value.tabKey) : undefined;
    const name = basename(path);
    if (
      tab?.collabMeta.originHostId === hostId &&
      dirname(path) === tab.artifactsDirectory &&
      /^snap-r\d+\.txt$/u.test(name)
    ) {
      const content = await readFile(path, { encoding: "utf8", signal }).catch(() => undefined);
      if (content !== undefined) {
        snapshot.file = name;
        response.inlineFiles = [{ name, encoding: "utf8", content, mediaType: "text/plain" }];
      }
    }
  }
  return response;
}
