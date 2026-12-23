import {
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  parseRoleModelRef,
  roleSlugSchema,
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

/**
 * Optional Role identity on Thread reads and lists, matching `/v1/group/list` members:
 * each field is emitted only when present and valid, never as null or an empty string.
 */
export function threadRoleFields(snapshot: unknown): { roleSlug?: string; roleName?: string } {
  if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) return {};
  const { slug, name } = snapshot as { slug?: unknown; name?: unknown };
  const parsedSlug = roleSlugSchema.safeParse(slug);
  const roleName = typeof name === "string" && name.trim().length > 0 ? name : undefined;
  return {
    ...(parsedSlug.success ? { roleSlug: parsedSlug.data } : {}),
    ...(roleName !== undefined ? { roleName } : {}),
  };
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
  const hasExplicitModel =
    params.model !== undefined &&
    params.model !== null &&
    (typeof params.model !== "string" || params.model.trim().length > 0);
  const harnessId =
    externalRoute?.harnessId ??
    (typeof params.harnessId === "string"
      ? params.harnessId
      : hasExplicitModel
        ? "codex"
        : role.harnessId);
  const sameHarness = harnessId === role.harnessId;
  const model =
    (externalRoute ? undefined : params.model) ?? (sameHarness ? role.model : undefined);
  const config =
    params.config && typeof params.config === "object" && !Array.isArray(params.config)
      ? params.config
      : {};
  const thinkingCleared = params.thinkingOptionId === null;
  const explicitThinking = thinkingCleared
    ? undefined
    : (params.thinkingOptionId ?? config.model_reasoning_effort);
  const thinking = thinkingCleared
    ? undefined
    : (explicitThinking ?? (sameHarness ? role.thinkingOptionId : undefined));
  const { harnessId: _harness, thinkingOptionId: _thinking, ...nativeParams } = params;
  if (harnessId === "codex") {
    let codexModelFields: JsonObject = {};
    if (typeof model === "string") {
      const ref = parseRoleModelRef(model);
      codexModelFields = {
        model: ref.id,
        ...(ref.serviceTier === undefined ? {} : { serviceTier: ref.serviceTier }),
      };
    } else if (model !== undefined) {
      codexModelFields = { model };
    }
    return {
      ...nativeParams,
      ...codexModelFields,
      ...(thinking === undefined
        ? {}
        : { config: { ...config, model_reasoning_effort: thinking } }),
    };
  }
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
      ...(externalRoute?.prewarm ? { prewarm: true } : {}),
    }),
  };
}
