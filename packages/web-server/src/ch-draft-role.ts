import {
  ROLES_GET_METHOD,
  harnessModelRefFromKey,
  harnessModelRefKey,
  roleModelToSelectionKey,
  roleSlugSchema,
  rolesGetResultSchema,
} from "@codexhost/shared-contracts";
import type { ChHarnessCatalog, ModelSelection } from "./ch-harness-catalog.ts";
import type { ChHostClient } from "./ch-host-client.ts";
import { normalizeWebSelection } from "./harness-preferences.ts";
import { RpcError } from "./transport.ts";

/** Absent and `null` both mean "no Role"; anything else must be a valid slug. */
export function requestedRoleSlug(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  const parsed = roleSlugSchema.safeParse(value);
  if (!parsed.success) throw new RpcError("session/role-invalid", "Choose a valid Agent Role.");
  return parsed.data;
}

/** Draft selection from a Role: its Harness, its Model or that Harness's new-thread default. */
export async function resolveDraftRoleSelection(
  host: Pick<ChHostClient, "request">,
  harnessCatalog: Pick<ChHarnessCatalog, "models">,
  slug: string,
  preferences: Parameters<ChHarnessCatalog["models"]>[2],
  cwd?: string,
): Promise<{ selection: ModelSelection; thinkingCleared: boolean }> {
  const { role } = rolesGetResultSchema.parse(await host.request(ROLES_GET_METHOD, { slug }));
  if (!role)
    throw new RpcError("session/role-not-found", "This Agent Role no longer exists.", {
      roleSlug: slug,
    });
  const catalog = await harnessCatalog.models(false, undefined, preferences, role.harnessId);
  const fallback = catalog.default;
  if (fallback?.provider !== role.harnessId)
    throw new RpcError(
      "host/no-harness",
      "The Agent Role's Harness has no available models. Re-detect it in Connections.",
      { harnessId: role.harnessId },
    );
  const key = role.model ? roleModelToSelectionKey(role.model) : fallback.model;
  const normalized = await normalizeWebSelection(
    host,
    role.harnessId,
    harnessModelRefFromKey(key),
    role.thinkingOptionId,
    { cwd },
  );
  const model = normalized.model ? harnessModelRefKey(normalized.model) : key;
  const thinking = normalized.thinkingOptionId;
  const catalogModel = catalog.groups
    .find((group) => group.id === role.harnessId)
    ?.models.find(
      (candidate) =>
        candidate.id === model ||
        candidate.fastModel === model ||
        candidate.ultrafastModel === model,
    );
  const roleThinkingSupported =
    thinking !== undefined &&
    (catalogModel === undefined ||
      (role.harnessId !== "codex" && catalogModel.reasoning !== undefined) ||
      catalogModel.deferredThinkingValidation ||
      (catalogModel.reasoning?.efforts.some((option) => option.id === thinking) ?? false));
  const roleThinking = roleThinkingSupported ? thinking : undefined;
  const thinkingCleared = role.thinkingOptionId !== undefined && !roleThinkingSupported;
  const reasoningEffort =
    roleThinking ??
    (role.thinkingOptionId === undefined && model === fallback.model
      ? fallback.reasoningEffort
      : undefined);
  return {
    selection: {
      provider: role.harnessId,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    },
    thinkingCleared,
  };
}
