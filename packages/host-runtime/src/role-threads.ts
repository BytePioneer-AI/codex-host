import {
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  threadRoleSnapshotSchema,
  type AgentRole,
} from "@codexhost/shared-contracts";
import {
  decodeCreateRoute,
  encodeExternalTransportSelection,
  type JsonObject,
  type JsonRpcRequest,
} from "@codexhost/protocol-core";

export function roleSnapshot(role: AgentRole) {
  return threadRoleSnapshotSchema.parse(role);
}

export function roleInstructions(role: AgentRole): string {
  const name = role.name
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<codexhost_role slug="${role.slug}" name="${name}">\n${role.instructions}\n</codexhost_role>`;
}

export function roleThreadStartup(role: AgentRole) {
  return { roleSnapshot: roleSnapshot(role), pendingInjectedText: [roleInstructions(role)] };
}

/** Preserve explicit native selections and encoded external selections; fill only missing choices. */
export function roleThreadParams(
  request: JsonRpcRequest,
  params: JsonObject,
  role: AgentRole,
): JsonObject {
  const route = decodeCreateRoute(request);
  const externalRoute = route && route.harnessId !== "codex" ? route : undefined;
  const harnessId =
    externalRoute?.harnessId ??
    (typeof params.harnessId === "string" ? params.harnessId : role.harnessId);
  const model = (externalRoute ? undefined : params.model) ?? role.model;
  const config =
    params.config && typeof params.config === "object" && !Array.isArray(params.config)
      ? params.config
      : {};
  const explicitThinking = params.thinkingOptionId ?? config.model_reasoning_effort;
  const thinking = explicitThinking ?? role.thinkingOptionId;
  const { harnessId: _harness, thinkingOptionId: _thinking, ...nativeParams } = params;
  if (harnessId === "codex") {
    return {
      ...nativeParams,
      ...(model === undefined ? {} : { model }),
      ...(thinking === undefined
        ? {}
        : { config: { ...config, model_reasoning_effort: thinking } }),
    };
  }
  const selectedModel =
    externalRoute?.model ??
    (model === undefined
      ? undefined
      : harnessModelRefSchema.parse(typeof model === "string" ? { id: model } : model));
  const selectedThinking =
    externalRoute?.thinkingOptionId ??
    (thinking === undefined ? undefined : harnessThinkingOptionIdSchema.parse(thinking));
  return {
    ...nativeParams,
    model: encodeExternalTransportSelection(harnessId, {
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(selectedThinking ? { thinkingOptionId: selectedThinking } : {}),
      ...(externalRoute?.permissionModeId
        ? { permissionModeId: externalRoute.permissionModeId }
        : {}),
      ...(externalRoute?.prewarm ? { prewarm: true } : {}),
    }),
  };
}
