import { Buffer } from "node:buffer";

import type { Model, Provider } from "@opencode-ai/sdk/v2";
import { compositeModelRefIds } from "@codexhost/harness-adapter";

import {
  catalogModelForRef,
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  harnessThinkingOptionSchema,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessThinkingOption,
  type HarnessThinkingOptionId,
} from "@codexhost/shared-contracts";

const MODEL_REF_PREFIX = "opencode-model-v1.";
const VARIANT_REF_PREFIX = "ocv.";
const ESCAPED_VARIANT_PREFIX = "ocv.esc:";
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u;
const HEX_BYTE_PATTERN = /^[0-9A-F]{2}$/u;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const OPENCODE_DEFAULT_VARIANT_ID = harnessThinkingOptionIdSchema.parse("ocv.default");
const DEFAULT_VARIANT_ID = OPENCODE_DEFAULT_VARIANT_ID;

export type OpenCodeVariantSelection =
  | { readonly kind: "unspecified" }
  | { readonly kind: "clear" }
  | { readonly kind: "variant"; readonly variant: string };

export interface OpenCodeNativeModelRef {
  providerID: string;
  modelID: string;
}

export interface OpenCodeProviderCatalog {
  all: Provider[];
  default: Record<string, string>;
  connected: string[];
}

function assertNonBlank(value: string, label: string): void {
  if (!value.trim()) throw new Error(`OpenCode ${label} must not be empty`);
}

function readableId({ providerID, modelID }: OpenCodeNativeModelRef): string {
  return `${providerID}/${modelID}`;
}

function legacyId({ providerID, modelID }: OpenCodeNativeModelRef): string {
  return (
    MODEL_REF_PREFIX + Buffer.from(JSON.stringify([providerID, modelID])).toString("base64url")
  );
}

export function openCodeModelIndex(models: OpenCodeNativeModelRef[]) {
  const entries = new Map(
    models.map((native) => [
      legacyId(native),
      {
        provider: native.providerID,
        model: native.modelID,
        native,
      },
    ]),
  );
  const ids = compositeModelRefIds([...entries.values()], ({ native }) => legacyId(native));
  const readable = new Set(models.map(readableId));
  const byLegacy = new Map<string, HarnessModelRef>();
  for (const [id, { native }] of ids) {
    byLegacy.set(legacyId(native), harnessModelRefSchema.parse({ id }));
  }
  const encode = (model: OpenCodeNativeModelRef): HarnessModelRef => {
    assertNonBlank(model.providerID, "Provider ID");
    assertNonBlank(model.modelID, "Model ID");
    const id = readableId(model);
    return (
      byLegacy.get(legacyId(model)) ??
      harnessModelRefSchema.parse({
        id: readable.has(id) ? legacyId(model) : id,
      })
    );
  };
  return { encode, ids, byLegacy };
}

export type OpenCodeModelIndex = ReturnType<typeof openCodeModelIndex>;

export interface OpenCodeModelCatalogSnapshot {
  readonly catalog: HarnessModelCatalog;
  readonly index: OpenCodeModelIndex;
}

export function encodeOpenCodeModelRef(
  model: OpenCodeNativeModelRef,
  index?: OpenCodeModelIndex,
): HarnessModelRef {
  if (index) return index.encode(model);
  assertNonBlank(model.providerID, "Provider ID");
  assertNonBlank(model.modelID, "Model ID");
  return harnessModelRefSchema.parse({ id: readableId(model) });
}

export function decodeOpenCodeModelRef(
  ref: HarnessModelRef,
  index: OpenCodeModelIndex,
): OpenCodeNativeModelRef {
  const model = !ref.serviceTier && index.ids.get(ref.id)?.native;
  if (!model) throw new Error("OpenCode Model is absent from the connected Provider catalog");
  return model;
}

export function normalizeStoredOpenCodeModelRef(ref: HarnessModelRef, index: OpenCodeModelIndex) {
  return ref.serviceTier ? undefined : index.byLegacy.get(ref.id);
}

function isUnreservedByte(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    (byte >= 0x30 && byte <= 0x39) || // 0-9
    byte === 0x2d || // -
    byte === 0x2e || // .
    byte === 0x5f || // _
    byte === 0x7e // ~
  );
}

