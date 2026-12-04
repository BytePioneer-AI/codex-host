import { describe, expect, it } from "vitest";
import {
  antigravityModelArguments,
  parseAntigravityAcpModelCatalog,
  parseAntigravityModels,
  readAcpEffectiveModelState,
  resolveAntigravityAcpModelSelection,
  splitAntigravityModelAndEffort,
} from "../src/model-catalog.js";
import type { AntigravityAcpConfigOption } from "../src/acp-types.js";

const models = [
  { modelId: "gemini-4-carbon", name: "Gemini 4" },
  { modelId: "claude-opus", name: "Claude Opus" },
];
const options: AntigravityAcpConfigOption[] = [
  {
    id: "model",
    name: "Model",
    currentValue: "gemini-4-carbon",
    options: models.map(({ modelId, name }) => ({ value: modelId, name })),
  },
  {
    id: "thought_level",
    name: "Thinking",
    currentValue: "xhigh",
    options: ["low", "medium", "high", "xhigh"].map((value) => ({
      value,
      name: value.toUpperCase(),
    })),
  },
];

describe("Antigravity model catalog", () => {
  it("preserves xhigh in CLI model suffixes, sorts reasoning options, and keeps single-variant models unsplit", () => {
    const catalog = parseAntigravityModels(
      "gemini-4-xhigh\tGemini 4 (XHigh)\ngemini-4-low\tGemini 4 (Low)\ngemini-4-high\tGemini 4 (High)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\nplain\tPlain\n",
    );
    expect(catalog.models[0]).toMatchObject({
      ref: { id: "gemini-4" },
      label: "Gemini 4",
      supportedThinkingOptionIds: ["low", "high", "xhigh"],
    });
    expect(catalog.models[1]).toEqual({
      ref: { id: "gpt-oss-120b-medium" },
      label: "GPT-OSS 120B (Medium)",
      resolvedModelLabel: "GPT-OSS 120B (Medium)",
    });
    expect(catalog.defaultThinkingOptionId).toBe("xhigh");
  });
  it("groups colon-delimited remote effort variants and leaves single-variant colon IDs unsplit", () => {
    const catalog = parseAntigravityModels(
      [
        "1-3/gemini-4-neon:xhigh\tGemini 4 Neon · 150agy (XHigh)",
        "1-3/gemini-4-neon:low\tGemini 4 Neon · 150agy (Low)",
        "1-3/gemini-4-neon:high\tGemini 4 Neon · 150agy (High)",
        "1-3/single-model:medium\tSingle Model · 150agy (Medium)",
        "1-3/gemini-4-hydrogen\tGemini 4 Hydrogen · 150agy",
      ].join("\n"),
    );
    expect(catalog.models[0]).toMatchObject({
      ref: { id: "1-3/gemini-4-neon" },
      label: "Gemini 4 Neon · 150agy",
      supportedThinkingOptionIds: ["low", "high", "xhigh"],
    });
    expect(catalog.models[1]).toEqual({
      ref: { id: "1-3/single-model:medium" },
      label: "Single Model · 150agy (Medium)",
      resolvedModelLabel: "Single Model · 150agy (Medium)",
    });
    expect(catalog.models[2]).toEqual({
      ref: { id: "1-3/gemini-4-hydrogen" },
      label: "Gemini 4 Hydrogen · 150agy",
      resolvedModelLabel: "Gemini 4 Hydrogen · 150agy",
    });
    expect(splitAntigravityModelAndEffort("1-3/gemini-4-neon:high")).toEqual({
      modelRef: { id: "1-3/gemini-4-neon" },
      effort: "high",
    });
    expect(antigravityModelArguments({ id: "1-3/gemini-4-neon:high" }, "high")).toEqual([
      "--model",
      "1-3/gemini-4-neon:high",
    ]);
    expect(antigravityModelArguments({ id: "1-3/gemini-4-neon" }, "high")).toEqual([
      "--model",
      "1-3/gemini-4-neon",
      "--effort",
      "high",
    ]);
  });
  it("reads native ACP model IDs without removing effort-like suffixes", () => {
    const catalog = parseAntigravityAcpModelCatalog([
      { modelId: "native-high", name: "Native High" },
    ]);
    expect(catalog.models[0]).toMatchObject({
      ref: { id: "native-high" },
      label: "Native High",
    });
    expect(catalog.models[0]).not.toHaveProperty("supportedThinkingOptionIds");
    expect(catalog.thinkingOptions).toEqual([]);
  });
  it("uses model and thought_level config directories as authoritative", () => {
    const catalog = parseAntigravityAcpModelCatalog([{ modelId: "stale", name: "Stale" }], options);
    expect(catalog.models.map(({ ref }) => ref.id)).toEqual(models.map(({ modelId }) => modelId));
    expect(catalog.defaultModel).toEqual({ id: "gemini-4-carbon" });
    expect(catalog.defaultThinkingOptionId).toBe("xhigh");
    expect(catalog.models[0]?.supportedThinkingOptionIds).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(catalog.models[1]).not.toHaveProperty("supportedThinkingOptionIds");
    expect(readAcpEffectiveModelState(options, catalog)).toEqual({
      effectiveModel: { id: "gemini-4-carbon" },
      resolvedModelLabel: "Gemini 4",
      effectiveThinkingOptionId: "xhigh",
      availableThinkingOptions: ["low", "medium", "high", "xhigh"].map((id) => ({
        id,
        label: id.toUpperCase(),
      })),
    });
  });
  it("clips thinking options to the current model's dynamic config", () => {
    const catalog = parseAntigravityAcpModelCatalog(models, options);
    const clipped = options.map((option) =>
      option.id === "thought_level"
        ? {
            ...option,
            currentValue: "low",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          }
        : option,
    );
    expect(readAcpEffectiveModelState(clipped, catalog)).toMatchObject({
      effectiveThinkingOptionId: "low",
      availableThinkingOptions: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
    });
    const disabled = clipped.map((option) =>
      option.id === "thought_level" ? { ...option, currentValue: "xhigh", options: [] } : option,
    );
    expect(readAcpEffectiveModelState(disabled, catalog).availableThinkingOptions).toEqual([]);
    expect(readAcpEffectiveModelState(disabled, catalog).effectiveThinkingOptionId).toBeUndefined();
  });
  it("falls back to catalog labels but clears thinking when config omits thought_level", () => {
    const catalog = parseAntigravityAcpModelCatalog(models, options);
    expect(
      readAcpEffectiveModelState(
        options.slice(0, 1).map((option) => ({ ...option, options: [] })),
        catalog,
      ),
    ).toMatchObject({
      effectiveModel: { id: "gemini-4-carbon" },
      resolvedModelLabel: "Gemini 4",
      availableThinkingOptions: [],
    });
    expect(readAcpEffectiveModelState([], catalog)).toEqual({ availableThinkingOptions: [] });
    expect(readAcpEffectiveModelState(undefined, catalog)).toEqual({});
  });
  it("assigns thinking only to the selected model, even when it is not first", () => {
    const switched = options.map((option) =>
      option.id === "model" ? { ...option, currentValue: "claude-opus" } : option,
    );
    const catalog = parseAntigravityAcpModelCatalog(models, switched);
    expect(catalog.defaultModel).toEqual({ id: "claude-opus" });
    expect(catalog.models[0]).not.toHaveProperty("supportedThinkingOptionIds");
    expect(catalog.models[1]?.supportedThinkingOptionIds).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
  });
  it("clears thinking after switching to a model without thought_level", () => {
    const catalog = parseAntigravityAcpModelCatalog(models, options);
    const switched: AntigravityAcpConfigOption[] = [
      {
        id: "model",
        name: "Model",
        currentValue: "claude-sonnet-4-6",
        options: [{ value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
      },
    ];
    expect(readAcpEffectiveModelState(switched, catalog)).toEqual({
      effectiveModel: { id: "claude-sonnet-4-6" },
      resolvedModelLabel: "Claude Sonnet 4.6",
      availableThinkingOptions: [],
    });
    const updatedCatalog = parseAntigravityAcpModelCatalog(models, switched);
    expect(updatedCatalog.models[0]).not.toHaveProperty("supportedThinkingOptionIds");
    expect(updatedCatalog.thinkingOptions).toEqual([]);
    expect(updatedCatalog.defaultThinkingOptionId).toBeUndefined();
  });
  it("resolves colon-delimited, grouped, and baked-in ACP model choices safely", () => {
    const groupedOptions = [
      { value: "gemini-4-neon-·-150agy", name: "Gemini 4 Neon · 150agy" },
      { value: "1-3/baked:high", name: "Baked · 150agy (High)" },
      { value: "1-3/baked:low", name: "Baked · 150agy (Low)" },
      { value: "1-3/sole:medium", name: "Sole · 150agy (Medium)" },
    ];
    const available = [
      { modelId: "1-3/gemini-4-neon:high", name: "Gemini 4 Neon · 150agy (High)" },
      { modelId: "1-3/gemini-4-neon:xhigh", name: "Gemini 4 Neon · 150agy (XHigh)" },
    ];

    expect(
      resolveAntigravityAcpModelSelection(groupedOptions, available, "1-3/gemini-4-neon:high"),
    ).toEqual({
      targetValue: "gemini-4-neon-·-150agy",
      impliedThinking: "high",
      bakedInThinking: false,
    });
    expect(
      resolveAntigravityAcpModelSelection(groupedOptions, available, "1-3/gemini-4-neon", "xhigh"),
    ).toEqual({
      targetValue: "gemini-4-neon-·-150agy",
      bakedInThinking: false,
    });
    expect(
      resolveAntigravityAcpModelSelection(groupedOptions, available, "1-3/baked", "high"),
    ).toEqual({
      targetValue: "1-3/baked:high",
      bakedInThinking: true,
    });
    expect(resolveAntigravityAcpModelSelection(groupedOptions, [], "1-3/baked-high")).toEqual({
      targetValue: "1-3/baked:high",
      bakedInThinking: true,
    });
    expect(
      resolveAntigravityAcpModelSelection(groupedOptions, [], "1-3/baked-high", "low"),
    ).toEqual({
      targetValue: "1-3/baked:low",
      bakedInThinking: true,
    });
    expect(
      resolveAntigravityAcpModelSelection(groupedOptions, [], "1-3/sole-xhigh"),
    ).toBeUndefined();
    expect(resolveAntigravityAcpModelSelection(groupedOptions, available, "1-3/sole")).toEqual({
      targetValue: "1-3/sole:medium",
      bakedInThinking: true,
    });
    expect(
      resolveAntigravityAcpModelSelection(
        [
          { value: "dup-a", name: "Gemini 4 Neon · 150agy" },
          { value: "dup-b", name: "Gemini 4 Neon · 150agy" },
        ],
        available,
        "1-3/gemini-4-neon:high",
      ),
    ).toBeUndefined();
    expect(
      resolveAntigravityAcpModelSelection(groupedOptions, available, "1-3/missing:high"),
    ).toBeUndefined();
  });
  it("preserves base model IDs ending in effort words when resolving ACP options", () => {
    const bakedOptions = [
      { value: "1-3/baked", name: "Baked" },
      { value: "1-3/baked:low", name: "Baked (Low)" },
      { value: "1-3/baked:high", name: "Baked (High)" },
      { value: "1-3/baked:xhigh", name: "Baked (XHigh)" },
      { value: "1-3/baked-high:low", name: "Baked High (Low)" },
      { value: "1-3/baked-high:medium", name: "Baked High (Medium)" },
      { value: "1-3/only-high:medium", name: "Only High (Medium)" },
    ];
    expect(resolveAntigravityAcpModelSelection(bakedOptions, [], "1-3/baked-high", "low")).toEqual({
      targetValue: "1-3/baked-high:low",
      bakedInThinking: true,
    });
    expect(
      resolveAntigravityAcpModelSelection(bakedOptions, [], "1-3/baked-high", "xhigh"),
    ).toBeUndefined();
    expect(resolveAntigravityAcpModelSelection(bakedOptions, [], "1-3/baked-high")).toBeUndefined();
    expect(resolveAntigravityAcpModelSelection(bakedOptions, [], "1-3/only-high")).toEqual({
      targetValue: "1-3/only-high:medium",
      bakedInThinking: true,
    });

    const groupedOptions = [
      { value: "1-3/grouped", name: "Grouped" },
      { value: "grouped-high-·-150agy", name: "Grouped High · 150agy" },
    ];
    const groupedAvailable = [
      { modelId: "1-3/grouped-high:low", name: "Grouped High · 150agy (Low)" },
      { modelId: "1-3/grouped-high:medium", name: "Grouped High · 150agy (Medium)" },
    ];
    expect(
      resolveAntigravityAcpModelSelection(
        groupedOptions,
        groupedAvailable,
        "1-3/grouped-high",
        "low",
      ),
    ).toEqual({
      targetValue: "grouped-high-·-150agy",
      bakedInThinking: false,
    });
  });
  it("prefers an explicit thinking override over historical effort-suffixed name matches", () => {
    const bakedOptions = [
      { value: "foo:high", name: "Foo (High)" },
      { value: "foo:low", name: "Foo (Low)" },
    ];
    const availableWithLegacyIds = [
      { modelId: "foo-high", name: "Foo (High)" },
      { modelId: "foo-low", name: "Foo (Low)" },
    ];
    expect(
      resolveAntigravityAcpModelSelection(bakedOptions, availableWithLegacyIds, "foo-high", "low"),
    ).toEqual({
      targetValue: "foo:low",
      bakedInThinking: true,
    });
    expect(
      resolveAntigravityAcpModelSelection(bakedOptions, availableWithLegacyIds, "foo:high", "low"),
    ).toEqual({
      targetValue: "foo:low",
      bakedInThinking: true,
    });
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "foo:high", name: "Foo (High)" }],
        availableWithLegacyIds,
        "foo-high",
        "low",
      ),
    ).toBeUndefined();

    const sluggedBakedOptions = [
      { value: "slug-foo-high", name: "Foo · 150agy (High)" },
      { value: "slug-foo-low", name: "Foo · 150agy (Low)" },
    ];
    const sluggedAvailable = [
      { modelId: "1-3/foo:high", name: "Foo · 150agy (High)" },
      { modelId: "1-3/foo:low", name: "Foo · 150agy (Low)" },
    ];
    expect(
      resolveAntigravityAcpModelSelection(
        sluggedBakedOptions,
        sluggedAvailable,
        "1-3/foo:high",
        "low",
      ),
    ).toEqual({
      targetValue: "slug-foo-low",
      bakedInThinking: true,
    });

    const groupedOptions = [{ value: "foo-·-150agy", name: "Foo · 150agy" }];
    expect(
      resolveAntigravityAcpModelSelection(groupedOptions, sluggedAvailable, "1-3/foo:high", "low"),
    ).toEqual({
      targetValue: "foo-·-150agy",
      bakedInThinking: false,
    });
  });
  it("rejects display-name mappings when distinct catalog routes share a display name", () => {
    const sharedGroupOptions = [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }];
    const collidingGroupedRoutes = [
      { modelId: "1-3/gemini-4-neon:low", name: "Gemini 4 Neon (Low)" },
      { modelId: "1-3/gemini-4-neon:high", name: "Gemini 4 Neon (High)" },
      { modelId: "2-1/gemini-4-neon:low", name: "Gemini 4 Neon (Low)" },
      { modelId: "2-1/gemini-4-neon:high", name: "Gemini 4 Neon (High)" },
    ];
    expect(
      resolveAntigravityAcpModelSelection(
        sharedGroupOptions,
        collidingGroupedRoutes,
        "1-3/gemini-4-neon:high",
      ),
    ).toBeUndefined();
    expect(
      resolveAntigravityAcpModelSelection(
        sharedGroupOptions,
        collidingGroupedRoutes,
        "2-1/gemini-4-neon",
      ),
    ).toBeUndefined();

    const sharedExactOptions = [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }];
    const collidingPlainRoutes = [
      { modelId: "1-3/gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      { modelId: "2-1/gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    ];
    expect(
      resolveAntigravityAcpModelSelection(
        sharedExactOptions,
        collidingPlainRoutes,
        "1-3/gemini-4-hydrogen",
      ),
    ).toBeUndefined();

    const mixedRoutes = [
      { modelId: "1-3/gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "2-1/gemini-4-neon:high", name: "Gemini 4 Neon (High)" },
    ];
    expect(
      resolveAntigravityAcpModelSelection(sharedGroupOptions, mixedRoutes, "1-3/gemini-4-neon"),
    ).toBeUndefined();
    expect(
      resolveAntigravityAcpModelSelection(
        sharedGroupOptions,
        mixedRoutes,
        "2-1/gemini-4-neon:high",
      ),
    ).toBeUndefined();

    // Direct ACP option value matches remain unambiguous even if display names collide.
    expect(
      resolveAntigravityAcpModelSelection(
        [
          { value: "1-3/gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
          { value: "2-1/gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        ],
        collidingPlainRoutes,
        "2-1/gemini-4-hydrogen",
      ),
    ).toEqual({
      targetValue: "2-1/gemini-4-hydrogen",
      bakedInThinking: false,
    });
  });
  it("rejects retired effort variants instead of silently resolving the grouped model", () => {
    const groupedOptions = [{ value: "foo-·-150agy", name: "Foo · 150agy" }];
    const narrowedAvailable = [
      { modelId: "1-3/foo:low", name: "Foo · 150agy (Low)" },
      { modelId: "1-3/foo:medium", name: "Foo · 150agy (Medium)" },
    ];
    expect(
      resolveAntigravityAcpModelSelection(groupedOptions, narrowedAvailable, "1-3/foo:high"),
    ).toBeUndefined();
    expect(
      resolveAntigravityAcpModelSelection(groupedOptions, narrowedAvailable, "1-3/foo-high"),
    ).toBeUndefined();
    expect(
      resolveAntigravityAcpModelSelection(groupedOptions, narrowedAvailable, "1-3/foo-low"),
    ).toEqual({
      targetValue: "foo-·-150agy",
      impliedThinking: "low",
      bakedInThinking: false,
    });
    expect(
      resolveAntigravityAcpModelSelection(groupedOptions, narrowedAvailable, "1-3/foo:high", "low"),
    ).toEqual({
      targetValue: "foo-·-150agy",
      bakedInThinking: false,
    });
    expect(
      resolveAntigravityAcpModelSelection(
        groupedOptions,
        narrowedAvailable,
        "1-3/foo:high",
        "xhigh",
      ),
    ).toBeUndefined();

    // Also reject retired effort variants when ACP exposes the un-slugged base ID directly.
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "foo", name: "Foo" }],
        [
          { modelId: "foo:low", name: "Foo (Low)" },
          { modelId: "foo:medium", name: "Foo (Medium)" },
        ],
        "foo:high",
      ),
    ).toBeUndefined();

    // Base-ID requests targeting a non-baked grouped or exact option must still resolve even when
    // `requestedThinking` is stale so cold resume can degrade `thought_level` via `#resolveThinkingChoice`.
    expect(
      resolveAntigravityAcpModelSelection(groupedOptions, narrowedAvailable, "1-3/foo", "xhigh"),
    ).toEqual({
      targetValue: "foo-·-150agy",
      bakedInThinking: false,
    });
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "foo", name: "Foo" }],
        [
          { modelId: "foo:low", name: "Foo (Low)" },
          { modelId: "foo:medium", name: "Foo (Medium)" },
        ],
        "foo",
        "xhigh",
      ),
    ).toEqual({
      targetValue: "foo",
      bakedInThinking: false,
    });
    // Models without effort variants keep allowing explicit thinking values as before.
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "plain-slug", name: "Plain" }],
        [{ modelId: "1-3/plain", name: "Plain" }],
        "1-3/plain",
        "xhigh",
      ),
    ).toEqual({
      targetValue: "plain-slug",
      bakedInThinking: false,
    });
    // Standalone native / single-variant models whose ID ends in an effort word (no sibling variants
    // or base option) must not be rejected when opened with a different or stale `requestedThinking`.
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "native-high", name: "Native High" }],
        [{ modelId: "native-high", name: "Native High" }],
        "native-high",
        "low",
      ),
    ).toEqual({
      targetValue: "native-high",
      bakedInThinking: false,
    });
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" }],
        [{ modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" }],
        "gpt-oss-120b-medium",
        "xhigh",
      ),
    ).toEqual({
      targetValue: "gpt-oss-120b-medium",
      bakedInThinking: false,
    });
  });
  it("handles malformed auxiliary catalog entries, conflicting exact options, and multi-entry baked-in slugs", () => {
    // Malformed auxiliary availableModels entries must not break exact or valid name matching.
    const malformedAvailable = [
      { modelId: "", name: "Broken Empty" },
      { modelId: "x".repeat(600), name: "Broken Too Long" },
      { modelId: "1-3/gemini-4-neon:high", name: "Gemini 4 Neon · 150agy (High)" },
    ];
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "claude-opus-4-6-thinking", name: "Claude Opus 4.6" }],
        malformedAvailable,
        "claude-opus-4-6-thinking",
      ),
    ).toEqual({
      targetValue: "claude-opus-4-6-thinking",
      bakedInThinking: false,
    });
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "gemini-4-neon-·-150agy", name: "Gemini 4 Neon · 150agy" }],
        malformedAvailable,
        "1-3/gemini-4-neon:high",
      ),
    ).toEqual({
      targetValue: "gemini-4-neon-·-150agy",
      impliedThinking: "high",
      bakedInThinking: false,
    });

    // When an exact baked-in option conflicts with requestedThinking, fall through to a grouped
    // option that can apply the override, or return undefined when none exists.
    expect(
      resolveAntigravityAcpModelSelection(
        [
          { value: "foo:high", name: "Foo (High)" },
          { value: "foo", name: "Foo" },
        ],
        [],
        "foo:high",
        "low",
      ),
    ).toEqual({
      targetValue: "foo",
      bakedInThinking: false,
    });
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "foo:high", name: "Foo (High)" }],
        [],
        "foo:high",
        "low",
      ),
    ).toBeUndefined();
    expect(
      resolveAntigravityAcpModelSelection(
        [
          { value: "foo:high", name: "Foo (High)" },
          { value: "foo-slug", name: "Foo" },
        ],
        [
          { modelId: "foo:high", name: "Foo (High)" },
          { modelId: "foo:low", name: "Foo (Low)" },
        ],
        "foo:high",
        "low",
      ),
    ).toEqual({
      targetValue: "foo-slug",
      bakedInThinking: false,
    });

    // Multi-entry catalog groups backed by baked-in slug options resolve legacy hyphenated IDs
    // and base ID + explicit thinking by target effort, while still rejecting cross-route collisions.
    const sluggedBakedOptions = [
      { value: "slug-foo-high", name: "Foo · 150agy (High)" },
      { value: "slug-foo-low", name: "Foo · 150agy (Low)" },
    ];
    const sluggedAvailable = [
      { modelId: "1-3/foo:high", name: "Foo · 150agy (High)" },
      { modelId: "1-3/foo:low", name: "Foo · 150agy (Low)" },
    ];
    expect(
      resolveAntigravityAcpModelSelection(sluggedBakedOptions, sluggedAvailable, "1-3/foo-high"),
    ).toEqual({
      targetValue: "slug-foo-high",
      bakedInThinking: true,
    });
    expect(
      resolveAntigravityAcpModelSelection(sluggedBakedOptions, sluggedAvailable, "1-3/foo", "high"),
    ).toEqual({
      targetValue: "slug-foo-high",
      bakedInThinking: true,
    });
    expect(
      resolveAntigravityAcpModelSelection(
        sluggedBakedOptions,
        [...sluggedAvailable, { modelId: "2-1/foo:high", name: "Foo · 150agy (High)" }],
        "1-3/foo-high",
      ),
    ).toBeUndefined();

    // Trailing whitespace in ACP catalog display names must still strip effort labels and group cleanly.
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "foo-·-150agy", name: "Foo · 150agy" }],
        [
          { modelId: "1-3/foo:high", name: "Foo · 150agy (High) " },
          { modelId: "1-3/foo:low", name: "Foo · 150agy (Low) " },
        ],
        "1-3/foo",
        "high",
      ),
    ).toEqual({
      targetValue: "foo-·-150agy",
      bakedInThinking: false,
    });

    // Over-length auxiliary IDs (e.g. 512 chars + `:high`) must be ignored before splitting so they
    // cannot create false display-name collisions against valid routes.
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "gemini-4-neon-·-150agy", name: "Gemini 4 Neon · 150agy" }],
        [
          { modelId: `${"x".repeat(512)}:high`, name: "Gemini 4 Neon · 150agy (High)" },
          { modelId: "1-3/gemini-4-neon:high", name: "Gemini 4 Neon · 150agy (High)" },
        ],
        "1-3/gemini-4-neon:high",
      ),
    ).toEqual({
      targetValue: "gemini-4-neon-·-150agy",
      impliedThinking: "high",
      bakedInThinking: false,
    });

    // Base IDs ending in an effort word (e.g. `1-3/foo-high`) must not count the word inside the
    // base entry itself as an offered effort when only `:low` and `:medium` variants exist:
    // baked-in variant selection and suffixed `1-3/foo-high:high` reject `high`, while a base-ID
    // request targeting the non-baked option still resolves for cold-resume thinking degradation.
    const effortWordBaseAvailable = [
      { modelId: "1-3/foo-high", name: "Foo High" },
      { modelId: "1-3/foo-high:low", name: "Foo High (Low)" },
      { modelId: "1-3/foo-high:medium", name: "Foo High (Medium)" },
    ];
    expect(
      resolveAntigravityAcpModelSelection(
        [
          { value: "slug-foo-high-low", name: "Foo High (Low)" },
          { value: "slug-foo-high-medium", name: "Foo High (Medium)" },
        ],
        effortWordBaseAvailable,
        "1-3/foo-high",
        "high",
      ),
    ).toBeUndefined();
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "1-3/foo-high", name: "Foo High" }],
        effortWordBaseAvailable,
        "1-3/foo-high:high",
      ),
    ).toBeUndefined();
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "1-3/foo-high", name: "Foo High" }],
        effortWordBaseAvailable,
        "1-3/foo-high",
        "high",
      ),
    ).toEqual({
      targetValue: "1-3/foo-high",
      bakedInThinking: false,
    });
    expect(
      resolveAntigravityAcpModelSelection(
        [{ value: "1-3/foo-high", name: "Foo High" }],
        effortWordBaseAvailable,
        "1-3/foo-high",
        "low",
      ),
    ).toEqual({
      targetValue: "1-3/foo-high",
      bakedInThinking: false,
    });

    // When a bare base catalog entry exists alongside variants, failing exact-name lookup without
    // ambiguity must still fall through to grouped variant matching by target effort.
    expect(
      resolveAntigravityAcpModelSelection(
        sluggedBakedOptions,
        [{ modelId: "1-3/foo", name: "Foo · 150agy" }, ...sluggedAvailable],
        "1-3/foo",
        "high",
      ),
    ).toEqual({
      targetValue: "slug-foo-high",
      bakedInThinking: true,
    });
    expect(
      resolveAntigravityAcpModelSelection(
        sluggedBakedOptions,
        [
          { modelId: "1-3/foo", name: "Foo · 150agy" },
          ...sluggedAvailable,
          { modelId: "2-1/foo", name: "Foo · 150agy" },
        ],
        "1-3/foo",
        "high",
      ),
    ).toBeUndefined();
  });
  it("rejects empty model catalogs", () =>
    expect(() => parseAntigravityAcpModelCatalog([])).toThrow("no usable Models"));
});
