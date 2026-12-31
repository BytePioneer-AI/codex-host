import {
  HARNESS_MODEL_LABEL_MAX_LENGTH,
  HARNESS_PERMISSION_MODE_CATALOG_MAX_LENGTH,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  sameHarnessModelRef,
  type JsonObject,
} from "@codexhost/shared-contracts";
import {
  DelegationControlError,
  type HarnessInspectInput,
  type HarnessInspectResult,
} from "../delegation-types.js";
import { officialCodexModelRef } from "../official-codex-model-ref.js";
import {
  CODEX_APPROVE_FOR_ME_MODE,
  CODEX_DANGER_FULL_ACCESS_PROFILE,
  CODEX_READ_ONLY_PROFILE,
  CODEX_WORKSPACE_PROFILE,
  canSelectCodexApproveForMe,
} from "./native-permission-presets.js";
import { OfficialAdmissionError } from "./official-work-gate.js";

export const OFFICIAL_MODEL_LIST_TIMEOUT_MS = 8_000;
export const OFFICIAL_AUX_REQUEST_TIMEOUT_MS = 5_000;

const OFFICIAL_THINKING_LABELS = new Map([
  ["none", "None"],
  ["minimal", "Minimal"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Extra High"],
  ["max", "Max"],
  ["ultra", "Ultra"],
]);

const OFFICIAL_PERMISSION_LABELS = new Map([
  [CODEX_READ_ONLY_PROFILE, "Read only"],
  [CODEX_WORKSPACE_PROFILE, "Workspace write"],
  [CODEX_DANGER_FULL_ACCESS_PROFILE, "Full access"],
]);

const REQUEST_TIMED_OUT = Symbol("official-request-timed-out");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNonOfficialEndpointUrl(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || !URL.canParse(trimmed)) return false;
  const endpoint = new URL(trimmed);
  if (!["http:", "https:"].includes(endpoint.protocol)) return false;
  const hostname = endpoint.hostname.replace(/\.$/u, "").toLowerCase();
  return !["openai.com", "chatgpt.com"].some(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
  );
}

/**
 * Whether `config/read` declares an independent third-party relay or custom
 * provider endpoint rather than the default official OpenAI service.
 */
export function hasCustomCodexRelayConfig(config: Record<string, unknown> | undefined): boolean {
  if (!config) return false;
  if (isNonOfficialEndpointUrl(config.openai_base_url)) return true;
  const providerId = typeof config.model_provider === "string" ? config.model_provider.trim() : "";
  if (!providerId || ["openai", "cc-switch-official", "codexhost"].includes(providerId)) {
    return false;
  }
  const providers = isRecord(config.model_providers) ? config.model_providers : undefined;
  const provider = providers && isRecord(providers[providerId]) ? providers[providerId] : undefined;
  return provider !== undefined && isNonOfficialEndpointUrl(provider.base_url);
}

type OfficialRequestFn = (method: string, params: JsonObject) => Promise<JsonObject>;

async function requestOfficialWithTimeout(
  requestOfficial: OfficialRequestFn,
  method: string,
  params: JsonObject,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<JsonObject> {
  const pending = requestOfficial(method, params);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      pending,
      new Promise<typeof REQUEST_TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(REQUEST_TIMED_OUT), timeoutMs);
      }),
    ]);
    if (outcome === REQUEST_TIMED_OUT) {
      void pending.catch(() => undefined);
      throw new Error(timeoutMessage);
    }
    return outcome;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface InspectOfficialCodexOptions {
  readonly input: HarnessInspectInput;
  readonly requestOfficial: OfficialRequestFn;
  readonly modelListTimeoutMs?: number;
  readonly auxRequestTimeoutMs?: number;
}

