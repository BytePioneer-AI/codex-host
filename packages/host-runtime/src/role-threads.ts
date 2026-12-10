import {
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  parseRoleModelRef,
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
  const codexRoleRoute =
    route && route.harnessId === "codex" && route.roleSlug !== undefined ? route : undefined;
  const hasExplicitModel =
    !codexRoleRoute &&
    params.model !== undefined &&
    params.model !== null &&
    (typeof params.model !== "string" || params.model.trim().length > 0);
  const harnessId =
    externalRoute?.harnessId ??
    (codexRoleRoute
      ? "codex"
      : typeof params.harnessId === "string"
        ? params.harnessId
        : hasExplicitModel
          ? "codex"
          : role.harnessId);
  const sameHarness = harnessId === role.harnessId;
  const rawConfig =
    params.config && typeof params.config === "object" && !Array.isArray(params.config)
      ? params.config
      : undefined;
  const strippedConfigModel =
    rawConfig !== undefined &&
    typeof rawConfig.model === "string" &&
    rawConfig.model.startsWith("codexhost/");
  const config: JsonObject = strippedConfigModel
    ? Object.fromEntries(Object.entries(rawConfig).filter(([key]) => key !== "model"))
    : (rawConfig ?? {});
  const thinkingCleared = params.thinkingOptionId === null;
  const explicitThinking = thinkingCleared
    ? undefined
    : (params.thinkingOptionId ?? config.model_reasoning_effort);
  const thinking = thinkingCleared
    ? undefined
    : (explicitThinking ?? (sameHarness ? role.thinkingOptionId : undefined));
  const { harnessId: _harness, thinkingOptionId: _thinking, ...restParams } = params;
  const nativeParams: JsonObject = strippedConfigModel
    ? Object.keys(config).length > 0
      ? { ...restParams, config }
      : Object.fromEntries(Object.entries(restParams).filter(([key]) => key !== "config"))
    : restParams;
  if (harnessId === "codex") {
    const baseNativeParams: JsonObject = codexRoleRoute
      ? Object.fromEntries(Object.entries(nativeParams).filter(([key]) => key !== "model"))
      : nativeParams;
    let codexModelFields: JsonObject = {};
    if (codexRoleRoute?.model) {
      codexModelFields = {
        model: codexRoleRoute.model.id,
        ...(codexRoleRoute.model.serviceTier === undefined
          ? {}
          : { serviceTier: codexRoleRoute.model.serviceTier }),
      };
    } else {
      const model =
        (codexRoleRoute || externalRoute ? undefined : params.model) ??
        (sameHarness ? role.model : undefined);
      if (typeof model === "string") {
        const ref = parseRoleModelRef(model);
        codexModelFields = {
          model: ref.id,
          ...(ref.serviceTier === undefined ? {} : { serviceTier: ref.serviceTier }),
        };
      } else if (model !== undefined) {
        codexModelFields = { model };
      }
    }
    return {
      ...baseNativeParams,
      ...codexModelFields,
      ...(thinking === undefined
        ? {}
        : { config: { ...config, model_reasoning_effort: thinking } }),
    };
  }
  const model =
    (codexRoleRoute || externalRoute ? undefined : params.model) ??
    (sameHarness ? role.model : undefined);
  const selectedModel =
    externalRoute?.model ??
    (model === undefined
      ? undefined
      : typeof model === "string"
        ? parseRoleModelRef(model)
        : harnessModelRefSchema.parse(model));
  const selectedThinking = thinkingCleared
    ? undefined
    : (externalRoute?.thinkingOptionId ??
      (thinking === undefined ? undefined : harnessThinkingOptionIdSchema.parse(thinking)));
  return {
    ...nativeParams,
    model: encodeExternalTransportSelection(harnessId, {
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(selectedThinking ? { thinkingOptionId: selectedThinking } : {}),
      ...(externalRoute?.permissionModeId
        ? { permissionModeId: externalRoute.permissionModeId }
        : {}),
    }),
  };
}
