/** Platform-neutral assembly of generated Host Remote contributions. */

import type { Context } from "@deepseek-ai/cordis";
import userQuestionsRemote from "@deepseek-ai/dsh-user-questions/remote";
import commandsRemote from "@deepseek-ai/dsh-commands/remote";
import settingsControllerRemote from "@deepseek-ai/dsh-api-settings-controller/remote";
import officeToPdfRemote from "@deepseek-ai/dsh-office-to-pdf/remote";
import llmRemote from "@deepseek-ai/dsh-llm/remote";
import permissionPresetsRemote from "@deepseek-ai/dsh-permission-presets/remote";
import fileUploadsRemote from "@deepseek-ai/dsh-client-file-upload/remote";
import subagentsRemote from "@deepseek-ai/dsh-subagent/remote";
import sessionRemote from "@deepseek-ai/dsh-api-session-controller/remote";
import workspaceRemote from "@deepseek-ai/dsh-api-workspace-controller/remote";
import terminalRemote from "@deepseek-ai/dsh-api-terminal-controller/remote";
import workspaceFilesRemote from "@deepseek-ai/dsh-api-workspace-files/remote";
import type { ClientRemote } from "@deepseek-ai/dsh-api-gateway/client";

export type { ClientRemote } from "@deepseek-ai/dsh-api-gateway/client";
export type {} from "@deepseek-ai/dsh-user-questions/remote";
export type {} from "@deepseek-ai/dsh-commands/remote";
export type {} from "@deepseek-ai/dsh-api-settings-controller/remote";
export type {} from "@deepseek-ai/dsh-office-to-pdf/remote";
export type {} from "@deepseek-ai/dsh-llm/remote";
export type {} from "@deepseek-ai/dsh-permission-presets/remote";
export type {} from "@deepseek-ai/dsh-client-file-upload/remote";
export type {} from "@deepseek-ai/dsh-subagent/remote";
export type * from "@deepseek-ai/dsh-subagent/client";
export type {} from "@deepseek-ai/dsh-api-session-controller/remote";
export type * from "@deepseek-ai/dsh-api-session-controller/types";
export type {} from "@deepseek-ai/dsh-api-workspace-controller/remote";
export type * from "@deepseek-ai/dsh-api-workspace-controller/types";
export type {} from "@deepseek-ai/dsh-api-workspace-files/remote";
export type * from "@deepseek-ai/dsh-api-workspace-files/types";
export type {} from "@deepseek-ai/dsh-api-terminal-controller/remote";
export type * from "@deepseek-ai/dsh-api-terminal-controller/types";
// The forwarded-event allowlist's selection seat: without it in the consumer's
// compilation face `TypertRemoteEvent` is `never` and every `$on` call fails.
export type { ApiRemoteForwardedEvent } from "../types.ts";
// The owner packages' client-safe `./types` exports supply the `Events`
// signatures `$on` hands to a listener, so a consumer reads the very
// declaration the Host emits rather than a flattened restatement of it.
export type {} from "@deepseek-ai/dsh-commands/types";
export type {} from "@deepseek-ai/dsh-credentials/types";
export type {} from "@deepseek-ai/dsh-llm/types";
export type {} from "@deepseek-ai/dsh-agent-preset-registry/types";
export type {} from "@deepseek-ai/dsh-permission-presets/types";
export type {} from "@deepseek-ai/dsh-settings/types";
export type {} from "@deepseek-ai/dsh-user-approval/types";
export type {} from "@deepseek-ai/dsh-user-questions/types";
export type {} from "@deepseek-ai/dsh-api-session-controller/types";

/**
 * The carrier's Client-facing types, re-exported so a business package names one
 * assembly package instead of both this facade and the Connection plugin. Type-only:
 * the carrier's runtime values stay behind their own module edge.
 */
export type {
  ConnectionHandle,
  ConnectionSinks,
  ContentBlock,
  MessageId,
  RpcId,
  RpcRequest,
  RpcResponse,
  RpcResult,
  SessionId,
  StreamChunk,
} from "@deepseek-ai/dsh-client-connection/client";
export type {} from "@deepseek-ai/dsh-api-gateway/client";

// Credential state vocabulary for the credentials namespace (values never ride it).
export type { CredentialInfo } from "@deepseek-ai/dsh-credentials/types";
// Redacted namespace vocabulary for the settings namespace (secrets never ride
// it). It travels with its seam, whose `./types` the Client face already reads.
export type {
  SettingsDescribeValue,
  SettingsNamespaceView,
  SettingsPathOpView,
  SettingsSecretView,
} from "@deepseek-ai/dsh-settings/types";
// Provider registry and discovery vocabulary for the llm namespace.
export type {
  LlmConfigurableProvider,
  LlmDiscoveredModel,
  LlmModelDiscoveryRequest,
  LlmProviderInfo,
} from "@deepseek-ai/dsh-llm/types";
// Reference-discovery result vocabulary for the fileReferences namespace.
export type { FileReferenceCandidate } from "@deepseek-ai/dsh-file-reference/types";

// The Remote failure vocabulary, re-exported so business packages keep naming
// this assembly alone. Types only: a value export would make spec imports load
// this module's owner /remote artifacts; specs take RemoteError from
// dsh-client-test-runtime instead.
export type {
  RemoteErrorCode,
  RemoteErrorDetailsMap,
  RemoteFailure,
  RemoteResult,
} from "@deepseek-ai/dsh-typert-protocol";
export type { RemoteHostFacts } from "@deepseek-ai/dsh-api-gateway/client";

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Generated Remote namespaces selected by this Client assembly. */
    remote: ClientRemote;
  }
}

/** Required service: the typed Client Remote contribution mount. */
export const inject = ["remote"];

/**
 * Mount the Host capabilities explicitly selected for this Client assembly.
 * @param ctx - Client Cordis root carrying the typed API service.
 * @returns disposer after every selected Remote namespace is ready.
 */
export async function apply(ctx: Context): Promise<() => Promise<void>> {
  const disposers: Array<() => Promise<void>> = [];
  try {
    for (const contribution of [
      commandsRemote,
      settingsControllerRemote,
      llmRemote,
      fileUploadsRemote,
      permissionPresetsRemote,
      subagentsRemote,
      sessionRemote,
      workspaceRemote,
      workspaceFilesRemote,
      terminalRemote,
      officeToPdfRemote,
      userQuestionsRemote,
    ]) {
      disposers.push(await ctx.remote.$mount(contribution));
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) await dispose();
    throw error;
  }
  // Unwound in reverse mount order, so a namespace never outlives one mounted
  // after it.
  return async () => {
    for (const dispose of disposers.reverse()) await dispose();
  };
}