export async function inspectOfficialCodexTarget({
  input,
  requestOfficial,
  modelListTimeoutMs = OFFICIAL_MODEL_LIST_TIMEOUT_MS,
  auxRequestTimeoutMs = OFFICIAL_AUX_REQUEST_TIMEOUT_MS,
}: InspectOfficialCodexOptions): Promise<HarnessInspectResult> {
  let modelListError: string | undefined;
  let data: unknown[] = [];
  try {
    const response = await requestOfficialWithTimeout(
      requestOfficial,
      "model/list",
      {},
      modelListTimeoutMs,
      "Official Codex model/list timed out.",
    );
    if (isRecord(response.error)) {
      modelListError =
        typeof response.error.message === "string" && response.error.message.trim().length > 0
          ? response.error.message.trim()
          : "Official Model catalog could not be read";
    } else {
      const result = isRecord(response.result) ? response.result : null;
      data = result && Array.isArray(result.data) ? result.data : [];
    }
  } catch (error) {
    if (error instanceof OfficialAdmissionError) throw error;
    modelListError = errorMessage(error) || "Official Model catalog could not be read";
  }

  // Ask the official runtime whether an account is present instead of reading
  // auth.json: credentials may live in a keyring, the environment, or a
  // provider that needs no OpenAI auth.
  let accountResponse: JsonObject | undefined;
  try {
    accountResponse = await requestOfficialWithTimeout(
      requestOfficial,
      "account/read",
      { refreshToken: false },
      auxRequestTimeoutMs,
      "Official Codex account/read timed out.",
    );
  } catch (error) {
    if (error instanceof OfficialAdmissionError) throw error;
    accountResponse = undefined;
  }
  const account =
    isRecord(accountResponse) && isRecord(accountResponse.result) ? accountResponse.result : null;
  const requiresOpenaiAuthWithoutAccount =
    account?.requiresOpenaiAuth === true && account.account === null;

  const thinkingById = new Map<ReturnType<typeof harnessThinkingOptionIdSchema.parse>, string>();
  const models = data.flatMap((candidate) => {
    if (
      !isRecord(candidate) ||
      typeof candidate.model !== "string" ||
      candidate.model.length === 0
    ) {
      return [];
    }
    const supportedThinkingOptionIds = Array.isArray(candidate.supportedReasoningEfforts)
      ? candidate.supportedReasoningEfforts.flatMap((option) => {
          if (
            !isRecord(option) ||
            typeof option.reasoningEffort !== "string" ||
            !option.reasoningEffort.trim()
          ) {
            return [];
          }
          const id = harnessThinkingOptionIdSchema.safeParse(option.reasoningEffort);
          if (!id.success) return [];
          thinkingById.set(id.data, OFFICIAL_THINKING_LABELS.get(id.data) ?? id.data);
          return [id.data];
        })
      : [];
    const serviceTiers = Array.isArray(candidate.serviceTiers)
      ? candidate.serviceTiers.flatMap((tier) => (isRecord(tier) ? [tier.id] : []))
      : [];
    const label =
      typeof candidate.displayName === "string" && candidate.displayName.trim()
        ? candidate.displayName
        : candidate.model;
    const boundedLabel = label
      .slice(0, HARNESS_MODEL_LABEL_MAX_LENGTH)
      .replace(/[\uD800-\uDBFF]$/u, "");
    const model = {
      ref: officialCodexModelRef(candidate.model),
      label: boundedLabel.trim() ? boundedLabel : "Codex",
      ...(supportedThinkingOptionIds.length > 0 ? { supportedThinkingOptionIds } : {}),
    };
    const selections = [
      {
        ...model,
        ...(serviceTiers.includes("priority")
          ? { fastModel: officialCodexModelRef(candidate.model, "priority") }
          : {}),
      },
    ];
    if (serviceTiers.includes("ultrafast")) {
      const suffix = " · Ultrafast";
      const ultrafastLabel = model.label
        .slice(0, HARNESS_MODEL_LABEL_MAX_LENGTH - suffix.length)
        .replace(/[\uD800-\uDBFF]$/u, "");
      selections.push({
        ...model,
        ref: officialCodexModelRef(candidate.model, "ultrafast"),
        label: ultrafastLabel + suffix,
      });
    }
    return selections;
  });

  const authRequiredResult = (): HarnessInspectResult => ({
    harnessId: input.harnessId,
    inspection: {
      status: "unavailable",
      error: {
        code: "authenticationRequired",
        message: "Official Codex is not logged in. Run `codex login`, then try again.",
        retryable: false,
      },
    },
  });

  if (modelListError === undefined && models.length > 0 && requiresOpenaiAuthWithoutAccount) {
    return authRequiredResult();
  }

  let configResponse: JsonObject | undefined;
  try {
    configResponse = await requestOfficialWithTimeout(
      requestOfficial,
      "config/read",
      {
        includeLayers: false,
        ...(input.cwd ? { cwd: input.cwd } : {}),
      },
      auxRequestTimeoutMs,
      "Official Codex config/read timed out.",
    );
  } catch (error) {
    if (error instanceof OfficialAdmissionError) throw error;
    configResponse = undefined;
  }

  const configResult =
    isRecord(configResponse) &&
    !isRecord(configResponse.error) &&
    isRecord(configResponse.result) &&
    isRecord(configResponse.result.config)
      ? configResponse.result.config
      : undefined;

  // Keep blocking unauthenticated default official OpenAI usage even when
  // config.toml specifies a model; only an explicit custom relay bypasses it.
  if (requiresOpenaiAuthWithoutAccount && !hasCustomCodexRelayConfig(configResult)) {
    return authRequiredResult();
  }

  const configuredModelId =
    typeof configResult?.model === "string" && configResult.model.trim().length > 0
      ? configResult.model.trim()
      : undefined;
  const configuredThinkingRaw =
    typeof configResult?.model_reasoning_effort === "string" &&
    configResult.model_reasoning_effort.trim().length > 0
      ? configResult.model_reasoning_effort.trim()
      : undefined;
  const configuredThinkingParsed =
    configuredThinkingRaw !== undefined
      ? harnessThinkingOptionIdSchema.safeParse(configuredThinkingRaw)
      : undefined;
  const configuredThinking = configuredThinkingParsed?.success
    ? configuredThinkingParsed.data
    : undefined;
  const configuredRefResult =
    configuredModelId !== undefined
      ? harnessModelRefSchema.safeParse({ id: configuredModelId })
      : undefined;
  const configuredRef = configuredRefResult?.success ? configuredRefResult.data : undefined;
  if (
    configuredRef &&
    !models.some((candidate) => sameHarnessModelRef(candidate.ref, configuredRef))
  ) {
    const boundedLabel = configuredRef.id
      .slice(0, HARNESS_MODEL_LABEL_MAX_LENGTH)
      .replace(/[\uD800-\uDBFF]$/u, "");
    models.unshift({
      ref: configuredRef,
      label: boundedLabel.trim() ? boundedLabel : "Codex",
    });
  }

  if (modelListError !== undefined && models.length === 0) {
    throw new DelegationControlError("DELEGATION_FAILED", modelListError);
  }

  const defaultEntry = data.find(
    (candidate) => isRecord(candidate) && candidate.isDefault === true,
  );
  const defaultModel =
    configuredRef ??
    (isRecord(defaultEntry) && typeof defaultEntry.model === "string"
      ? officialCodexModelRef(defaultEntry.model)
      : undefined);
  const defaultModelEntry =
    (defaultModel
      ? data.find((candidate) => isRecord(candidate) && candidate.model === defaultModel.id)
      : undefined) ?? defaultEntry;
  const modelDefaultThinkingRaw =
    isRecord(defaultModelEntry) &&
    typeof defaultModelEntry.defaultReasoningEffort === "string" &&
    defaultModelEntry.defaultReasoningEffort.trim().length > 0
      ? defaultModelEntry.defaultReasoningEffort.trim()
      : undefined;
  const modelDefaultThinkingParsed =
    modelDefaultThinkingRaw !== undefined
      ? harnessThinkingOptionIdSchema.safeParse(modelDefaultThinkingRaw)
      : undefined;
  const modelDefaultThinking = modelDefaultThinkingParsed?.success
    ? modelDefaultThinkingParsed.data
    : undefined;
  const defaultCatalogModel = defaultModel
    ? models.find((candidate) => sameHarnessModelRef(candidate.ref, defaultModel))
    : undefined;
  const defaultSupportedThinking = defaultCatalogModel?.supportedThinkingOptionIds;
  const configuredThinkingSupportedByDefault =
    configuredThinking !== undefined &&
    thinkingById.has(configuredThinking) &&
    (defaultSupportedThinking === undefined ||
      defaultSupportedThinking.length === 0 ||
      defaultSupportedThinking.includes(configuredThinking));
  const defaultThinkingOptionId = configuredThinkingSupportedByDefault
    ? configuredThinking
    : modelDefaultThinking !== undefined && thinkingById.has(modelDefaultThinking)
      ? modelDefaultThinking
      : configuredThinking !== undefined && thinkingById.has(configuredThinking)
        ? configuredThinking
        : undefined;

  return {
    harnessId: input.harnessId,
    inspection: {
      status: "ready",
      catalog: {
        models,
        ...(defaultModel ? { defaultModel } : {}),
        thinkingOptions: [...thinkingById].map(([id, label]) => ({ id, label })),
        ...(defaultThinkingOptionId ? { defaultThinkingOptionId } : {}),
      },
      capabilities: {
        configuration: {
          selectModel: models.length > 0,
          selectThinkingOption: thinkingById.size > 0,
          selectPermissionMode: false,
          permissionModeScope: "live",
        },
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
      },
    },
  };
}

