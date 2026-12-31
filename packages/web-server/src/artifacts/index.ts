import { resolve } from "node:path";
import type { EventHub, RpcRegistry } from "../transport.ts";
import { createWebArtifacts, type WebArtifacts } from "./rpc.ts";
import { createWebArtifactsSharing, type WebArtifactsSharingOptions } from "./sharing-service.ts";

export {
  ARTIFACT_EVENT_MESSAGE_ID_PREFIX,
  artifactEventMessageId,
  buildArtifactEventFallbackText,
  createArtifactEventWireEvent,
  extractArtifactEventIdFromEvent,
  fetchGroupArtifactEvents,
  fetchThreadArtifactEvents,
  injectArtifactEvents,
  injectArtifactEventsWithMap,
  isArtifactEventWireEvent,
  isArtifactsRpcMethod,
  mergeGroupArtifactEvents,
  sortArtifactEventsByCreatedAt,
  syncLogWithArtifactEvents,
  syncTurnViewsWithArtifactEvents,
} from "./ch-artifacts.ts";
export type {
  ArtifactAnchorIndex,
  ArtifactInjectionResult,
  ArtifactTurnAnchor,
  FetchArtifactEventsResult,
  GroupTimelineEntry,
  MutableArtifactTurnView,
} from "./ch-artifacts.ts";
export {
  ARTIFACT_EXPORT_PREFIX,
  parseArtifactExportPath,
  renderMarkdownToOfflineHtml,
  sanitizeExportFilename,
  serveArtifactExport,
} from "./export-http.ts";
export type { ArtifactExportHttpOptions } from "./export-http.ts";
export {
  ARTIFACTS_BOUNDED_READ_RPC_METHODS,
  ARTIFACTS_CHANGED_WEB_EVENT,
  WebArtifacts,
  createWebArtifacts,
} from "./rpc.ts";
export type { ArtifactsHostClient, ArtifactsPeerChangeEvent, ArtifactsPeerSource } from "./rpc.ts";
export { WebArtifactsSharing, createWebArtifactsSharing } from "./sharing-service.ts";
export type { WebArtifactsSharingOptions } from "./sharing-service.ts";

export type WebArtifactsRegistrationOptions = Omit<
  WebArtifactsSharingOptions,
  "events" | "reactRuntimeDistDir"
> & {
  readonly events: EventHub;
  readonly assetRoots?: {
    readonly packedRoot?: string | undefined;
    readonly repoRoot?: string | undefined;
    readonly buildRoot?: string | undefined;
  };
};

export function registerWebArtifactsAndSharing(
  rpc: RpcRegistry,
  options: WebArtifactsRegistrationOptions,
): WebArtifacts {
  const { assetRoots, ...sharingBase } = options;
  const distBase = assetRoots?.buildRoot ?? assetRoots?.repoRoot;
  const reactRuntimeDistDir =
    assetRoots?.packedRoot ??
    (distBase !== undefined ? resolve(distBase, "apps/web/dist") : undefined);
  const artifacts = createWebArtifacts(options.host, options.events, options.peers);
  artifacts.register(rpc);
  createWebArtifactsSharing({ ...sharingBase, reactRuntimeDistDir }).register(rpc);
  return artifacts;
}
