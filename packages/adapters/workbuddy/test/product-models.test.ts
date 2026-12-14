import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { harnessModelCatalogSchema, harnessModelRefSchema } from "@codexhost/shared-contracts";
import { modelRef } from "@codexhost/adapter-codebuddy";
import * as command from "../src/command.js";
import {
  loadWorkBuddyProductModels,
  mergeWorkBuddyProductModels,
  parseWorkBuddyProductModels,
} from "../src/product-models.js";
import { WorkBuddyAdapter } from "../src/workbuddy-adapter.js";

describe("WorkBuddy product Model metadata", () => {
  it("loads bundled product models with credential preload arguments", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "wb-product-models-"));
    try {
      const app = path.join(root, "WorkBuddy AI.app");
      const platform = process.platform === "win32" ? "win32" : "darwin";
      const resources = platform === "win32" ? ["resources"] : ["Contents", "Resources"];
      const pkg = path.join(app, ...resources, "app.asar.unpacked", "cli");
      const cli = path.join(pkg, "bin", "codebuddy");
      await mkdir(path.dirname(cli), { recursive: true });
      await writeFile(cli, "");
      await writeFile(
        path.join(pkg, "product.json"),
        JSON.stringify({
          dataFolderName: ".workbuddy-ai",
          agents: [{ name: "cli", models: ["glm-5.2"] }],
          models: [{ id: "glm-5.2", name: "GLM-5.2" }],
        }),
      );
      const environment = { HOME: root, CODEXHOST_WORKBUDDY_COMMAND: app };
      const invocation = command.workBuddyInvocation(environment, true, {
        platform,
        isExecutable: () => true,
      });
      expect(invocation.arguments).toEqual([
        "--eval",
        expect.any(String),
        cli,
        "--acp",
        "--no-session-persistence",
      ]);
      expect(invocation.environment.ACC_PRODUCT_CONFIG_PATH).toBeUndefined();
      vi.spyOn(command, "workBuddyInvocation").mockReturnValue(invocation);
      expect(await loadWorkBuddyProductModels(environment, "global")).toEqual([
        { id: "glm-5.2", name: "GLM-5.2" },
      ]);
      // Match the launcher's case-insensitive Windows override lookup.
      invocation.environment[
        platform === "win32" ? "acc_product_config_v3" : "ACC_PRODUCT_CONFIG_V3"
      ] = JSON.stringify({ dataFolderName: ".workbuddy-ai", agents: [], models: [] });
      expect(await loadWorkBuddyProductModels(environment, "global")).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("only supplements a bundled global four-tier CLI with named chat candidates", () => {
    const chat = {
      name: "Chat",
      supportsToolCall: true,
      maxInputTokens: 1000,
      maxOutputTokens: 500,
      credits: "x0.00",
    };
    const product = {
      dataFolderName: ".workbuddy-ai",
      agents: [
        { name: "cli", models: ["fast-model", "balanced-model", "primary-model", "deep-model"] },
        { name: "internal", models: ["internal-only"] },
      ],
      models: [
        { ...chat, id: "extra" },
        { ...chat, id: "default-model" },
        { ...chat, id: "internal-only" },
        { ...chat, id: "disabled", disabled: true },
        { ...chat, id: "hidden", hidden: true },
        { ...chat, id: "image", tags: ["text-to-image"] },
        { id: "media", name: "Media" },
      ],
    };
    expect(parseWorkBuddyProductModels(product, true)).toEqual([
      { id: "extra", name: "Chat", bundledCandidate: true },
    ]);
    expect(parseWorkBuddyProductModels(product)).toEqual([]);
    expect(parseWorkBuddyProductModels({ ...product, dataFolderName: ".workbuddy" }, true)).toEqual(
      [],
    );
    expect(
      parseWorkBuddyProductModels(
        { ...product, agents: [{ name: "cli", models: ["auto"] }] },
        true,
      ),
    ).toEqual([]);
  });

  it("reads only bounded public Model metadata and deduplicates native IDs", () => {
    expect(
      parseWorkBuddyProductModels({
        agents: [{ name: "cli", models: ["glm-5.2", "missing-name"] }],
        models: [
          { id: "glm-5.2", name: "GLM-5.2", credits: "x0.79 credits", endpoint: "secret" },
          { id: "glm-5.2", name: "duplicate" },
          { id: "not-for-cli", name: "Internal Model" },
          { id: "", name: "invalid" },
          { id: "missing-name" },
        ],
      }),
    ).toEqual([{ id: "glm-5.2", name: "GLM-5.2", credits: "x0.79 credits" }]);
  });

  it("does not treat top-level Models as the CLI catalog without a resolved cli Agent", () => {
    expect(
      parseWorkBuddyProductModels({ models: [{ id: "internal", name: "Internal Model" }] }),
    ).toEqual([]);
  });

  it("keeps ACP Models first and adds deduplicated product-file Models for selection", () => {
    const catalog = harnessModelCatalogSchema.parse({
      models: [{ ref: modelRef("auto"), label: "Auto" }],
      defaultModel: modelRef("auto"),
      thinkingOptions: [],
    });
    const merged = mergeWorkBuddyProductModels(catalog, [
      { id: "auto", name: "Auto" },
      { id: "another-auto", name: " auto " },
      { id: "glm-5.2", name: "GLM-5.2", credits: "x0.79 credits" },
      { id: "glm-5.2-alias", name: "GLM-5.2" },
      { id: "hy3", name: "Hy3", credits: "x0.00 credits" },
      { id: "hy4-free", name: "Hy4", credits: "x0.00" },
      { id: "hy4", name: "Hy4", credits: "x0.29" },
    ]);

    expect(merged).toMatchObject({
      defaultModel: modelRef("auto"),
      models: [
        { ref: modelRef("auto"), label: "Auto" },
        { ref: { id: "another-auto" }, label: " auto " },
        { ref: { id: "glm-5.2" }, label: "GLM-5.2 · 0.79x" },
        { ref: { id: "glm-5.2-alias" }, label: "GLM-5.2" },
        { ref: { id: "hy3" }, label: "Hy3 · Free" },
        { ref: { id: "hy4-free" }, label: "Hy4 · Free" },
        { ref: { id: "hy4" }, label: "Hy4 · 0.29x" },
      ],
    });
    const saved = harnessModelRefSchema.parse({ id: "cb.Z2xtLTUuMg" });
    expect(new WorkBuddyAdapter().normalizeStoredModelRef(saved, merged)).toEqual({
      id: "glm-5.2",
    });
  });

  it.each([undefined, "catalog", "activeModel"] as const)(
    "preserves native Thinking support and defers supplemental Models for scope %s",
    (scope) => {
      const catalog = harnessModelCatalogSchema.parse({
        models: [
          { ref: modelRef("current"), label: "Current", supportedThinkingOptionIds: ["high"] },
          { ref: modelRef("other"), label: "Other", supportedThinkingOptionIds: ["low"] },
          { ref: modelRef("disabled"), label: "Disabled", supportedThinkingOptionIds: [] },
          { ref: modelRef("omitted"), label: "Omitted" },
        ],
        defaultModel: modelRef("current"),
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
        ...(scope ? { thinkingOptionsScope: scope } : {}),
      });
      expect(
        mergeWorkBuddyProductModels(catalog, [{ id: "current", name: "Duplicate" }]),
      ).toStrictEqual(catalog);
      const merged = mergeWorkBuddyProductModels(catalog, [{ id: "extra", name: "Extra" }]);
      expect(merged).toStrictEqual({
        ...catalog,
        thinkingOptionsScope: "activeModel",
        models: [
          ...catalog.models.slice(0, 3),
          {
            ...catalog.models[3],
            ...(scope === "activeModel" ? {} : { supportedThinkingOptionIds: [] }),
          },
          { ref: modelRef("extra"), label: "Extra" },
        ],
      });
    },
  );
});
