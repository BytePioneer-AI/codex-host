import { Buffer } from "node:buffer";

import type { Model, Provider } from "@opencode-ai/sdk/v2";
import { harnessModelRefSchema, harnessThinkingOptionIdSchema } from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  OPENCODE_DEFAULT_VARIANT_ID,
  decodeOpenCodeModelRef,
  decodeOpenCodeVariant,
  encodeOpenCodeVariant,
  normalizeOpenCodeModelCatalog,
  normalizeStoredOpenCodeModelRef,
  normalizeStoredOpenCodeThinkingOptionId,
  openCodeContextWindow,
  resolveOpenCodeVariantSelection,
} from "../src/model-catalog.js";

function model(id: string, variants: string[] = []): Model {
  return {
    id,
    providerID: "provider",
    api: { id, url: "https://example.test", npm: "synthetic" },
    name: id,
    capabilities: {
      temperature: true,
      reasoning: variants.length > 0,
      attachment: false,
      toolcall: true,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 200_000, output: 8_192 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2026-01-01",
    variants: Object.fromEntries(variants.map((variant) => [variant, {}])),
  };
}

function provider(id: string, connectedModels: Model[]): Provider {
  return {
    id,
    name: id.toUpperCase(),
    source: "config",
    env: [],
    options: {},
    models: Object.fromEntries(
      connectedModels.map((entry) => [entry.id, { ...entry, providerID: id }]),
    ),
  };
}

function legacy(providerID: string, modelID: string) {
  return harnessModelRefSchema.parse({
    id: `opencode-model-v1.${Buffer.from(JSON.stringify([providerID, modelID])).toString("base64url")}`,
  });
}

function legacyVariant(variant: string) {
  return harnessThinkingOptionIdSchema.parse(
    `ocv.${Buffer.from(variant, "utf8").toString("base64url")}`,
  );
}

describe("OpenCode Model catalog", () => {
  it.each([
    [{ providerID: "local/provider-一", modelID: "family/model-v1.2" }, "reasoning/high-一"],
    [{ providerID: "本地/提供方.v1", modelID: "系列/模型~高" }, "推理/高"],
    [{ providerID: "provider", modelID: "spaced" }, "high effort + max"],
    [{ providerID: "provider", modelID: "literal-default" }, "default"],
  ])(
    "round-trips exact Provider, Model, and native variant identities: %j",
    (native, variantId) => {
      const { providerID, modelID } = native;
      const { catalog, index } = normalizeOpenCodeModelCatalog({
        all: [provider(providerID, [model(modelID, [variantId])])],
        connected: [providerID],
        default: { [providerID]: modelID },
      });
      const ref = harnessModelRefSchema.parse({ id: `${providerID}/${modelID}` });
      const variant = encodeOpenCodeVariant(variantId);

      expect(catalog.defaultModel).toEqual(ref);
      expect(decodeOpenCodeModelRef(ref, index)).toEqual(native);
      const saved = legacy(providerID, modelID);
      expect(normalizeStoredOpenCodeModelRef(saved, index)).toEqual(ref);
      expect(() => decodeOpenCodeModelRef(saved, index)).toThrow("absent");
      expect(variant).toBe(variantId);
      expect(decodeOpenCodeVariant(variant)).toBe(variantId);
      expect(encodeOpenCodeVariant(undefined)).toBe(OPENCODE_DEFAULT_VARIANT_ID);
      expect(decodeOpenCodeVariant(OPENCODE_DEFAULT_VARIANT_ID)).toBeUndefined();
    },
  );

  it("publishes only connected Providers with exact per-Model variants", () => {
    const first = provider("alpha", [model("reasoner", ["high", "low"])]);
    const second = provider("beta", [model("plain")]);
    const catalog = { all: [second, first], connected: ["alpha"], default: { alpha: "reasoner" } };
    const { catalog: normalized } = normalizeOpenCodeModelCatalog(catalog);

    expect(normalized.models).toHaveLength(1);
    expect(normalized.models[0]?.label).toBe("ALPHA / reasoner");
    expect(normalized.models[0]?.supportedThinkingOptionIds).toEqual([
      OPENCODE_DEFAULT_VARIANT_ID,
      "high",
      "low",
    ]);
    expect(normalized.defaultModel).toEqual({ id: "alpha/reasoner" });
    expect(openCodeContextWindow(catalog, { providerID: "alpha", modelID: "reasoner" })).toBe(
      200_000,
    );
  });

  it("keeps unspecified default sentinel, literal default, and native ocv.* variants distinct", () => {
    const collidingVariants = [
      "default",
      "high",
      "ocv.default",
      "ocv.aGlnaA",
      "ocv.esc:ocv.default",
      "ocv.foo%20bar",
      "ocv.推理/高",
    ];
    const { catalog } = normalizeOpenCodeModelCatalog({
      all: [provider("alpha", [model("reasoner", collidingVariants)])],
      connected: ["alpha"],
      default: { alpha: "reasoner" },
    });

    expect(catalog.defaultThinkingOptionId).toBe("ocv.default");
    expect(catalog.thinkingOptions).toEqual(
      expect.arrayContaining([
        { id: "ocv.default", label: "Default" },
        { id: "default", label: "default" },
        { id: "high", label: "high" },
        { id: "ocv.esc:ocv.default", label: "ocv.default" },
        { id: "ocv.esc:ocv.aGlnaA", label: "ocv.aGlnaA" },
        { id: "ocv.esc:ocv.esc%3Aocv.default", label: "ocv.esc:ocv.default" },
        { id: "ocv.esc:ocv.foo%2520bar", label: "ocv.foo%20bar" },
        { id: "ocv.esc:ocv.%E6%8E%A8%E7%90%86%2F%E9%AB%98", label: "ocv.推理/高" },
      ]),
    );
    expect(new Set(catalog.thinkingOptions.map((option) => option.id)).size).toBe(
      collidingVariants.length + 1,
    );
    for (const nativeVariant of collidingVariants) {
      const encoded = encodeOpenCodeVariant(nativeVariant);
      expect(decodeOpenCodeVariant(encoded)).toBe(nativeVariant);
    }
  });

  it("skips variants whose escaped ocv.esc: ID exceeds 128 characters without failing the catalog", () => {
    const overlong = `ocv.${"高".repeat(14)}`;
    expect(() => encodeOpenCodeVariant(overlong)).toThrow();
    const { catalog } = normalizeOpenCodeModelCatalog({
      all: [provider("alpha", [model("reasoner", ["high", overlong, "ocv.default"])])],
      connected: ["alpha"],
      default: { alpha: "reasoner" },
    });
    expect(catalog.thinkingOptions.map((option) => option.id)).toEqual([
      "ocv.default",
      "high",
      "ocv.esc:ocv.default",
    ]);
    expect(catalog.models[0]?.supportedThinkingOptionIds).toEqual([
      "ocv.default",
      "high",
      "ocv.esc:ocv.default",
    ]);
  });

  it("strictly distinguishes unspecified, clear (ocv.default), and literal default selections", () => {
    expect(resolveOpenCodeVariantSelection(undefined)).toEqual({ kind: "unspecified" });
    expect(resolveOpenCodeVariantSelection(OPENCODE_DEFAULT_VARIANT_ID)).toEqual({
      kind: "clear",
    });
    expect(resolveOpenCodeVariantSelection(harnessThinkingOptionIdSchema.parse("default"))).toEqual(
      { kind: "variant", variant: "default" },
    );
    expect(resolveOpenCodeVariantSelection(encodeOpenCodeVariant("ocv.default"))).toEqual({
      kind: "variant",
      variant: "ocv.default",
    });
  });

  it("normalizes legacy ocv.<base64url> IDs and preserves ocv.default per target Model", () => {
    const { catalog } = normalizeOpenCodeModelCatalog({
      all: [
        provider("alpha", [
          model("with-default", ["default", "high", "ocv.default", "ocv.aGlnaA"]),
          model("without-default", ["low"]),
        ]),
      ],
      connected: ["alpha"],
      default: { alpha: "with-default" },
    });
    const withDefault = harnessModelRefSchema.parse({ id: "alpha/with-default" });
    const withoutDefault = harnessModelRefSchema.parse({ id: "alpha/without-default" });

    expect(
      normalizeStoredOpenCodeThinkingOptionId(OPENCODE_DEFAULT_VARIANT_ID, catalog, withDefault),
    ).toBe("ocv.default");
    expect(
      normalizeStoredOpenCodeThinkingOptionId(OPENCODE_DEFAULT_VARIANT_ID, catalog, withoutDefault),
    ).toBe("ocv.default");
    expect(
      normalizeStoredOpenCodeThinkingOptionId(legacyVariant("default"), catalog, withDefault),
    ).toBe("default");
    expect(
      normalizeStoredOpenCodeThinkingOptionId(legacyVariant("default"), catalog, withoutDefault),
    ).toBeUndefined();
    expect(
      normalizeStoredOpenCodeThinkingOptionId(legacyVariant("high"), catalog, withDefault),
    ).toBe("high");
    expect(
      normalizeStoredOpenCodeThinkingOptionId(legacyVariant("high"), catalog, withoutDefault),
    ).toBeUndefined();
    expect(
      normalizeStoredOpenCodeThinkingOptionId(legacyVariant("ocv.default"), catalog, withDefault),
    ).toBe("ocv.esc:ocv.default");
    expect(
      normalizeStoredOpenCodeThinkingOptionId(legacyVariant("ocv.aGlnaA"), catalog, withDefault),
    ).toBe("ocv.esc:ocv.aGlnaA");
    expect(
      normalizeStoredOpenCodeThinkingOptionId(
        harnessThinkingOptionIdSchema.parse("ocv.esc:ocv.default"),
        catalog,
        withDefault,
      ),
    ).toBe("ocv.esc:ocv.default");
    expect(
      normalizeStoredOpenCodeThinkingOptionId(
        harnessThinkingOptionIdSchema.parse("ocv.esc:ocv.default"),
        catalog,
        withoutDefault,
      ),
    ).toBeUndefined();

    // Without a target model, fall back to catalog.thinkingOptions.
    expect(normalizeStoredOpenCodeThinkingOptionId(legacyVariant("low"), catalog)).toBe("low");
    expect(normalizeStoredOpenCodeThinkingOptionId(legacyVariant("default"), catalog)).toBe(
      "default",
    );
    expect(normalizeStoredOpenCodeThinkingOptionId(OPENCODE_DEFAULT_VARIANT_ID, catalog)).toBe(
      "ocv.default",
    );
    expect(
      normalizeStoredOpenCodeThinkingOptionId(legacyVariant("missing"), catalog),
    ).toBeUndefined();
    // Unknown model ref is rejected even for ocv.default.
    expect(
      normalizeStoredOpenCodeThinkingOptionId(
        OPENCODE_DEFAULT_VARIANT_ID,
        catalog,
        harnessModelRefSchema.parse({ id: "alpha/unknown" }),
      ),
    ).toBeUndefined();
  });

  it.each([
    "ocv.",
    "ocv.aGlnaA=",
    "ocv.aGlnaB",
    "ocv.not+b64/",
    "ocv.ICA",
    "ocv._w",
    "ocv.Cg",
    "ocv.esc:",
    "ocv.esc:high",
    "ocv.esc:ocv.esc%3afoo",
    "ocv.esc:ocv.%FF",
    "foreign.high",
  ])("rejects malformed or unsupported stored Thinking ID %s", (raw) => {
    const { catalog } = normalizeOpenCodeModelCatalog({
      all: [provider("alpha", [model("reasoner", ["high", "default", "ocv.default"])])],
      connected: ["alpha"],
      default: { alpha: "reasoner" },
    });
    const id = harnessThinkingOptionIdSchema.parse(raw);
    expect(normalizeStoredOpenCodeThinkingOptionId(id, catalog)).toBeUndefined();
    expect(
      normalizeStoredOpenCodeThinkingOptionId(
        id,
        catalog,
        harnessModelRefSchema.parse({ id: "alpha/reasoner" }),
      ),
    ).toBeUndefined();
    if (raw.startsWith("ocv.")) {
      expect(() => decodeOpenCodeVariant(id)).toThrow("malformed");
    }
  });

  it("uses the old encoding only for colliding catalog entries", () => {
    const { catalog, index } = normalizeOpenCodeModelCatalog({
      all: [
        provider("team", [model("proxy/model"), model("plain")]),
        provider("team/proxy", [model("model")]),
      ],
      connected: ["team", "team/proxy"],
      default: { team: "proxy/model" },
    });
    const first = legacy("team", "proxy/model");
    const second = legacy("team/proxy", "model");
    expect(catalog.models.map(({ ref }) => ref.id)).toEqual(
      expect.arrayContaining([first.id, second.id, "team/plain"]),
    );
    expect(catalog.defaultModel).toEqual(first);
    expect(decodeOpenCodeModelRef(first, index)).toEqual({
      providerID: "team",
      modelID: "proxy/model",
    });
    expect(decodeOpenCodeModelRef(second, index)).toEqual({
      providerID: "team/proxy",
      modelID: "model",
    });
    expect(() =>
      decodeOpenCodeModelRef(harnessModelRefSchema.parse({ id: "team/proxy/model" }), index),
    ).toThrow("absent");
  });

  it.each([
    "other-model-v1.value",
    "opencode-model-v1.bm90LWpzb24",
    `${legacy("provider", "model").id}=`,
  ])("rejects invalid stored Ref %s", (id) => {
    const { index } = normalizeOpenCodeModelCatalog({
      all: [provider("provider", [model("model")])],
      connected: ["provider"],
      default: {},
    });
    expect(
      normalizeStoredOpenCodeModelRef(harnessModelRefSchema.parse({ id }), index),
    ).toBeUndefined();
  });
});