export interface OfficialCodexPermissionModeDraft {
  readonly id: string;
  readonly label: string;
  readonly dangerous?: boolean;
  readonly description?: string;
}

export async function readOfficialCodexPermissionModes({
  cwd,
  requestOfficial,
  auxRequestTimeoutMs = OFFICIAL_AUX_REQUEST_TIMEOUT_MS,
}: {
  readonly cwd?: string;
  readonly requestOfficial: OfficialRequestFn;
  readonly auxRequestTimeoutMs?: number;
}): Promise<OfficialCodexPermissionModeDraft[]> {
  let response: JsonObject;
  try {
    response = await requestOfficialWithTimeout(
      requestOfficial,
      "permissionProfile/list",
      cwd ? { cwd } : {},
      auxRequestTimeoutMs,
      "Official Codex permissionProfile/list timed out.",
    );
  } catch (error) {
    if (error instanceof OfficialAdmissionError) throw error;
    return [];
  }
  if (isRecord(response.error)) return [];
  const profiles =
    isRecord(response.result) && Array.isArray(response.result.data)
      ? response.result.data.filter(
          (profile): profile is JsonObject => isRecord(profile) && profile.allowed === true,
        )
      : [];
  const modes: OfficialCodexPermissionModeDraft[] = profiles.flatMap((profile) => {
    if (typeof profile.id !== "string" || profile.id.length === 0) return [];
    return [
      {
        id: profile.id,
        label: OFFICIAL_PERMISSION_LABELS.get(profile.id) ?? profile.id.replace(/^:/u, ""),
        ...(profile.id === CODEX_DANGER_FULL_ACCESS_PROFILE ? { dangerous: true } : {}),
        ...(typeof profile.description === "string" && profile.description
          ? { description: profile.description }
          : {}),
      },
    ];
  });
  const workspaceIndex = modes.findIndex((mode) => mode.id === CODEX_WORKSPACE_PROFILE);
  if (workspaceIndex >= 0 && modes.length < HARNESS_PERMISSION_MODE_CATALOG_MAX_LENGTH) {
    try {
      const requirements = await requestOfficialWithTimeout(
        requestOfficial,
        "configRequirements/read",
        {},
        auxRequestTimeoutMs,
        "Official Codex configRequirements/read timed out.",
      );
      if (canSelectCodexApproveForMe(requirements.result)) {
        modes.splice(workspaceIndex + 1, 0, {
          id: CODEX_APPROVE_FOR_ME_MODE,
          label: "Approve for me",
          description: "Allow workspace edits and automatically review eligible approval requests.",
        });
      }
    } catch (error) {
      if (error instanceof OfficialAdmissionError) throw error;
    }
  }
  return modes;
}