function percentEncodeUtf8(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  let encoded = "";
  for (const byte of bytes) {
    encoded += isUnreservedByte(byte)
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return encoded;
}

function percentDecodeUtf8(encoded: string): string | undefined {
  if (!encoded) return undefined;
  const bytes: number[] = [];
  for (let index = 0; index < encoded.length; index += 1) {
    const code = encoded.charCodeAt(index);
    if (code === 0x25) {
      if (index + 2 >= encoded.length) return undefined;
      const hex = encoded.slice(index + 1, index + 3);
      if (!HEX_BYTE_PATTERN.test(hex)) return undefined;
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
      continue;
    }
    if (code > 0x7f || !isUnreservedByte(code)) return undefined;
    bytes.push(code);
  }
  try {
    return UTF8_DECODER.decode(Uint8Array.from(bytes));
  } catch {
    return undefined;
  }
}

function hasInvalidVariantCharacters(value: string): boolean {
  return /\p{Cc}/u.test(value) || /[\uD800-\uDFFF]/u.test(value);
}

function needsVariantEscape(variant: string): boolean {
  return variant.startsWith(VARIANT_REF_PREFIX);
}

export function encodeOpenCodeVariant(variant: string | undefined): HarnessThinkingOptionId {
  if (variant === undefined) return DEFAULT_VARIANT_ID;
  assertNonBlank(variant, "Model variant");
  if (hasInvalidVariantCharacters(variant)) {
    throw new Error("OpenCode Model variant contains invalid characters");
  }
  const id = needsVariantEscape(variant)
    ? `${ESCAPED_VARIANT_PREFIX}${percentEncodeUtf8(variant)}`
    : variant;
  return harnessThinkingOptionIdSchema.parse(id);
}

export function tryEncodeOpenCodeVariant(
  variant: string | undefined,
): HarnessThinkingOptionId | undefined {
  try {
    return encodeOpenCodeVariant(variant);
  } catch {
    return undefined;
  }
}

export function decodeOpenCodeVariant(id: HarnessThinkingOptionId): string | undefined {
  const parsed = harnessThinkingOptionIdSchema.parse(id);
  if (parsed === DEFAULT_VARIANT_ID) return undefined;
  if (parsed.startsWith(ESCAPED_VARIANT_PREFIX)) {
    const encoded = parsed.slice(ESCAPED_VARIANT_PREFIX.length);
    const variant = percentDecodeUtf8(encoded);
    if (
      !variant ||
      !variant.trim() ||
      !needsVariantEscape(variant) ||
      hasInvalidVariantCharacters(variant)
    ) {
      throw new Error("OpenCode Thinking option is malformed");
    }
    let canonical: HarnessThinkingOptionId;
    try {
      canonical = encodeOpenCodeVariant(variant);
    } catch {
      throw new Error("OpenCode Thinking option is malformed");
    }
    if (canonical !== parsed) {
      throw new Error("OpenCode Thinking option is malformed");
    }
    return variant;
  }
  if (parsed.startsWith(VARIANT_REF_PREFIX)) {
    throw new Error("OpenCode Thinking option is malformed");
  }
  return parsed;
}

export function resolveOpenCodeVariantSelection(
  thinkingOptionId: HarnessThinkingOptionId | undefined,
): OpenCodeVariantSelection {
  if (thinkingOptionId === undefined) return { kind: "unspecified" };
  const variant = decodeOpenCodeVariant(thinkingOptionId);
  return variant === undefined ? { kind: "clear" } : { kind: "variant", variant };
}

function decodeLegacyOpenCodeVariant(id: HarnessThinkingOptionId): string | undefined {
  if (
    !id.startsWith(VARIANT_REF_PREFIX) ||
    id === DEFAULT_VARIANT_ID ||
    id.startsWith(ESCAPED_VARIANT_PREFIX)
  ) {
    return undefined;
  }
  const encoded = id.slice(VARIANT_REF_PREFIX.length);
  if (!encoded || !BASE64URL_PATTERN.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) return undefined;
  let variant: string;
  try {
    variant = UTF8_DECODER.decode(bytes);
  } catch {
    return undefined;
  }
  if (
    !variant.trim() ||
    hasInvalidVariantCharacters(variant) ||
    Buffer.from(variant, "utf8").toString("base64url") !== encoded
  ) {
    return undefined;
  }
  return variant;
}

function isThinkingOptionSupportedInCatalog(
  id: HarnessThinkingOptionId,
  catalog: HarnessModelCatalog,
  model?: HarnessModelRef,
): boolean {
  if (model) {
    const entry = catalogModelForRef(catalog, model);
    return Boolean(entry?.supportedThinkingOptionIds?.includes(id));
  }
  return catalog.thinkingOptions.some((option) => option.id === id);
}

export function normalizeStoredOpenCodeThinkingOptionId(
  id: HarnessThinkingOptionId,
  catalog: HarnessModelCatalog,
  model?: HarnessModelRef,
): HarnessThinkingOptionId | undefined {
  const parsed = harnessThinkingOptionIdSchema.safeParse(id);
  if (!parsed.success) return undefined;
  const candidate = parsed.data;
  if (candidate === DEFAULT_VARIANT_ID) {
    return isThinkingOptionSupportedInCatalog(DEFAULT_VARIANT_ID, catalog, model)
      ? DEFAULT_VARIANT_ID
      : undefined;
  }
  if (isThinkingOptionSupportedInCatalog(candidate, catalog, model)) {
    return candidate;
  }
  const legacyVariant = decodeLegacyOpenCodeVariant(candidate);
  if (legacyVariant === undefined) return undefined;
  let normalized: HarnessThinkingOptionId;
  try {
    normalized = encodeOpenCodeVariant(legacyVariant);
  } catch {
    return undefined;
  }
  return isThinkingOptionSupportedInCatalog(normalized, catalog, model) ? normalized : undefined;
}

function variantOption(variant: string | undefined): HarnessThinkingOption {
  return harnessThinkingOptionSchema.parse({
    id: encodeOpenCodeVariant(variant),
    label: variant ?? "Default",
  });
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function modelsForConnectedProviders(catalog: OpenCodeProviderCatalog): Array<{
  provider: Provider;
  model: Model;
}> {
  const connected = new Set(catalog.connected);
  return catalog.all.flatMap((provider) =>
    connected.has(provider.id)
      ? Object.values(provider.models).map((model) => ({ provider, model }))
      : [],
  );
}

export function normalizeOpenCodeModelCatalog(
  catalog: OpenCodeProviderCatalog,
): OpenCodeModelCatalogSnapshot {
  const nativeModels = modelsForConnectedProviders(catalog);
  const index = openCodeModelIndex(
    nativeModels.map(({ provider, model }) => ({ providerID: provider.id, modelID: model.id })),
  );
  const variants = new Set<string>();
  for (const { model } of nativeModels) {
    for (const variant of Object.keys(model.variants ?? {})) variants.add(variant);
  }
  const thinkingOptions = [
    variantOption(undefined),
    ...[...variants].sort(compareText).flatMap((variant) => {
      const id = tryEncodeOpenCodeVariant(variant);
      return id ? [harnessThinkingOptionSchema.parse({ id, label: variant })] : [];
    }),
  ];
  const models = nativeModels
    .map(({ provider, model }) => ({
      ref: index.encode({ providerID: provider.id, modelID: model.id }),
      label: `${provider.name} / ${model.name}`,
      resolvedModelLabel: `${provider.id}/${model.id}`,
      supportedThinkingOptionIds: [
        DEFAULT_VARIANT_ID,
        ...Object.keys(model.variants ?? {})
          .sort(compareText)
          .flatMap((variant) => {
            const id = tryEncodeOpenCodeVariant(variant);
            return id ? [id] : [];
          }),
      ],
    }))
    .sort(
      (left, right) =>
        compareText(left.label, right.label) || compareText(left.ref.id, right.ref.id),
    );
  const defaultNative = catalog.connected
    .map((providerID) => ({ providerID, modelID: catalog.default[providerID] }))
    .find(
      (candidate): candidate is OpenCodeNativeModelRef =>
        typeof candidate.modelID === "string" && candidate.modelID.length > 0,
    );
  const defaultModel = defaultNative ? index.encode(defaultNative) : undefined;
  return {
    catalog: harnessModelCatalogSchema.parse({
      models,
      ...(defaultModel && models.some(({ ref }) => ref.id === defaultModel.id)
        ? { defaultModel }
        : {}),
      thinkingOptions,
      defaultThinkingOptionId: DEFAULT_VARIANT_ID,
    }),
    index,
  };
}

export function openCodeContextWindow(
  catalog: OpenCodeProviderCatalog,
  model: OpenCodeNativeModelRef,
): number | undefined {
  const provider = catalog.all.find(({ id }) => id === model.providerID);
  const context = provider?.models[model.modelID]?.limit.context;
  return typeof context === "number" && Number.isSafeInteger(context) && context > 0
    ? context
    : undefined;
}
